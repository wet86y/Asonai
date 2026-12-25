"""打断证据、语音边界、预识别与播放事务的连续性回归。"""
import asyncio
from collections import deque
from types import SimpleNamespace as State
from unittest.mock import AsyncMock

import pytest

from voice_terminal.controller.episode_controller import EpisodeController
from voice_terminal.controller.turn_controller import InputController
from voice_terminal.controller.turn_workspace import AudioFrame
from voice_terminal.devices.media_protocol import AudioProcessingStatus
from voice_terminal.vad.barge_in import BargeInGate
from voice_terminal.vad.detector import VadActivity


SPEECH = VadActivity(True, False, False)


def sample(gate, index, *, voice=True, protected=True, generation=1, source="a"):
    # 模拟主机时间跳变，真正的累计必须只依赖设备采样位置。
    return gate.feed(SPEECH, now=10 + index * .02 + (index % 2) * .3,
                     end_sample=(index + 1) * 320, evidence_identity=source,
                     reference_generation=generation, near_voice=voice, protected_available=protected)


@pytest.mark.parametrize("missing", [{"voice": False}, {"voice": None}, {"protected": False}])
def test_short_loss_never_earns_credit_and_preserves_the_onset(missing):
    gate = BargeInGate()
    for i in range(20):
        before = sample(gate, i)
    key = gate.candidate_id
    for i in range(20, 23):
        paused = sample(gate, i, **missing)
        assert paused.candidate and not paused.confirmed
        assert paused.duration_ms == before.duration_ms == 380
    assert sample(gate, 23).duration_ms == 380
    assert gate.candidate_id == key
    for i in range(24, 29):
        assert not sample(gate, i).confirmed
    result = sample(gate, 29)
    assert result.confirmed and result.duration_ms == 500
    assert result.speech_started_at == before.speech_started_at


def test_long_loss_and_rolling_limit_retire_only_current_candidate():
    gate = BargeInGate()
    for i in range(24):
        sample(gate, i)
    for i in range(24, 28):
        lost = sample(gate, i, protected=False)
    assert not lost.candidate and lost.discarded_duration_ms == 460
    assert sample(gate, 28).duration_ms == 0
    for i in range(29, 49):
        assert sample(gate, i, voice=i % 2 == 0).candidate
    assert not sample(gate, 49, voice=False).candidate
    for i in range(50, 151):
        assert not sample(gate, i, protected=False).confirmed


def test_rolling_budget_expires_and_echo_cannot_confirm():
    gate = BargeInGate(min_speech_ms=3000)
    for i in range(151):
        assert sample(gate, i, protected=i % 5 != 4).candidate
    gate.reset()
    for i in range(101):
        assert not sample(gate, i, voice=False).candidate


def test_reference_rebuild_preserves_onset_but_stream_switch_retires_it():
    gate = BargeInGate()
    for i in range(25):
        d = sample(gate, i)
    key = gate.candidate_id
    rebuilt = sample(gate, 25, generation=2)
    assert rebuilt.duration_ms == 0 and not rebuilt.confirmed
    assert rebuilt.speech_started_at == d.speech_started_at and gate.candidate_id == key
    switched = sample(gate, 26, generation=2, source="b")
    assert switched.duration_ms == 0 and gate.candidate_id != key
    assert switched.speech_started_at != rebuilt.speech_started_at


def test_closed_and_reopened_segments_do_not_share_paused_credit():
    gate = BargeInGate()
    for i in range(25):
        sample(gate, i)
    result = gate.feed(VadActivity(True, True, True), now=10.5, near_voice=None,
                       speech_boundaries=(("end", 10.48), ("start", 10.5)),
                       reference_generation=1, evidence_identity="a")
    assert not result.candidate and not result.confirmed
    assert sample(gate, 26).duration_ms == 0


