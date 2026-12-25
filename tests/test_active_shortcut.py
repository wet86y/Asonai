"""快捷键组合输入的真实队列、会话账本与模型投影。"""
import asyncio
import base64
import io
from types import SimpleNamespace

import pytest
from PIL import Image

from tests.test_region_selection import fixture, message
from voice_terminal.server.text_selection import TextInbox
from voice_terminal.server.active_input import Gesture


def setup():
    runtime, ep, provider, wakes, images = fixture()
    runtime.controller.state = runtime.state
    inbox = TextInbox(runtime, "fixture")
    images.gestures = inbox.gestures
    return runtime, ep, provider, wakes, inbox


@pytest.mark.asyncio
@pytest.mark.parametrize("voice_first", [True, False])
async def test_gesture_one_delivery(voice_first):
    runtime, ep, provider, wakes, inbox = setup()
    c = runtime.controller
    c.workspace = SimpleNamespace(turn_id="before", final_text="翻译成英文")
    c._active_input = False
    try:
        await inbox.receive(message(runtime, "begin"))
        gesture = c.workspace.active_gesture
        await inbox.receive(message(runtime, "release"))
        data = dict(message(runtime, "text"), index=0, final=True, text="你好", held=True,
                    source={"windowId": 12, "title": "文稿", "executablePath": "D:/private/note.exe"})
        if voice_first:
            await gesture.final(c.workspace)
        else:
            await inbox.receive(data)
        assert not wakes and provider.calls.empty()
        if voice_first:
            await inbox.receive(data)
        else:
            await gesture.final(c.workspace)
        calls = await asyncio.wait_for(provider.calls.get(), 3)
        content = str([m["content"] for m in calls if m["role"] == "user"])
        assert "你好" in content and "翻译成英文" in content and "note.exe" in content
        assert "private" not in content
        frames = [f for f in ep.ledger.shadow_context_snapshot().frames if f.kind == "user_text"]
        assert len(frames) == 1 and frames[0].content["context"]["用户语音"] == "翻译成英文"
        assert frames[0].content["text"] == "你好"
        assert wakes == [("voice_request", "aff-1")]
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_stopped_empty_cancel_and_failure():
    runtime, ep, provider, wakes, inbox = setup()
    try:
        runtime.state.listening = False
        with pytest.raises(ValueError, match="监听已关闭"):
            await inbox.receive(message(runtime, "begin"))
        runtime.state.listening = True
        for stage in ("cancel", "position", "abort"):
            await inbox.receive(message(runtime, "begin"))
            if stage != "cancel":
                await inbox.receive(message(runtime, "release"))
            if stage == "abort":
                with pytest.raises(ValueError, match="本次未发送"):
                    await inbox.receive(message(runtime, stage))
            else:
                await inbox.receive(message(runtime, stage))
            assert not inbox.gestures and not wakes and provider.calls.empty()
    finally:
        await ep.stop()


@pytest.mark.asyncio
async def test_dib_reaches_first_request():
    runtime, ep, provider, wakes, inbox = setup()
    raw = io.BytesIO()
    Image.new("RGB", (4, 3), "red").save(raw, format="BMP")
    try:
        for stage in ("begin", "release"):
            await inbox.receive(message(runtime, stage))
        await inbox.receive(dict(message(runtime, "dib"), index=0, final=True,
                                 text=base64.b64encode(raw.getvalue()[14:]).decode()))
        calls = await asyncio.wait_for(provider.calls.get(), 3)
        images = [p for m in calls if isinstance(m["content"], list) for p in m["content"] if p["type"] == "image"]
        assert len(images) == 1
        assert Image.open(io.BytesIO(base64.b64decode(images[0]["data"]))).size == (4, 3)
        assert [f.kind for f in ep.ledger.shadow_context_snapshot().frames].count("user_selection") == 1
        assert len(wakes) == 1
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


