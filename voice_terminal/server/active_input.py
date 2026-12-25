"""按手势汇合语音尾稿和客户端材料。仅在两边结束后投递。"""
import asyncio
import base64
import hashlib
import io
import time
from collections import deque
from pathlib import PureWindowsPath
from ..kws.service import KwsDetection


def window_source(row):
    if not isinstance(row, dict):
        return {}
    fields = {"应用": PureWindowsPath(str(row.get("executablePath") or "")).name,
              "标题": row.get("title"), "窗口": row.get("windowId"), "进程": row.get("processId"),
              "类型": row.get("className"), "焦点": row.get("focus"), "光标": row.get("caret")}
    caret = fields.pop("光标")
    result = {k: v for k, v in fields.items() if v and type(v) in (str, int)}
    if isinstance(caret, list) and len(caret) == 3 and all(type(n) is int for n in caret):
        handle, x, y = caret
        result["光标"] = {"所属窗口": handle, "客户区横坐标": x, "客户区纵坐标": y}
    return result


def selected_image(key, data, device, source, fmt="dib"):
    """将客户端复制的设备无关位图转换成单张原图。"""
    from PIL import Image
    raw = base64.b64decode(data, validate=True)
    with Image.open(io.BytesIO(raw), formats=(fmt.upper(),)) as im:
        if fmt == "png":
            im.verify()
        else:
            out = io.BytesIO()
            im.save(out, format="PNG")
            raw = out.getvalue()
            data = base64.b64encode(raw).decode()
        attachment = dict(role="local", width=im.width, height=im.height, mime_type="image/png",
                          base64=data, bytes=len(raw),
                          sha256=hashlib.sha256(raw).hexdigest(), attachment_id=key+"-local")
        return dict(capture_id=key, capture_scope="selection", captured_at=time.time(),
                    execution_device_id=device, windows=[source] if source else [],
                    selected_image=True, attachments=[attachment])


