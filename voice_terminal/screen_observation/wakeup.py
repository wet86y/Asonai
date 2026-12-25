"""统一观察唤醒和增量领取。心跳只登记材料，正式提交仅消费模型实际领取的版本。"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import dataclass
import logging
import time
from uuid import uuid4

log = logging.getLogger(__name__)


@dataclass
class MaterialUpdate:
    """每次增量各自持有材料、原始采集段及图片批次，不能覆盖在途快照。"""
    key: str
    cycle: object
    batches: list
    view: dict
    transcripts: list
    structure: dict | None
    rows: dict
    observation_state: dict
    query_limits: dict
    structure_events: list | None = None

    @property
    def sources(self):
        return [*self.view["assets"], *self.view["recalled"],
                *(row for key, row in self.rows.items() if key.startswith(("audio:", "structure:")))]

    def packet(self):
        assets = [{k: row[k] for k in ("asset_id", "sha256", "bytes", "from", "to", "width", "height", "watch_region") if k in row}
                  for row in self.rows.values() if "sha256" in row and "bytes" in row
                  and not row["asset_id"].startswith(("audio:", "structure:"))]
        for asset in assets:
            # 整张图只发一份区域几何，每格保留定位、采集顺序和实际策略。
            frames = self.rows[asset["asset_id"]].get("frames", ())
            if frames:
                asset["frames"] = [{**{k: f[k] for k in ("captured_at", "capture_sequence", "cell") if k in f},
                                    "method": f.get("watch_region", {}).get("method", f.get("via"))}
                                   for f in frames]
        result = {"observation_state": self.observation_state}
        if assets:
            result["reference"] = {"cycle_id": self.view["cycle_id"], "assets": assets}
        if self.transcripts:
            result["transcripts"] = self.transcripts
        if self.structure:
            result["structure"] = self.structure
        if self.structure_events:
            result["structure_events"] = self.structure_events
        return result

    def consume(self, service):
        if service.cycle is not self.cycle:
            return  # 已更换采集段，不得用旧序号消费新目标。
        for line in self.transcripts:
            seq = line["sequence"]
            if service.pending_transcripts.get(seq) == line:
                service.pending_transcripts.pop(seq)
                service.transcript_through = max(service.transcript_through, seq)
        if self.structure or self.structure_events:
            channel = self.cycle.structure
            channel.consume_rows([*(self.structure_events or []), *([self.structure] if self.structure else [])])
        if self.batches or self.view["recalled"]:
            service.consume_view(self.batches, self.view)


class ObservationWake:
    """每个任务独立的节拍及领取记录。忙碌期间只排一次增量发送，不重入模型。"""

    def __init__(self, worker):
        self.worker = worker
        self.versions: dict[str, MaterialUpdate] = {}
        self.sender = None
        self.failed = False

    def release(self):
        if self.sender and not self.sender.done():
            self.sender.cancel()
        self.sender = None
        self.versions.clear()
        self.failed = False

    def freeze(self, key):
        worker = self.worker
        service = worker.service
        cycle = service.cycle
        prior = list(self.versions.values())
        if prior and prior[0].cycle is not cycle:
            return None
        used = {line["sequence"] for v in prior for line in v.transcripts}
        transcripts = [deepcopy(service.pending_transcripts[k])
                       for k in sorted(service.pending_transcripts.keys() - used)[:8]]
        channel = getattr(cycle, "structure", None)
        seen = {row["sequence"] for v in prior for row in [
            *(v.structure_events or []), *([v.structure] if v.structure else [])]}
        pending = [row for row in channel.pending_rows() if row["sequence"] not in seen] if channel else []
        structure = pending[0] if pending else None
        structure_events = pending[:16] if channel and channel.extended else []
        if structure_events:
            structure = None
        if worker.model_block:
            batches, view = [], {"assets": [], "points": [], "recalled": [], "cycle_id": cycle.archive.cycle_id}
        else:
            batches, view = service.freeze(key, service.ready_materials.snapshot(), worker=True)
            if not prior and worker.translations.pending:
                known = {a["asset_id"] for a in view["assets"] + view["recalled"]}
                size = sum(a["bytes"] for a in view["assets"] + view["recalled"])
                for identity, row in worker.translations.pending.items():
                    if identity not in known and row.get("capture_cycle_id", row["cycle_id"]) == cycle.cycle_id:
                        if len(known) >= 600 or size + row["bytes"] > 200 * 1024 ** 2:
                            break
                        known.add(identity)
                        size += row["bytes"]
                        view["recalled"].append({**row, "delivery_source": "待补译"})
        if prior:
            taken = {identity for v in prior for identity in v.batches}
            batches = [identity for identity in batches if identity not in taken]
            known = {a["asset_id"] for v in prior for a in v.view["assets"]}
            view["assets"] = [a for a in view["assets"] if a["asset_id"] not in known]
            view["points"] = []
            # 旧版本的补交不随新图再次发布，迟到版本由下次常规调度领取。
            view.update(recalled=[], recall_keys=[], recall_revisions={})
        sources = view["assets"] + view["recalled"]
        if not (sources or transcripts or structure or structure_events):
            return None
        rows = {}
        if sources:
            for row in [*(p["asset"] for p in view["points"] if p.get("asset")), *sources]:
                rows[row["asset_id"]] = {**row, "audio_transcripts": []}
        for kind, items in (("audio", transcripts), ("structure", structure_events or ([structure] if structure else []))):
            for item in items:
                identity = f"{kind}:{item['cycle_id']}:{item['sequence']}"
                rows[identity] = {**item, "asset_id": identity}
        # 记录冻结时刻而不是模型调用时刻，增量另有独立快照。
        audio = getattr(cycle, "audio", None)
        native_audio = cycle.state.get("audio")
        native_audio = native_audio if isinstance(native_audio, dict) else {}
        snapshot_at = max(time.time(), max((row["to"] for row in rows.values()), default=0))
        state = {"本步时间": snapshot_at, "时间单位": "Unix（纪元秒）", "采集状态": cycle.state.get("state"),
                 "画面": {"已就绪序号": cycle.ready_through, "已消费序号": cycle.consumed_through,
                          "本批数量": len(sources), "本批最晚时间": max((row["to"] for row in sources), default=None)}
                         if service.capture_images else "关闭",
                 "程序音字幕": {"采集状态": native_audio.get("state", "未知") if audio else "不可用",
                                "已接收序号": audio.received_through if audio else None,
                                "已识别序号": audio.processed_through if audio else None,
                                "已消费字幕序号": service.transcript_through, "本批条数": len(transcripts),
                                "本批最晚时间": max((row["to"] for row in transcripts), default=None)}
                                if service.capture_audio else "关闭",
                 **service.watch_regions_status(),
                 "结构": {"已就绪序号": channel.sequence if channel else None,
                          "已消费序号": channel.consumed if channel else None,
                          "本批序号": (structure_events[-1]["sequence"] if structure_events else
                                       structure["sequence"] if structure else None),
                          "结构可用性": channel.availability if channel else "pending"}
                         if service.capture_structure else "关闭"}
        if not service.audio_available:
            state.pop("程序音字幕", None)
        if audio and service.capture_audio and service.audio_available:
            now = state["本步时间"]
            state["程序音字幕"]["已识别至时间"] = audio.snapshot_state(now, now)["audio_status"]["recognized_through"]
        if service.capture_images:
            sample = cycle.state.get("last_sample_device_time_us")
            if isinstance(sample, int):
                def since(stamp):
                    return round((sample - stamp) / 1000) if isinstance(stamp, int) and stamp <= sample else None

                stats = cycle.state.get("watch_region_status") or {}
                state["画面"]["采样与留帧"] = {
                    "设备最近采样微秒": sample,
                    "原始宽高": [cycle.state.get("source_width"), cycle.state.get("source_height")],
                    "主图距采样毫秒": since(cycle.state.get("last_retained_device_time_us")),
                    "局部": {name: {"累计留帧": item.get("changes"),
                                    "距采样毫秒": since(item.get("last_retained_device_time_us"))}
                             for name, item in stats.items() if isinstance(item, dict)
                             and name in {r["name"] for r in state.get("watch_regions", [])}}
                    if isinstance(stats, dict) else {},
                }
            gaps = cycle.state.get("gap_ranges")
            if gaps:
                state["画面"]["最近采集缺口"] = {k: gaps[-1][k] for k in ("from", "to", "reason", "gap_id",
                    "device_from_us", "device_to_us") if k in gaps[-1]}
            if not sources:
                state["画面"]["说明"] = "本步未附新图，不能据此断定画面未变"
        update = MaterialUpdate(key, cycle, batches, view, transcripts, structure, rows, state,
                                cycle.archive.query_limits(), structure_events)
        self.versions[key] = update
        return update

    def selected(self, request_id, acknowledged):
        """只承认同一请求连续领取的版本，未读部分仍在采集端待处理。"""
        if next(iter(self.versions), None) != request_id:
            raise RuntimeError("观察提交所属材料已失效")
        versions = list(self.versions.values())
        if not isinstance(acknowledged, list) or acknowledged != [v.key for v in versions[1:1+len(acknowledged)]]:
            raise ValueError("观察材料回执与冻结版本不匹配")
        return versions[:1 + len(acknowledged)]

    async def _offer(self, request, revision):
        worker = self.worker
        if not worker._current(revision) or not worker.frozen or worker.frozen[0] != request:
            return
        try:
            update = self.freeze(uuid4().hex)
            if update is None:
                return
            response = await worker._bridge("update", worker.session_id, request_id=update.key,
                worker_request_id=request, assignment_revision=revision, task_id=worker.service.task_id,
                audio_available=worker.service.audio_available,
                **update.packet())
            if response.get("result") not in ("accepted", "duplicate"):
                self.failed = True
        except Exception:
            # 未交付或状态未知的部分不能越过水位，下一次正式请求重新冻结。
            self.failed = True
            log.exception("observation.update_failed")

    def tick(self, episode, *, heartbeat=True):
        w = self.worker
        if episode is not w.episode or not w._current(w.revision) or w.outcome == "blocked":
            return
        cycle = w.service.cycle
        if heartbeat:
            w.elapsed_ticks = min(10, w.elapsed_ticks + 1)
        busy = w.task is not None and not w.task.done()
        error = w.service.error if cycle is None else cycle.state.get("error")
        if error:
            if not busy:
                w.task = asyncio.create_task(w._stop_blocked(str(error)))
            return
        if cycle is None or cycle.closed or cycle.state.get("state") == "paused":
            return
        if not w.urgent and w.elapsed_ticks < w.interval:
            return
        structure = getattr(cycle, "structure", None)
        if w.model_block:
            if w.model_block["policy"] != w._policy():
                w.model_changed()
            elif not w.model_block["images"] or not (w.service.pending_transcripts or structure and structure.pending_rows()):
                return
        if (cycle.ready_through <= cycle.consumed_through and not w.service.pending_transcripts and not w.translations.retry
                and not (structure and structure.pending_rows()) and not any(k.startswith("subtitle:") for k in w.service._recalls)):
            return
        if busy:
            if (w.frozen and self.versions and not self.failed and len(self.versions) < 8
                    and (not self.sender or self.sender.done())):
                self.sender = asyncio.create_task(self._offer(w.frozen[0], w.revision), name="observation-update")
            return
        w.elapsed_ticks = 0
        w.urgent = False
        w.task = asyncio.create_task(w._evaluate(w.revision), name="screen-observation-inference")
