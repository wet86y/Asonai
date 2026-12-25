"""用户主动输入按手势入账，文字和框选可独立派发或与语音同轮交付。"""
from __future__ import annotations


class RegionInput:
    def __init__(self, episode):
        self.episode = episode
        self.pending = {}
        self.active = []
        self.delivered = False

    def enqueue(self, packet, turn_id):
        ep = self.episode
        key = packet["capture_id"]
        if ep.ledger.has_screen_capture(key):
            return
        if ep.context_limited or sum("text" not in p for p in self.pending.values()) >= 16:
            raise ValueError("当前会话暂时无法接收更多框选。")
        stored = ep.ledger.store_screen_capture(packet, ep.episode_id, turn_id or "")
        self.pending[key] = stored
        self.publish(stored)
        if ep.queue.empty():
            ep.queue.put_nowait(True)
        ep._ensure_runner()

    def enqueue_text(self, key, value, turn, *, context=None):
        ep = self.episode
        if key in self.pending or ep.ledger.has_manual_text(key):
            return False
        packet = dict(capture_id=key, text=value, turn_id=turn or "", context=context)
        self.pending[key] = packet
        self.status(packet, "待发送")
        ep.ledger.project_manual_text(key, turn or key, value, context=context)
        mailbox = ep.floating_display.runtime.root_mailbox
        if mailbox is not None:
            mailbox.trigger("voice_request", key)
        if ep.queue.empty():
            ep.queue.put_nowait(True)
        ep._ensure_runner()
        return True

    def status(self, packet, status):
        ep = self.episode
        if "text" not in packet:
            ep.ledger.update_screen_status(packet, status)
            return
        key = packet["capture_id"]
        ep.ledger.conversation.append("user_turn", conversation_id=ep.episode_id,
            turn_id=packet["turn_id"] or key,
            text_input={"id": key, "status": status,
                        "text": "\n".join(filter(None, [packet["text"], (packet.get("context") or {}).get("用户语音")]))})

    def publish(self, packet):
        ep = self.episode
        if ep.ledger.project_screen_capture_to_root(packet):
            mailbox = ep.floating_display.runtime.root_mailbox
            if mailbox is not None:
                mailbox.trigger("voice_request", packet["capture_id"])

    async def dispatch(self, *, standalone):
        ep = self.episode
        if ep.active_request is not None or ep._dispatch_task is not None or ep.recovery_queue or ep.context_limited:
            return
        if "LLM_RETRY" in ep.pending:
            if standalone and self.active and ep._dispatch_allowed(explicit_selection=True):
                # 传输重试复用原请求身份与材料。
                packet = self.active[0]
                if getattr(ep, "_transport_retry_source_turn_id", None) == (packet["turn_id"] or packet["capture_id"]):
                    ep.pending.discard("LLM_RETRY")
                    if not await ep._start_dispatch({"LLM_RETRY"}, region=packet):
                        ep.pending.add("LLM_RETRY")
            return
        for packet in tuple(self.pending.values()):
            turn_id = packet["turn_id"]
            if standalone != (not turn_id):
                continue
            if "text" not in packet and not ep.ledger.screen_capture.config.enabled:
                self.status(self.pending.pop(packet["capture_id"]), "未发送")
                continue
            await ep._start_dispatch({"REGION_SELECTION" if standalone else "REGION_ATTACHMENT"}, region=packet)
            return

    def freeze(self, turn_id, kinds, context, recovery):
        if recovery or "LLM_RETRY" in kinds:
            return
        selected = (context or {}).get("region_selection")
        voice = bool({"USER_SEGMENT_UPDATED", "USER_INPUT_FINALIZED", "USER_INPUT_REFINED",
                      "USER_INPUT_RELEASED_BATCH"}.intersection(kinds))
        self.active = []
        self.delivered = False
        for key, packet in tuple(self.pending.items()):
            if key == selected or (voice and turn_id and packet["turn_id"] == turn_id):
                if "text" in packet:
                    self.episode.ledger.commit_manual_text(packet)
                elif self.episode.ledger.screen_capture.config.enabled:
                    self.publish(packet)
                    self.episode.ledger.commit_screen_capture(packet)
                else:
                    self.status(self.pending.pop(key), "未发送")
                    continue
                self.active.append(self.pending.pop(key))

    def accepted(self):
        if not self.delivered:
            for packet in self.active:
                self.status(packet, "已发送")
            self.delivered = True

    def settle(self, outcome):
        if not self.delivered:
            for packet in self.active:
                self.status(packet, "已发送" if outcome == "completed" else "发送失败")
        self.active.clear()
        self.delivered = False

    def pause(self):
        """保存文字与图片编号，图片原件由会话账本持有。"""
        packets = [*self.active, *self.pending.values()]
        saved = [dict(p) if "text" in p else {"capture_id": p["capture_id"]} for p in packets]
        self.pending.clear()
        self.active.clear()
        self.delivered = False
        return saved

    def resume(self, saved):
        ep = self.episode
        missing = []
        for item in saved:
            key = item["capture_id"]
            packet = item if "text" in item else ep.ledger.resume_screen_capture(key, ep.episode_id)
            if packet is None:
                missing.append(item)
                continue
            self.pending.setdefault(key, packet)
        if self.pending:
            if ep.queue.empty():
                ep.queue.put_nowait(True)
            ep._ensure_runner()
        return missing

    def clear(self, turn_id=None):
        for key, packet in tuple(self.pending.items()):
            if turn_id is None or turn_id == packet["turn_id"]:
                self.status(self.pending.pop(key), "未发送")
