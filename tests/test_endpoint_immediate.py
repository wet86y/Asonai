import asyncio
from collections import deque
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
import pytest

from voice_terminal.controller.options import InputOptions
from voice_terminal.controller.realtime_controller import RealtimeController
from voice_terminal.controller.turn_workspace import AudioFrame, TurnWorkspace
from voice_terminal.vad.barge_in import BargeInGate


@pytest.mark.parametrize("reason, speaking, released", [
    ("hard_silence", False, True), ("vad_end", False, True),
    ("max_duration", True, False), ("hard_silence", True, False),
])
def test_finalization_releases_hold_only_on_known_silence(reason, speaking, released):
    async def scenario():
        controller = object.__new__(RealtimeController)
        controller.workspace = TurnWorkspace("input")
        controller._active_input = True
        controller._speech_start_sample = 160 if speaking else None
        controller._speech_end_sample = None if speaking else 320
        controller._vad_speech_active = speaking
        controller._sub_id = "isolated-asr"
        controller._refine_task = None
        controller._tts_hold_fallback_task = None
        controller._tts_hold_fallback_generation = 0
        controller._background = set()
        controller._schedule_segment_refinements = lambda _ws: None
        controller._queue_asr = lambda _chunk: None
        controller._ensure_speaker_policy = lambda: None
        controller.speaker_policy = SimpleNamespace(boundary=lambda *_args, **_kwargs: None)
        controller._detail = lambda *_args, **_kwargs: asyncio.sleep(0)
        controller._state_event = lambda *_args, **_kwargs: asyncio.sleep(0)
        controller._complete = lambda *_args, **_kwargs: asyncio.sleep(0)
        releases = []
        controller.output = SimpleNamespace(playback_hold_active=True,
            release_held=lambda **values: releases.append(values))
        await controller._freeze(reason, AudioFrame(bytes(640), 320, 1.0))
        await controller._completion_task
        assert bool(releases) is released
        if released:
            assert releases == [{"reason": reason}]

    asyncio.run(scenario())


def test_legacy_candidate_configuration_still_loads_without_delaying_vad_end():
    options = InputOptions.from_mapping({"candidate_ms": 5000, "recheck_ms": 1000}, Path.cwd())
    assert options.candidate_ms == 5000
    assert options.hard_silence_ms == 1000
    assert InputOptions.from_mapping({"hard_silence_ms": 1400}, Path.cwd()).hard_silence_ms == 1400
    assert options.tts_hold_fallback_ms == 2000
    assert InputOptions.from_mapping({"tts_hold_fallback_ms": 2500}, Path.cwd()).tts_hold_fallback_ms == 2500
    try:
        InputOptions.from_mapping({"tts_hold_fallback_ms": 0}, Path.cwd())
    except ValueError as exc:
        assert "tts_hold_fallback_ms" in str(exc)
    else:
        raise AssertionError("non-positive TTS hold fallback must be rejected")


