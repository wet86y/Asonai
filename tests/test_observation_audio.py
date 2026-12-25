from __future__ import annotations

import asyncio
import base64
import json
import threading
import uuid
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from voice_terminal.asr.client import AsrWorkerClient, AsrWorkerError
from voice_terminal.asr.protocol import AudioChunk, AudioSegment
from voice_terminal.asr.worker import AsrWorkerEngine, handle_asr_connection
from voice_terminal.controller.realtime_controller import RealtimeController
from voice_terminal.screen_observation.coordinator import ObservationCycle
from voice_terminal.screen_observation.stream import MaterialDecoder
from tests.test_observation_coordinator import Transport
from voice_terminal.session.secondary_mailbox import SecondaryMailbox


def audio_metadata(sequence=1):
    return {"cycle_id": "cycle", "sequence": sequence, "endpoint": {"kind": "process_tree", "id": "123"},
            "device_from_us": 1_000_000, "device_to_us": 1_020_000,
            "discontinuity_before": False}


def test_program_audio_stream_binds_source_cycle_and_cursor():
    pcm=b"\x01\x00"*320
    header={"kind":"audio","sequence":1,"offset":0,"total":len(pcm),"metadata":audio_metadata()}
    decoder=MaterialDecoder("cycle",window={"process_id":123})
    assert decoder.accept(header,pcm)==("audio",1,audio_metadata(),pcm)
    assert decoder.accept(header,pcm) is None
    for identity,window,metadata in (("stale",{"process_id":123},audio_metadata()),
        ("cycle",{"process_id":124},audio_metadata()),("cycle",None,audio_metadata()),
        ("cycle",{"process_id":123},{**audio_metadata(),"device_to_us":1_000_000})):
        with pytest.raises(ValueError):
            MaterialDecoder(identity,window=window).accept({**header,"metadata":metadata},pcm)


def test_offline_route_prioritizes_pending_user_audio_without_requiring_silence():
    controller = SimpleNamespace(state=SimpleNamespace(listening=True, input_owner="asr"),
        _asr_queue=asyncio.Queue(), _asr_queue_overflow=False,
        _active_input=False, _speech_start_sample=None, _input_resetting=False)
    permit = lambda: RealtimeController.observation_audio_admission(controller)
    assert permit() is True
    controller._active_input = True
    controller._speech_start_sample = 1
    assert permit() is True  # 已送达的用户语音不占用独立离线路。
    controller._asr_queue.put_nowait(object())
    assert permit() is False
    controller._asr_queue.get_nowait()
    for flag in ("_asr_queue_overflow", "_input_resetting"):
        setattr(controller, flag, True)
        assert permit() is False
        setattr(controller, flag, False)
    controller.state.input_owner = "kws"
    assert permit() is False
    controller.state.input_owner = "asr"
    controller.state.listening = False
    assert permit() is False


@pytest.mark.asyncio
async def test_program_audio_queue_retains_raw_on_failure_and_releases_empty_success(tmp_path,monkeypatch):
    cycle=ObservationCycle(tmp_path,Transport(),SecondaryMailbox(),device_id="remote",cycle_id="cycle",
        clock=SimpleNamespace(project_span=lambda *_:(1.,1.02,.001)),audio_admission=lambda:None)
    audio=cycle.audio
    class Recognizer:
        url="fixture"
        route="streaming"
        async def connect(self):pass
        async def close(self):pass
        async def transcribe_observation(self,*_,**__):return {"status":"complete","text":"","route":self.route}
    audio._asr=Recognizer()
    try:
        await audio.receive(audio_metadata(),b"\x01\x00"*320)
        key=audio._pending[0][1]
        await audio._recognize("fixture")  # 用户准入撤销时保留原件。
        assert cycle.archive.storage.get_audio(key) and audio.processed_through==0
        audio.admission=lambda:"fixture"
        await audio._recognize("fixture")  # 旧协议主路回执不能确认或释放原始音频。
        assert cycle.archive.storage.get_audio(key) and audio.processed_through == 0
        assert audio._recognition_error == "程序音识别回执无效"
        audio._asr.route = "offline"
        await audio._recognize("fixture")
        assert audio.processed_through==1 and not audio._pending
        assert cycle.archive.storage.status()["audio_pending_bytes"]==0
        assert cycle.archive.transcripts(0,3)==[]
    finally:await cycle.close()


