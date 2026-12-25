"""周期临时图片库。图片不进入持久 SessionLedger（会话台账）。"""
from __future__ import annotations

from collections import deque
import hashlib
import json
from itertools import islice
import math
import struct
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from threading import RLock
from .storage import ObservationStorage


class ObservationExpired(RuntimeError):
    """观察周期已经结束。"""


class ObservationReadLease:
    """读取租约：只冻结元数据和目录寿命，不把整批图片同时读入内存。"""
    def __init__(self, archive, rows):
        self.archive, self.rows, self.closed = archive, rows, False

    def read(self, asset_id):
        if self.closed:
            raise ObservationExpired("观察读取租约已释放")
        row = self.rows[asset_id]
        return deepcopy(row), self.archive._read_verified(row)


def timestamp(value: str | float) -> float:
    """完整时区时间或内部Unix（纪元秒）时间；不接受无时区字符串。"""
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError("查询时间必须携带时区")
        value = parsed.timestamp()
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value):
        raise ValueError("查询时间无效")
    return float(value)


def query_status(rows, selected, *, point=None, first=None, last=None, latest=False, material_id="", snapshot_at=None):
    """query_status（查询状态）：报告本通道成品的时间边界及匹配结果。"""
    earliest = min((row["from"] for row in rows), default=None)
    newest = max((row["to"] for row in rows), default=None)
    if selected:
        reason = "已从观察归档匹配材料"
    elif not rows:
        reason = "当前范围尚无该通道的归档成品"
    elif material_id:
        reason = "当前采集范围内没有该材料编号"
    elif first is not None and (last < earliest or first > newest):
        reason = "查询区间在已有材料时间范围之外，请核对时间或按最近秒数回看"
    else:
        reason = "本页没有匹配材料，不能据此判断画面未变或没有声音"
    return {
        "state": "matched" if selected else "empty",
        "说明": reason,
        "coverage": {"from": earliest, "to": newest,
                     "total": len(rows), "说明": "归档成品的最早和最晚时间及总数，中间可能存在采集缺口"},
        "requested": {"at": point, "from": first, "to": last,
                      "latest": latest, "material_id": material_id or None, "snapshot_at": snapshot_at},
    }


