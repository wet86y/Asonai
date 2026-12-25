"""统一设备引用、固定操作和客户端声纹的跨代次回归。"""
import asyncio
import base64
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from voice_terminal.devices.manager import Devices
from voice_terminal.devices.file_transfer import DeviceFileTransferStore
from voice_terminal.server.websocket import SessionRuntime
from voice_terminal.server.speaker_runtime import SpeakerRuntimeMixin
from voice_terminal.speaker.enrollment_capture import CaptureControl


def devices():
    state = SimpleNamespace(listening=False)
    table = Devices(server_id="program-host", server_name="书房", core_session_id="core-a", listening=lambda: state.listening)
    table.connect("server")
    table.connect("program-client", capabilities=("speaker_capture", "file_transfer"), name="客厅")
    table.commit_switch(table.select("server", table.generation))
    return table, state


def test_server_and_interaction_reference_one_record_and_standby_does_not_capture_default():
    table, state = devices()
    assert table.interaction is None
    assert table.resolve().device_id == "program-host"
    state.listening = True
    assert table.interaction is table.server
    table.commit_switch(table.select("program-client", table.generation))
    assert table.resolve().device_id == "program-client"
    state.listening = False
    assert table.active.device_id == "program-client"  # active（待用媒体租约）不等于实际监听。
    assert table.interaction is None and table.resolve().device_id == "program-host"
    assert len(table.list()) == 2


def test_rename_duplicate_names_and_reconnect_do_not_reinterpret_a_fixed_target():
    table, _ = devices()
    target = table.bind("program-client")
    table.rename("program-client", "书房")
    assert table.check(target).name == table.server.name
    old = table.connection("program-client")
    table.disconnect(old.device_id, old.connection_generation)
    with pytest.raises(RuntimeError):
        table.check(target)
    with pytest.raises(RuntimeError):
        table.resolve("program-client")
    table.connect("program-client")
    with pytest.raises(RuntimeError):
        table.check(target)
    other, _ = devices()
    other.core_session_id = "core-b"
    with pytest.raises(RuntimeError):
        other.check(target)
    with pytest.raises(ValueError):
        table.bind("local")


@pytest.mark.asyncio
async def test_server_playback_is_bound_before_switch_and_cannot_split_between_devices():
    runtime = object.__new__(SessionRuntime)
    runtime.devices, state = devices()
    runtime._playback_targets = {}
    runtime._remote_playback_bindings = {}
    runtime._remote_playback_finished = set()
    connection = runtime.devices.connection("program-client")
    runtime._remote_playback_outboxes = {"program-client": SimpleNamespace(closed=False,
        connection_generation=connection.connection_generation, executor_generation=connection.executor_generation)}
    runtime.enqueue_remote_playback = AsyncMock()
    runtime._bind_playback("speech-a")
    runtime.devices.commit_switch(runtime.devices.select("program-client", runtime.devices.generation))
    state.listening = True
    assert await runtime._enqueue_player_audio("speech-a", 16000, bytes(640)) is False
    runtime.enqueue_remote_playback.assert_not_called()
    assert await runtime._enqueue_player_audio("speech-b", 16000, bytes(640)) is True
    assert runtime._playback_targets["speech-a"].device_id == "program-host"
    assert runtime._playback_targets["speech-b"].device_id == "program-client"


def test_completed_server_playback_does_not_limit_future_transactions_or_reuse_old_keys():
    runtime = object.__new__(SessionRuntime)
    runtime.devices, _ = devices()
    runtime._playback_targets = {}
    runtime._remote_playback_finished = set()
    for index in range(4200):
        key = f"speech-{index}"
        assert runtime._bind_playback(key).device_id == "program-host"
        runtime._finish_playback_binding(key)
    assert runtime._bind_playback("next-speech").device_id == "program-host"
    with pytest.raises(RuntimeError, match="已结束"):
        runtime._bind_playback("speech-0")