class Gesture:
    def __init__(self, inbox, key, scope):
        self.inbox, self.key, self.scope = inbox, key, scope
        self.controller = scope[-1]
        self.device = inbox.device.device_id if inbox.device else inbox.runtime.devices.server_id
        self.voice = []
        self.refinements = {}
        self.waiting = None
        self.released = self.ready = self.closed = False
        self.text = self.picture = self.source = None
        self.failures = []
        self.edge = self.release_time = None
        self.queued = self.queued_release = False
        self.woke = self.published = False
        self.held = True
        self.continued = []
        self.mode = None

    @staticmethod
    def sample_at(frame, at):
        if not frame or type(at) is not int:
            return None
        clock = getattr(frame, "device_time_us", None)
        if clock is not None:
            origin = frame.start_sample
        elif getattr(frame, "adc_at", None) is not None:
            origin, clock = frame.start_sample, round(frame.adc_at * 1_000_000)
        else:
            # 兼容只有回调到达时刻、没有设备时钟的本机音频。
            origin, clock = frame.end_sample, round(frame.captured_at * 1_000_000)
        return origin + round((at - clock) * 16000 / 1_000_000)

    async def begin(self, at=None):
        c = self.controller
        previous = getattr(c, "active_gesture", None)
        if previous and previous.release_time is not None:
            # 音频落后于按键时，按各自采样位置切换归属。材料可同时读取和接收。
            self.queued = True
            c.shortcut_queue.append(self)
            return
        if previous:
            previous.cancel()
        c.shortcut_queue = deque()
        c.active_gesture = self
        if getattr(c.state, "silenced", False):
            self.woke = await c.set_silenced(False, cause="shortcut")
            if self.woke:
                await c.episode.arm_silence_window(anchor_source="shortcut_idle")
        elif getattr(c.state, "input_owner", None) == "kws":
            self.woke = True
            recent = getattr(c, "_kws_recent", None)
            detection = None
            if recent and type(at) is int:
                latest = recent[-1]
                start = max(recent[0].start_sample, min(latest.end_sample, self.sample_at(latest, at)))
                detection = KwsDetection("快捷键", start, start, latest.captured_at)
            await c._activate_kws_detection(detection, shortcut=True)
            if not c.state.listening:
                self.cancel()
                return
            if c.episode.closed:
                c.episode = c._make_episode()
            await c.episode.ensure_episode()
            await c.episode.arm_silence_window(anchor_source="shortcut_idle")
        if c.workspace and not getattr(c.workspace, "active_gesture", None):
            self.claim(c.workspace)

    def claim(self, ws):
        c = self.controller
        # 与声纹账本保留范围一致，避免迟到放行把同一发言重复投递。
        policy = getattr(c, "speaker_policy", None)
        known = getattr(c, "_shortcut_turns", set())
        known.intersection_update(getattr(policy, "turns", {}))
        known.add(ws.turn_id)
        c._shortcut_turns = known
        ws.active_gesture = self
        self.waiting = ws.turn_id
        ep = self.controller.episode
        if (ws.turn_id == ep.active_request_source_turn_id
                or ws.turn_id in getattr(ep, "_identity_turns", {}).values()
                or ws.turn_id in getattr(ep, "_closed_model_turns", ())):
            if ws.turn_id not in self.continued:
                self.continued.append(ws.turn_id)
        ep._input_changes.pop(ws.turn_id, None)
        if not ep._input_changes:
            ep.pending.difference_update({"USER_SEGMENT_UPDATED", "USER_INPUT_FINALIZED", "USER_INPUT_REFINED"})
        if ep._pending_transcript_turn_id == ws.turn_id:
            ep._pending_transcript_turn_id = None

    async def release(self, at=None, *, held=True):
        if self.released or self.closed:
            return
        c = self.controller
        self.held = held
        if self.queued and not held:
            # 纯点按不需要接管仍属于上一次按住的语音。
            self.released = True
            await self.finish_async()
            return
        if self.queued:
            self.release_time = at
            self.queued_release = True
            return
        frame = getattr(c, "_last_frame", None)
        if type(at) is int:
            self.edge = self.sample_at(frame, at)
            collecting = getattr(c.state, "input_owner", None) != "kws" or getattr(c, "_wake_preparation", None)
            if (held or self.waiting or self.woke) and collecting:
                starting = frame is None and (getattr(c, "_wake_preparation", None) or getattr(c, "_asr_stream", None))
                behind = frame and (self.edge > frame.end_sample or getattr(c, "_shortcut_frame_busy", False))
                if starting or behind or getattr(c.workspace, "following_start", None) is not None:
                    self.release_time = at
                    return
        await self.seal()

    async def advance(self, frame):
        if self.release_time is None or self.closed:
            return
        self.edge = self.sample_at(frame, self.release_time)
        if self.edge is not None and frame.end_sample >= self.edge:
            await self.seal()

    async def seal(self):
        c = self.controller
        if self.released or self.closed:
            return
        if c.workspace:
            owner = getattr(c.workspace, "active_gesture", None)
            if owner in (None, self):
                self.claim(c.workspace)
            elif (getattr(c.workspace, "following_start", None) is not None and self.held
                    and self.release_time is not None and not self.failures):
                # 下一段已有语音起点。上一段定稿后由新工作区接管。
                return
        self.released = True
        self.release_time = None
        self._detach()
        if self.waiting and c._active_input and c._last_frame:
            if self.edge is not None:
                claim = getattr(c, "_asr_claims", {}).get(c._sub_id)
                if claim:
                    c._shortcut_end = (c._sub_id, max(claim["start_sample"], self.edge))
            await c._freeze("shortcut", c._last_frame)
        await self.finish_async()
        following = getattr(c, "active_gesture", None)
        if following and following.queued_release:
            following.queued_release = False
            await following.release(following.release_time, held=following.held)

    def _detach(self):
        c = self.controller
        if getattr(c, "active_gesture", None) is self:
            c.active_gesture = None
            while c.shortcut_queue:
                following = c.shortcut_queue.popleft()
                if not following.closed and not following.released and following.scope == self.scope:
                    following.queued = False
                    c.active_gesture = following
                    break

    async def final(self, ws, failed=False):
        if self.closed:
            return
        ep = self.controller.episode
        # 已派发的请求有自己的冻结副本，不能让临时前半句继续作为待定输入。
        ep.inputs.pop(ws.turn_id, None)
        if failed:
            self.failures.append("语音识别失败")
        elif ws.final_text:
            self.voice.append(ws.final_text)
            refined = getattr(ws, "refined_text", "")
            if refined and refined != ws.final_text:
                self.refinements[ws.turn_id] = refined
        if self.waiting == ws.turn_id:
            self.waiting = None
        await self.finish_async()

    async def finish_async(self):
        try:
            result = await self.publish()
            message = ""
        except (RuntimeError, ValueError) as exc:
            result, message = "failed", str(exc)
        notify = getattr(self.inbox, "notify", None)
        if result and notify:
            # 连接回执不占用音频帧处理循环。
            self.controller._track(asyncio.create_task(notify(self.key, result, message)))

    def refine(self, ws, text):
        if not text or not ws.final_text or text in (ws.final_text, self.refinements.get(ws.turn_id)):
            return
        if not self.closed:
            self.refinements[ws.turn_id] = text
        elif self.published:
            ep = self.controller.episode
            if ep.episode_id == self.scope[1] and ep.ledger.shadow_context_epoch == self.scope[2]:
                self.refinements[ws.turn_id] = text
                ep.ledger.refine_shortcut(self.key, ws.turn_id, text)

    async def discard(self):
        """显式退出只结束本手势，避免下一次说话仍被旧工作区吞掉。"""
        c = self.controller
        self.cancel()
        ws = c.workspace
        if ws and getattr(ws, "active_gesture", None) is self:
            c.episode.inputs.pop(ws.turn_id, None)
            await c._cancel_turn(reason="stopped", record=False)

    async def resume(self):
        """组合键打断候选时归还原语音。"""
        c = self.controller
        ws = c.workspace
        if self.woke and ws and getattr(ws, "active_gesture", None) is self:
            await self.discard()
            ws = None
        elif ws and getattr(ws, "active_gesture", None) is self:
            del ws.active_gesture
            c._shortcut_turns.discard(ws.turn_id)
            if ws.turn_id in c.episode.inputs:
                c.episode._input_changes.setdefault(ws.turn_id, set()).add("USER_SEGMENT_UPDATED")
                c.episode._wake("USER_SEGMENT_UPDATED", turn_id=ws.turn_id)
        self.cancel()
        if self.woke and not ws and not getattr(c, "active_gesture", None):
            generation = c._activation_generation
            await c._cancel_wake_preparation()
            if c.state.input_owner == "asr":
                await c._return_to_kws(generation)
            if c.episode.scheduler.anchor_source == "shortcut_idle":
                c.episode.scheduler.disarm(preserve_heartbeat=True)

    def cancel(self):
        self.closed = True
        self.inbox.gestures.pop(self.key, None)
        self.inbox.releases.pop(self.key, None)
        self._detach()

    async def material(self, *, text=None, picture=None, source=None, error=None, mode=None):
        if self.ready or self.closed:
            return
        self.mode = mode
        self.ready = True
        self.text, self.picture, self.source = text, picture, source
        if error:
            self.failures.append(error)
        return await self.publish()

    async def publish(self):
        try:
            return await self._publish()
        except Exception:
            self.cancel()
            raise

    async def _publish(self):
        if self.closed or not self.ready or not self.released or self.waiting:
            return
        c = self.controller
        ep = c.episode
        if getattr(c, "shortcut_generation", 0) != self.scope[-2] or not c.state.listening:
            self.cancel()
            return
        if self.scope != self.inbox.scope(self.inbox.origin(self), text=True):
            self.cancel()
            return
        speech = "\n".join(self.voice)
        if not (self.text or speech or self.picture):
            self.cancel()
            if self.failures:
                raise ValueError("、".join(self.failures)+"，本次未发送")
            return "empty"
        if ep.closed:
            ep = c.episode = c._make_episode()
        await ep.ensure_episode()
        if self.closed:
            return
        self.cancel()
        if (not c.state.listening or ep is not c.episode or ep.episode_id != self.scope[1]
                or self.inbox.scope(self.inbox.origin(self), text=True) != self.scope):
            return
        ep._notify_user_activity()
        ep.scheduler.arm(time.monotonic(), wall_time=time.time(), turn_id=self.key, anchor_source="user_input")
        context = {}
        if speech:
            context["用户语音"] = speech
            if self.refinements:
                context["同次语音精修参考"] = list(self.refinements.values())
        if self.continued:
            context["接续已派发发言"] = self.continued
        if self.mode:
            context["采集方式"] = self.mode
        if self.failures:
            context["缺失材料"] = self.failures
        if self.picture:
            if not self.picture.get("selected_image"):
                self.picture["windows"] = [
                    {**window_source(row), "选区交集": row.get("intersection")}
                    for row in self.picture.get("windows", []) if isinstance(row, dict)]
            if not self.picture.get("windows"):
                context.setdefault("缺失材料", []).append("来源窗口不可用")
            self.picture["主动输入"] = context
            try:
                ep.region_input.enqueue(self.picture, None)
            except ValueError:
                if not speech or ep.ledger.has_screen_capture(self.key):
                    raise
                context.setdefault("缺失材料", []).append("图片未能入账")
                context["来源设备"] = self.device
                if self.picture.get("windows"):
                    context["关联窗口"] = self.picture["windows"]
                ep.region_input.enqueue_text(self.key, "", None, context=context)
        else:
            context["来源设备"] = self.device
            if self.source:
                context["来源窗口"] = self.source
            elif self.mode:
                context.setdefault("缺失材料", []).append("来源窗口不可用")
            ep.region_input.enqueue_text(self.key, self.text or "", None, context=context)
        self.published = True
        self.picture = self.text = self.source = None
        return "accepted"
