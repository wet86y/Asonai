"""工作台和悬浮模式的主动框选。松键绑定轮次，图片到达后复核原设备、连接、会话及窗口代次。"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import math
import os
import re
import time
from dataclasses import dataclass

def _rectangle(value):
    return (isinstance(value, list) and len(value) == 4
            and all(type(n) is int and -(2**31) <= n < 2**31 for n in value)
            and value[0] < value[2] and value[1] < value[3])


def read_packet(value, capture_id, execution_device_id="server"):
    """核验双图及窗口文字；旧客户端的整窗图经校验后丢弃，不进入模型或前台。"""
    from PIL import Image

    fields = {"monitor_id", "monitor_bounds", "crop_rect", "captured_at", "windows"}
    if not isinstance(value, dict) or not fields <= value.keys() or value.keys() - fields - {"attachments", "window_image", "window_error"}:
        raise ValueError("框选材料字段无效。")
    meta = {key: item for key, item in value.items() if key != "attachments"}
    bounds, region = meta["monitor_bounds"], meta["crop_rect"]
    at = meta["captured_at"]
    if (not isinstance(meta["monitor_id"], str) or not 1 <= len(meta["monitor_id"]) <= 256
            or not _rectangle(bounds) or not _rectangle(region)
            or not (bounds[0] <= region[0] < region[2] <= bounds[2] and bounds[1] <= region[1] < region[3] <= bounds[3])
            or type(at) not in (float, int) or not math.isfinite(at) or not 0 < at < 32_503_680_000
            or not isinstance(meta["windows"], list) or len(json.dumps(meta, ensure_ascii=False)) > 128_000):
        raise ValueError("框选位置、窗口资料或采集时间无效。")
    roles = ["global", "local", "window"] if "window_image" in meta else ["global", "local"]
    images = value.get("attachments")
    if not isinstance(images, list) or len(images) != len(roles):
        raise ValueError("框选图片数量与窗口资料不符。")
    attachments = []
    for role, item in zip(roles, images):
        if (not isinstance(item, dict) or set(item) != {"role","width","height","mime_type","base64"}
                or item["role"] != role or not isinstance(item["base64"], str)
                or not 0 < len(item["base64"]) <= 7 * 1024 * 1024
                or item["mime_type"] not in ("image/png", "image/jpeg")):
            raise ValueError("框选图片附件无效。")
        raw = base64.b64decode(item["base64"], validate=True)
        try:
            with Image.open(io.BytesIO(raw), formats=("JPEG", "PNG")) as image:
                if (item["mime_type"] != Image.MIME[image.format] or image.size != (item["width"], item["height"])
                        or image.width * image.height > 64_000_000
                        or role == "local" and image.size != (region[2]-region[0], region[3]-region[1])):
                    raise ValueError("框选图片尺寸或格式不匹配。")
                image.verify()
        except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
            raise ValueError("框选图片无法读取。") from exc
        if role != "window":
            attachments.append({**item, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                                "attachment_id": f"{capture_id}-{role}"})
    return {**{key: meta[key] for key in fields}, "capture_id": capture_id, "capture_scope": "selection",
            "execution_device_id": execution_device_id, "attachments": attachments}


def _notify_read(name):
    """释放原生写入方的句柄；异常退出仍由客户端的超时和模式生命周期兜底。"""
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.SetEvent.argtypes = kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.OpenEventW(2, False, name + ".read")  # EVENT_MODIFY_STATE（仅通知已读取）。
    if handle:
        try:
            kernel.SetEvent(handle)
        finally:
            kernel.CloseHandle(handle)


def read_material(payload):
    from multiprocessing.shared_memory import SharedMemory
    ticket = payload["material"]
    if (not isinstance(ticket, dict) or set(ticket) != {"key", "bytes", "sha256"}
            or not isinstance(ticket["key"], str) or not re.fullmatch(r"[0-9a-f]{32}", ticket["key"])
            or type(ticket["bytes"]) is not int or not 0 < ticket["bytes"] <= 16 * 1024 * 1024
            or not isinstance(ticket["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", ticket["sha256"])):
        raise ValueError("无效的本机框选材料票据。")
    name = rf"Local\VoxLock.Region.{ticket['key']}"
    try:
        shared = SharedMemory(name=name, create=False)
        try:
            if shared.size < ticket["bytes"]:
                raise ValueError("框选材料不完整。")
            raw = bytes(shared.buf[:ticket["bytes"]])
        finally:
            shared.close()
            _notify_read(name)
    except OSError as exc:
        raise ValueError("本机框选材料已失效，请重新框选。") from exc
    if hashlib.sha256(raw).hexdigest() != ticket["sha256"]:
        raise ValueError("框选材料摘要不符。")
    return read_envelope(raw, payload)


def read_envelope(raw, payload, execution_device_id="server"):
    """共享内存和远端受限文件复用相同的会话、图片及内容校验。"""
    envelope = json.loads(raw)
    if (not isinstance(envelope, dict) or set(envelope) != {"id", "generation", "conversation_id", "packet"}
            or any(envelope[key] != payload[key] for key in ("id", "generation", "conversation_id"))):
        raise ValueError("框选材料与本次松键不匹配。")
    if payload.get("stage") == "picture":
        from .active_input import selected_image, window_source
        item = envelope["packet"]
        if (not isinstance(item, dict) or item.get("format") not in ("png", "dib")
                or not isinstance(item.get("data"), str)):
            raise ValueError("所选图片材料格式无效")
        return selected_image(payload["id"], item["data"], execution_device_id,
                              window_source(item.get("source")), item["format"])
    return read_packet(envelope["packet"], payload["id"], execution_device_id)


@dataclass(frozen=True)
class Release:
    scope: tuple
    turn_id: str | None
    at: float


class InputScope:
    """同一实时连接的文字与图片共用窗口、设备及松键轮次校验。"""
    def __init__(self, runtime, connection_id, device=None):
        self.runtime = runtime
        self.connection_id = connection_id
        self.device = device  # device（实时通道已认证设备），禁止由框选正文声明来源。

    def scope(self, payload, *, text=False):
        runtime = self.runtime
        if not runtime.state.listening:
            raise ValueError("监听已关闭")
        display = getattr(runtime, "floating_display", None)
        generation = payload.get("generation")
        cid = payload.get("conversation_id")
        target = display.selection_target() if display is not None else None
        if (type(generation) is not int or target is None or target.connection_id != self.connection_id
                or target.generation != generation or target.device != self.device
                or not isinstance(cid, str) or cid != runtime.conversation.conversation_id):
            raise ValueError("框选所属的窗口、设备或会话已失效。")
        if not text and (not runtime.history.screen_capture.config.enabled or not getattr(runtime.llm, "supports_images", False)):
            raise ValueError("请启用屏幕图像并选择支持视觉输入的模型。")
        controller = runtime.controller
        if controller is None or getattr(controller, "_input_resetting", False):
            raise ValueError("语音会话尚未就绪。")
        return (generation, cid, runtime.history.shadow_context_epoch, None if text else runtime.history.screen_capture.generation,
                runtime.devices.active, getattr(controller, "shortcut_generation", 0), controller)

    def release_turn(self, controller):
        ws = getattr(controller, "workspace", None)
        ep = controller.episode
        turn_id = getattr(ws, "turn_id", None) or ep._pending_transcript_turn_id
        if not turn_id and ep.active_request_source_turn_id in ep.inputs:
            # 识别已交卷、模型请求已冻结时，后到的图文仍补回真实用户轮次。
            turn_id = ep.active_request_source_turn_id
        return turn_id if self.runtime.state.listening else None


class SelectionInbox(InputScope):
    """每条实时连接独立持有待收图编号；断线或会话更换后无法认领旧候选。"""
    def __init__(self, runtime, connection_id, device=None):
        super().__init__(runtime, connection_id, device)
        self.discarded = set()  # 图片已失败的手势，消费同一编号的迟到图片通知。
        self.releases: dict[str, Release] = {}
        self.uploads: dict[str, dict] = {}  # uploads（此连接的限额上传票据与超时句柄）。

    def discard_upload(self, key):
        upload = self.uploads.pop(key, None)
        if upload is not None:
            upload["timer"].cancel()
            self.runtime.device_file_transfer_store.close(**upload["binding"], missing_ok=True)

    def close(self):
        for key in tuple(self.uploads):
            self.discard_upload(key)
        self.releases.clear()
        self.discarded.clear()

    def invalidate_if_stale(self):
        for key, upload in tuple(self.uploads.items()):
            try:
                valid = self.scope(upload["payload"]) == upload["scope"]
            except ValueError:
                valid = False
            if not valid:
                self.discard_upload(key)

    def prepare_upload(self, payload):
        """签名管理路径预留此连接的图片；最终消费仍须匹配松键记录。"""
        from ..devices.file_transfer import device_file_transfer_id
        scope = self.scope(payload)
        size, key = payload.get("expected_bytes"), payload.get("id")
        if (self.device is None or not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{1,24}-[0-9a-f]{1,12}", key)
                or type(size) is not int or not 0 < size <= 16 * 1024 * 1024):
            raise ValueError("远端框选编号或材料容量无效。")
        self.invalidate_if_stale()
        if key in self.uploads:
            upload = self.uploads[key]
            if upload["scope"] != scope or upload["expected_bytes"] != size:
                raise ValueError("框选上传预留与原始范围不一致。")
            return upload["receipt"]
        if len(self.uploads) >= 8:
            raise ValueError("已有多份远端框选正在上传。")
        parent = "region-selection:" + key
        binding = {"transfer_id": device_file_transfer_id(self.device, parent), "device_id": self.device.device_id,
                   "connection_generation": self.device.connection_generation, "executor_generation": self.device.executor_generation}
        self.runtime.device_file_transfer_store.prepare_material_upload(**binding, expected_bytes=size)
        receipt = {**binding, "parent_request_id": parent, "expected_bytes": size}
        timer = asyncio.get_running_loop().call_later(60, self.discard_upload, key)
        self.uploads[key] = {"scope": scope, "payload": dict(payload), "binding": binding,
                             "expected_bytes": size, "receipt": receipt, "timer": timer}
        return receipt

    async def receive(self, payload):
        base = {"id", "stage", "generation", "conversation_id"}
        stage = payload.get("stage")
        if stage == "release" and "device_time_us" in payload:
            base.add("device_time_us")
        if (stage not in ("release", "images", "abort") or set(payload) != (base | {"material"} if stage == "images" else base)
                or not isinstance(payload["id"], str) or not re.fullmatch(r"[0-9a-f]{1,24}-[0-9a-f]{1,12}", payload["id"])):
            raise ValueError("框选请求编号或阶段无效。")
        key = payload["id"]
        gesture = getattr(self, "gestures", {}).get(key)
        if not gesture and "device_time_us" in payload:
            raise ValueError("本次主动输入已撤销")
        if gesture:
            if gesture.scope != self.scope(payload, text=True):
                gesture.cancel()
                raise ValueError("主动输入已失效")
            if stage == "release":
                # 松键属于手势，不能因图像能力消失而丢掉采样边界。
                await gesture.release(payload.get("device_time_us"))
        if stage != "release" and key in self.discarded:
            self.discarded.discard(key)
            self.discard_upload(key)
            return
        try:
            return await self._receive_material(payload, gesture)
        except (ValueError, RuntimeError, OSError) as error:
            if not gesture or gesture.closed or gesture.ready:
                raise
            self.releases.pop(key, None)
            self.discard_upload(key)
            if stage == "release":
                self.discarded.add(key)
            return await gesture.material(error="截图失败：" + str(error)[:120])

    async def _receive_material(self, payload, gesture):
        key, stage = payload["id"], payload["stage"]
        scope = self.scope(payload)
        cid, controller = scope[1], scope[-1]
        now = time.monotonic()
        self.releases = {k: r for k, r in self.releases.items() if r.scope == scope and now-r.at < 60}
        if self.runtime.history.has_screen_capture(key):
            return
        if stage == "release":
            if key in self.releases:
                return
            if len(self.releases) >= 16:
                raise ValueError("框选图片正在处理中，请稍后重试。")
            turn_id = self.release_turn(controller)
            self.releases[key] = Release(scope, turn_id if self.runtime.state.listening else None, now)
            return
        release = self.releases.pop(key, None)
        if stage == "abort":
            self.discard_upload(key)
            if gesture:
                return await gesture.material(error="截图失败")
            return
        if release is None or release.scope != scope:
            raise ValueError("框选图片缺少本次松键记录。")
        packet = await self.consume_picture(payload, scope)
        if controller.episode.closed:
            controller.episode = controller._make_episode()
        ep = controller.episode
        await ep.ensure_episode()
        if (scope != self.scope(payload) or controller.episode is not ep or ep.closed or ep.episode_id != cid):
            raise ValueError("框选所属会话已结束。")
        if gesture:
            return await gesture.material(picture=packet)
        ep.region_input.enqueue(packet, release.turn_id)

    async def consume_picture(self, payload, scope):
        """已校验松键的选中图片与框选截图共用本机票据和认证上传。"""
        key = payload["id"]
        if self.device is None:
            packet = await asyncio.to_thread(read_material, payload)
            packet["execution_device_id"] = self.runtime.devices.server_id
        else:
            upload = self.uploads.get(key)
            ticket = payload["material"]
            if (upload is None or upload["scope"] != scope or not isinstance(ticket, dict)
                    or set(ticket) != {"transfer_id", "parent_request_id", "bytes", "sha256"}
                    or ticket["transfer_id"] != upload["binding"]["transfer_id"]
                    or ticket["parent_request_id"] != upload["receipt"]["parent_request_id"]
                    or type(ticket["bytes"]) is not int or ticket["bytes"] != upload["expected_bytes"]
                    or not isinstance(ticket["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", ticket["sha256"])):
                raise ValueError("远端框选文件票据与原设备、会话或松键记录不匹配。")
            # 文件消费者独占关闭责任；撤销超时任务，避免成功消费后再次关闭已移除的票据。
            self.uploads.pop(key)
            upload["timer"].cancel()
            raw = await self.runtime.device_file_transfer_store.consume_material(**upload["binding"],
                expected_bytes=ticket["bytes"], expected_sha256=ticket["sha256"])
            packet = await asyncio.to_thread(read_envelope, raw, payload, self.device.device_id)
        if scope != self.scope(payload):
            raise ValueError("框选所属会话已变化。")
        return packet
