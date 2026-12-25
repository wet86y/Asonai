"""主识别流保持常开，只有准入窗口决定能否建立正式轮次。"""
from __future__ import annotations

import asyncio
import re
from uuid import uuid4

from ..asr.wake_match import TranscriptWake


def needs_reply(text: str) -> bool:
    """兼容没有显式追问标记的旧响应。"""
    return bool(re.search(r"[?？]|(?:请|麻烦)(?:你)?(?:告诉我|提供|补充|确认|选择|说一下)|(?:吗|呢|么)[。！! ]*$", text))


class DialogueMixin:
    def configure_text_wake(self, settings, matcher=None):
        self.wake_keywords = tuple(settings.keywords or (settings.keyword,))
        self.wake_keyword = settings.keyword
        self.text_wake = matcher or TranscriptWake(self.wake_keywords)
        self.wake_enabled = self.wake_always_on = self.state.wake_always_on = True
        self.episode.defer_silence_until_output = True
        self.episode.dialogue_windows = True
        self._wake_rows = []  # 只保留跨块匹配所需的最近增量。

    def reset_admission(self, floor=0):
        self._activation_generation += 1
        self._wake_rows = []  # 只保留跨块匹配所需的最近增量。
        self._wake_floor = floor
        self._wake_seed = None
        self._dialogue_turn = None
        self.text_wake.reset()

    async def set_silenced(self, value: bool, *, cause="manual"):
        if not self.state.listening or not self.state.assistant_enabled or value == self.state.silenced:
            return False
        self.state.silenced = value
        self.reset_admission(getattr(self._last_frame, "end_sample", 0))
        self._recent.clear()
        self._clear_emotion_background()
        episode = self.episode
        if self.quiet_policy is not None:
            if (value and self.quiet_policy.user_interaction
                    and (episode.active_request_identity or self._output_is_busy())):
                # 开关只影响新发言。已开始的回复仍属本次交互，播放结束后再恢复时段策略。
                self._track(asyncio.create_task(self._finish_quiet_reply(
                    episode, self._activation_generation, episode.active_request_identity)))
            else:
                self.quiet_policy.user_interaction = not value
        if value:
            self._quiet_request = episode.active_request_identity
            self._quiet_turns = set(episode._input_changes)
            if episode.active_request_source_turn_id:
                self._quiet_turns.add(episode.active_request_source_turn_id)
            episode.scheduler.disarm()
            if self.workspace is not None and not self.workspace.history_committed:
                turn_id = self.workspace.turn_id
                if episode.active_request_source_turn_id != turn_id:
                    episode.discard_speaker_vetoed_input(turn_id)
                await self._cancel_turn(reason="silenced", record=False)
                await episode.speech_activity(None)
            if getattr(self.output, "playback_hold_active", False):
                self.output.release_held()
        else:
            self._quiet_request = None
            self._ensure_speaker_policy()
            self.speaker_policy.activate("manual" if cause == "manual" else "system")
            if cause == "manual":
                await episode.arm_silence_window(f"manual-{uuid4().hex}", anchor_source="manual_start")
        await self._state_event(self.state.state, listening=self.state.listening)
        return True

    async def _finish_quiet_reply(self, episode, generation, identity):
        while (self.state.listening and self.state.silenced and self.episode is episode
               and self._activation_generation == generation):
            if not self._output_is_busy() and (identity is None or episode.active_request_identity != identity):
                self.quiet_policy.user_interaction = False
                return
            await asyncio.sleep(.025)

    def observe_wake_rows(self, rows):
        # 先同步开窗，后续状态广播和正常唤醒应答都不占用采集线程。
        if not self.state.listening or not self.state.assistant_enabled or not self.state.silenced:
            return
        for row in rows:
            floor = getattr(self, "_wake_floor", 0)
            if row.end_sample <= floor:
                continue
            # 补读可能晚于下一块普通增量。按采样顺序拼接，直接命中不等待补读。
            self._wake_rows.append(row)
            self._wake_rows.sort(key=lambda part: part.start_sample)
            remaining = max((len(w) * 2 for w in self.wake_keywords), default=1)
            first = len(self._wake_rows) - 1
            while first > 0 and remaining > 0:
                previous, current = self._wake_rows[first - 1:first + 1]
                if current.start_sample - previous.end_sample > self.vad_end_silence_ms * 16:
                    break
                remaining -= len(previous.text)
                first -= 1
            del self._wake_rows[:first]
            text = "".join(part.text for part in self._wake_rows)
            hit = self.text_wake.accept(text)
            if hit is None:
                continue
            row = self._wake_rows[-1]
            self._wake_rows.clear()
            self.state.silenced = False
            self._clear_emotion_background()
            self._quiet_request = None
            self._activation_generation += 1
            self._wake_floor = row.end_sample
            suffix = text[hit.end:].lstrip(" ，。！？、,.!?")
            start = max(floor, row.start_sample)
            self._wake_seed = (start, row.end_sample, suffix)
            self._recent = type(self._recent)(f for f in self._recent if f.end_sample > start)
            self._ensure_speaker_policy()
            self.speaker_policy.activate("kws")
            if self.quiet_policy is not None:
                self.quiet_policy.user_interaction = True
            self._track(asyncio.create_task(self._announce_wake(self._activation_generation, suffix)))
            return

    async def _announce_wake(self, generation, suffix):
        if generation != self._activation_generation or not self.state.listening:
            return
        await self._state_event(self.state.state, listening=True)
        if generation != self._activation_generation or not self.state.listening:
            return
        if suffix:
            await self.episode.arm_silence_window()
        else:
            await self._on_kws_activated(f"wake-{uuid4().hex}", generation)

    def settle_dialogue(self, payload):
        revised = payload.get("revision_request_id")
        source = payload.get("revision_source_turn_id") or payload.get("turn_id")
        if (self.state.dialogue_mode != "wake" or self.state.silenced
                or not self.state.listening or payload.get("late_delivery")
                or payload.get("status") != "completed"
                or (not revised and payload.get("prompt_kind") == "kws_wake")
                or str(source or "").startswith("wake-")):
            return
        generation = self._activation_generation
        turn = getattr(self, "_dialogue_turn", None)
        if turn and payload.get("user_response") and source != turn:
            return
        episode = self.episode
        identity = (payload.get("conversation_id"), revised or payload.get("request_id"))
        self._settling_dialogue = identity

        async def settled():
            while (self.state.listening and generation == self._activation_generation
                   and episode is self.episode and self.state.dialogue_mode == "wake"
                   and self._settling_dialogue == identity):
                if self.workspace is not None or episode.user_speaking is True or turn != getattr(self, "_dialogue_turn", None):
                    return
                if self._output_is_busy() or episode.active_request_identity is not None:
                    await asyncio.sleep(0.025)
                    continue
                if episode._input_changes or episode.region_input.pending:
                    return
                question = getattr(episode, "reply_expected", {}).get(identity)
                if question is None:
                    question = needs_reply(str(payload.get("text") or ""))
                clarification = getattr(self.history, "current_clarification", None)
                if not question and not (callable(clarification) and clarification()):
                    await self.set_silenced(True, cause="settled")
                return

        self._track(asyncio.create_task(settled(), name="settle-dialogue"))