def test_device_clock_boundary():
    from voice_terminal.controller.turn_workspace import AudioFrame
    frame = AudioFrame(bytes(640), 16000, 1.02, device_time_us=1000000)
    assert Gesture.sample_at(frame, 1000000) == frame.start_sample
    assert Gesture.sample_at(AudioFrame(bytes(640), 16000, 1.03, adc_at=1.0), 1000000) == 16000
    assert Gesture.sample_at(frame, 990000) == 15840
    assert Gesture.sample_at(frame, 1010000) == 16160


@pytest.mark.asyncio
async def test_real_controller_seals_at_release():
    from tests.test_continuous_input import controller, frame, result, flush_results
    runtime, ep, provider, wakes, inbox = setup()
    c, capture, events = controller()
    runtime.controller=c
    c.episode.floating_display=ep.floating_display
    c.history=ep.ledger
    c.episode.ledger=ep.ledger
    c.episode.conversation=ep.conversation
    c.episode.episode_id=ep.episode_id
    try:
        for i in range(4):
            await c.handle_frame(frame(i))
        await inbox.receive(message(runtime,"begin"))
        for i in range(4,12):
            await c.handle_frame(frame(i))
        c._speech_samples=3840
        partial=result(c,"请翻译这段话。",frame(11).end_sample)
        await c._on_asr_result(partial)
        await flush_results(c)
        assert not wakes and not c.episode._input_changes
        await c._freeze("smart_turn", frame(11))
        assert c._active_input
        await inbox.receive(dict(message(runtime,"release"),device_time_us=230000))
        await inbox.receive(dict(message(runtime,"text"),text="hello",index=0,final=True))
        assert not wakes
        await c.handle_frame(frame(12))
        completion=c._completion_task
        commands=list(c._asr_queue._queue)
        assert commands[-1]["end_sample"]==4000, commands
        await c._on_asr_result({**partial,"type":"asr.final","end_sample":4000})
        await flush_results(c)
        await completion
        assert c.workspace is None
        assert len(wakes)==1, wakes
        assert len(c.episode.region_input.pending)==1
        assert not c.episode._input_changes
    finally:
        await ep.stop()
        await c.episode.stop()


@pytest.mark.asyncio
async def test_partial_failure_and_stop_generation():
    runtime, ep, provider, wakes, inbox = setup()
    controller = runtime.controller
    try:
        for stage in ("begin", "release"):
            await inbox.receive(message(runtime, stage, "old"))
        controller.shortcut_generation = 1
        with pytest.raises(ValueError):
            await inbox.receive(dict(message(runtime, "text", "old"), text="已停听", index=0, final=True))
        assert not wakes and provider.calls.empty()
        for stage in ("begin", "release"):
            await inbox.receive(message(runtime, stage))
        gesture = inbox.gestures["aff-1"]
        gesture.voice.append("翻译这段文字")
        await inbox.receive(message(runtime, "abort"))
        calls = await asyncio.wait_for(provider.calls.get(), 3)
        content = str([m["content"] for m in calls if m["role"] == "user"])
        assert "翻译这段文字" in content and "选区读取失败" in content and "已停听" not in content
        assert len(wakes) == 1
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_standby_shortcut_replays_audio_without_greeting():
    from tests.test_continuous_input import controller, frame, result, flush_results
    runtime, ep, provider, wakes, inbox = setup()
    c, capture, events = controller()
    runtime.controller=c
    c.episode.floating_display=ep.floating_display
    c.history=ep.ledger
    c.episode.ledger=ep.ledger
    c.episode.conversation=ep.conversation
    c.episode.episode_id=ep.episode_id
    from collections import deque
    from types import SimpleNamespace
    c._revoke_asr_stream()
    c.state.input_owner="kws"
    c.wake_always_on=True
    c.kws=SimpleNamespace(error=None,running=True,reset=lambda:None)
    c._kws_recent=deque([frame(0)])
    c.capture.pending_frame_count=lambda:0
    try:
        await inbox.receive(dict(message(runtime,"begin"),device_time_us=0))
        await inbox.receive(dict(message(runtime,"release"),device_time_us=40000))
        await inbox.receive(dict(message(runtime,"text"),text="hello",index=0,final=True))
        await asyncio.wait_for(asyncio.gather(*c._wake_preparation.tasks),1)
        assert c.state.input_owner == "asr" and c._wake_preparation.ready
        for i in range(1,4): await c.handle_frame(frame(i))
        assert c._completion_task and not wakes
        completion = c._completion_task
        await c._on_asr_result(result(c, "请翻译", frame(2).end_sample, kind="final"))
        await flush_results(c)
        await completion
        assert len(wakes) == 1
        assert not c.episode._immediate_system_check
    finally:
        await ep.stop()
        await c.episode.stop()


