"""主动文字按松键归属。仅在原连接内重组完整正文。"""
import asyncio
import re
from .active_input import Gesture, selected_image, window_source
from .region_selection import InputScope


BODIES = {"text", "dib", "png"}


class TextInbox(InputScope):
    def __init__(self, runtime, connection_id, device=None):
        super().__init__(runtime, connection_id, device)
        self.pictures = None  # 同一连接的图片票据接收端。
        self.releases = {}
        self.gestures = {}

    @staticmethod
    def origin(gesture):
        return dict(generation=gesture.scope[0], conversation_id=gesture.scope[1])

    def close(self):
        for gesture in tuple(self.gestures.values()):
            gesture.cancel()
        self.releases.clear()

    def invalidate_if_stale(self):
        for gesture in tuple(self.gestures.values()):
            try:
                if gesture.scope == self.scope(self.origin(gesture), text=True):
                    continue
            except ValueError:
                pass
            gesture.cancel()
        for key, item in list(self.releases.items()):
            try:
                if self.scope(item["release"], text=True) == item["scope"]:
                    continue
            except ValueError:
                pass
            self.releases.pop(key, None)

    async def receive(self, payload):
        scope = self.scope(payload, text=True)
        cid, controller = scope[1], scope[-1]
        key, stage = payload.get("id"), payload.get("stage")
        fields = {"stage", "id", "generation", "conversation_id"}
        if stage in {"begin", "release"} and "device_time_us" in payload:
            fields.add("device_time_us")
        if stage == "release" and "held" in payload:
            fields.add("held")
        if "held" in payload and type(payload["held"]) is not bool:
            raise ValueError("按键状态无效")
        if stage in BODIES or stage == "position":
            if "source" in payload:
                fields.update(("source", "held"))
            if "mode" in payload:
                fields.add("mode")
        if stage == "picture":
            fields.add("material")
        if stage in BODIES:
            fields.update(("text", "index", "final"))
        if set(payload) != fields:
            raise ValueError("文字命令字段无效")
        if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
            raise ValueError("文字编号无效")
        gesture = self.gestures.get(key)
        item = self.releases.get(key)
        if (gesture and gesture.scope != scope) or (item and item["scope"] != scope):
            self.invalidate_if_stale()
            raise ValueError("主动输入所属窗口或监听代次已失效")
        # 正文期间只查本连接索引，首次登记和提交时才核对持久历史。
        if (not gesture and not item) or stage == "picture" or (stage in BODIES and payload.get("final") is True):
            ledger = self.runtime.history
            if key in controller.episode.region_input.pending or ledger.has_manual_text(key) or ledger.has_screen_capture(key):
                self.releases.pop(key, None)
                if gesture:
                    gesture.cancel()
                return "duplicate"
        if stage == "begin":
            if not gesture:
                gesture = self.gestures[key] = Gesture(self, key, scope)
                await gesture.begin(payload.get("device_time_us"))
            return
        if stage == "resume":
            if gesture:
                await gesture.resume()
            return
        if stage == "cancel":
            if gesture:
                await gesture.discard()
            self.releases.pop(key, None)
            return
        if stage == "release":
            if item:
                return
            if not gesture and ("device_time_us" in payload or "held" in payload):
                raise ValueError("本次主动输入已撤销")
            if gesture:
                await gesture.release(payload.get("device_time_us"), held=payload.get("held", True))
            self.releases.setdefault(key, dict(scope=scope, release=payload,
                turn=self.release_turn(controller), parts=[]))
            return
        if stage == "abort":
            self.releases.pop(key, None)
            if gesture:
                return await gesture.material(error="选区读取失败")
            return
        if stage == "picture" and gesture and item and self.pictures is not None:
            self.releases.pop(key)
            try:
                image_scope = self.scope(payload)
                picture = await self.pictures.consume_picture(payload, image_scope)
            except (ValueError, OSError, SyntaxError, RuntimeError):
                self.pictures.discard_upload(key)
                return await gesture.material(error="无法取得所选图片")
            return await gesture.material(picture=picture)
        if stage == "position" and gesture and item:
            self.releases.pop(key, None)
            return await gesture.material(source=window_source(payload.get("source")),
                                          mode="输入位置" if payload.get("held") else "无选区")
        if stage not in BODIES or item is None or item["scope"] != scope:
            raise ValueError("文字缺少原窗口的松键记录")
        if item.setdefault("format", stage) != stage:
            raise ValueError("材料格式冲突")
        parts = item["parts"]
        index, text, final = (payload.get(k) for k in ("index", "text", "final"))
        if (type(index) is not int or not 0 <= index <= len(parts) or not isinstance(text, str)
                or type(final) is not bool or (index < len(parts) and (parts[index] != text or final))):
            self.releases.pop(key, None)
            raise ValueError("文字分片不连续或冲突")
        if not text.isascii():
            try:
                text.encode("utf-8")
            except UnicodeEncodeError as error:
                self.releases.pop(key, None)
                raise ValueError("文字分片编码不完整") from error
        if index == len(parts):
            parts.append(text)
        if not final:
            return
        self.releases.pop(key)
        value = "".join(parts)
        if gesture:
            source = window_source(payload.get("source"))
            if stage in {"dib", "png"}:
                try:
                    image_scope = self.scope(payload)
                    picture = await asyncio.to_thread(selected_image, key, value, gesture.device, source, stage)
                    if image_scope != self.scope(payload):
                        raise ValueError("图片所属设备或会话已变化")
                except (ValueError, OSError, SyntaxError, RuntimeError):
                    return await gesture.material(error="无法取得所选图片", source=source)
                return await gesture.material(picture=picture)
            mode = "可编辑区域全文" if payload.get("mode") == "full" else "选中文字"
            return await gesture.material(text=value, source=source, mode=mode)
        if stage in {"dib", "png"}:
            raise ValueError("所选图片缺少手势")
        if not value:
            return "empty"
        if controller.episode.closed:
            controller.episode = controller._make_episode()
        ep = controller.episode
        await ep.ensure_episode()
        if scope != self.scope(payload, text=True) or ep is not controller.episode or ep.closed or ep.episode_id != cid:
            raise ValueError("文字所属会话已切换")
        if not ep.region_input.enqueue_text(key, value, item["turn"]):
            return "duplicate"
        return "accepted"
