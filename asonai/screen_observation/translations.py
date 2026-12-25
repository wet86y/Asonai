"""实时译文按来源时间排序，迟到的译文只补日记。"""
from __future__ import annotations

from hashlib import sha256

from .archive import timestamp
from .attention import full_time


class TranslationTrack:
    """每个观察任务只保留显示水位和未完成的图片引用。"""

    def __init__(self):
        self.latest = None
        self.pending = {}
        self.archive = None
        self.retry = False

    def clear(self):
        if self.archive is not None and self.pending:
            self.archive.defer_references("translation", set())
        self.__init__()

    def retain(self, cycle, sources, requested):
        if not self.pending and not requested:
            return
        available = {row["asset_id"]: row for row in sources if "sha256" in row
                     and row.get("capture_cycle_id", row.get("cycle_id")) == cycle.cycle_id}
        pending = {key: row for key, row in self.pending.items() if key not in available}
        for key in requested:
            if key in available:
                pending[key] = available[key]
        # 只为新缺口主动补交一次。仍未完成的图跟随后续真实材料，避免空转。
        self.retry = bool(pending.keys() - self.pending.keys())
        self.archive = cycle.archive
        self.archive.defer_references("translation", set(pending))
        self.pending = pending

    def record(self, worker, request_id, sources, lines, receipt):
        """来源绑定到已领取的材料，按时间和正文去重，重复台词可在不同时间出现。"""
        if not lines:
            return []
        ledger = worker.service.owner.history
        by_id = {row["asset_id"]: row for row in sources}
        accepted = []
        for line in lines:
            source = None
            try:
                if not isinstance(line["at"], str):
                    raise ValueError
                at = timestamp(line["at"])
                text = line["text"].strip()
                if not text or len(text) > 2000:
                    raise ValueError
                source = by_id.get(line.get("source_id")) if "source_id" in line else min(
                    sources, key=lambda s: max(s["from"] - at, at - s["to"], 0), default=None)
                if source is None or not source["from"] - .001 <= at <= source["to"] + .001:
                    raise ValueError
                captured = full_time(at)
            except (AttributeError, TypeError, KeyError, ValueError, OverflowError, OSError):
                receipt["translation_unmatched"] = receipt.get("translation_unmatched", 0) + 1
                if source and "sha256" in source:
                    receipt.setdefault("_retry_images", []).append(source["asset_id"])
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