def voice_fixture():
    from tests.test_continuous_input import controller
    runtime, ep, _, wakes, inbox = setup()
    c, _, _ = controller()
    runtime.controller = c
    c.episode.floating_display = ep.floating_display
    c.history = c.episode.ledger = ep.ledger
    c.episode.conversation = ep.conversation
    c.episode.episode_id = ep.episode_id
    return runtime, ep, c, wakes, inbox


@pytest.mark.asyncio
async def test_audio_behind_release_without_open_workspace():
    from dataclasses import replace
    from tests.test_continuous_input import frame, result, flush_results
    runtime, ep, c, wakes, inbox = voice_fixture()
    try:
        feed = c.vad.feed
        c.vad.feed = lambda pcm: SimpleNamespace(is_speech=False, speech_started=False, speech_ended=False,
                                                speech_start_sample=None, speech_end_sample=None)
        await c.handle_frame(replace(frame(0), device_time_us=0))
        assert c.workspace is None
        await inbox.receive(message(runtime, "begin"))
        await inbox.receive(dict(message(runtime, "release"), device_time_us=235000))
        await inbox.receive(dict(message(runtime, "text"), text="选区", index=0, final=True))
        assert not wakes and c.active_gesture
        c.vad.feed = feed
        for i in range(1, 12):
            await c.handle_frame(replace(frame(i), device_time_us=i * 20000))
        assert not wakes and not c.active_gesture
        assert list(c._asr_queue._queue)[-1]["end_sample"] == 3760
        c._speech_samples = 3200
        task = c._completion_task
        await c._on_asr_result(result(c, "翻译这个", 3760, kind="final"))
        await flush_results(c)
        await task
        assert wakes == [("voice_request", "aff-1")]
        assert c.episode.region_input.pending["aff-1"]["context"]["用户语音"] == "翻译这个"
    finally:
        await ep.stop()
        await c.episode.stop()


@pytest.mark.asyncio
async def test_next_speech_does_not_resume_released_input_and_late_refinement_is_evidence():
    from tests.test_continuous_input import frame, result, flush_results
    runtime, ep, c, wakes, inbox = voice_fixture()
    try:
        for i in range(10):
            await c.handle_frame(frame(i))
        ws = c.workspace
        c._speech_samples = 3200
        await inbox.receive(message(runtime, "begin"))
        await inbox.receive(message(runtime, "release"))
        await inbox.receive(dict(message(runtime, "text"), text="材料", index=0, final=True))
        task = c._completion_task
        final = result(c, "金额是一百。", 3200, kind="final")
        c.vad.feed = lambda pcm: SimpleNamespace(is_speech=True, speech_started=c._last_frame.start_sample == 3200,
            speech_ended=False, speech_start_sample=3200 if c._last_frame.start_sample == 3200 else None,
            speech_end_sample=None)
        for i in range(10, 18):
            await c.handle_frame(frame(i))
        assert not c._active_input and c._completion_task is task
        await c._on_asr_result(final)
        await flush_results(c)
        await task
        assert c.workspace is not None and c.workspace is not ws
        assert not getattr(c.workspace, "active_gesture", None)
        assert c._sub_origins[c._sub_id] >= 3200
        assert c.episode.region_input.pending["aff-1"]["context"]["用户语音"] == "金额是一百。"
        await c._refinement_completed(ws, dict(text="金额是三百。", source_revision=2))
        frames = ep.ledger.shadow_context_snapshot().frames
        assert [f.kind for f in frames] == ["user_text", "asr_refinement"]
        assert frames[-1].content["turn_id"] == "aff-1"
        assert frames[-1].content["refined_text"] == "金额是三百。"
        assert "金额是三百" in str(ep.ledger.model_context_messages())
        assert wakes == [("voice_request", "aff-1")]
    finally:
        await ep.stop()
        await c.episode.stop()


