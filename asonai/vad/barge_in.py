from __future__ import annotations

from dataclasses import dataclass
from collections import deque
import logging
import time
from typing import Any
from uuid import uuid4

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class BargeInDecision:
    candidate: bool
    confirmed: bool
    duration_ms: int
    reason: str
    speech_started_at: float | None = None
    speech_ended_at: float | None = None
    discarded_duration_ms: int = 0
    evidence_runs_ms: tuple[tuple[int, int, bool], ...] = ()


class BargeInGate:
    """Confirm sustained near-end speech before interrupting playback."""

    MAX_GAP_US = 60_000  # 连续缺失上限（微秒）
    WINDOW_US = 1_000_000  # 滚动观察窗口（微秒）
    MAX_INVALID_US = 200_000  # 窗内无效帧上限（微秒）

    def __init__(self, *, min_speech_ms: int = 500, enabled: bool = True) -> None:
        if min_speech_ms <= 0:
            raise ValueError("min_speech_ms must be positive")
        self.min_speech_ms = min_speech_ms  # min_speech_ms（播放打断最短有效人声毫秒数）：独立于普通输入门槛。
        self.enabled = enabled
        self._started_at: float | None = None
        self._last_at: float | None = None
        self._last_was_speech = False
        self._valid_speech_us = 0
        self._confirmed = False
        # History is diagnostic only. Delayed FSMN events never earn past
        # voice credit; confirmation starts when the candidate is observed.
        self._voice_history: deque[tuple[float, bool]] = deque(maxlen=128)
        self._evidence_identity: Any = None
        self._reference_generation = None
        self._invalid: deque[tuple[int, int]] = deque()  # 窗口内缺失区间，单位为微秒。
        self._gap_us = 0
        self._window_us = 0
        self._clock_anchor = None
        self.candidate_id = None  # 打断候选编号
        self._transition = None

    @property
    def confirmed(self) -> bool:
        return self._confirmed

    @property
    def candidate_started_at(self) -> float | None:
        return self._started_at

    def reset(self, reason="lifecycle") -> None:
        self._reset_candidate(reason)
        self._voice_history.clear()
        self._evidence_identity = None
        self._reference_generation = None
        self._clock_anchor = None

    def _trace(self, transition: str, reason: str | None = None) -> None:
        if self.candidate_id is None or (self._transition == transition and transition != "reference_changed"):
            return
        self._transition = transition
        logger.info("barge.transition=%s candidate_id=%s valid_speech_ms=%d invalid_gap_ms=%d "
                    "invalid_window_ms=%d reset_reason=%s reverse_generation=%s",
                    transition, self.candidate_id, self._valid_speech_us // 1000,
                    self._gap_us // 1000, self._window_us // 1000, reason, self._reference_generation)

    def _reset_candidate(self, reason="speech_boundary") -> None:
        self._trace("reset", reason)
        self.candidate_id = None
        self._transition = None
        self._invalid.clear()
        self._window_us = self._gap_us = 0
        self._started_at = None
        self._last_at = None
        self._last_was_speech = False
        self._valid_speech_us = 0
        self._confirmed = False

    def prime(self, started_at: float) -> None:
        """Seed a candidate from a sample-indexed VAD onset."""

        self._reset_candidate("prime")
        self.candidate_id = uuid4().hex
        self._started_at = started_at
        self._last_at = started_at
        self._last_was_speech = True
        self._valid_speech_us = 0
        self._confirmed = False

    def _ended_decision(self, current: float, ended_at: float | None, reason="speech_ended") -> BargeInDecision:
        started_at = self._started_at
        end = min(current, ended_at) if ended_at is not None else current
        runs: list[tuple[int, int, bool]] = []
        if started_at is not None:
            for (previous_at, previous_voice), (at, voice) in zip(self._voice_history, list(self._voice_history)[1:]):
                lower, upper = max(previous_at, started_at), min(at, end)
                if upper <= lower:
                    continue
                begin_ms = round((lower - started_at) * 1000)
                end_ms = round((upper - started_at) * 1000)
                valid = previous_voice and voice
                if runs and runs[-1][1] == begin_ms and runs[-1][2] == valid:
                    runs[-1] = (runs[-1][0], end_ms, valid)
                else:
                    runs.append((begin_ms, end_ms, valid))
        duration = round(self._valid_speech_us / 1000)
        self._reset_candidate(reason)
        return BargeInDecision(False, False, 0, reason, started_at, end,
                               duration, tuple(runs))

    def _missing(self, current: float, reason: str) -> BargeInDecision:
        """缺失帧只占用容错额度。恢复帧不得补记横跨缺口的时间。"""
        if self._started_at is None or self._last_at is None:
            return BargeInDecision(False, False, 0, reason)
        end = round(current * 1_000_000)
        begin = round(self._last_at * 1_000_000)
        if end > begin:
            if self._invalid and self._invalid[-1][1] == begin:
                self._invalid[-1] = (self._invalid[-1][0], end)
            else:
                self._invalid.append((begin, end))
            self._gap_us += end - begin
        self._update_window(end)
        if self._gap_us > self.MAX_GAP_US or self._window_us > self.MAX_INVALID_US:
            return self._ended_decision(current, None, reason)
        self._last_at = current
        self._confirmed = self._last_was_speech = False
        self._trace("paused", reason)
        return BargeInDecision(True, False, round(self._valid_speech_us / 1000), reason, self._started_at)

    def _update_window(self, end: int) -> None:
        cutoff = end - self.WINDOW_US
        while self._invalid and self._invalid[0][1] <= cutoff:
            self._invalid.popleft()
        self._window_us = sum(stop - max(start, cutoff) for start, stop in self._invalid)

    def feed(
        self,
        activity: Any,
        *,
        now: float | None = None,
        near_voice: bool | None = None,
        protected_available: bool = True,
        speech_started_at: float | None = None,
        speech_ended_at: float | None = None,
        evidence_identity: Any = None,
        reference_generation: int | None = None,  # 回声参考代次，独立于采集流及播放事务
        end_sample: int | None = None,  # 当前帧末尾采样位置（16 千赫）
        speech_boundaries: tuple[tuple[str, float], ...] = (),
    ) -> BargeInDecision:
        current = time.monotonic() if now is None else now
        is_speech = bool(getattr(activity, "is_speech", False))
        started = bool(getattr(activity, "speech_started", False))
        ended = bool(getattr(activity, "speech_ended", False))
        if not self.enabled:
            return BargeInDecision(False, False, 0, "disabled")
        if evidence_identity != self._evidence_identity:
            self.reset("stream_or_playback_changed")
            self._evidence_identity = evidence_identity
        if end_sample is not None:
            if self._clock_anchor is None:
                self._clock_anchor = (end_sample, current)
            sample, at = self._clock_anchor
            sampled = at + (end_sample - sample) / 16000
            # 边界和计时必须在同一采样时钟下，避免宿主调度抖动改变定位。
            offset = sampled - current
            if speech_started_at is not None:
                speech_started_at += offset
            if speech_ended_at is not None:
                speech_ended_at += offset
            if speech_boundaries:
                speech_boundaries = tuple((kind, event_at + offset) for kind, event_at in speech_boundaries)
            current = sampled
        if self._reference_generation != reference_generation:
            # 保留讲话起点及候选归属，旧参考的保护证据不得带入新代次。
            self._trace("reference_changed", "reference_changed")
            self._valid_speech_us = 0
            self._confirmed = self._last_was_speech = False
            self._voice_history.clear()
            self._reference_generation = reference_generation
        valid = protected_available and near_voice is True
        self._voice_history.append((current, valid))
        while self._voice_history and self._voice_history[0][0] < current - 2.0:
            self._voice_history.popleft()
        if not valid:
            reason = ("protected_audio_unavailable" if not protected_available else
                      "near_voice_unknown" if near_voice is None else "not_near_voice")
            if ended or started or speech_boundaries:
                return self._ended_decision(current, speech_ended_at, reason)
            return self._missing(current, reason)
        if self._invalid:
            self._update_window(round(current * 1_000_000))
        if self._gap_us:
            self._trace("resumed")
            self._gap_us = 0
        if speech_boundaries:
            confirmed = None
            decision = BargeInDecision(False, False, 0, "silence")
            index = 0
            while index < len(speech_boundaries):
                kind, at = speech_boundaries[index]
                index += 1
                if kind == "end":
                    decision = self._ended_decision(current, at)
                    continue
                self._reset_candidate()
                end = None
                if index < len(speech_boundaries) and speech_boundaries[index][0] == "end":
                    end = speech_boundaries[index][1]
                    index += 1
                decision = self._feed_window(
                    is_speech=end is None, started=True, ended=end is not None,
                    current=current, near_voice=near_voice,
                    speech_started_at=at, speech_ended_at=end,
                )
                if decision.confirmed:
                    confirmed = decision
                if end is not None:
                    self._reset_candidate()
            return confirmed or decision
        if started and self._started_at is not None:
            self._reset_candidate("new_speech")
        return self._feed_window(
            is_speech=is_speech, started=started, ended=ended,
            current=current, near_voice=near_voice,
            speech_started_at=speech_started_at, speech_ended_at=speech_ended_at,
        )

    def _feed_window(self, *, is_speech, started, ended, current, near_voice,
                     speech_started_at, speech_ended_at) -> BargeInDecision:
        if started and speech_started_at is not None and self._started_at is None:
            lower = min(current, speech_started_at)
            # Keep the sampled onset for playback positioning, independently
            # of the 500 ms confirmation clock. Never back-credit history.
            self._started_at = lower
            self._last_at = current
            self._last_was_speech = is_speech and near_voice is True
            self._valid_speech_us = 0
        if ended and not is_speech:
            return self._ended_decision(current, speech_ended_at)
        if started and self._started_at is None:
            self._started_at = current
            self._last_at = current
            self._last_was_speech = False
        if not is_speech and self._started_at is None:
            return BargeInDecision(False, False, 0, "silence")
        if self._started_at is None and is_speech:
            self._started_at = current
            self._last_at = current
            self._last_was_speech = False
        if self.candidate_id is None:
            self.candidate_id = uuid4().hex
            self._trace("started")
        # ``now`` is supplied by the capture loop, so elapsed wall time can
        # include a short VAD gap.  Count only intervals for which both the
        # current sample and the preceding observation were still speech;
        # otherwise a noise pulse plus silence could satisfy the wall-clock
        # threshold without enough valid near-end voice.
        if self._last_at is None:
            self._last_at = current
        elif is_speech and self._last_was_speech:
            self._valid_speech_us += max(0, round((current - self._last_at) * 1_000_000))
        self._last_at = current
        self._last_was_speech = is_speech
        duration = round(self._valid_speech_us / 1000)
        if not is_speech:
            return BargeInDecision(self._started_at is not None, False, duration, "candidate", self._started_at)
        if not self._confirmed and self._valid_speech_us >= self.min_speech_ms * 1000:
            self._confirmed = True
            self._trace("confirmed")
            return BargeInDecision(True, True, duration, "confirmed", self._started_at)
        return BargeInDecision(True, self._confirmed, duration,
                               "confirmed" if self._confirmed else "candidate", self._started_at)