@pytest.mark.asyncio
@pytest.mark.parametrize("confirmed", [True, False])
async def test_double_cancel_keeps_recording_until_release(confirmed):
    from contextlib import asynccontextmanager, suppress
    runtime = SpeakerRuntimeMixin()
    runtime.devices, state = devices()
    table = runtime.devices
    table.commit_switch(table.select("program-client", table.generation))
    state.listening = True
    prevented = []
    @asynccontextmanager
    async def operation(*args, **kwargs):
        assert kwargs["pause"]
        yield SimpleNamespace(prevent_resume=lambda: prevented.append(True))
    runtime._runtime_operations = SimpleNamespace(run=operation)
    started, release = asyncio.Event(), asyncio.Event()
    controls = []
    async def record_remote(target, capture_id, seconds, control):
        controls.append(control)
        started.set()
        await release.wait()
        if confirmed:
            control.closed.set()
    runtime._capture_remote_speaker = record_remote
    async def record():
        async with runtime._capture_speaker_pcm(owner="test", seconds=5, capture_id="old", origin=table.bind("program-client")):
            pytest.fail("已取消录制不能交付音频")
    task = asyncio.create_task(record())
    await asyncio.wait_for(started.wait(), 1)
    try:
        task.cancel()
        for _ in range(20):
            if controls[0].cancel.is_set():
                break
            await asyncio.sleep(0)
        assert controls[0].cancel.is_set()
        task.cancel()
        for _ in range(8):
            await asyncio.sleep(0)
        assert not task.done() and "old" in runtime._speaker_captures
        assert not controls[0].closed.is_set()
    finally:
        release.set()
        with suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
    assert task.cancelled() and not runtime._speaker_captures
    assert bool(getattr(runtime, "_speaker_uncertain", {})) == (not confirmed)
    assert bool(prevented) == (not confirmed)


@pytest.mark.asyncio
async def test_standby_capture_survives_other_switch_and_blocks_own_microphone():
    from voice_terminal.controller.turn_controller import InputController
    runtime = object.__new__(SessionRuntime)
    runtime.devices, state = devices()
    runtime.device_state_waiters = set()
    table = runtime.devices
    table.connect("other-voice-device")
    capture = CaptureControl()
    capture.voice_lease = None
    target = table.bind("program-client")
    runtime._speaker_captures = {"standby": ("test", capture, target)}
    table.commit_switch(table.select("other-voice-device", table.generation))
    runtime.device_state_changed()
    assert not capture.cancel.is_set() and runtime.speaker_input_available()
    table.commit_switch(table.select("program-client", table.generation))
    runtime.device_state_changed()
    assert not runtime.speaker_input_available()
    state.smart_turn_required = False
    state.services = dict.fromkeys(("audio", "kws", "asr", "llm", "tts"), "READY")
    state.set_service = lambda name, value: state.services.update({name: value})
    controller = object.__new__(InputController)
    controller.state, controller.vad, controller.wake_always_on = state, object(), False
    controller.asr = SimpleNamespace(connected=True)
    controller.capture = SimpleNamespace(start=AsyncMock())
    controller.listening_start_allowed = runtime.speaker_input_available
    await controller.start_listening()
    controller.capture.start.assert_not_awaited()
    capture.closed.set()
    assert runtime.speaker_input_available()
    table.disconnect(target.device_id, target.connection_generation)
    runtime.device_state_changed()
    assert capture.cancel.is_set()


