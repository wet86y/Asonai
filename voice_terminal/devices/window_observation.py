"""Window observation（窗口观察）：结构与目标窗口图像合并，结构失败时保留视觉观察。"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
from typing import Any
from types import SimpleNamespace

from .router import DeviceTargetChanged, DeviceUnavailable
from .window_annotation import annotate_window_image


def _validate_image(value: Any, snapshot: dict, *, monitor=False) -> dict:
    """_validate_image（核验窗口图）：只接受有界的目标窗口 JPEG（图像格式）。"""
    from PIL import Image
    if (not isinstance(value, dict) or value.get("media_type") != "image/jpeg"
            or value.get("capture_method") not in ({"monitor"} if monitor else {"print_window", "windows_graphics_capture"})
            or not isinstance(value.get("data_base64"), str)
            or len(value["data_base64"]) > 205000 or type(value.get("bytes")) is not int
            or not 0 < value["bytes"] <= 150 * 1024):
        raise ValueError("窗口图像格式、来源或长度无效。")
    raw = base64.b64decode(value["data_base64"], validate=True)
    if len(raw) != value["bytes"] or hashlib.sha256(raw).hexdigest() != value.get("sha256"):
        raise ValueError("窗口图像长度或摘要不匹配。")
    with Image.open(io.BytesIO(raw), formats=["JPEG"]) as image:
        if (image.size != (value.get("width"), value.get("height"))
                or not 0 < image.width <= 1600 or not 0 < image.height <= 1600):
            raise ValueError("窗口图像尺寸无效。")
        image.verify()
    outer = snapshot.get("rect")
    rect = value.get("capture_rect", outer if value["capture_method"] == "print_window" else None)
    if (not isinstance(outer, dict) or not isinstance(rect, dict)
            or set(rect) != {"x", "y", "width", "height"}
            or any(type(rect.get(key)) is not int for key in ("x", "y", "width", "height"))
            or rect["width"] <= 0 or rect["height"] <= 0
            or value.get("source_width") != rect["width"] or value.get("source_height") != rect["height"]
            or rect["x"] < outer["x"] or rect["y"] < outer["y"]
            or rect["x"] + rect["width"] > outer["x"] + outer["width"]
            or rect["y"] + rect["height"] > outer["y"] + outer["height"]):
        raise ValueError("窗口图像原始尺寸与目标窗口不匹配。")
    return {**value, "screen_rect": rect, "captured_at": value.get("captured_at"),
            "fields": {"data_base64": "内部图像编码，入库后不进入模型文本", "bytes": "图像字节数",
                       "sha256": "原始图像内容摘要", "width": "图片宽度", "height": "图片高度",
                       "source_width": "捕获区域原始宽度", "source_height": "捕获区域原始高度",
                       "screen_rect": "图片对应的屏幕区域，可能不包含窗口不可见边框",
                       "media_type": "图像媒体类型", "capture_method": "目标窗口图形捕获或窗口绘制回退",
                       "capture_rect": "图像覆盖的窗口区域", "capture_fallback_reason": "窗口绘制回退原因",
                       "jpeg_quality": "JPEG 编码质量", "captured_at": "图像捕获时间"}}


def prepare_feedback(data: dict) -> dict:
    """批次回执只保留设备端原图，交给当前代理之前再生成标尺。"""
    if "window_image" not in data:
        return data
    try:
        image = _validate_image(data["window_image"], data["snapshot"])
    except (ValueError, KeyError, TypeError, OSError):
        return {**data, "window_image": None, "image_error": "末帧图像不可用。"}
    try:
        image = annotate_window_image(image)
    except Exception:
        image = {**image, "annotation_error": "标尺生成失败，已保留原图。"}
    return {**data, "window_image": image, "target_preview":target_preview(image)}


async def capture_window_packet(execute, connection, window, *, region=None, monitor_id=None):
    """一次性原图；执行器只读取窗口像素，交付前核对选定的身份。"""
    from time import time
    from uuid import uuid4
    monitor = monitor_id is not None
    if monitor and (window is not None or not isinstance(monitor_id, str) or not monitor_id):
        raise ValueError("显示器标识无效或与窗口目标冲突")
    if not monitor and (not isinstance(window, dict) or set(window) != {"window_id", "process_id", "class_name"}
            or any(type(window[key]) is not int or window[key] <= 0 for key in ("window_id", "process_id"))
            or not isinstance(window["class_name"], str) or not window["class_name"]):
        raise ValueError("窗口截图身份无效")
    capture_id = uuid4().hex
    task = await execute(request_id=capture_id, device_id=connection.device_id, operation="window.capture",
        arguments={**({"monitor_id": monitor_id} if monitor else {"window_id": window["window_id"]}),
                   **({"region": region} if region is not None else {}), "include_image": True}, timeout_seconds=30.,
        expected_connection=connection)
    result = task.result if task.status == "succeeded" and isinstance(task.result, dict) else {}
    snapshot = result.get("snapshot") or {}
    if monitor and snapshot.get("monitor_id") != monitor_id:
        raise RuntimeError("显示器已断开或未取得指定区域")
    if not monitor and (snapshot.get("windowId"), snapshot.get("processId"), snapshot.get("className")) != (
            window["window_id"], window["process_id"], window["class_name"]):
        raise RuntimeError("未取得所选窗口的截图或窗口身份已变化")
    image = await asyncio.to_thread(_validate_image, result.get("image"), snapshot, monitor=monitor)
    role = "monitor" if monitor else "window"
    return {"capture_id": capture_id, "captured_at": image.get("captured_at") or time(),
            "capture_scope": "region" if region is not None else role,
            **({"monitor_id": monitor_id} if monitor else window),
            "screen_rect": image["screen_rect"], "execution_device_id": connection.device_id,
            "attachments": [{"role": role, "attachment_id": capture_id + "-" + role,
                "mime_type": image["media_type"], "data": base64.b64decode(image["data_base64"]),
                **{key: image[key] for key in ("width", "height", "bytes", "sha256")}}]}


async def resolve_window_title(execute, connection, title):
    from uuid import uuid4
    record = await execute(request_id=uuid4().hex, device_id=connection.device_id, operation="windows",
                           arguments={}, timeout_seconds=15., expected_connection=connection)
    if record.status != "succeeded" or not isinstance(record.result, list):
        raise RuntimeError("执行层未能取得窗口清单")
    matches = [row for row in record.result if isinstance(row, dict) and row.get("title") == title
               and row.get("visible") is not False and not row.get("minimized")]
    if len(matches) != 1:
        raise ValueError("没有唯一匹配的可见窗口，请通过后台执行层的窗口清单选择目标")
    row = matches[0]
    return {"window_id": row.get("windowId"), "process_id": row.get("processId"), "class_name": row.get("className")}


def _same_window(left: dict, right: dict) -> bool:
    return all(left.get(key) == right.get(key) for key in
               ("windowId", "processId", "executablePath", "title", "className", "rect"))


def _step_id(request_id: str, phase: str) -> str:
    return f"{request_id[:95]}:{phase}:{hashlib.sha256(request_id.encode('utf-8')).hexdigest()[:8]}"


_PERMISSION_ERRORS = {
    "PERMISSION_DENIED_TARGET_HIGHER": "目标窗口所属进程权限高于电脑控制组件。",
    "PERMISSION_DENIED_TARGET_UNKNOWN": "无法确认目标窗口所属进程的权限等级。",
    "PERMISSION_DENIED_HELPER_UNKNOWN": "无法确认电脑控制组件的权限等级。",
    "PERMISSION_DENIED": "窗口结构读取被拒绝，具体权限原因未知。",
}


def _permission_error(result: Any) -> str:
    """只投影已知原生拒绝原因，不将设备返回的任意文字交给模型。"""
    if isinstance(result, dict):
        result = result.get("code") or result.get("error")
    if not isinstance(result, str):
        return ""
    _, separator, suffix = result.rpartition(" (")
    code = suffix[:-1] if separator and suffix.endswith(")") else result
    return _PERMISSION_ERRORS.get(code, "")


async def observe_window(runtime: Any, connection: Any, payload: dict, *, include_image: bool,
                         visual_only: bool) -> tuple[Any, dict]:
    """observe_window（执行窗口观察）：所有阶段固定设备，拒绝混合不同窗口或连接。"""
    window_id = payload["window_id"]
    include_image = include_image or payload.get("target_preview") is True
    limits = {"maxElements": payload["max_elements"], "maxDepth": payload["max_depth"]}
    if payload.get("show_diff") is True:
        limits["showDiff"] = True  # showDiff（读取上一次原生观察后的变化）仅在明确请求时发送。
    request_id = payload["request_id"]
    async def read(**request):
        if not request_id.startswith("scene-"):
            return await runtime.execute_device_task(**request)
        router = (await runtime.attach_local_device_transport()
                  if connection.device_id == runtime.devices.server_id else runtime.device_router)
        response = await router.read_transient(connection, request["request_id"], request["operation"],
                                                request["arguments"], timeout_seconds=request["timeout_seconds"],
                                                allow_failed=True)
        return SimpleNamespace(status="succeeded" if response.succeeded else "failed", result=response.result)

    data = None
    structure_error = ""
    permission_error = ""
    if not visual_only:
        try:
            record = await read(request_id=request_id, device_id=connection.device_id,
                operation="tree", arguments={"target": {"windowId": window_id}, **limits,
                                             "includePixels": payload["include_pixels"]},
                timeout_seconds=20.0, expected_connection=connection)
            if record.status != "succeeded" or not isinstance(record.result, dict):
                if record.status == "failed":
                    permission_error = _permission_error(record.result)
                raise RuntimeError("结构读取未取得成功回执。")
            data = record.result
        except DeviceTargetChanged:
            raise
        except Exception:
            structure_error = "界面自动化读取失败或超时，已改为目标窗口视觉观察。"
            current = runtime.devices.connection(connection.device_id)
            if current is None or not current.connected:
                raise DeviceUnavailable("目标设备已断开，未改投本机。")
            if current != connection:
                if (current.connection_generation != connection.connection_generation
                        or "connection_generation" in payload):
                    raise DeviceTargetChanged("动作复核期间设备代次变化。")
                connection = current
                permission_error = ""
                structure_error = "读取结构期间设备执行器已更换，请重新观察。"
    image = None
    image_error = ""
    visual_snapshot = None
    if data and data.get("structure_status", "available") == "available":
        # 纯绘制窗口的根节点也有窗口管理模式。结构质量和自动补图在此统一判断。
        title = data["snapshot"].get("title")
        readable = any(el.get("controlType") not in ("Window", "Pane", "Group", "Custom")
                       or el.get("name") not in ("", None, title)
                       or el.get("controlType") != "Window" and el.get("patterns")
                       for el in data.get("elements", []) if isinstance(el, dict))
        if not readable:
            data = {**data, "structure_status": "empty", "elements": []}
        elif payload.get("auto_image") and not any((data.get("cua") or {}).get(k) for k in ("truncated", "incomplete")):
            include_image = False
    if include_image or visual_only or "include_image" in payload:
        try:
            record = await read(request_id=_step_id(request_id, "window-image"),
                device_id=connection.device_id, operation="window.capture",
                arguments={"window_id": window_id, "include_image": include_image},
                timeout_seconds=30.0, expected_connection=connection)
            if record.status != "succeeded" or not isinstance(record.result, dict):
                reason = record.result.get("error") if isinstance(record.result, dict) else None
                raise RuntimeError(reason[:160] if isinstance(reason, str) else "目标窗口截图未取得成功回执。")
            visual_snapshot = record.result.get("snapshot")
            if not isinstance(visual_snapshot, dict) or visual_snapshot.get("windowId") != window_id:
                raise ValueError("目标窗口截图身份无效。")
            if include_image:
                image = await asyncio.to_thread(_validate_image, record.result.get("image"), visual_snapshot)
                try:
                    image = await asyncio.to_thread(annotate_window_image, image)
                except Exception:
                    image = {**image, "annotation_error": "坐标标注生成失败，已保留同帧未标注窗口图片。"}
        except DeviceTargetChanged:
            raise
        except Exception as exc:
            image_error = f"目标窗口截图不可用：{str(exc)[:160]}；没有改用全局截图。"
            visual_snapshot = None
    if data is None and visual_snapshot is None:
        raise RuntimeError(permission_error + (image_error or "结构和目标窗口视觉观察均不可用。"))
    if data is not None and visual_snapshot is not None:
        if not isinstance(data.get("snapshot"), dict) or not _same_window(data["snapshot"], visual_snapshot):
            raise DeviceTargetChanged("读取结构与窗口图片期间目标窗口身份或位置发生变化，请重新观察。")
        # 同一次工具请求中的连续采集，不声称结构与图像是原子快照。
        data = {**data, "snapshot": {**visual_snapshot, "treeHash": data["snapshot"]["treeHash"],
                                    "elementCount": data["snapshot"]["elementCount"]}}
    if data is None:
        data = {"snapshot": visual_snapshot, "elements": [], "pixels": [], "structure_status": "unavailable"}
        # 原生观察凭据不依赖成功读取控件树。只传同帧身份给原设备，不发送图片内容。
        router = getattr(runtime, "device_router", None)
        if router is not None:
            try:
                identity = {key: visual_snapshot[key] for key in
                            ("windowId", "processId", "className", "title", "executablePath", "rect")}
                data["cua"] = await router.read_transient(connection, _step_id(request_id, "visual-bound"),
                                                          "cua.visual", identity, timeout_seconds=5.)
            except DeviceTargetChanged:
                raise
            except (KeyError, RuntimeError, TimeoutError) as exc:
                if isinstance(exc, DeviceUnavailable):
                    permission_error = _permission_error(str(exc)) or permission_error
                data["structure_error"] = "窗口图像仅供查看，未取得原生操作凭据。"
    if data.get("structure_status") in {"empty", "unavailable"}:
        data = {**data, "snapshot": {**data["snapshot"], "treeHash": ""}}
    return connection, {**data, "structure_status": data.get("structure_status", "available"),
                        "structure_error": (permission_error or structure_error) + data.get("structure_error", ""),
                        "window_image": image, "image_error": image_error}


def target_preview(image):
    """内部目标复核缩略图，仅随同次受权图像返回，不进入模型或历史。"""
    from PIL import Image
    if not image:
        return None
    try:
        with Image.open(io.BytesIO(base64.b64decode(image["data_base64"], validate=True))) as frame:
            pixels = frame.convert("RGB").resize((256, 160), Image.Resampling.BOX).tobytes()
        return {"bounds": image["screen_rect"], "rgb": base64.b64encode(pixels).decode("ascii")}
    except (KeyError, ValueError, OSError, TypeError):
        return None
