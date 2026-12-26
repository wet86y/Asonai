"""用户总开关独立于设备切换、维护暂停和会话归档。"""
from __future__ import annotations

import asyncio
import json
import logging
from uuid import uuid4

from ..paths import atomic_json
from ..core.events import event

logger = logging.getLogger(__name__)


class AssistantRuntimeMixin:
    def _load_assistant(self):
        self._assistant_file = self._session_root / "assistant.json"
        self._assistant_lock = asyncio.Lock()
        self._paused_work = {}
        self._power_retry = None
        try:
            data = json.loads(self._assistant_file.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or type(data.get("enabled")) is not bool:
                raise ValueError("助手开关记录无效")
            self.state.assistant_enabled = data["enabled"]
            self.state.dialogue_mode = "wake" if data.get("mode") == "wake" else "continuous"
            if isinstance(data.get("work"), dict):
                self._paused_work = data["work"]
        except FileNotFoundError:
            pass
        except (ValueError, OSError):
            logger.exception("无法恢复上一次助手开关状态")
            self.state.assistant_enabled = False

    def _save_assistant(self):
        atomic_json(self._assistant_file, {"enabled": self.state.assistant_enabled,
                    "mode": self.state.dialogue_mode, "work": self._paused_work})

    async def set_dialogue(self, mode=None, silenced=None):
        if mode is not None and mode not in ("continuous", "wake"):
            return False
        if silenced is not None and type(silenced) is not bool:
            return False
        if mode is not None and mode != self.state.dialogue_mode:
            self.state.dialogue_mode = mode
            self._save_assistant()
            if self.controller and self.state.listening:
                if mode == "wake" and (self.controller.workspace or self.controller._output_is_busy()
                                       or self.controller.episode.active_request_identity):
                    return await self._publish_dialogue()
                silenced = mode == "wake"
            else:
                self.state.silenced = mode == "wake"
        if silenced is not None and self.controller and self.state.assistant_enabled:
            await self.controller.set_silenced(silenced)
        return await self._publish_dialogue()

    async def _publish_dialogue(self):
        await self.bus.publish(self.snapshot())
        return True

    def _interrupt_assistant(self):
        controller = self.controller
        episode = getattr(controller, "episode", None)
        session = self.shadow_session
        # 新暂停不能复用上一次已确认的暂停回执，保留尚未交付的原始事项。
        voice = self.conversation.conversation_id
        # 换代后可能先收到重复关闭。只续存同一语音会话的事项，保留独立开关与模式。
        previous = self._paused_work if self._paused_work.get("voice") == voice else {}
        work = self._paused_work = {**previous, "voice": voice, "ticket": uuid4().hex}
        if session and getattr(session, "root_running", False):
            work.update(root=session.dsh_session_id, activation=session.activation_id)
        if episode and isinstance(getattr(episode, "inputs", None), dict):
            turns = dict(work.get("turns", {}))
            evidence = dict(work.get("evidence", {}))
            def preserve(turn):
                item = episode.inputs.get(turn, {})
                if not item.get("text"):
                    return
                turns[turn] = item["text"]
                evidence[turn] = {key: item[key] for key in (
                    "final", "refined_text", "transcript_updates", "input_revision", "occurred_at"
                ) if key in item}

            active = episode.active_request_source_turn_id
            kinds = getattr(episode, "active_request_kinds", None)
            user_request = not isinstance(kinds, set) or not kinds or bool(kinds.intersection({
                "USER_SEGMENT_UPDATED", "USER_INPUT_FINALIZED", "USER_INPUT_REFINED",
                "USER_INPUT_RELEASED_BATCH", "REGION_SELECTION", "REGION_ATTACHMENT", "LLM_RETRY"}))
            if episode.active_request_identity and user_request:
                frozen = getattr(episode, "_frozen_inputs", None)
                if isinstance(frozen, dict):
                    for turn in frozen:
                        preserve(turn)
                if active:
                    preserve(active)
            for turn in getattr(episode, "_input_changes", {}):
                if callable(episode.defer_user_turn) and episode.defer_user_turn(turn):
                    continue
                if not callable(episode.admit_user_turn) or episode.admit_user_turn(turn):
                    preserve(turn)
            pending = getattr(episode, "pending_voice_actions", None)
            if isinstance(pending, dict):
                for key, (sources, action) in pending.items():
                    for source in sources:
                        preserve(source)
                    work.setdefault("progress", {})[key] = {**action, "状态": "取证中断，按回执补全"}
            if turns:
                work["turns"] = turns
                if any(set(item) - {"final"} or item.get("final") is False for item in evidence.values()):
                    work["evidence"] = evidence
            region = getattr(episode, "region_input", None)
            if region and isinstance(region.pending, dict):
                packets = region.pause()
                if packets:
                    work["regions"] = [*work.get("regions", []), *packets]
            progress = getattr(episode, "action_progress", None)
            if (episode.active_request_identity and episode.active_request_identity == getattr(episode, "_actions_started_identity", None)
                    and isinstance(progress, dict) and progress):
                work["progress"] = {**progress, **work.get("progress", {})}
            elif isinstance(getattr(episode, "resumed_actions", None), dict):
                work["progress"] = {**episode.resumed_actions["progress"], **work.get("progress", {})}
            episode.close_input_scope()
            episode.cancel_active_request("assistant_off")
            episode.scheduler.disarm()
            for task in list(episode._background_tools):
                task.cancel()
            controller.output.request_cancel_all("stopped")
        compact = getattr(self, "_manual_compaction", None)
        if compact and not compact.done():
            compact.cancel()

    async def _continue_assistant(self):
        if not self.state.assistant_enabled:
            return
        session = self.shadow_session
        voice = self.conversation.conversation_id
        if self._paused_work and self._paused_work.get("voice") != voice:
            self._paused_work = {}
            self._save_assistant()
        work = self._paused_work
        # 关机期间清除旧会话会消耗续办票据，但复用的宿主绑定仍需单独解暂停。
        if session and getattr(session, "needs_power_sync", False) is True and not work.get("root"):
            work.update(voice=voice, ticket=work.get("ticket") or uuid4().hex, root=session.dsh_session_id)
        if not work:
            return
        if (work.get("turns") or work.get("regions")) and self.state.listening and self.controller:
            episode = self.controller.episode
            await episode.ensure_episode()
            if not self.state.assistant_enabled or self._paused_work is not work:
                return
            if work.get("progress"):
                episode.resumed_actions = {"turns": list(work.get("turns", {})),
                    "regions": [p["capture_id"] for p in work.get("regions", [])], "progress": work["progress"]}
            for turn, text in work.get("turns", {}).items():
                evidence = work.get("evidence", {}).get(turn, {})
                item = episode.inputs.setdefault(turn, {"text": text, "final": True, **evidence})
                item["resumed_admission"] = True
                if item.get("final") is False:
                    item["resumed_fragment"] = True
                episode.last_turn_id = turn
                episode._wake("USER_INPUT_FINALIZED" if item.get("final", True) else "USER_SEGMENT_UPDATED",
                              turn_id=turn)
            if work.get("regions"):
                missing = episode.region_input.resume(work["regions"])
                if missing:
                    work["regions"] = missing
                else:
                    work.pop("regions")
            for key in ("turns", "evidence", "progress"):
                work.pop(key, None)
            self._save_assistant()
        if work.get("root"):
            if not session or not hasattr(session, "continue_work"):
                raise RuntimeError("原后台会话尚未恢复")
            await session.continue_work(dict(work))
            if not self.state.assistant_enabled or self._paused_work is not work:
                return
            work.pop("root", None)
            work.pop("activation", None)
        if not work.get("turns") and not work.get("regions"):
            self._paused_work = {}
        self._save_assistant()

    def _retry_power_sync(self):
        """断连后在后台按原票据对账，同一进程也可恢复，不占用语音输入。"""
        if self._power_retry and not self._power_retry.done():
            return
        async def reconcile():
            delay = 0.5
            while self._paused_work and not getattr(self, "_closed", False):
                await asyncio.sleep(delay)
                async with self._assistant_lock:
                    work = self._paused_work
                    if not work or work.get("voice") != self.conversation.conversation_id:
                        return
                    try:
                        if self.state.assistant_enabled:
                            await self._continue_assistant()
                            if self.root_mailbox:
                                self.root_mailbox.notify()
                        elif self.shadow_session:
                            if work.get("pause_pending"):
                                await self.shadow_session.pause_work(work)
                                work.pop("pause_pending", None)
                                self._save_assistant()
                            if work.get("release_pending"):
                                await self.shadow_session.check_program_release(work)
                                self._save_assistant()
                        return
                    except Exception:
                        delay = min(15, delay * 2)
                        logger.warning("助手开关同步等待恢复", exc_info=True)
        self._power_retry = asyncio.create_task(reconcile(), name="assistant-power-sync")

    async def _resume_assistant(self, **kwargs):
        if not self.state.assistant_enabled:
            return
        await self.start_listening(**kwargs)
        try:
            await self._continue_assistant()
        except Exception:
            logger.exception("原会话续办尚未确认")
            self._retry_power_sync()
            await self.bus.publish(event("error", code="ASSISTANT_RESUME_PENDING",
                                         message="后台续办尚未确认，已保留原任务进度。", recoverable=True))
        if self.root_mailbox:
            self.root_mailbox.notify()

    async def set_assistant_enabled(self, enabled: bool, **kwargs):
        lease = kwargs.get("remote_lease")
        if lease is not None and not self.devices.accepts(lease):
            return
        if kwargs.get("expected_stop_revision", self._listen_stop_revision) != self._listen_stop_revision:
            return
        self.state.assistant_enabled = enabled
        if not enabled:
            self._interrupt_assistant()
            self.state.listening = False
            self._listen_resume_requested = False
        try:
            self._save_assistant()
        except OSError:
            logger.exception("总开关未能持久保存")
            await self.bus.publish(event("error", code="ASSISTANT_SAVE_FAILED",
                                         message="本次开关状态未能保存至磁盘。", recoverable=True))
        # 先发中断。开始操作可能正等待设备或会话锁，不能让停止在其后排队。
        if not enabled:
            pause = getattr(self.shadow_session, "pause_work", None)
            work = self._paused_work
            pending = [self.stop_listening()]
            if pause:
                pending.append(pause(work))
            stopping = asyncio.gather(*pending, return_exceptions=True)
        async with self._assistant_lock:
            if enabled:
                await self._resume_assistant(**kwargs)
            else:
                outcomes = await stopping
                if self._paused_work is work:
                    if pause and isinstance(outcomes[-1], BaseException):
                        work["pause_pending"] = True
                    if work.get("pause_pending") or work.get("release_pending"):
                        self._retry_power_sync()
                    self._save_assistant()
                if any(isinstance(item, BaseException) for item in outcomes) or work.get("release_pending"):
                    await self.bus.publish(event("error", code="ASSISTANT_STOP_UNCONFIRMED",
                        message="助手已关闭，部分设备或后台任务尚未确认停止。", recoverable=True))
            await self.bus.publish(self.snapshot())