class ObservationArchive:
    """单周期档案；关闭立即禁止新读取，在途租约释放后删除原件。"""

    def __init__(self, root: Path, cycle_id: str, *, capacity_bytes: int = 1024 ** 3,
                 storage=None, memory_seconds=600, memory_bytes=50 * 1024 ** 2):
        if not cycle_id or capacity_bytes <= 0:
            raise ValueError("周期标识与容量必须有效")
        self.storage = storage or ObservationStorage(root, memory_seconds=memory_seconds,
            memory_bytes=memory_bytes, capacity_bytes=capacity_bytes)
        self.storage.attach()
        self.path = self.storage.path
        self.cycle_id = cycle_id
        self.capacity_bytes = capacity_bytes
        self._rows: dict[str, dict] = {}
        self._row_sequences = {}
        self._image_sequence = 0
        self._structures = {}  # 结构变化只在内存索引时间和存储键，正文与图片、字幕共用预算。
        self._transcripts: dict[tuple[str, int], dict] = {}  # 仅时间及存储键；字幕正文随成品分层迁移。
        self._bytes = 0
        self._leases = 0
        self._external_allocations = {}  # 每个独立外部租约的实际压缩原件字节。
        self._external_total = 0
        self._external_lock = RLock()
        self._references = {}
        self._evicted = deque()
        self._recent_evictions = deque(maxlen=8192)
        self._evicted_count = 0
        self._evicted_ranges = {}
        self._closed = False
        self._collected = False
        self._lock = RLock()
        self._publish_status()

    def add(self, metadata: dict, data: bytes) -> dict:
        with self._lock:
            self._ensure_open()
            self._prune_evicted()
            row = deepcopy(metadata)
            asset_id = row.get("asset_id")
            if (not isinstance(asset_id, str) or not asset_id or len(asset_id) > 128
                    or row.get("cycle_id") != self.cycle_id):
                raise ValueError("拼图身份不属于当前周期")
            start, end = timestamp(row["from"]), timestamp(row["to"])
            frames = row.get("frames")
            maximum_frames = 8 if row.get("watch_region", {}).get("algorithm") == "adaptive" else 4
            if not isinstance(frames, list) or not 1 <= len(frames) <= maximum_frames or start > end:
                raise ValueError("拼图时间范围或帧数无效")
            from .queries import validate_watch_asset
            validate_watch_asset(row)
            times = [timestamp(frame["captured_at"]) for frame in frames]
            if min(times) != start or max(times) != end:
                raise ValueError("拼图时间范围必须来自真实帧时间")
            if (not isinstance(data, bytes) or len(data) < 45
                    or not data.startswith(b"\x89PNG\r\n\x1a\n") or data[12:16] != b"IHDR"):
                raise ValueError("周期库只接收PNG（无损图片）成品")
            width, height = struct.unpack(">II", data[16:24])
            if (not 1 <= width <= 4096 or not 1 <= height <= 4096
                    or row.get("width") != width or row.get("height") != height):
                raise ValueError("拼图尺寸无效或与声明不符")
            digest = hashlib.sha256(data).hexdigest()
            if row.get("sha256") != digest or row.get("bytes") != len(data):
                raise ValueError("拼图长度或内容摘要不匹配")
            row.pop("data", None)
            if asset_id in self._rows:
                if self._rows[asset_id] != row:
                    raise ValueError("拼图标识发生内容冲突")
                return deepcopy(row)
            self.storage.put(self._image_key(row), data, end)
            self._prune_evicted()
            self._rows[asset_id] = row
            self._image_sequence += 1
            self._row_sequences[asset_id] = self._image_sequence
            self._bytes += len(data)
            self._publish_status()
            return deepcopy(row)

    def _external_bytes(self):
        return self._external_total

    def reserve_external(self, owner, asset_ids):
        """逐租约计入真实压缩原件长度，不预留历史解码像素或不存在的变体。"""
        with self._lock:
            self._ensure_open()
            self._prune_evicted()
            updated = sum(self._rows[identity]["bytes"] for identity in set(asset_ids))
            self.charge_external(owner, updated, accepted_read=False)
            return updated

    def charge_external(self, owner, size, *, accepted_read=True):
        """源端在读取实际材料时计入压缩副本大小；已冻结源图可在退役期间完成。"""
        # 副本的在途字节登记只取短期预算锁，避免事件循环等待旧材料磁盘迁移。
        with self._external_lock:
            previous = self._external_allocations.get(owner, 0)
            self.storage.reserve_external((self.cycle_id, owner), size, accepted_read=accepted_read)
            self._external_allocations[owner] = size
            self._external_total += size - previous

    def release_external(self, owner):
        """只有与此次独立租约匹配的删除确认才能归还外部预算。"""
        with self._external_lock:
            previous = self._external_allocations.pop(owner, 0)
            if previous:
                if not self.storage.closed:
                    self.storage.reserve_external((self.cycle_id, owner), 0)
                self._external_total -= previous

    def defer_consumed(self, rows):
        for row in rows:
            identity = row['asset_id']
            if 'snapshot_id' not in row:
                self.storage.defer(lambda key=self._image_key(row), asset=identity:
                    self.storage.make_reclaimable(key, lambda: self._evicted.append(asset)))

    def defer_references(self, owner, asset_ids):
        keys = {f'image:{self.cycle_id}:{identity}' for identity in asset_ids}
        def apply():
            if self._collected:
                return
            previous = self._references.get(owner, set())
            updated = {key for key in keys if self.storage.contains(key)}
            self.storage.pin_keys(updated - previous)
            self.storage.unpin_keys(previous - updated)
            if updated:
                self._references[owner] = updated
            else:
                self._references.pop(owner, None)
        self.storage.defer(apply)

    def take_evictions(self):
        """由服务线程消费回收通知，清理已交付图片的辅助索引。"""
        result = []
        while self._recent_evictions:
            result.append(self._recent_evictions.popleft())
        return result

    def mark_consumed(self, asset_ids):
        with self._lock:
            self._prune_evicted()
            for identity in set(asset_ids):
                row = self._rows.get(identity)
                if row is not None and "snapshot_id" not in row:
                    self.storage.make_reclaimable(self._image_key(row), lambda key=identity: self._evicted.append(key))

    def set_references(self, owner, asset_ids):
        """独立的关注点、补译和在途视图持有原图，直至原引用释放。"""
        with self._lock, self.storage._lock:
            self._ensure_open()
            self.storage._apply_pending()
            self._prune_evicted()
            previous = self._references.get(owner, set())
            updated = {self._image_key(self._rows[identity]) for identity in asset_ids}
            self.storage.pin_keys(updated - previous)
            self.storage.unpin_keys(previous - updated)
            if updated:
                self._references[owner] = updated
            else:
                self._references.pop(owner, None)

    def contains(self, asset_id):
        with self._lock:
            self._prune_evicted()
            row = self._rows.get(asset_id)
            return row is not None and self.storage.contains(self._image_key(row))

    def _prune_evicted(self):
        if not self._evicted:
            return
        while self._evicted:
            identity = self._evicted.popleft()
            row = self._rows.pop(identity, None)
            if row is None:
                continue
            self._row_sequences.pop(identity, None)
            self._bytes -= row['bytes']
            self._evicted_count += 1
            self._recent_evictions.append(identity)
            capture = row.get('capture_cycle_id', row['cycle_id'])
            region = row.get('watch_region', {}).get('name')
            key = (capture, region)
            first, last, count = self._evicted_ranges.get(key, (row['from'], row['to'], 0))
            self._evicted_ranges[key] = min(first, row['from']), max(last, row['to']), count + 1
        if hasattr(self, '_status_snapshot'):
            self._status_snapshot = {**self._status_snapshot, 'assets':len(self._rows), 'bytes':self._bytes,
                                     'reclaimed_assets':self._evicted_count}

    def _ensure_open(self):
        if self._closed:
            raise ObservationExpired("观察周期已失效")

    def add_batch(self, rows: list[tuple[dict, bytes]]) -> list[dict]:
        """整批提交；容量或校验失败不能留下半批可查询材料。"""
        with self._lock:
            self._ensure_open()
            self._prune_evicted()
            self.storage.reserve_capacity(sum(len(data) for metadata, data in rows if metadata.get('asset_id') not in self._rows))
            self._prune_evicted()
            before, previous_bytes = dict(self._rows), self._bytes
            before_sequences = dict(self._row_sequences)
            try:
                with self.storage.transaction():
                    return [self.add(metadata, data) for metadata, data in rows]
            except BaseException:
                self._rows, self._bytes = before, previous_bytes
                self._row_sequences = before_sequences
                self._publish_status()
                raise

    def _image_key(self, row):
        return f"image:{self.cycle_id}:{row['asset_id']}"

    def add_structure(self, row):
        """按采集段和序号保存不可变的只读结构，不持有执行引用。"""
        with self._lock:
            self._ensure_open()
            capture, sequence = row["cycle_id"], row["sequence"]
            key = f"structure:{self.cycle_id}:{capture}:{sequence}"
            record = {**row, "capture_cycle_id": capture, "cycle_id": self.cycle_id}
            data = json.dumps(record, ensure_ascii=False, sort_keys=True).encode("utf-8")
            self.storage.put(key, data, timestamp(row["to"]))
            self._structures[capture, sequence] = {"key": key, "from": row["from"], "to": row["to"]}
            self._publish_status()

    def material_page(self, material, *, capture=None, at="", start="", end="", offset=0, limit=8,
                      latest=False, material_id="", snapshot_at=None, snapshot_limit=None):
        """按材料自身的时间范围和通道序号分页，无需图片锚点。"""
        from .queries import _validate_query_parameters
        _validate_query_parameters("recall_observation", dict(at=at, start=start, end=end, offset=offset, limit=limit))
        if (material not in ("audio", "structure")
                or sum((bool(at), bool(start or end), bool(latest), bool(material_id))) != 1
                or (at or latest or material_id) and offset):
            raise ValueError("观察材料类型或时间范围无效")
        point = first = last = None
        if at:
            point = timestamp(at)
        elif start or end:
            first, last = timestamp(start), timestamp(end)
            if first > last:
                raise ValueError("查询时间范围倒置")
        with self._lock:
            self._ensure_open()
            index = self._structures if material == "structure" else self._transcripts
            rows = [(row["from"], segment, sequence, row) for (segment, sequence), row in islice(index.items(), snapshot_limit)
                    if (capture is None or capture == segment)
                    and (snapshot_at is None or row["to"] <= snapshot_at)]
            matches = rows
            if at:
                matches = sorted(matches, key=lambda item: (
                    max(item[0] - point, point - item[3]["to"], 0), item[:3]))[:1]
            elif latest:
                matches = sorted(matches, key=lambda item: (item[3]["to"], item[:3]), reverse=True)[:1]
            elif material_id:
                matches = [item for item in matches if material_id in
                           (str(item[2]), f"{material}:{item[1]}:{item[2]}")]
            else:
                matches = sorted(item for item in matches if item[0] <= last and item[3]["to"] >= first)
            items = []
            remaining = 192 * 1024
            for _, _, _, row in matches[offset:offset + limit]:
                raw = self.storage.get(row["key"])
                if items and len(raw) > remaining:
                    break
                remaining -= len(raw)
                item = json.loads(raw)
                # 不把程序音端点、文件路径、系统句柄或内部处理配置交给模型。
                public = {k: item[k] for k in ("device_id", "capture_cycle_id", "sequence", "revision",
                          "from", "to", "device_time_ms", "text", "controls", "incomplete") if k in item}
                if at:
                    matched_at = min(max(point, item["from"]), item["to"])
                    public.update(matched_at=matched_at, match_distance_seconds=abs(point - matched_at))
                elif latest and snapshot_at is not None:
                    public.update(matched_at=item["to"], match_distance_seconds=snapshot_at - item["to"])
                items.append(public)
            cursor = offset + len(items)
            return {"cycle_id": self.cycle_id, "material": material, "items": items,
                    "next_offset": cursor if cursor < len(matches) else None,
                    "query_status": query_status([row[3] for row in rows], items, point=point, first=first,
                                                 last=last, latest=latest, material_id=material_id, snapshot_at=snapshot_at)}

    def add_transcript(self, row, *, replacing_audio=None):
        """add_transcript（保存识别成品）：正文不留在独立的无限内存列表中。"""
        with self._lock:
            self._ensure_open()
            row = deepcopy(row)
            capture = row.get("capture_cycle_id", row.get("cycle_id", self.cycle_id))
            row["capture_cycle_id"], row["cycle_id"] = capture, self.cycle_id
            sequence = (capture, row["sequence"])
            key = f"text:{self.cycle_id}:{capture}:{row['sequence']}"
            data = json.dumps(row, ensure_ascii=False, sort_keys=True).encode("utf-8")
            self.storage.put(key, data, timestamp(row["to"]), replacing_audio=replacing_audio)
            self._transcripts[sequence] = {"key": key, "from": row["from"], "to": row["to"]}
            if replacing_audio is not None:
                self.storage.release_audio(replacing_audio)
            self._publish_status()

    def transcript_page_after(self, capture, sequence, limit):
        """按采集段恢复未入内存的字幕，仅展开有限条正文。"""
        with self._lock:
            self._ensure_open()
            keys = sorted(seq for segment, seq in self._transcripts if segment == capture and seq > sequence)
            return [json.loads(self.storage.get(self._transcripts[capture, seq]["key"])) for seq in keys[:limit]]

    def transcripts(self, first, last):
        with self._lock:
            self._ensure_open()
            return [json.loads(self.storage.get(row["key"]))
                    for row in sorted(self._transcripts.values(), key=lambda value: (value["from"], value["key"]))
                    if row["from"] <= last and row["to"] >= first]

    def transcript_keys(self, first, last, capture):
        with self._lock:
            self._ensure_open()
            return {key for key, row in self._transcripts.items() if key[0] == capture
                    and row["from"] <= last and row["to"] >= first}

    @contextmanager
    def lease(self, asset_ids: list[str]):
        """lease（冻结读取租约）：关闭后仅已取得的请求可读完。"""
        with self.pin(asset_ids) as held:
            yield [held.read(asset_id) for asset_id in asset_ids]

    @contextmanager
    def pin(self, asset_ids: list[str]):
        """pin（请求级冻结）：已经取得的跨进程读取可在周期结束后完成。"""
        with self._lock:
            self._ensure_open()
            self._prune_evicted()
            rows = {asset_id: deepcopy(self._rows[asset_id]) for asset_id in asset_ids}
            keys = {self._image_key(row) for row in rows.values()}
            self.storage.pin_keys(keys)
            self._leases += 1
            self._publish_status()
            held = ObservationReadLease(self, rows)
        try:
            yield held
        finally:
            with self._lock:
                held.closed = True
                self.storage.unpin_keys(keys)
                self._leases -= 1
                self._collect()
                self._publish_status()

    def maintain(self):
        """维护共享分段并同步本归档的回收索引，包括停止采集但保留回看权限的目标。"""
        with self._lock:
            self._ensure_open()
            self.storage.maintain()
            self._publish_status()

    def _read_verified(self, row: dict) -> bytes:
        data = self.storage.get(self._image_key(row))
        if len(data) != row["bytes"] or hashlib.sha256(data).hexdigest() != row["sha256"]:
            raise ValueError("周期图片损坏")
        return data

    def query(self, *, at=None, start=None, end=None, offset=0, limit=8, capture_cycle_id=None,
              latest=False, material_id="", snapshot_at=None, snapshot_limit=None, region_name=None) -> dict:
        with self._lock:
            self._ensure_open()
            if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 8:
                raise ValueError("分页参数无效")
            self._prune_evicted()
            # 新模式只有命名区域时，点查与最新图优先首个正式区域。
            def matches(row):
                if region_name is not None:
                    return row.get("watch_region", {}).get("name") == region_name and (
                        bool(material_id) or "snapshot_id" not in row)
                if material_id:
                    return True
                return "snapshot_id" not in row

            rows = sorted((row for row in self._rows.values() if matches(row) and (
                           snapshot_limit is None or self._row_sequences[row['asset_id']] <= snapshot_limit)
                           and (capture_cycle_id is None
                           or row.get("capture_cycle_id", row["cycle_id"]) == capture_cycle_id)
                           and (snapshot_at is None or row["to"] <= snapshot_at)),
                          key=lambda r: (r["from"], r["to"], r["asset_id"]))
            if region_name is None and not material_id and (latest or at is not None):
                primary = [row for row in rows if 'watch_region' not in row]
                if primary:
                    rows = primary
                else:
                    formal = [row for row in rows if 'algorithm' in row.get('watch_region', {})]
                    if formal:
                        name = formal[0]['watch_region']['name']
                        rows = [row for row in formal if row['watch_region']['name'] == name]
                    else:
                        rows = []
            point = first = last = None
            if at is not None:
                if start is not None or end is not None or offset or latest or material_id:
                    raise ValueError("时间点与区间查询不得混用")
                point = timestamp(at)
                nearest = lambda row: min((timestamp(f["captured_at"]) for f in row["frames"]),
                                          key=lambda moment: (abs(moment - point), moment))
                selected = sorted(rows, key=lambda row: (abs(nearest(row) - point), row["from"], row["asset_id"]))[:1]
                matching = [{**row, "matched_at": nearest(row),
                             "match_distance_seconds": abs(nearest(row) - point)} for row in selected]
            elif latest or material_id:
                if start is not None or end is not None or offset or latest and material_id:
                    raise ValueError("最新一条或材料标识查询不能与其他查询方式混用")
                if latest:
                    matching = sorted(rows, key=lambda row: (row["to"], row["from"], row["asset_id"]), reverse=True)[:1]
                    if snapshot_at is not None:
                        matching = [{**row, "matched_at": row["to"],
                                     "match_distance_seconds": snapshot_at - row["to"]} for row in matching]
                else:
                    matching = [row for row in rows if row["asset_id"] == material_id]
            else:
                first, last = timestamp(start), timestamp(end)
                if first > last:
                    raise ValueError("查询区间倒置")
                matching = [row for row in rows if row["from"] <= last and row["to"] >= first]
            selected = matching[offset:offset + limit]
            status = query_status(rows, selected, point=point, first=first, last=last,
                                  latest=latest, material_id=material_id, snapshot_at=snapshot_at)
            removed = [{"capture_cycle_id": capture, "region_name": region, "from": lower,
                        "to": upper, "count": count} for (capture, region), (lower, upper, count) in self._evicted_ranges.items()
                       if (capture_cycle_id is None or capture_cycle_id == capture)
                       and (region_name is None or region_name == region)]
            if removed:
                status['coverage']['reclaimed'] = removed
                status['coverage']['说明'] += '；已回收时段及张数为历史普通图的范围，范围内仍可能保留关键证据'
                if material_id and not selected or (point is not None and any(row['from'] <= point <= row['to'] for row in removed)) or (
                        first is not None and any(row['from'] <= last and row['to'] >= first for row in removed)):
                    status['说明'] += '；历史普通图片曾经滚动回收，缺失原图不可恢复'
                    if not selected:
                        status['state'] = 'reclaimed_or_unavailable'
            return {"assets": deepcopy(selected), "next_offset": offset + limit if offset + limit < len(matching) else None,
                    "query_status": status}

    def invalidate(self):
        """立即禁止新读取；实际回收由后台 close 或最后一个读取租约完成。"""
        self._closed = True
        self._status_snapshot = {**self._status_snapshot, "closed": True}

    def close(self):
        self.invalidate()
        with self._lock:
            self._collect()
            self._publish_status()

    def _collect(self):
        if self._closed and not self._leases and not self._collected:
            self.storage.apply_pending()
            self._collected = True
            self._prune_evicted()
            for keys in self._references.values():
                self.storage.unpin_keys(keys)
            self._references.clear()
            self.storage.remove_keys([*(self._image_key(row) for row in self._rows.values()),
                *(row['key'] for row in self._transcripts.values()), *(row['key'] for row in self._structures.values())])
            self._rows.clear()
            self._row_sequences.clear()
            self._transcripts.clear()
            self._structures.clear()
            self._bytes = 0
            self.storage.detach()

    def query_limits(self):
        """三类不可变归档按插入顺序追加。只读取已发布计数，不等待归档锁。"""
        status = self._status_snapshot
        return {"images": status["image_sequence"], "audio": status["transcripts"], "structure": status["structures"]}

    def _publish_status(self):
        self._prune_evicted()
        self._status_snapshot = {"cycle_id": self.cycle_id, "closed": self._closed, "assets": len(self._rows),
                    "bytes": self._bytes, "external_reserved_bytes": self._external_bytes(), "leases": self._leases,
                    "transcripts": len(self._transcripts), "structures": len(self._structures), "reclaimed_assets": self._evicted_count,
                    "image_sequence": self._image_sequence}

    def status(self):
        return {**self._status_snapshot, **self.storage.status()}
