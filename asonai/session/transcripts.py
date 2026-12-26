"""仅当前语音会话可回查的现场转写，不进入正式交互账本或成对归档。"""
from __future__ import annotations

import sqlite3
import time
from collections import deque
from collections.abc import Callable, Collection
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path


DAY_MS = 24 * 60 * 60 * 1000  # 发言时间的滚动保留期，毫秒


@dataclass(frozen=True)
class Transcript:
    source: str  # 每次采集授权产生的独立流编号
    start_sample: int  # 绝对采样起点
    end_sample: int  # 绝对采样终点
    captured_ms: int  # 发言时间，世界协调时毫秒
    text: str  # 单个增量，非累计草稿


class SourceTranscript:
    """按采样位置对齐解码和近端人声证据，绝不保存波形。"""

    def __init__(self, source: str, session: str):
        self.source = source
        self.session = session
        self.through = -1
        self.committed = -1
        self.pending = deque()
        self.frames = deque()
        self.slices = deque()  # 待按原采样范围补读的近端语音，独立于正式轮次。
        self.reading = None

    def observe(self, start: int, end: int, captured_ms: int, *, playback: bool, near: bool):
        self.through = end
        # 只持有匹配识别工作进程近期采样所需的时间信息，不积累静音帧。
        while self.frames and self.frames[0][1] <= start - 16000 * 120:
            self.frames.popleft()
        if self.frames and self.frames[-1][1] == start and self.frames[-1][3:] == (playback, near):
            left, _, stamp, *_ = self.frames.pop()
            self.frames.append((left, end, stamp, playback, near))
        else:
            self.frames.append((start, end, captured_ms, playback, near))

    def drain(self, *, floor=0, isolate=None) -> list[Transcript]:
        result = []
        while self.pending and self.pending[0]["audio_end_sample"] <= self.through:
            part = self.pending.popleft()
            start, end = part["audio_start_sample"], part["audio_end_sample"]
            if end <= self.committed:
                continue
            self.committed = end
            while self.frames and self.frames[0][1] <= start:
                self.frames.popleft()
            if not self.frames or self.frames[0][0] > start:
                continue
            left, _, stamp, *_ = self.frames[0]
            # 播放期没有确认近端人声的窗口不作为新的环境发言。
            overlap = [frame for frame in self.frames if frame[0] < end]
            if any(f[3] for f in overlap) and not any(f[4] for f in overlap):
                continue
            row = Transcript(self.source, start, end, stamp + (start - left) // 16, part["text_delta"])
            # 回声和近端人声混在一个解码块时，整块文字不对应某个确切的人声来源。
            if any(f[3] and not f[4] for f in overlap):
                if isolate:
                    for a, b, _, _, near in overlap:
                        if near:
                            isolate(row, max(a, start), min(b, end), True)
                continue
            if (isolate and start < floor < end and any(a < floor and near
                    for a, _, _, _, near in overlap)):
                # 完整原文留在转写库，只有跨界前已有人声时才需要分离后半块。
                isolate(row, floor, end, False)
            result.append(row)
        return result


class TranscriptOwnershipError(ValueError):
    """现存库与当前会话之间缺少可验证的交接关系。"""


class TranscriptStore:
    """每个运行目录使用独立数据库。调用方在后台线程调用，不持有音频回调锁。"""

    def __init__(self, path: Path, session: str, *, clock=time.time, predecessors: Collection[str] = (),
                 retired: Callable[[], Collection[str]] | None = None):
        if not session:
            raise ValueError("缺少语音会话编号")
        self.path, self.clock = path, clock
        self.conflict = False  # conflict（归属冲突）：仅沿用过期清理，不交给当前会话读写。
        with self._transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), session TEXT NOT NULL)")
            owner = self._owner(db)
            db.execute("""CREATE TABLE IF NOT EXISTS transcript (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL,
                start_sample INTEGER NOT NULL, end_sample INTEGER NOT NULL,
                captured_ms INTEGER NOT NULL, text TEXT NOT NULL,
                UNIQUE (source, start_sample, end_sample))""")
            db.execute("CREATE INDEX IF NOT EXISTS by_time ON transcript(captured_ms, seq)")
            if owner is None:
                if db.execute("SELECT 1 FROM transcript LIMIT 1").fetchone():
                    self.conflict = True
                else:
                    db.execute("INSERT INTO owner VALUES (1, ?)", (session,))
            elif owner != session:
                # 正常打开不读兼容归档。换代和普通清除均在原事务内确认旧归属并清空。
                if owner in predecessors or (retired is not None and owner in retired()):
                    self._switch(db, session)
                else:
                    self.conflict = True
            self._expire(db)

    @contextmanager
    def _transaction(self):
        db = sqlite3.connect(self.path)
        try:
            db.execute("PRAGMA secure_delete=ON")
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def _expire(self, db):
        cutoff = int(self.clock() * 1000) - DAY_MS
        db.execute("DELETE FROM transcript WHERE captured_ms <= ?", (cutoff,))
        return cutoff

    @staticmethod
    def _owner(db):
        row = db.execute("SELECT session FROM owner WHERE id=1").fetchone()
        return row[0] if row else None

    def append(self, session: str, items: list[Transcript], *, report_mismatch: bool = False) -> int:
        with self._transaction() as db:
            cutoff = self._expire(db)
            if self._owner(db) != session:
                if report_mismatch:
                    raise TranscriptOwnershipError("活动转写库归属已变化")
                return 0
            before = db.total_changes
            for row in items:
                if not row.source or not 0 <= row.start_sample < row.end_sample:
                    raise ValueError("转写来源或采样范围无效")
                if row.captured_ms > cutoff and row.text.strip():
                    db.execute("""INSERT INTO transcript(source,start_sample,end_sample,captured_ms,text)
                                  VALUES (?,?,?,?,?) ON CONFLICT(source,start_sample,end_sample) DO NOTHING""",
                               (row.source, row.start_sample, row.end_sample, row.captured_ms, row.text))
            return db.total_changes - before

    def read(self, session: str, start_ms: int, end_ms: int, *, after: tuple[int, int] | None = None,
             limit: int) -> list[tuple[tuple[int, int], Transcript]]:
        """按采集时间和稳定序号翻页，使用左闭右开时间范围。"""
        if limit <= 0 or end_ms < start_ms:
            raise ValueError("转写查询范围无效")
        with self._transaction() as db:
            self._expire(db)
            if self._owner(db) != session:
                return []
            rows = db.execute("""SELECT seq, source, start_sample, end_sample, captured_ms, text
                                 FROM transcript WHERE captured_ms >= ? AND captured_ms < ?
                                 AND (captured_ms,seq) > (?,?) ORDER BY captured_ms,seq LIMIT ?""",
                              (start_ms, end_ms, *(after or (start_ms, 0)), limit))
            return [((stamp, seq), Transcript(source, start, end, stamp, text))
                    for seq, source, start, end, stamp, text in rows]

    def page(self, session: str, *, start: str, end: str, cursor: str, limit: int, through=None, project=False):
        """首次仅返回固定页引用。生成请求时再按原页序号和有效期读取。"""
        from datetime import datetime, timezone

        def stamp(value):
            dt = datetime.fromisoformat(value)
            if dt.tzinfo is None:
                raise ValueError("转写查询需要带时区的时间")
            return int(dt.timestamp() * 1000)

        left, right = stamp(start), stamp(end)
        if type(limit) is not int or limit < 1 or left >= right:
            raise ValueError("转写查询时间范围或条数无效")
        after = None
        if cursor:
            owner, at, seq = cursor.rsplit("/", 2)
            if owner != session:
                raise ValueError("转写页已失效")
            after = (int(at), int(seq))
        with self._transaction() as db:
            self._expire(db)
            if self._owner(db) != session:
                raise ValueError("转写所属会话已清除")
            if through is None:
                through = db.execute("SELECT COALESCE(MAX(seq),0) FROM transcript").fetchone()[0]
            rows = db.execute("""SELECT seq,source,captured_ms,text FROM transcript WHERE seq <= ?
                             AND captured_ms >= ? AND captured_ms < ? AND (captured_ms,seq) > (?,?)
                             ORDER BY captured_ms,seq LIMIT ?""",
                             (through, left, right, *(after or (left, 0)), limit + 1)).fetchall()
        more = len(rows) > limit
        rows = rows[:limit]
        result = {"through": through, "count": len(rows), "next_cursor":
                  f"{session}/{rows[-1][2]}/{rows[-1][0]}" if more else ""}
        if project:
            result.update(speaker="身份未确认，现场发言仅作参考", rows=[
                {"source": src, "at": datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(), "text": text}
                for _, src, at, text in rows])
        return result

    def prune(self):
        with self._transaction() as db:
            self._expire(db)

    def clear(self, previous: str, current: str, *, predecessors=()):
        """按旧会话原子切换，恢复事务重试时不能擦除新会话。"""
        if not current or previous == current:
            raise ValueError("清除转写需要新的会话编号")
        with self._transaction() as db:
            owner = self._owner(db)
            if owner == current:
                return
            if owner != previous and owner not in predecessors:
                raise TranscriptOwnershipError("转写会话已经切换")
            self._switch(db, current)

    @staticmethod
    def _switch(db, current: str) -> None:
        db.execute("DELETE FROM transcript")
        db.execute("UPDATE owner SET session=? WHERE id=1", (current,))