@pytest.mark.asyncio
async def test_image_disabled_finishes_gesture_and_preserves_voice():
    from voice_terminal.server.region_selection import SelectionInbox
    runtime, ep, provider, wakes, inbox = setup()
    images = SelectionInbox(runtime, "fixture")
    images.gestures = inbox.gestures
    runtime.llm.supports_images = False
    try:
        await inbox.receive(message(runtime, "begin"))
        runtime.controller.active_gesture.voice.append("请检查")
        assert await images.receive(message(runtime, "release")) == "accepted"
        assert runtime.controller.active_gesture is None
        await images.receive(message(runtime, "abort"))
        assert not images.discarded and not inbox.gestures
        content = ep.ledger.shadow_context_snapshot().frames[-1].content["context"]
        assert content["用户语音"] == "请检查" and "截图失败" in content["缺失材料"][0]
        assert wakes == [("voice_request", "aff-1")]
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_old_release_after_restart_never_becomes_legacy_input():
    runtime, ep, _, wakes, inbox = setup()
    try:
        await inbox.receive(message(runtime, "begin"))
        runtime.controller.shortcut_generation = 1
        runtime.controller.active_gesture.cancel()
        with pytest.raises(ValueError):
            await inbox.receive(dict(message(runtime, "release"), device_time_us=1, held=False))
        with pytest.raises(ValueError):
            await inbox.receive(dict(message(runtime, "text"), text="旧输入", index=0, final=True))
        assert not wakes
    finally:
        await ep.stop()


@pytest.mark.asyncio
async def test_compressed_image_checks_history_only_at_boundaries():
    from unittest.mock import patch
    runtime, ep, provider, wakes, inbox = setup()
    raw = io.BytesIO()
    Image.new("RGB", (7, 4), "red").save(raw, format="PNG")
    data = base64.b64encode(raw.getvalue()).decode()
    try:
        await inbox.receive(message(runtime, "begin"))
        await inbox.receive(message(runtime, "release"))
        with patch.object(ep.ledger, "_find_entry", wraps=ep.ledger._find_entry) as lookup:
            for i, part in enumerate(data[:-1]):
                await inbox.receive(dict(message(runtime, "png"), text=part, index=i, final=False))
            assert lookup.call_count == 0
        await inbox.receive(dict(message(runtime, "png"), text=data[-1], index=len(data)-1, final=True))
        messages = await asyncio.wait_for(provider.calls.get(), 3)
        pics = [p for m in messages if isinstance(m["content"], list) for p in m["content"] if p["type"] == "image"]
        assert len(pics) == 1 and pics[0]["data"] == data
        assert len(wakes) == 1
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_selected_picture_shared_memory_uses_original_voice_and_window():
    from tests.test_region_selection import wire_message, image
    from voice_terminal.server.region_selection import SelectionInbox
    runtime, ep, provider, _, inbox = setup()
    inbox.pictures = SelectionInbox(runtime, "fixture")
    try:
        await inbox.receive(message(runtime, "begin"))
        runtime.controller.active_gesture.voice.append("看这张图片")
        await inbox.receive(message(runtime, "release"))
        row = message(runtime, "images")
        row["packet"] = dict(format="png", data=image("server", (20, 18))["base64"],
                             source={"windowId": 80, "title": "相册"})
        with wire_message(row) as payload:
            assert await inbox.receive(dict(payload, stage="picture")) == "accepted"
        messages = await asyncio.wait_for(provider.calls.get(), 3)
        assert "相册" in str(messages) and "看这张图片" in str(messages)
        entry = ep.ledger.conversation.entries[-1]
        assert entry["text"] == "看这张图片" and len(entry["attachments"]) == 1
        assert "相册" not in str(entry)
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_explicit_cancel_frees_workspace_and_next_utterance():
    from tests.test_continuous_input import frame
    runtime, ep, c, wakes, inbox = voice_fixture()
    try:
        await c.handle_frame(frame(0))
        old = c.workspace
        await inbox.receive(message(runtime, "begin"))
        await inbox.receive(message(runtime, "cancel"))
        assert old and c.workspace is None and not wakes
        await c.handle_frame(frame(1))
        assert c.workspace and c.workspace is not old and not getattr(c.workspace, "active_gesture", None)
    finally:
        await ep.stop()
        await c.episode.stop()