def test_remote_reference_outage_with_idle_host_never_interrupts_or_admits_echo():
    async def scenario():
        c = object.__new__(EpisodeController)
        c.state = State(listening=True, current={})
        c.player = State(running=False)
        c.output = State(active=True, handle=State(
            workspace=State(playback_started=True, playback_key="playing")))
        c.episode = State(closed=False, speech_activity=AsyncMock(), log=AsyncMock())
        c._playback_progress = lambda _: {"remaining_ms": 2000}
        c.barge_in_gate = BargeInGate()
        c._barge_trace_state = None
        c._handle_aec_unavailable = AsyncMock()
        identity = ("test", 1, 1, 1, "remote")
        for i in range(100):
            status = AudioProcessingStatus("ready", True, False, 1, None)
            frame = AudioFrame(bytes(640), i * 320, i * .02, audio_processing=status,
                               processing_identity=identity)
            c._process_audio(frame.pcm, audio_processing=status, processing_identity=identity)
            assert await c._observe_activity(SPEECH, frame) is None
        assert c.barge_in_gate.candidate_started_at is None
        c.episode.speech_activity.assert_not_awaited()
        c.episode.log.assert_awaited_once()
        c._handle_aec_unavailable.assert_not_awaited()

    asyncio.run(scenario())


def test_stop_during_pause_cannot_transfer_credit_to_restarted_local_capture():
    async def scenario():
        c = object.__new__(EpisodeController)
        c.state = State(listening=True, set_service=lambda *args: None)
        c._listen_task = c.capture = c.asr = c.audio_processor = None
        c._stop_speaker_sensor = c._cancel_turn = c._state_event = AsyncMock()
        c.wake_enabled = False
        c.barge_in_gate = BargeInGate()
        for i in range(25):
            sample(c.barge_in_gate, i)
        assert sample(c.barge_in_gate, 25, protected=False).candidate
        c._owner_barge_candidate_id = "old"
        c._asr_barge_start = 12
        await InputController.stop_listening(c)
        assert c._owner_barge_candidate_id is None and c._asr_barge_start is None
        assert c.barge_in_gate.candidate_started_at is None
        assert sample(c.barge_in_gate, 0).duration_ms == 0
        assert not sample(c.barge_in_gate, 1).confirmed

    asyncio.run(scenario())


def test_remote_capture_restart_100_times_keeps_first_word_and_stops_once():
    async def scenario():
        c = object.__new__(EpisodeController)
        c.state = State(listening=True, current={}, input_owner="asr")
        c.player = State(running=True)
        c.workspace = None
        c._active_input = False
        c.episode = State(closed=False, speech_activity=AsyncMock(), log=AsyncMock())
        c._playback_progress = lambda _: {"remaining_ms": 2000, "played_ms": 500}
        c.barge_in_gate = BargeInGate()
        c._barge_trace_state = None
        c.capture = State(continuous_asr=True, set_asr_owner=lambda *args: None)
        c.asr = State(send_stream=lambda *args: None)
        c._sub_origins = {}
        commands = []
        c._queue_asr = commands.append
        for cycle in range(100):
            c._grant_asr_stream(0)
            c._recent = deque()
            c._speech_start_sample = 0
            c.output = State(active=True, handle=State(identity="test", turn_id="input", speech_id="old",
                workspace=State(playback_started=True, playback_key=str(cycle), generation=cycle, timings={})))
            identity = ("test", 1, 1, 1, str(cycle))
            commands.clear()
            previous = None
            for i in range(60):
                good = i % 6 != 5 if cycle % 2 == 0 else True
                voice = cycle % 2 == 0 or i % 20 != 19
                status = AudioProcessingStatus("ready", voice, good, 1, None)
                frame = AudioFrame(bytes(640), i * 320, 10 + .02 * i,
                                   audio_processing=status, processing_identity=identity)
                c._recent.append(frame)
                c._process_audio(frame.pcm, audio_processing=status, processing_identity=identity)
                result = await c._observe_activity(SPEECH, frame)
                if result is not None:
                    assert good and voice and result is SPEECH
                    break
                if previous is None:
                    previous = c.barge_in_gate.candidate_id
                assert previous is not None and c.barge_in_gate.candidate_id == previous
            assert i == (37 if cycle % 2 == 0 else 27)
            assert c.episode.speech_activity.await_count == cycle + 1
            assert c.barge_in_gate.candidate_started_at is None
            c.workspace = State(generation=cycle)
            assert c._claim_asr_stream(str(cycle), 0)
            assert [(cmd["type"], cmd["start_sample"]) for cmd in commands] == [
                ("stream.prime", 0), ("stream.claim", 0)]
            c._revoke_asr_stream()
            c._clear_remote_audio_processing()
            c.workspace = None
            assert c._asr_barge_start is None

    asyncio.run(scenario())
