"""实时译文按来源时间排序，迟到的译文只补日记。"""
from __future__ import annotations

from hashlib import sha256

from .archive import timestamp
from .attention import full_time


class TranslationTrack:
    """每个观察任务只保留字幕显示水位，不持有图片。"""

    def __init__(self):
        self.latest = None

    def clear(self):
        self.latest = None

    @staticmethod
    def resolve(line, sources, by_id):
        """短号只在实际领取范围有效。旧时间写法仅在对应唯一来源时可单独使用。"""
        at = timestamp(line["at"]) if "at" in line and isinstance(line["at"], str) else None
        if "at" in line and at is None:
            raise ValueError("时间格式无效")
        if "source_id" in line:
            source = by_id.get(line["source_id"])
            if source is None:
                raise ValueError("来源编号未知或已过期")
        else:
            matches = {s["asset_id"]: s for s in sources
                       if at is not None and s["from"] - .001 <= at <= s["to"] + .001}
            if len(matches) != 1:
                raise ValueError("来源缺失或时间对应多个来源")
            source = next(iter(matches.values()))
        frames = source.get("frames", ())
        if "cell" in line:
            cell = line["cell"]
            if type(cell) is not int or not 1 <= cell <= len(frames):
                raise ValueError("格号超出图片范围")
            frame_at = timestamp(frames[cell - 1]["captured_at"])
            if at is not None and abs(at - frame_at) > .001:
                raise ValueError("指定时间与格号冲突")
            at = frame_at
        elif at is None:
            if len(frames) > 1:
                raise ValueError("多格图片需指定格号或区间内时间")
            at = timestamp(frames[0]["captured_at"]) if frames else source["from"]
        if not source["from"] - .001 <= at <= source["to"] + .001:
            raise ValueError("时间超出来源范围")
        return source, at

    def record(self, worker, request_id, sources, lines, receipt):
        """来源绑定到已领取的材料，按时间和正文去重，重复台词可在不同时间出现。"""
        if not lines:
            return []
        ledger = worker.service.owner.history
        by_id = {row["asset_id"]: row for row in sources}
        by_id.update({s["short_id"]: s for s in sources if s.get("short_id")})
        accepted = []
        for number, line in enumerate(lines, 1):
            try:
                text = line["text"].strip()
                if not text or len(text) > 2000:
                    raise ValueError("译文正文无效")
                source, at = self.resolve(line, sources, by_id)
                captured = full_time(at)
            except (AttributeError, TypeError, KeyError, ValueError, OverflowError, OSError) as error:
                receipt["translation_unmatched"] = receipt.get("translation_unmatched", 0) + 1
                receipt.setdefault("translation_errors", []).append({
                    "index": number, "reason": str(error) if isinstance(error, ValueError) else "来源或译文格式无效"})
                continue
            identity = sha256(f"{worker.task_instance_id}\0{captured}\0{text}".encode()).hexdigest()
            accepted.append((at, identity, {
                "instance": worker.task_instance_id, "worker_id": worker.session_id,
                "task_id": worker.service.task_id, "revision": worker.revision,
                "focus": worker.assignment["focus"], "finding_id": identity,
                "parent_request_id": request_id, "translation_at": captured, "text": text,
                "ranges": [{"asset_id": source["asset_id"], "from": captured, "to": captured}],
            }))
        recorded = []
        for at, identity, item in sorted(accepted, key=lambda entry: entry[0]):
            before = ledger.diary_latest
            if ledger.publish_diary(item) > before:
                recorded.append((at, identity, item["text"]))
        receipt["translation_count"] = len(recorded)
        return recorded