@pytest.mark.asyncio
async def test_resume_standby_on_copy_chord():
    from collections import deque
    from tests.test_continuous_input import frame
    runtime, ep, c, wakes, inbox = voice_fixture()
    c._revoke_asr_stream()
    c.state.input_owner = "kws"
    c.wake_always_on = True
    c.kws = SimpleNamespace(error=None, running=True, reset=lambda: None)
    c._kws_recent = deque([frame(0)])
    try:
        await inbox.receive(dict(message(runtime, "begin"), device_time_us=0))
        await asyncio.gather(*c._wake_preparation.tasks)
        await inbox.receive(message(runtime, "resume"))
        assert c.state.input_owner == "kws" and c.active_gesture is None
        assert not wakes and c._wake_preparation is None
    finally:
        await ep.stop()
        await c.episode.stop()


@pytest.mark.asyncio
async def test_previously_dispatched_prefix_is_linked_to_full_correction():
    from tests.test_continuous_input import frame, result, flush_results
    runtime, ep, provider, wakes, inbox = setup()
    from tests.test_continuous_input import controller
    runtime.controller = c = controller()[0]
    c.episode = ep
    c.history = ep.ledger
    try:
        for i in range(10):
            await c.handle_frame(frame(i))
        source = c.workspace.turn_id
        c._speech_samples = 3200
        await c._on_asr_result(result(c, "先准备报告。", 3200))
        await flush_results(c)
        await ep._on_heartbeat(.4)
        assert "先准备报告" in str(await asyncio.wait_for(provider.calls.get(), 2))
        await inbox.receive(message(runtime, "begin"))
        await inbox.receive(message(runtime, "release"))
        await inbox.receive(dict(message(runtime, "text"), text="项目材料", index=0, final=True,
                                 source={"title": "文档"}, mode="full", held=False))
        task = c._completion_task
        await c._on_asr_result(result(c, "先准备报告。只要草稿。", 3200, kind="final"))
        await flush_results(c)
        await task
        assert source not in ep.inputs
        context = ep.ledger.shadow_context_snapshot().frames[-1].content["context"]
        assert context["接续已派发发言"] == [source]
        assert context["采集方式"] == "可编辑区域全文"
        assert context["用户语音"] == "先准备报告。只要草稿。"
        assert wakes == [("voice_request", "aff-1")]
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_tap_does_not_queue_behind_an_earlier_voice_tail():
    from tests.test_continuous_input import frame
    from unittest.mock import AsyncMock
    runtime, ep, c, wakes, inbox = voice_fixture()
    c._observe_activity = AsyncMock(return_value=None)
    try:
        await c.handle_frame(frame(0))
        await inbox.receive(message(runtime, "begin", "first"))
        await inbox.receive(dict(message(runtime, "release", "first"), held=True, device_time_us=80000))
        await inbox.receive(dict(message(runtime, "text", "first"), text="第一条", index=0, final=True))
        await inbox.receive(message(runtime, "begin", "second"))
        await inbox.receive(dict(message(runtime, "release", "second"), held=False, device_time_us=90000))
        await inbox.receive(dict(message(runtime, "text", "second"), text="第二条", index=0, final=True))
        assert wakes == [("voice_request", "second")]
        for i in range(1, 5):
            await c.handle_frame(frame(i))
        assert wakes == [("voice_request", "second"), ("voice_request", "first")]
        assert not c.active_gesture and not inbox.gestures and not inbox.releases
    finally:
        await ep.stop()
        await c.episode.stop()