@asynccontextmanager
async def recognition_clients(engine):
    import websockets

    finals = asyncio.Queue()

    async def on_user_result(message):
        if message["type"] != "asr.partial":
            finals.put_nowait(message)

    async def handle(socket):
        await handle_asr_connection(socket, engine)

    async with websockets.serve(handle, "127.0.0.1", 0) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/asr"
        program = AsrWorkerClient(url)
        user = AsrWorkerClient(url, on_result=on_user_result)
        await user.connect()
        try:
            yield program, user, finals
        finally:
            await program.close()
            await user.close()


@pytest.mark.asyncio
async def test_single_model_never_borrows_streaming_for_program_audio_even_with_legacy_permit(tmp_path):
    engine = AsrWorkerEngine(model_dir=tmp_path, device="cpu")
    engine._model = SimpleNamespace(alive=True, clear_turn=lambda _: None, close=lambda: None)
    engine.punctuation = None
    called = []

    def infer(turn, pcm, final):
        called.append((turn, final))
        return "用户" if pcm else ""

    engine._infer_sync = infer
    samples = b"\x01\x00" * engine.chunk_stride_samples
    try:
        async with recognition_clients(engine) as (program, user, finals):
            assert await program.transcribe_observation(samples) == {"status": "deferred"}
            import websockets
            async with websockets.connect(program.url) as legacy:
                for allowed in (True, False):
                    request_id = uuid.uuid4().hex
                    await legacy.send(json.dumps({"type": "observation.transcribe", "request_id": request_id,
                        "turn_id": f"observation/{request_id}", "allow_streaming": allowed,
                        "pcm_base64": base64.b64encode(samples).decode()}))
                    reply = json.loads(await asyncio.wait_for(legacy.recv(), 2))
                    assert reply["result"] == {"status": "deferred"}
            assert not called and engine.observation_inference is None
            await user.send_audio(AudioChunk("user", samples))
            await user.send_audio(AudioChunk("user", b"", is_final=True))
            assert (await asyncio.wait_for(finals.get(), 2))["text"] == "用户"
            assert called == [("user", False), ("user", True)]
            assert await program.transcribe_observation(samples) == {"status": "deferred"}
    finally:
        engine.close()


@pytest.mark.asyncio
async def test_program_client_forbids_legacy_streaming_and_rejects_its_result():
    import websockets

    async def legacy(socket):
        request = json.loads(await socket.recv())
        assert request["allow_streaming"] is False
        await socket.send(json.dumps({"type": "health", "request_id": request["request_id"],
            "result": {"status": "complete", "text": "程序音", "route": "streaming"}}))

    async with websockets.serve(legacy, "127.0.0.1", 0) as server:
        client = AsrWorkerClient(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}")
        try:
            with pytest.raises(AsrWorkerError, match="程序音离线识别回执无效"):
                await client.transcribe_observation(b"\x01\x00")
        finally:
            await client.close()


@pytest.mark.asyncio
async def test_client_tracks_dual_pass_readiness_from_existing_health_and_configuration_replies():
    import websockets

    requests = []

    async def worker(socket):
        async for raw in socket:
            request = json.loads(raw)
            requests.append(request["type"])
            offline = ("READY" if request["type"] == "health" or request.get("dual_pass") else "DISABLED")
            await socket.send(json.dumps({"type": "health", "request_id": request["request_id"],
                "status": "READY", "model_loaded": True, "offline": {"status": offline}}))

    async with websockets.serve(worker, "127.0.0.1", 0) as server:
        client = AsrWorkerClient(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}")
        try:
            await client.connect()
            assert client.offline_ready is None and not requests
            await client.health()
            assert client.offline_ready is True
            await client.configure_enhancements(dual_pass=False)
            assert client.offline_ready is False
            await client.configure_enhancements(dual_pass=True)
            assert client.offline_ready is True
        finally:
            await client.close()
        assert client.offline_ready is None
        assert requests == ["health", "enhancements.configure", "enhancements.configure"]


