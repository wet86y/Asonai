"""用内存传输验证程序音能力与观察生命周期，避免访问真实设备。"""
import asyncio
from types import SimpleNamespace

import pytest

from tests.test_observation_audio import audio_metadata
from tests.test_observation_coordinator import Transport
from tests.test_observation_delegation import GUIDE, image, setup


def fixture(tmp_path, monkeypatch):
    service, episode, _, gate, requested, calls, _ = setup(tmp_path, monkeypatch)
    starts = []

    def transport(*args, **options):
        starts.append(options.get("capture_audio", True))
        return Transport()

    monkeypatch.setattr("voice_terminal.screen_observation.service.NativeObservationTransport", transport)
    return service, episode, starts, gate, requested, calls


async def switch(service, enabled):
    service.owner.config.audio_enhancements.dual_pass = enabled
    service.refresh_audio()
    if service._audio_change:
        await service._audio_change
    if service.task:
        await service.task
    assert not service.error


@pytest.mark.asyncio
async def test_disabled_no_capture_no_subtitles_and_no_implicit_opt_in(tmp_path, monkeypatch):
    service, episode, starts, gate, requested, calls = fixture(tmp_path, monkeypatch)
    await switch(service, False)
    try:
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        await service.task
        assert starts == [False] and service.cycle.audio is None
        assert not service.allowed_channels["capture_audio"]
        await image(service.cycle, 1)
        service.worker.major()
        await asyncio.wait_for(requested.wait(), 2)
        step = next(row for op, row in calls if op == "observation.step")
        assert step["audio_available"] is False
        assert "capture_audio" not in step["assignment"]
        assert "程序音字幕" not in step["observation_state"]
        assert "transcripts" not in step
        with pytest.raises(ValueError, match="双路精修"):
            await service.query_material(voice_session_id=episode.episode_id, material="audio", latest=True)
        gate.set()
        await service.worker.task
        await switch(service, True)
        assert starts == [False] and not service.capture_audio
    finally:
        gate.set()
        await service.close()


@pytest.mark.asyncio
async def test_disable_retires_current_and_retained_audio_only_then_restores_mix(tmp_path, monkeypatch):
    service, episode, starts, *_ = fixture(tmp_path, monkeypatch)
    try:
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE)
        await service.task
        first = service.cycle
        await service.adjust_channels(episode, {"capture_audio": False})
        await service.task
        await service.adjust_channels(episode, {"capture_audio": True})
        await service.task
        current = service.cycle
        assert first is not current and first.audio and current.audio
        archive, identity = current.archive, service.worker.session_id
        line = dict(sequence=1, cycle_id=current.cycle_id, capture_cycle_id=current.cycle_id,
                    revision=1, text="已完成的旧字幕", **{"from": 1., "to": 2.})
        archive.add_transcript(line)
        service._transcript_ready(line)
        assert service.pending_transcripts
        keys = []
        for cycle in (first, current):
            await cycle.audio.receive({**audio_metadata(), "cycle_id": cycle.cycle_id}, bytes(640))
            key = cycle.audio._pending[0][1]
            assert archive.storage.get_audio(key) == bytes(640)
            keys.append(key)
        await switch(service, False)
        await asyncio.gather(first.audio._cleanup, current.audio._cleanup)
        for key in keys:
            with pytest.raises(KeyError):
                archive.storage.get_audio(key)
        assert first.audio.closed and current.audio.closed
        assert service.cycle.audio is None and service.capture_images
        assert not service.pending_transcripts
        assert service.worker.session_id == identity and service.worker.assignment
        assert service.cycle.archive is archive
        assert archive.transcripts(1, 2)[0]["text"] == line["text"]
        await switch(service, True)
        assert starts == [True, False, True, False, True]
        assert service.cycle.audio and service.cycle.audio.received_through == 0
        service._transcript_ready(line)
        assert not service.pending_transcripts
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_audio_only_ends_once_and_never_adds_images(tmp_path, monkeypatch):
    service, episode, starts, *_ = fixture(tmp_path, monkeypatch)
    try:
        await service.delegate(episode, "start", target="desktop", assignment=GUIDE,
                               capture_images=False, capture_audio=True)
        await service.task
        await switch(service, False)
        assert service.cycle is None and service._requested_episode_id is None
        assert service.worker.assignment is None and service.worker.session_id is None
        service.owner.root_mailbox.trigger.assert_called_once()
        await switch(service, True)
        assert starts == [True] and service.cycle is None
    finally:
        await service.close()


def test_admission_requires_committed_configuration_and_ready_model(tmp_path, monkeypatch):
    service, *_ = fixture(tmp_path, monkeypatch)
    client = SimpleNamespace(connected=True, url="local", offline_ready=False)
    service.owner.asr = client
    service.owner.controller = SimpleNamespace(asr=client, observation_audio_admission=lambda: True)
    assert service._audio_admission() is None
    client.offline_ready = True
    assert service._audio_admission() == "local"
    service.owner.config.audio_enhancements.dual_pass = False
    assert service._audio_admission() is None