@pytest.mark.parametrize("during_playback,missing,smart", [
    (False, False, True), (True, False, True), (True, True, True), (True, True, False),
])
def test_vad_end_starts_one_check_without_candidate_wait_and_hard_silence_recovers(during_playback, missing, smart):
    async def scenario():
        class Analysis:
            def __init__(self):
                self.calls = []
                self.started = asyncio.Event()

            async def analyze(self, operation, pcm, *_args):
                assert operation == "endpoint"
                self.calls.append(pcm)
                if len(self.calls) == 1:
                    self.started.set()
                    try:
                        await asyncio.Event().wait()
                    except asyncio.CancelledError:
                        # Simulate a native result that still arrives after cancellation.
                        return {"result": {"probability": 0.9}, "elapsed_ms": 1}
                return {"result": {"probability": 0.1}, "elapsed_ms": 1}

        activities = [
            SimpleNamespace(speech_started=False, speech_ended=True, speech_end_sample=0,
                            speech_start_sample=None, is_speech=False),
            SimpleNamespace(speech_started=True, speech_ended=False, speech_end_sample=None,
                            speech_start_sample=3200, is_speech=True),
            SimpleNamespace(speech_started=False, speech_ended=True, speech_end_sample=3520,
                            speech_start_sample=None, is_speech=False),
            SimpleNamespace(speech_started=False, speech_ended=False, speech_end_sample=None,
                            speech_start_sample=None, is_speech=False),
            SimpleNamespace(speech_started=False, speech_ended=False, speech_end_sample=None,
                            speech_start_sample=None, is_speech=False),
        ]
        from voice_terminal.controller.episode_controller import EpisodeController
        controller = object.__new__(EpisodeController if during_playback else RealtimeController)
        controller.options = InputOptions(smart_turn=smart, candidate_ms=5000)
        controller.barge_in_gate = BargeInGate()
        controller.analysis = Analysis()
        controller.workspace = TurnWorkspace("turn-a", started_at=1.0)
        controller.state = SimpleNamespace(listening=True, input_owner="asr")
        controller.vad = SimpleNamespace(feed=lambda _pcm: activities.pop(0))
        controller.audio_processor = None
        controller.wake_enabled = controller.wake_always_on = False
        controller.wake_preroll_ms = 0
        controller.speaker_client = None
        controller._asr_queue_overflow = False
        controller._last_frame = None
        controller._recent = deque()
        controller._vad_origin = 0
        controller._vad_generation = 0
        controller._reset_vad_pending = False
        controller._speech_start_sample = None
        controller._speech_end_sample = None
        controller._speech_samples = 0
        controller._active_input = True
        controller._endpoint_task = None
        controller._sub_id = "asr-a"
        hold_events = []
        controller._start_tts_hold_fallback = lambda: hold_events.append("silence")
        controller._cancel_tts_hold_fallback = lambda: hold_events.append("speech")
        controller._queue_asr = lambda _chunk: None
        if during_playback:
            handle = SimpleNamespace(identity=("episode", "old-request"), turn_id="old-input", speech_id="old-speech",
                                     workspace=SimpleNamespace(playback_started=True, generation=0))
            controller.output = SimpleNamespace(active=True, handle=handle, playback_hold_active=False)
            controller.player = None
            controller.episode = SimpleNamespace(closed=False, speech_activity=AsyncMock(), log=AsyncMock())
            controller._barge_trace_state = None
            controller._playback_progress = lambda _handle: {"remaining_ms": 10_000}
            # 已有输入的结束帧丢失保护，紧接着恢复。断句不能依赖下一次开口。
            controller.audio_processor = SimpleNamespace(enabled=False, reference_window_missing=missing)
            controller._barge_in_protected_available = lambda: not missing or len(activities) not in (4, 2)
            controller._near_voice_activity = lambda: True
        else:
            controller._observe_activity = lambda activity, _frame: asyncio.sleep(0, result=activity)
        controller._segment = AsyncMock()
        controller._detail = lambda *_args, **_kwargs: asyncio.sleep(0)
        controller._track = lambda _task: None
        freezes = []

        async def freeze(reason, _frame):
            freezes.append(reason)
            controller._active_input = False

        controller._freeze = freeze
        await controller.handle_frame(AudioFrame(b"\0\0" * 3200, 0, 1.2))
        controller._segment.assert_awaited_once()
        if not smart:
            assert freezes == ["vad_end"]
            assert not controller.analysis.calls
            return
        await asyncio.wait_for(controller.analysis.started.wait(), 1)
        assert len(controller.analysis.calls) == 1  # 200 ms pause, below old 500 ms gate.

        await controller.handle_frame(AudioFrame(b"\0\0" * 320, 3200, 1.22))
        await asyncio.sleep(0)
        assert freezes == []  # The late 0.9 result cannot close resumed speech.

        await controller.handle_frame(AudioFrame(b"\0\0" * 320, 3520, 1.24))
        await asyncio.sleep(0.01)
        assert len(controller.analysis.calls) == 2
        assert len(controller.analysis.calls[1]) == 3840 * 2  # Previous audio was retained.

        await controller.handle_frame(AudioFrame(b"\0\0" * 15664, 3840, 2.219))
        assert freezes == []  # 999 ms silence must not close the input.
        await controller.handle_frame(AudioFrame(b"\0\0" * 16, 19504, 2.22))
        assert freezes == ["hard_silence"]
        assert controller._segment.await_count == 2
        assert hold_events == ["silence", "speech", "silence"]

    asyncio.run(scenario())


def test_smart_turn_positive_releases_held_tts_before_freezing_input():
    async def scenario():
        class Analysis:
            async def analyze(self, *_args):
                return {"result": {"probability": 0.9}, "elapsed_ms": 10}

        class Output:
            def __init__(self):
                self.playback_hold_active = True
                self.reasons = []

            def release_held(self, *, reason):
                self.reasons.append(reason)
                self.playback_hold_active = False

        controller = object.__new__(RealtimeController)
        controller.options = InputOptions(smart_turn=True, threshold=0.5)
        controller.analysis = Analysis()
        controller.workspace = TurnWorkspace("turn-smart")
        controller._active_input = True
        controller._endpoint_task = None
        controller._last_frame = AudioFrame(b"\0\0" * 320, 0, 1.0)
        controller.output = Output()
        controller._tts_hold_fallback_task = None
        controller._tts_hold_fallback_generation = 0
        controller._detail = lambda *_args, **_kwargs: asyncio.sleep(0)
        frozen = []

        async def freeze(reason, _frame):
            frozen.append(reason)
            controller._active_input = False

        controller._freeze = freeze
        task = asyncio.create_task(controller._endpoint(
            controller.workspace, controller._last_frame, b"\0\0" * 320,
        ))
        controller._endpoint_task = task
        await task

        assert controller.output.reasons == ["smart_turn"]
        assert frozen == ["smart_turn"]

    asyncio.run(scenario())


def test_smart_turn_continue_keeps_held_tts_for_the_fallback_deadline():
    async def scenario():
        class Analysis:
            async def analyze(self, *_args):
                return {"result": {"probability": 0.1}, "elapsed_ms": 10}

        class Output:
            playback_hold_active = True

            def release_held(self, *, reason):
                raise AssertionError(f"SmartTurn continue must not release TTS: {reason}")

        controller = object.__new__(RealtimeController)
        controller.options = InputOptions(smart_turn=True, threshold=0.5)
        controller.analysis = Analysis()
        controller.workspace = TurnWorkspace("turn-continue")
        controller._active_input = True
        controller._endpoint_task = None
        controller._last_frame = AudioFrame(b"\0\0" * 320, 0, 1.0)
        controller.output = Output()
        controller._tts_hold_fallback_task = None
        controller._tts_hold_fallback_generation = 0
        controller._detail = lambda *_args, **_kwargs: asyncio.sleep(0)
        frozen = []
        controller._freeze = lambda reason, _frame: asyncio.sleep(0, result=frozen.append(reason))
        task = asyncio.create_task(controller._endpoint(
            controller.workspace, controller._last_frame, b"\0\0" * 320,
        ))
        controller._endpoint_task = task
        await task

        assert controller.output.playback_hold_active is True
        assert frozen == []

    asyncio.run(scenario())