@pytest.mark.asyncio
async def test_offline_program_submits_only_one_segment_until_user_refinement_finishes(tmp_path):
    engine = AsrWorkerEngine(model_dir=tmp_path, device="cpu", offline_model_dir=tmp_path, dual_pass_enabled=True)
    engine._model = SimpleNamespace(alive=True, clear_turn=lambda _: None, close=lambda: None)
    program_active, user_active = threading.Event(), threading.Event()
    release_program, release_user = threading.Event(), threading.Event()
    order = []
    called_hotwords = []

    class OfflineModel:
        alive = warmed = True
        device = "cpu"

        def __call__(self, pcm, *, hotwords, purpose):
            order.append((pcm, purpose))
            called_hotwords.append(hotwords)
            if pcm == b"\x01\x00":
                program_active.set()
                assert release_program.wait(3)
            if purpose == "conversation":
                user_active.set()
                assert release_user.wait(3)
            return {"text": "用户精修" if purpose == "conversation" else "节目", "complete": True}

    engine.offline.model = OfflineModel()
    try:
        async with recognition_clients(engine) as (program, user, finals):
            assert await program.transcribe_observation(b"\x01\x00") == {"status": "deferred"}
            engine.offline.enabled = True
            engine.punctuation = None
            engine._infer_sync = lambda turn, pcm, final: "用户主路" if pcm else ""
            pending = asyncio.create_task(program.transcribe_observation(b"\x01\x00"))
            assert await asyncio.to_thread(program_active.wait, 2)
            await user.send_audio(AudioChunk("user-main", b"\x01\x00" * engine.chunk_stride_samples))
            await user.send_audio(AudioChunk("user-main", b"", is_final=True))
            assert (await asyncio.wait_for(finals.get(), 2))["text"] == "用户主路"
            await user.send_audio(AudioSegment("user", b"\x02\x00", "segment", 0, 1, hotwords=("用户词",)))
            assert await program.transcribe_observation(b"\x03\x00") == {"status": "deferred"}
            release_program.set()
            assert (await asyncio.wait_for(pending, 2))["route"] == "offline"
            assert await asyncio.to_thread(user_active.wait, 2)
            assert await program.transcribe_observation(b"\x03\x00") == {"status": "deferred"}
            release_user.set()
            reply = await asyncio.wait_for(finals.get(), 2)
            assert (reply["type"], reply["text"]) == ("asr.refined", "用户精修")
            assert await program.transcribe_observation(b"\x03\x00") == {
                "status": "complete", "text": "节目", "route": "offline"}
            assert order == [(b"\x01\x00", "observation"), (b"\x02\x00", "conversation"),
                             (b"\x03\x00", "observation")]
            assert called_hotwords == [None, ["用户词"], None]
    finally:
        release_program.set()
        release_user.set()
        engine.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("has_other_notice", [False, True])
async def test_observation_recalls_text_without_publishing_secondary_items(tmp_path, monkeypatch, has_other_notice):
    class ProgramRecognizer:
        def __init__(self, url):
            self.url = url
            self.inputs = []

        async def connect(self):
            pass

        async def transcribe_observation(self, pcm):
            self.inputs.append(pcm)
            if len(self.inputs) == 1:
                return {"status": "deferred"}
            assert self.inputs[1] == self.inputs[0]
            return {"status": "complete", "text": "节目台词", "route": "offline"}

        async def close(self):
            pass

    monkeypatch.setattr("voice_terminal.screen_observation.audio.AsrWorkerClient", ProgramRecognizer)
    clock = SimpleNamespace(due=lambda: False, project_span=lambda *_: (1.0, 1.02, 0.001))
    permit = None
    mailbox = SecondaryMailbox()
    if has_other_notice:
        mailbox.publish(source="test", kind="runtime_state", payload={"state": "unchanged"})
    original_mail = mailbox.snapshot()
    cycle = ObservationCycle(tmp_path, Transport(), mailbox, device_id="remote", cycle_id="cycle",
                             clock=clock, audio_admission=lambda: permit)
    try:
        await cycle.audio.receive(audio_metadata(), b"\x01\x00" * 320)
        assert cycle.audio.received_through == 1
        assert cycle.audio._recognition is None
        permit = "ws://local"
        await cycle._poll_and_preserve()
        await cycle.audio._recognition
        assert cycle.audio.processed_through == 0
        assert mailbox.snapshot() == original_mail
        await cycle._poll_and_preserve()
        await cycle.audio._recognition
        assert cycle.audio.processed_through == 1
        assert mailbox.snapshot() == original_mail
        assert cycle.query(start=1, end=2)["audio_transcripts"][0]["endpoint"] == {"kind": "process_tree", "id": "123"}
        mailbox.consume(mailbox.snapshot())
        assert cycle.query(start=1, end=2)["audio_transcripts"][0]["text"] == "节目台词"
    finally:
        await cycle.close()
    assert not mailbox.snapshot()
    assert cycle.audio.query(start=1, end=2)["audio_transcripts"] == []
