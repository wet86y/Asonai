"""观察成品分层存储：近期仅在内存，迁出后仅在本回合临时磁盘流。"""
from __future__ import annotations

import hashlib
import heapq
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from queue import SimpleQueue, Empty
from threading import RLock


class ObservationStorage:
    """图片、字幕与待识别音频共享预算；音频优先取得可借用的热内存。"""

    def __init__(self, root: Path, *, memory_seconds=600, memory_bytes=50 * 1024 ** 2,
                 capacity_bytes=1024 ** 3, clock=time.time, audio_memory_bytes=15 * 1024 ** 2):
        if memory_seconds < 0 or memory_bytes < 0 or capacity_bytes <= 0:
            raise ValueError("观察存储时长和容量无效")
        self._directory = tempfile.TemporaryDirectory(prefix="observation-", dir=root.resolve(strict=True))
        self.path = Path(self._directory.name)
        # 删除随句柄关闭；异常退出也由操作系统释放冷材料。
        self._stream = tempfile.TemporaryFile(mode="w+b", dir=self.path, prefix="materials-")
        self._segment = 0
        self._segments = {0: self._stream}
        self._segment_lengths = {0: 0}
        self._segment_keys = {0: set()}
        self._segment_limit = max(1, min(4 * 1024 ** 2, capacity_bytes // 8))
        self._next_segment = 1
        self._dirty_segments = set()
        self._reclaimable = {}
        self._reclaim_age = []
        self._pins = {}
        self._external_bytes = 0
        self._pending = SimpleQueue()
        self.memory_seconds, self.memory_limit = memory_seconds, memory_bytes
        self.audio_memory_limit = min(memory_bytes, max(0, audio_memory_bytes))
        self.capacity_bytes, self.clock = capacity_bytes, clock
        self._hot: dict[str, bytes] = {}
        self._cold: dict[str, tuple[int, int, int]] = {}
        self._times: dict[str, float] = {}
        self._sizes: dict[str, int] = {}
        self._digests: dict[str, str] = {}
        self._external: dict[tuple, int] = {}
        self._audio: dict[str, tuple[bytes | object, int, str]] = {}
        self._audio_memory_bytes = self._audio_bytes = 0
        self.capacity_revision = 0
        self.capacity_listeners = set()
        self._memory_bytes = self._bytes = self._owners = 0
        self._age = []  # 最早采集时间堆，正常写入不扫描整个回合索引。
        self._undo = []  # 仅当前事务的回滚动作，不复制整库索引。
        self._depth = 0
        self.closed = False
        self._lock = RLock()
        self._budget_lock = RLock()
        self._publish_status()

    def attach(self):
        with self._lock:
            self._ensure_open()
            self._owners += 1

    def detach(self):
        with self._lock:
            self._owners -= 1
            if self._owners == 0:
                self.closed = True
                self._hot.clear()
                self._cold.clear()
                self._times.clear()
                self._sizes.clear()
                self._digests.clear()
                with self._budget_lock:
                    self._external.clear()
                    self._external_bytes = 0
                self._reclaimable.clear()
                self._reclaim_age.clear()
                self._pins.clear()
                for value, _, _ in self._audio.values():
                    if not isinstance(value, bytes):
                        value.close()
                self._audio.clear()
                self._audio_memory_bytes = self._audio_bytes = 0
                self._age.clear()
                self._memory_bytes = self._bytes = 0
                for segment in self._segments:
                    self._segment_file(segment).close()
                self._segments.clear()
                self._segment_lengths.clear()
                self._segment_keys.clear()
                self._directory.cleanup()
                self._publish_status()

    def _ensure_open(self):
        if self.closed:
            raise RuntimeError("观察回合存储已关闭")

    @contextmanager
    def transaction(self):
        """transaction（原子迁移）：写盘失败恢复原内存、索引及磁盘长度。"""
        with self._lock:
            self._ensure_open()
            checkpoint = len(self._undo)
            counters = self._memory_bytes, self._bytes
            self._depth += 1
            try:
                yield
            except BaseException:
                for action, key, value in reversed(self._undo[checkpoint:]):
                    if action == "insert":
                        for mapping in (self._hot, self._cold, self._times, self._sizes, self._digests):
                            mapping.pop(key, None)
                    elif action == "spill":
                        segment, _, _ = self._cold.pop(key)
                        self._segment_keys[segment].discard(key)
                        self._hot[key] = value
                    elif action == "write":
                        self._segment_file(key).truncate(value)
                        self._segment_lengths[key] = value
                    elif action == "segment":
                        self._segment_file(key).close()
                        del self._segments[key], self._segment_lengths[key], self._segment_keys[key]
                        self._segment = value
                        self._stream = self._segments[value]
                    elif action == "push":
                        self._age.remove(value)
                        heapq.heapify(self._age)
                    else:
                        heapq.heappush(self._age, value)
                del self._undo[checkpoint:]
                self._memory_bytes, self._bytes = counters
                raise
            finally:
                self._depth -= 1
                if self._depth == 0:
                    self._undo.clear()
                    self._publish_status()

    def put(self, key: str, data: bytes, captured_at: float, *, replacing_audio=None):
        with self._lock:
            self._ensure_open()
            digest = hashlib.sha256(data).hexdigest()
            if key in self._sizes:
                if self._sizes[key] != len(data) or self._digests[key] != digest:
                    raise ValueError("观察材料身份发生内容冲突")
                return
            credit = self._audio.get(replacing_audio, (None, 0, None))[1]
            self._ensure_capacity(len(data) - credit)
            with self.transaction():
                self._undo.append(("insert", key, None))
                self._hot[key] = data
                self._times[key], self._sizes[key], self._digests[key] = captured_at, len(data), digest
                self._bytes += len(data)
                self._memory_bytes += len(data)
                age = (captured_at, key)
                self._undo.append(("push", key, age))
                heapq.heappush(self._age, age)
                audio = self._audio.get(replacing_audio)
                self._maintain(memory_credit=audio[1] if audio and isinstance(audio[0], bytes) else 0)

    def put_audio(self, key: str, data: bytes):
        """只有未识别原件进入此队列；冷片段独占临时句柄，消费即释放磁盘。"""
        with self._lock:
            self._ensure_open()
            digest = hashlib.sha256(data).hexdigest()
            previous = self._audio.get(key)
            if previous is not None:
                if previous[1:] != (len(data), digest):
                    raise ValueError("程序音材料身份发生内容冲突")
                return
            self._ensure_capacity(len(data))
            hot = self._audio_memory_bytes + len(data) <= self.audio_memory_limit
            value = data
            if not hot:
                value = tempfile.TemporaryFile(mode="w+b", dir=self.path, prefix="audio-")
                try:
                    if value.write(data) != len(data):
                        raise OSError("程序音暂存写入不完整")
                    value.flush()
                except BaseException:
                    value.close()
                    raise
            else:
                # 先给本次音频预留额度，再按原规则迁冷图片；失败保持原片段可重试。
                self._memory_bytes += len(data)
                try:
                    self.maintain()
                except BaseException:
                    self._memory_bytes -= len(data)
                    self._publish_status()
                    raise
                self._audio_memory_bytes += len(data)
            self._audio[key] = (value, len(data), digest)
            self._audio_bytes += len(data)
            self._bytes += len(data)
            self._publish_status()

    def get_audio(self, key: str) -> bytes:
        with self._lock:
            self._ensure_open()
            value, size, digest = self._audio[key]
            if isinstance(value, bytes):
                return value
            value.seek(0)
            data = value.read(size)
            if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("程序音暂存材料损坏")
            return data

    def release_audio(self, key: str):
        with self._lock:
            record = self._audio.pop(key, None)
            if record is None:
                return
            value, size, _ = record
            if isinstance(value, bytes):
                self._audio_memory_bytes -= size
                self._memory_bytes -= size
            else:
                value.close()
            self._audio_bytes -= size
            self._bytes -= size
            self._publish_status()
            self._capacity_released()

    def _capacity_released(self):
        self.capacity_revision += 1
        for callback in tuple(self.capacity_listeners):
            callback()

    def _maintain(self, *, memory_credit=0):
        cutoff = self.clock() - self.memory_seconds
        while self._age:
            captured_at, key = self._age[0]
            if captured_at > cutoff and self._memory_bytes - memory_credit <= self.memory_limit:
                break
            age = heapq.heappop(self._age)
            self._undo.append(("pop", key, age))
            if key not in self._hot or self._times[key] != captured_at:
                continue
            data = self._hot[key]
            if self._segment_lengths[self._segment] and self._segment_lengths[self._segment] + len(data) > self._segment_limit:
                previous = self._segment
                self._segments[previous] = self._stream
                self._new_segment()
                self._undo.append(("segment", self._segment, previous))
            segment = self._segment
            offset = self._segment_lengths[segment]
            self._stream.seek(offset)
            self._undo.append(("write", segment, offset))
            if self._stream.write(data) != len(data):
                raise OSError("观察材料迁移写入不完整")
            self._stream.flush()
            if self._stream.tell() != offset + len(data):
                raise OSError("观察材料迁移长度不完整")
            # 摘要已经在接管时登记，实际读取及受保护材料整理时完整校验，迁冷不重复读盘。
            self._segment_lengths[segment] += len(data)
            self._segment_keys[segment].add(key)
            self._cold[key] = (segment, offset, len(data))
            self._undo.append(("spill", key, data))
            del self._hot[key]
            self._memory_bytes -= len(data)

    def maintain(self):
        with self._lock:
            self._apply_pending()
            with self.transaction():
                self._maintain()

    def get(self, key: str) -> bytes:
        with self._lock:
            self._ensure_open()
            if key in self._hot:
                return self._hot[key]
            segment, offset, length = self._cold[key]
            stream = self._segment_file(segment)
            stream.seek(offset)
            data = stream.read(length)
            if len(data) != length or hashlib.sha256(data).hexdigest() != self._digests[key]:
                raise ValueError("观察磁盘材料损坏")
            return data

    def _segment_file(self, segment):
        return self._stream if segment == self._segment else self._segments[segment]

    def _new_segment(self):
        stream = tempfile.TemporaryFile(mode="w+b", dir=self.path, prefix="materials-")
        self._segment = self._next_segment
        self._next_segment += 1
        self._stream = stream
        self._segments[self._segment] = self._stream
        self._segment_lengths[self._segment] = 0
        self._segment_keys[self._segment] = set()

    def defer(self, callback):
        """检查点交接轻量更新；由存储线程在淘汰前按原顺序落定。"""
        if not self.closed:
            self._pending.put(callback)
            self._capacity_released()

    def _apply_pending(self):
        while True:
            try:
                callback = self._pending.get_nowait()
            except Empty:
                return
            callback()

    def apply_pending(self):
        with self._lock:
            self._apply_pending()

    def make_reclaimable(self, key, on_evict):
        """仅消费完成的普通图可进入候选堆；读取或证据引用仍可保护它。"""
        with self._lock:
            if key not in self._sizes or key in self._reclaimable:
                return
            self._reclaimable[key] = on_evict
            if not self._pins.get(key):
                heapq.heappush(self._reclaim_age, (self._times[key], key))
            self._capacity_released()

    def pin_keys(self, keys):
        with self._lock:
            if any(key not in self._sizes for key in keys):
                raise KeyError("观察材料已被滚动回收")
            for key in keys:
                self._pins[key] = self._pins.get(key, 0) + 1

    def unpin_keys(self, keys):
        with self._lock:
            for key in keys:
                count = self._pins[key] - 1
                if count:
                    self._pins[key] = count
                else:
                    del self._pins[key]
                    if key in self._reclaimable:
                        heapq.heappush(self._reclaim_age, (self._times[key], key))
            self._capacity_released()

    def contains(self, key):
        with self._lock:
            return key in self._sizes

    def _compact(self, segment):
        """关闭旧段实际释放文件；少量受保护记录迁至同尺寸临时段。"""
        old = self._segment_file(segment)
        keys = self._segment_keys[segment]
        if not keys:
            if segment == self._segment:
                old.seek(0)
                old.truncate(0)
                self._segment_lengths[segment] = 0
            else:
                old.close()
                del self._segments[segment], self._segment_lengths[segment], self._segment_keys[segment]
            return
        replacement = tempfile.TemporaryFile(mode="w+b", dir=self.path, prefix="materials-")
        records = {}
        try:
            for key in sorted(keys, key=lambda value: self._cold[value][1]):
                _, offset, size = self._cold[key]
                old.seek(offset)
                data = old.read(size)
                if len(data) != size or hashlib.sha256(data).hexdigest() != self._digests[key]:
                    raise OSError("观察材料回收迁移校验失败")
                records[key] = (segment, replacement.tell(), size)
                if replacement.write(data) != size:
                    raise OSError("观察材料回收迁移写入不完整")
            replacement.flush()
        except BaseException:
            replacement.close()
            raise
        self._cold.update(records)
        self._segment_lengths[segment] = replacement.tell()
        self._segments[segment] = replacement
        if segment == self._segment:
            self._stream = replacement
        old.close()

    def _remove(self, keys):
        segments = set()
        for key in keys:
            if key not in self._sizes:
                continue
            size = self._sizes.pop(key)
            self._bytes -= size
            del self._times[key], self._digests[key]
            if key in self._hot:
                del self._hot[key]
                self._memory_bytes -= size
            else:
                segment, _, _ = self._cold.pop(key)
                self._segment_keys[segment].remove(key)
                segments.add(segment)
            callback = self._reclaimable.pop(key, None)
            if callback is not None:
                callback()
        self._dirty_segments.update(segments)
        try:
            self._compact_pending()
        finally:
            self._publish_status()
            self._capacity_released()
        # Lazy heaps are bounded even when one target retires among active targets.
        if len(self._age) > 2 * len(self._hot) + 256:
            self._age = [(self._times[key], key) for key in self._hot]
            heapq.heapify(self._age)
        if len(self._reclaim_age) > 2 * len(self._reclaimable) + 256:
            self._reclaim_age = [(self._times[key], key) for key in self._reclaimable if not self._pins.get(key)]
            heapq.heapify(self._reclaim_age)

    def _compact_pending(self):
        for segment in tuple(self._dirty_segments):
            self._compact(segment)
            self._dirty_segments.discard(segment)

    def remove_keys(self, keys):
        """目标单独退役，释放原件和正文；其他目标仍可共用存储。"""
        with self._lock:
            self._apply_pending()
            self._remove(keys)

    def _ensure_capacity(self, added):
        self._apply_pending()
        self._compact_pending()
        if added <= 0:
            return
        while self._bytes + self._external_bytes + added > self.capacity_bytes:
            if self._depth or not self._reclaim_age:
                raise BufferError("观察归档容量已满，保留未消费材料和受保护证据")
            captured_at, key = heapq.heappop(self._reclaim_age)
            if key not in self._reclaimable or self._times[key] != captured_at or self._pins.get(key):
                continue
            keys = [key]
            if key in self._cold:
                segment, _, _ = self._cold[key]
                keys = [value for value in self._segment_keys[segment]
                        if value in self._reclaimable and not self._pins.get(value)]
            self._remove(keys)

    def reserve_capacity(self, size):
        with self._lock:
            self._ensure_capacity(size)

    def reserve_external(self, owner, size, *, accepted_read=False):
        if accepted_read or not size:
            # 读取已接收原件只需短期预算锁；即使磁盘正在迁移也不阻塞主循环。
            # 临时副本可短时超出归档额度，后续材料依共享真实占用判断。
            with self._budget_lock:
                if self.closed and not size:
                    return
                self._ensure_open()
                added = self._update_external(owner, size)
        else:
            with self._lock:
                self._ensure_open()
                added = size - self._external.get(owner, 0)
                if added > 0:
                    self._ensure_capacity(added)
                with self._budget_lock:
                    added = self._update_external(owner, size)
        if added < 0:
            self._capacity_released()

    def _update_external(self, owner, size):
        added = size - self._external.get(owner, 0)
        if size:
            self._external[owner] = size
        else:
            self._external.pop(owner, None)
        self._external_bytes += added
        return added

    def _publish_status(self):
        self._status_snapshot = {"memory_bytes": self._memory_bytes, "disk_bytes": sum(self._segment_lengths.values()) + self._audio_bytes - self._audio_memory_bytes,
                    "memory_items": len(self._hot), "disk_items": len(self._cold),
                    "memory_limit_bytes": self.memory_limit, "memory_window_seconds": self.memory_seconds,
                    "capacity_bytes": self.capacity_bytes, "material_bytes": self._bytes,
                    "audio_memory_limit_bytes": self.audio_memory_limit,
                    "audio_memory_bytes": self._audio_memory_bytes,
                    "audio_pending_bytes": self._audio_bytes, "audio_items": len(self._audio),
                    "external_reserved_bytes": self._external_bytes,
                    "reclaimable_items": len(self._reclaimable), "disk_segments": len(self._segments)}

    def status(self):
        """主语音只复制上次写事务发布的标量，不等待迁冷或音频临时盘锁。"""
        return {**self._status_snapshot, 'external_reserved_bytes': self._external_bytes}