@pytest.mark.asyncio
async def test_standby_client_recording_returns_processed_pcm_and_original_raw_metrics(tmp_path):
    table, _ = devices()
    files = DeviceFileTransferStore(tmp_path)
    pcm = b"\x34\x12" * 80000
    digest = hashlib.sha256(pcm).hexdigest()
    calls = []

    async def execute(connection, request_id, operation, args, **kwargs):
        calls.append((connection, operation, args))
        assert operation == "audio.record" and kwargs["allow_failed"]
        binding = dict(transfer_id=args["transfer_id"], device_id=connection.device_id,
                       connection_generation=connection.connection_generation, executor_generation=connection.executor_generation)
        channel = files.open_device_file_channel(**binding, operation="file.sftp.upload", maximum_bytes=len(pcm))
        for offset in range(0, len(pcm), 65536):
            chunk = pcm[offset:offset+65536]
            files.append_device_channel_chunk(**binding, channel_token=channel["channel_token"], offset=offset,
                data_base64=base64.b64encode(chunk).decode(), chunk_sha256=hashlib.sha256(chunk).hexdigest())
        files.finish_device_channel_upload(**binding, channel_token=channel["channel_token"], expected_bytes=len(pcm), expected_sha256=digest)
        return SimpleNamespace(succeeded=True, result={"transfer_id":args["transfer_id"],"bytes":len(pcm),"sha256":digest,
            "sample_count":80000,"speech_samples":64000,"voiced_ranges":[[0,64000]],
            "raw_sum_squares":80000 * 32768 ** 2 // 100,"raw_clipped_samples":80})

    runtime = SpeakerRuntimeMixin()
    runtime.devices, runtime.device_file_transfer_store = table, files
    runtime.device_router = SimpleNamespace(read_transient=execute)
    control = CaptureControl()
    control.released = False
    target = table.bind("program-client")
    result = await runtime._capture_remote_speaker(target, "record-a", 5, control)
    assert result.pcm == pcm and result.processed
    assert (result.duration_ms, result.speech_ms, result.rms_dbfs, result.clipped_ratio) == (5000,4000,-20.0,0.001)
    assert result.voiced_ranges == ((0,64000),)
    assert control.closed.is_set() and not files._records
    assert calls[0][0].device_id == "program-client"
    assert table.interaction is None  # 待命录音不争夺交互权。


@pytest.mark.asyncio
async def test_cancel_revokes_material_acceptance_before_waiting_for_remote_stop():
    table, _ = devices()
    runtime = SpeakerRuntimeMixin()
    target = table.bind("program-client")
    control = CaptureControl()
    entered, release = asyncio.Event(), asyncio.Event()
    async def stop(cancel):
        assert cancel and control.cancel.is_set()
        entered.set()
        await release.wait()
        return {"stopped":True,"cancelled":True}
    control.remote_stop = stop
    runtime._speaker_captures = {"record-a":("test",control,target)}
    pending = asyncio.create_task(runtime.stop_speaker_capture("test","record-a",cancel=True,origin=target))
    await entered.wait()
    assert not pending.done() and control.cancel.is_set()
    release.set()
    assert (await pending)["cancelled"] and control.closed.is_set()


@pytest.mark.asyncio
async def test_passive_hold_restarts_with_new_scope_and_rejects_old_sample(monkeypatch):
    from voice_terminal.devices import materials
    from voice_terminal.session.reference_materials import ReferenceMaterials
    table, state = devices()
    state.listening = True
    runtime = SimpleNamespace(devices=table, _local_desktop_transport=object(),
        history=SimpleNamespace(screen_capture=SimpleNamespace(config=SimpleNamespace(enabled=False), available_for=lambda _:False)))
    store = materials.DeviceMaterials(runtime, ReferenceMaterials())
    started, release = asyncio.Event(), asyncio.Event()
    stopped, dispatched = set(), []
    async def sample(_runtime, connection, section, scope, **kwargs):
        if section == "stop":
            stopped.add(scope)
            return
        assert section == "processes" and scope not in stopped
        dispatched.append(scope)
        if len(dispatched) == 1:
            started.set()
            await release.wait()
            return {"captured_at":99,"items":["stale"]}
        return {"captured_at":10,"items":["new"]}
    monkeypatch.setattr(materials, "sample", sample)
    try:
        store.start("session"); store.configure(True)
        await asyncio.wait_for(started.wait(), 1)
        key = (table.server_id, "processes")
        old = store.pending[key][0]
        state.listening = False; store.sync()
        await asyncio.gather(*tuple(store._retiring))
        state.listening = True; store.sync()
        scope = store._passive_scopes[table.server_id]
        assert scope != dispatched[0] and dispatched[0] in stopped
        release.set(); await old
        assert key not in store.latest
        await asyncio.sleep(0)
        await store._request(table.interaction, "processes", explicit=False)
        assert dispatched[1] == scope and store.latest[key].value["items"] == ["new"]
    finally:
        release.set(); store.close()
        await asyncio.gather(*tuple(store._retiring), return_exceptions=True)


@pytest.mark.asyncio
async def test_explicit_read_cannot_share_an_undispatched_retired_passive_sample(monkeypatch):
    from voice_terminal.devices import materials
    from voice_terminal.session.reference_materials import ReferenceMaterials
    table, state = devices(); state.listening = True
    runtime = SimpleNamespace(devices=table, _local_desktop_transport=object(),
        history=SimpleNamespace(screen_capture=SimpleNamespace(config=SimpleNamespace(enabled=False), available_for=lambda _:False)))
    store = materials.DeviceMaterials(runtime, ReferenceMaterials())
    dispatched = []
    async def sample(_runtime, connection, section, scope, **kwargs):
        if section != "stop":
            dispatched.append(kwargs["passive"])
            return {"captured_at":10,"items":["explicit"]}
    monkeypatch.setattr(materials, "sample", sample)
    try:
        store.start("session"); store.configure(True)
        old = store.pending[(table.server_id,"processes")][0]
        state.listening = False; store.sync()
        state.listening = True; store.sync()
        incoming = store.prepare({"id":"server","section":"processes"})
        assert incoming is not old
        await incoming
        assert dispatched == [False]
        assert store.latest[(table.server_id,"processes")].value["items"] == ["explicit"]
    finally:
        store.close(); await asyncio.gather(*tuple(store._retiring), return_exceptions=True)


@pytest.mark.asyncio
async def test_reclaimed_remote_playback_key_cannot_enter_a_successor_media_stream():
    from voice_terminal.devices.remote_playback import RemotePlaybackOutbox
    runtime = object.__new__(SessionRuntime)
    runtime.devices, state = devices(); state.listening = True
    runtime.devices.commit_switch(runtime.devices.select("program-client",runtime.devices.generation))
    target = runtime.devices.bind()
    def outbox(stream):
        return RemotePlaybackOutbox(device_id=target.device_id, core_session_id=target.core_session_id,
            connection_generation=target.connection_generation, executor_generation=target.executor_generation,
            interaction_generation=runtime.devices.generation, stream_id=stream)
    first, successor = outbox("media-old"), outbox("media-new")
    runtime._playback_targets = {}
    runtime._remote_playback_bindings = {}
    runtime._remote_playback_outboxes = {target.device_id:first}
    runtime._remote_playback_finished = set()
    runtime._remote_playback_progress = {}; runtime._remote_client_tts_progress = {}
    runtime._remote_playback_lock = asyncio.Lock()
    runtime._bind_playback("original")
    await first.close()
    for index in range(255):
        runtime._remote_playback_bindings[f"old-{index}"] = (target.device_id, first)
    runtime._reserve_remote_playback_binding()
    assert "original" not in runtime._remote_playback_bindings
    runtime._remote_playback_outboxes[target.device_id] = successor
    try:
        with pytest.raises(RuntimeError, match="已结束"):
            await runtime.enqueue_remote_playback("original",16000,bytes(640))
        assert successor.pending_ms_for_key("original") == 0
        runtime._bind_playback("new-operation")
        assert runtime._remote_playback_bindings["new-operation"][1] is successor
    finally:
        await successor.close()


@pytest.mark.asyncio
async def test_display_send_rechecks_original_device_window_and_conversation():
    from voice_terminal.server.floating_display import FloatingDisplaySession
    from voice_terminal.agent.display_decision import DisplayDecision
    table, _ = devices()
    published = []
    async def publish(value): published.append(value)
    runtime = SimpleNamespace(devices=table, conversation=SimpleNamespace(conversation_id="conversation-a"),
                              bus=SimpleNamespace(publish=publish))
    display = FloatingDisplaySession(runtime)
    assert display.set_mode("window-a", {"enabled":True,"generation":1})
    target = display.target()
    await display.submit(target, "conversation-a", None, DisplayDecision(content="内容",duration_seconds=12))
    payload = published[-1].payload
    assert display.accepts_command("window-a", payload)
    table.commit_switch(table.select("program-client", table.generation))
    assert not display.accepts_command("window-a", payload)
    await display.clear()
    assert display.accepts_command("window-a", published[-1].payload)  # 清屏仍只属于原窗。
    table.restart_executor(table.server_id, table.server.connection_generation)
    assert not display.accepts_command("window-a", published[-1].payload)


@pytest.mark.asyncio
async def test_display_revoked_while_waiting_for_socket_lock_never_reaches_wire():
    from voice_terminal.agent.display_decision import DisplayDecision
    from voice_terminal.server.floating_display import FloatingDisplaySession
    from voice_terminal.server.http_api import _VoiceSocketWriter, _forward_events
    from voice_terminal.server.snapshot import ProtocolSequencer
    from voice_terminal.core.event_bus import EventBus
    table, _ = devices()
    runtime = SimpleNamespace(devices=table, conversation=SimpleNamespace(conversation_id="conversation-a"), bus=EventBus())
    display = FloatingDisplaySession(runtime)
    display.set_mode("window-a", {"enabled":True,"generation":1})
    sent, entered = [], asyncio.Event()
    socket = SimpleNamespace(send_json=AsyncMock(side_effect=sent.append), close=AsyncMock())
    writer = _VoiceSocketWriter(socket)
    original = writer.send_json
    async def queued(payload, **kwargs):
        entered.set()
        await original(payload, **kwargs)
    writer.send_json = queued
    await writer.lock.acquire()
    forwarding = asyncio.create_task(_forward_events(writer, runtime.bus.subscribe(), ProtocolSequencer("conversation-a"), "window-a", display))
    try:
        await asyncio.sleep(0)  # 先登记事件订阅，再提交展示。
        await display.submit(display.target(), "conversation-a", None, DisplayDecision(content="旧内容", duration_seconds=12))
        await asyncio.wait_for(entered.wait(),1)
        display.set_mode("window-a", {"enabled":False,"generation":1})
        writer.lock.release()
        await asyncio.sleep(0); await asyncio.sleep(0)
        assert sent == []
    finally:
        if writer.lock.locked(): writer.lock.release()
        forwarding.cancel(); await asyncio.gather(forwarding, return_exceptions=True)


def test_same_window_generation_can_renew_a_changed_server_executor_binding():
    from voice_terminal.server.floating_display import FloatingDisplaySession
    table, _ = devices()
    display = FloatingDisplaySession(SimpleNamespace(devices=table))
    assert display.set_mode("window-a", {"enabled":True,"generation":2})
    first = display.target()
    table.restart_executor(table.server_id,table.server.connection_generation)
    assert display.target() is None
    assert display.set_mode("window-a", {"enabled":True,"generation":2})
    assert display.target().binding != first.binding
    assert not display.set_mode("window-a", {"enabled":True,"generation":1})
