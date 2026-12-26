"""代理宿主的时间召回与交互原文查询。"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from .archive import timestamp
from ..session.event_time import event_time


# 后台查询边界。正式工具目录由宿主定义，主语音仅按资料短号读取。
_TEXT_FIELDS = {
    "record_observation_point": ("operation", "point_key", "at", "focus"),
    "recall_observation": ("at", "start", "end"),
    "read_interaction_originals": ("item_id", "start", "end", "speech_id"),
}
_NUMERIC_FIELDS = {
    "recall_observation": {"offset": (0, 1_000_000), "limit": (1, 8)},
    "read_interaction_originals": {"start_seq": (1, 2_147_483_647),
                                   "start_offset": (0, 2_147_483_647), "limit": (1, 32)},
}


def _validate_query_parameters(name, parameters):
    for key in _TEXT_FIELDS[name]:
        if not isinstance(parameters.get(key), str):
            raise ValueError(f"{key}（查询文本参数）类型无效")
    if name == "record_observation_point" and parameters["operation"] not in ("set", "remove", "clear"):
        raise ValueError("operation（观察点操作）无效")
    for key, (low, high) in _NUMERIC_FIELDS.get(name, {}).items():
        value = parameters.get(key)
        if type(value) is not int or not low <= value <= high:
            raise ValueError(f"{key}（分页参数）须为 {low} 至 {high} 的整数")


def observer_time_parameters(parameters):
    """受托观察工具可原样复制材料中的纪元秒文本。统一在桥接边界转成带时区的日期。"""
    result = dict(parameters)
    for field in ("at", "start", "end"):
        value = result.get(field)
        if isinstance(value, str) and re.fullmatch(r"[0-9]{10}(?:[.][0-9]{1,9})?", value):
            result[field] = datetime.fromtimestamp(float(value), timezone.utc).isoformat()
    latest, seconds, material_id = (result.get("latest", False), result.get("seconds"),
                                    result.get("material_id", ""))
    if (type(latest) is not bool or seconds is not None and (type(seconds) is not int or seconds < 1)
            or not isinstance(material_id, str) or len(material_id) > 128):
        raise ValueError("latest（最新一条）、seconds（最近秒数）或 material_id（材料标识）类型或范围无效")
    temporal = bool(result.get("at") or result.get("start") or result.get("end"))
    if sum((temporal, latest, seconds is not None, bool(material_id))) != 1:
        raise ValueError("须提供完整时间点 at（查询时间点）、完整起止时间、最新一条、最近秒数或材料标识中的一项")
    if temporal and not result.get("at") and not (result.get("start") and result.get("end")):
        raise ValueError("须提供完整时间点 at（查询时间点），或同时填写 start（区间起点）和 end（区间终点）")
    if (latest or material_id) and result.get("offset", 0):
        raise ValueError("最新一条或材料标识查询不得使用分页偏移")
    return result


def observation_query(cycle, *, at="", start="", end="", offset=0, limit=8, region_name=None,
                      latest=False, material_id="", _snapshot_at=None, _snapshot_limit=None, _capture_cycle_id=None):
    _validate_query_parameters("recall_observation", {
        "at": at, "start": start, "end": end, "offset": offset, "limit": limit})
    scope = {"capture_cycle_id": _capture_cycle_id} if _capture_cycle_id else {}
    if region_name is not None:
        if not isinstance(region_name, str) or not 0 < len(region_name.strip()) <= 32:
            raise ValueError("region_name（局部区域名称）须为1至32个字符")
        scope["region_name"] = region_name.strip()
    if _snapshot_limit is not None:
        scope["snapshot_limit"] = _snapshot_limit
    if latest or material_id:
        if at or start or end or offset or latest and material_id:
            raise ValueError("最新一条或材料标识查询不能与其他查询方式混用")
        return cycle.query(latest=latest, material_id=material_id, snapshot_at=_snapshot_at, limit=limit, **scope)
    if at:
        if start or end or offset:
            raise ValueError("时间点查询不能混用时间区间或分页偏移")
        timestamp(at)
        return cycle.query(at=at, offset=offset, limit=limit, **scope)
    if not start or not end:
        raise ValueError("须提供完整时间点，或完整起止时间")
    timestamp(start), timestamp(end)
    return cycle.query(start=start, end=end, offset=offset, limit=limit, snapshot_at=_snapshot_at, **scope)


def interaction_query(manager, *, item_id="", start="", end="", start_seq=1, start_offset=0, limit=32,
                      speech_id="", speech_records=None):
    """原文由程序索引，不经过模型复述；完整时间区间两端均包含。"""
    _validate_query_parameters("read_interaction_originals", {
        "item_id": item_id, "start": start, "end": end, "speech_id": speech_id,
        "start_seq": start_seq, "start_offset": start_offset, "limit": limit})
    if speech_id:
        if item_id or start or end or start_seq != 1 or start_offset or len(speech_id) > 128:
            raise ValueError("speech_id（播报编号）查询不能与条目标识、时间区间或分页偏移混用")
        if speech_records is None:
            raise ValueError("当前会话无播报原文查询来源")
        records = speech_records(speech_id)
        if not records:
            raise ValueError("speech_id（播报编号）无已归档的送达记录")
        return {"speech_id": speech_id, "speech_delivery": [
            {"text": row["text"], "delivery": row["delivery"],
             "at": event_time(row["occurred_at"]) if row.get("occurred_at") else None,
             "turn_id": row.get("turn_id")} for row in records]}
    if bool(start) != bool(end):
        raise ValueError("原文时间区间必须同时给出起点和终点")
    first, last = (timestamp(start), timestamp(end)) if start else (None, None)
    if first is not None and first > last:
        raise ValueError("原文查询时间区间倒置")
    if item_id:
        if start or end or not isinstance(item_id, str) or not re.fullmatch(r"[1-9]\d*:\d+:\d+", item_id):
            raise ValueError("原文条目标识或组合查询无效")
        sequence, begin, finish = map(int, item_id.split(":"))
        row = next((row for row in manager.items if row.sequence == sequence
                    and not row.observation and row.role in {"user", "assistant"}), None)
        if row is None or not 0 <= begin < finish <= len(row.text) or finish - begin > 1024:
            raise ValueError("原文条目不存在或偏移无效")
        return {"items": [{"sequence": sequence, "item_id": item_id, "role": row.role,
            "at": event_time(row.at) if row.at else None, "text": row.text[begin:finish], "start_offset": begin, "end_offset": finish}],
            "next_cursor": None}
    # 暂时只筛选索引视图，保留原始条目、序号及正文偏移。
    if first is None:
        rows = manager.original_items(start_seq=start_seq, start_offset=start_offset, limit=limit)
    else:
        from ..session.context_generation import ContextGeneration
        view = ContextGeneration()
        view.items = [row for row in manager.items if row.at is not None
                      and first <= datetime.fromisoformat(row.at.replace("Z", "+00:00")).timestamp() <= last]
        rows = view.original_items(start_seq=start_seq, start_offset=start_offset, limit=limit)
    cursor = ({"start_seq": rows[-1]["sequence"], "start_offset": rows[-1]["end_offset"]}
              if len(rows) == limit else None)
    return {"items": rows, "next_cursor": cursor}


REGION_FIELDS = {
    "x": "选区左边界", "y": "选区上边界", "width": "选区宽度", "height": "选区高度",
    "reference_width": "参考原图宽度", "reference_height": "参考原图高度",
}
REGION_DETECTION_FIELDS = {"detection": "检测模式", "focus_color": "专注色", "color_tolerance": "每分量颜色容差"}

# 设备与已归档材料沿用原协议；模型只按要检测的变化类型选择。
DETECTION_NAMES = {"scene": "scene_changes", "adaptive": "element_changes"}


def validate_region(region):
    if (not isinstance(region, dict) or not REGION_FIELDS.keys() <= region.keys()
            or region.keys() - REGION_FIELDS.keys() - REGION_DETECTION_FIELDS.keys()
            or any(type(region[k]) is not int or not (0 if k in ("x", "y") else 1) <= region[k] <= 65535
                   for k in REGION_FIELDS)
            or region["x"] + region["width"] > region["reference_width"]
            or region["y"] + region["height"] > region["reference_height"]):
        raise ValueError("观察选区必须位于参考截图的有效内容区内")
    has_color = "focus_color" in region
    detection = region.get("detection", "local" if has_color else "scene")
    if detection not in ("scene", "local"):
        raise ValueError("detection（检测模式）须为 scene（场景检测）或 local（局部检测）")
    if has_color:
        color = region["focus_color"]
        if not isinstance(color, str) or not re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
            raise ValueError("focus_color（专注色）须为 #RRGGBB 格式的六位十六进制颜色")
        if detection != "local":
            raise ValueError("focus_color（专注色）仅适用于 local（局部检测）")
    if "color_tolerance" in region:
        tolerance = region["color_tolerance"]
        if not has_color or type(tolerance) is not int or not 0 <= tolerance <= 127:
            raise ValueError("color_tolerance（颜色容差）仅适用于专注色，须为 0 至 127 的整数")
    # 旧单框颜色配置仅用于识别原本的局部模式，不再下发到设备。
    result = dict(region)
    if has_color:
        result.pop("focus_color")
        result.pop("color_tolerance", None)
        result["detection"] = "local"
    return result


def independent(regions):
    """显式算法列表覆盖全部图片来源，旧列表仅在主画面内附加跟踪。"""
    return bool(regions and isinstance(regions[0], dict) and "algorithm" in regions[0])


def validate_watch_regions(regions):
    """新列表统一用原始来源坐标。旧协议不允许混入显式算法。"""
    import unicodedata
    if not isinstance(regions, list) or len(regions) > 4:
        raise ValueError("regions（观察区域列表）最多包含4个区域")
    checked = []
    names = set()
    for region in regions:
        if not isinstance(region, dict) or "name" not in region:
            raise ValueError("每个观察区域需要名称")
        options = {k: v for k, v in region.items() if k not in ("name", "algorithm")}
        if independent(regions):
            if (not isinstance(region.get("algorithm"), str) or region["algorithm"] not in DETECTION_NAMES
                    or "detection" in region):
                raise ValueError("每区的 detection（变化检测方式）须为 scene_changes（场景变化检测）或 element_changes（视觉元素变化检测）")
            if region["algorithm"] == "scene" and "focus_color" in options:
                raise ValueError("专注色只适用于 element_changes（视觉元素变化检测）")
            # 全幅省略坐标，仍沿用相同的颜色及未知字段校验。
            if not REGION_FIELDS.keys() & options.keys():
                validate_region(dict(x=0, y=0, width=1, height=1, reference_width=1, reference_height=1, **options))
            else:
                validate_region(options)
        elif set(region) != set(REGION_FIELDS) | {"name"}:
            raise ValueError("局部跟踪项仅接受 name（区域名称）和六个坐标字段")
        else:
            validate_region(options)
        name = region["name"]
        if (not isinstance(name, str) or any(unicodedata.category(char) == "Cc" for char in name)
                or not 0 < len(name.strip()) <= 32 or name.strip() in names):
            raise ValueError("局部跟踪区域名称须为唯一的1至32字字符串，不含控制字符")
        name = name.strip()
        names.add(name)
        checked.append({**{k: v for k, v in region.items() if k not in ("focus_color", "color_tolerance")}, "name": name})
    return checked


def _within(area, parent):
    if "x" not in parent:
        return True
    if "x" not in area:
        return False
    for axis, length in (("x", "width"), ("y", "height")):
        ref = "reference_" + length
        if (area[axis] * parent[ref] < parent[axis] * area[ref]
                or (area[axis] + area[length]) * parent[ref] > (parent[axis] + parent[length]) * area[ref]):
            return False
    return True


def adjusted_regions(regions, active, delegated):
    """从当前单格内容反算回原图。每次只映射一次，绝不对上次交付图片重新采样。"""
    if not isinstance(regions, list):
        raise ValueError("观察区域须为列表")
    mapped = []
    for item in regions:
        if not isinstance(item, dict) or "relative_to" not in item:
            mapped.append(item)
            continue
        item = dict(item)
        name = item.pop("relative_to")
        parent = next((r for r in active if r["name"] == name), None)
        if not parent or "algorithm" not in item or "x" not in item:
            raise ValueError("请提供当前有效区域名称及单格内完整矩形")
        validate_watch_regions([item])
        if "x" in parent:
            for axis, length in (("x", "width"), ("y", "height")):
                ref = "reference_" + length
                start = item[axis] * parent[length] // item[ref]
                end = ((item[axis] + item[length]) * parent[length] + item[ref] - 1) // item[ref]
                item[axis], item[length], item[ref] = parent[axis] + start, end - start, parent[ref]
        mapped.append(item)
    checked = validate_watch_regions(mapped)
    if independent(delegated) and (not independent(checked) or any(
            not any(_within(area, allowed) for allowed in delegated) for area in checked)):
        raise ValueError("请在原委派范围内调整，至少保留一个指定变化检测方式的区域")
    return checked


def validate_watch_asset(metadata):
    """watch_region（区域来源）：核对区域、判定策略、拼图单格及原始证据。"""
    if "snapshot_id" in metadata and (not isinstance(metadata["snapshot_id"], str)
            or not re.fullmatch("[0-9a-f]{32}", metadata["snapshot_id"]) or len(metadata["frames"]) != 1):
        raise ValueError("主动查证的编号或帧数无效")
    if "watch_region" not in metadata:
        return
    region = metadata["watch_region"]
    if not isinstance(region, dict):
        raise ValueError("观察区域来源无效")
    algorithm = region.get("algorithm")
    methods = ("local", "panel", "stroke", "ink")
    if algorithm == "scene":
        methods = ("start", "cut", "mark", "floor")
    elif algorithm == "adaptive":
        methods += ("focus_color",)
    if "snapshot_id" in metadata:
        methods = ("snapshot",)
    if region.get("method") not in methods or not algorithm and len(metadata["frames"]) != 1:
        raise ValueError("局部跟踪图片的来源、判定策略或代表帧无效")
    extra = {"method"}
    if algorithm:
        extra.update(("source_bounds", "source_width", "source_height", "actual_width", "actual_height",
                      "original_width", "original_height", "region_revision", "size_adjustment"))
    normalized = validate_watch_regions([{key: value for key, value in region.items() if key not in extra}])[0]
    if normalized["name"] != region["name"]:
        raise ValueError("局部跟踪图片区域名称无效")
    occupied = []
    for frame in metadata["frames"]:
        if not isinstance(frame, dict):
            raise ValueError("观察图片代表帧无效")
        detail = frame.get("watch_region", region)
        if (not isinstance(detail, dict) or detail.get("method") not in methods
                or any(detail.get(k) != region.get(k) for k in ("name", "algorithm", "region_revision", "source_bounds"))):
            raise ValueError("拼图不能跨区域或配置版本")
        if "cell" not in frame and len(metadata["frames"]) == 1:
            continue
        cell = frame.get("cell")
        if not isinstance(cell, dict) or set(cell) != {"x", "y", "width", "height"}:
            raise ValueError("缺少拼图单格坐标")
        validate_region({**cell, "reference_width": metadata.get("width"), "reference_height": metadata.get("height")})
        x, y = cell["x"], cell["y"]
        right, bottom = x + cell["width"], y + cell["height"]
        if any(x < r and right > l and y < b and bottom > t for l, t, r, b in occupied):
            raise ValueError("拼图单格不能重叠")
        occupied.append((x, y, right, bottom))
