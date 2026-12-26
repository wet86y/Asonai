"""主识别流保持常开，只有准入窗口决定能否建立正式轮次。"""
from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass, field
from uuid import uuid4

from ..asr.protocol import AudioSegment
from ..asr.text import join_asr_segments
from ..asr.wake_match import TranscriptWake

logger = logging.getLogger(__name__)


@dataclass
class WakeSpan:
    """静默人声段。闭段只保留文字与在途作业归属，音频沿用采集缓存。"""
    start: int
    targets: tuple[str, ...]
    epoch: int
    end: int | None = None
    rows: list = field(default_factory=list)
    job: str = ""
    segment: dict | None = None


def needs_reply(text: str) -> bool:
    """兼容没有显式追问标记的旧响应。"""
    return bool(re.search(r"[?？]|(?:请|麻烦)(?:你)?(?:告诉我|提供|补充|确认|选择|说一下)|(?:吗|呢|么)[。！! ]*$", text))


class DialogueMixin:
    def configure_text_wake(self, settings, matcher=None):
        self.wake_keywords = tuple(settings.keywords or (settings.keyword,))
        self.wake_keyword = settings.keyword
        self.text_wake = matcher or TranscriptWake(
            self.wake_keywords, threshold=getattr(settings, "phonetic_threshold", 0.85))
        if getattr(self, "hotwords", None) is not None:
            self.hotwords.set_wake(self.wake_keywords)
        self.wake_enabled = self.wake_always_on = self.state.wake_always_on = True
        self.episode.defer_silence_until_output = True
        self.episode.dialogue_windows = True
        if not getattr(self, "_wake_seed", None):
            self._clear_wake_spans()
        if self.state.silenced:
            self._wake_floor = getattr(self._last_frame, "end_sample", 0)
            self._activation_generation += 1

    def _clear_wake_spans(self):
        self._wake_rows = []
        self._wake_spans = {}
        self._wake_echo = []
        self._wake_selected = None

    def reset_admission(self, floor=0):
        self._activation_generation += 1
        self._clear_wake_spans()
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

    def _observe_quiet_audio(self, frame, spans, echo):
        """沿用已经取得的语音活动边界。静音帧不创建作业。"""
        floor = getattr(self, "_wake_floor", 0)
        if echo:
            if self._wake_echo and self._wake_echo[-1][1] == frame.start_sample:
                self._wake_echo[-1] = (self._wake_echo[-1][0], frame.end_sample)
            else:
                self._wake_echo.append((frame.start_sample, frame.end_sample))
        onset = self._speech_start_sample
        if not spans and onset is None:
            return
        for start, end in [*spans, (onset, None)]:
            if start is None or (end is not None and end <= floor):
                continue
            start = max(start, floor)
            span = self._wake_spans.get(start)
            if span is None:
                targets = getattr(getattr(self, "hotwords", None), "targets", ())
                span = self._wake_spans[start] = WakeSpan(start, targets, self._dual_epoch)
                span.rows = [row for row in self._wake_rows if row.end_sample > start
                             and (end is None or row.start_sample < end)]
                self._wake_rows.clear()
                # 复用连续转写的采样历史范围，过期的段不再拥有开窗权。
                cutoff = frame.end_sample - 120 * 16000
                self._wake_spans = {a: s for a, s in self._wake_spans.items()
                                    if s.end is None or s.end >= cutoff}
                self._wake_echo = [(a, b) for a, b in self._wake_echo if b > cutoff]
            if end is None or span.end is not None:
                continue
            span.end = end
            if not self.audio_enhancements.dual_pass or span.epoch != self._dual_epoch or end <= start:
                continue
            pcm = bytearray()
            cursor = start
            for item in self._recent:
                left, right = max(start, item.start_sample), min(end, item.end_sample)
                if left >= right:
                    continue
                if left != cursor:
                    break
                pcm.extend(item.pcm[(left-item.start_sample)*2:(right-item.start_sample)*2])
                cursor = right
            if cursor != end or not self._mask_wake_echo(pcm, start, self._wake_echo):
                continue
            span.job = "quiet-" + uuid4().hex
            span.segment = {"start_sample": start, "end_sample": end, "revision": 1, "text": None}
            self._queue_asr(AudioSegment(span.job, bytes(pcm), span.job, start, end, hotwords=span.targets))

    @staticmethod
    def _mask_wake_echo(pcm, start, excluded):
        """只让近端语音进入离线识别，置零保持原采样位置。"""
        length = remaining = len(pcm) // 2
        for a, b in excluded:
            left, right = max(0, a - start), min(length, b - start)
            if right > left:
                pcm[left*2:right*2] = bytes((right-left)*2)
                remaining -= right - left
        return remaining > 0

    def _quiet_result(self, message):
        job = message.get("turn_id")
        span = next((s for s in self._wake_spans.values() if s.job == job), None)
        if (not span or not span.segment or span.epoch != self._dual_epoch or span.segment["text"]
                or getattr(self._last_frame, "end_sample", 0) - span.end > 120 * 16000
                or span.segment.get("failed") or message.get("segment_id") != job
                or message.get("parent_turn_id", job) != job or message.get("revision", 1) != 1):
            return
        text = message.get("text")
        if message["type"] == "asr.refinement_failed" or not isinstance(text, str) or not text.strip():
            span.segment["failed"] = True
            return
        if (message.get("start_sample"), message.get("end_sample")) != (span.start, span.end):
            return
        span.segment["text"] = text.strip()
        span.segment["elapsed_ms"] = message.get("elapsed_ms")
        if self.state.silenced:
            self._match_wake(span, text.strip(), span.start, span.end, offline=True)

    def observe_wake_rows(self, rows):
        for row in rows:
            floor = getattr(self, "_wake_floor", 0)
            if not self.state.silenced or row.end_sample <= floor:
                continue
            span = next((s for s in reversed(self._wake_spans.values())
                         if s.start < row.end_sample and (s.end is None or s.end > row.start_sample)), None)
            parts = span.rows if span else self._wake_rows
            if not span and parts and row.start_sample - parts[-1].end_sample > self.vad_end_silence_ms * 16:
                parts.clear()
            parts.append(row)
            parts.sort(key=lambda part: part.start_sample)
            text = join_asr_segments([part.text for part in parts])
            self._match_wake(span, text, span.start if span else max(floor, parts[0].start_sample),
                             parts[-1].end_sample)

    def _match_wake(self, span, text, start, end, *, offline=False):
        if not self.state.listening or not self.state.assistant_enabled or not self.state.silenced:
            return
        hit = self.text_wake.accept(text)
        if hit is None:
            return
        logger.info("转写唤醒 来源=%s 起止采样=%d..%d 匹配分数=%.3f",
                    "闭段精修" if offline else "主流式", start, end, hit.score)
        self.state.silenced = False
        self._clear_emotion_background()
        self._quiet_request = None
        self._activation_generation += 1
        self._wake_floor = end
        self._speech_samples = max(0, span.end - start) if span and span.end is not None else 0
        self._wake_selected = span
        self._wake_spans = {start: span} if span else {}
        self._wake_rows = []
        remainder = text[:hit.start] + text[hit.end:]
        for pattern in self.text_wake.patterns.values():
            remainder = pattern.sub("", remainder)
        addressed = bool(remainder.strip(" ，。！？、,.!?"))
        isolated = not addressed and ((not span and not getattr(self, "_vad_speech_active", False))
                                      or (span is not None and span.end is not None and end >= span.end))
        self._wake_call = "" if addressed else text
        self._wake_seed = None if isolated else (start, end, text)
        self._recent = type(self._recent)(f for f in self._recent if f.end_sample > start)
        self._ensure_speaker_policy()
        self.speaker_policy.activate("kws")
        if self.quiet_policy is not None:
            self.quiet_policy.user_interaction = True
        self._track(asyncio.create_task(self._announce_wake(self._activation_generation, isolated)))
        if isolated:
            self._clear_wake_spans()

    async def _announce_wake(self, generation, isolated):
        if generation != self._activation_generation or not self.state.listening:
            return
        await self._state_event(self.state.state, listening=True)
        if generation != self._activation_generation or not self.state.listening:
            return
        if isolated:
            await self._on_kws_activated(f"wake-{uuid4().hex}", generation)
        else:
            await self.episode.arm_silence_window()

    def _adopt_wake_span(self, ws, sub_id):
        span = self._wake_selected
        ws.wake_call = self._wake_call
        if span:
            ws.refinement_targets = span.targets
            ws.wake_echo = self._wake_echo
            if span.end is not None:
                ws.wake_end = span.end
                ws.refinement_ranges.append((span.start, span.end))
                if span.segment and span.epoch == self._dual_epoch:
                    if span.segment.get("elapsed_ms") is not None:
                        ws.timings["paraformer_refine_ms"] = span.segment["elapsed_ms"]
                    stream = self._enhancement_streams[sub_id]
                    self._enhancement_streams[span.job] = {
                        **stream, "parent": span.job, "segments": {span.job: span.segment}}
                else:
                    ws.refinement_gap = True
            elif self._speech_start_sample is not None and self._speech_start_sample <= span.start:
                self._enhancement_start = span.start
        self._clear_wake_spans()

    @staticmethod
    def _only_wake_call(ws, text):
        call = getattr(ws, "wake_call", "")
        return bool(call and text.strip(" ，。！？、,.!?") == call.strip(" ，。！？、,.!?"))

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
