"""框选的设备与轮次归属、实际模型附件和即时调度。使用内存图片及受控模型。"""
import asyncio
import base64
from contextlib import contextmanager, ExitStack
import hashlib
from io import BytesIO
import json
from multiprocessing.shared_memory import SharedMemory
from types import SimpleNamespace
from uuid import uuid4

import pytest
from PIL import Image

from tests.test_scheduler_staircase import _speaking_runtime
from voice_terminal.server.floating_display import FloatingDisplaySession
from voice_terminal.server.region_selection import SelectionInbox


def image(role, size):
    out = BytesIO()
    image_format = "PNG" if role == "server" else "JPEG"
    Image.new("RGB", size, (18, 57, 91)).save(out, format=image_format)
    return {"role": role, "width": size[0], "height": size[1],
            "base64": base64.b64encode(out.getvalue()).decode(), "mime_type": f"image/{image_format.lower()}"}


def material():
    return {"monitor_id": "fixture", "monitor_bounds": [-32, 0, 0, 24],
            "crop_rect": [-24, 3, -8, 11], "captured_at": 1730000000.25, "windows": [],
            "attachments": [image("global", (32, 24)), image("local", (16, 8))]}


def test_legacy_window_failure_keeps_only_two_images_and_window_text():
    from voice_terminal.server.region_selection import read_packet
    packet = material()
    packet["windows"] = [{"title": "供上下文使用的窗口"}]
    packet["window_error"] = "旧客户端未能抓取窗口"
    result = read_packet(packet, "aff-1")
    assert [a["role"] for a in result["attachments"]] == ["global", "local"]
    assert result["windows"] == packet["windows"]
    assert "window_error" not in result and "window_image" not in result


class Provider:
    transport = "responses"
    supports_images = True

    def __init__(self):
        self.calls = asyncio.Queue()
        self.finish = asyncio.Queue()

    async def stream_events(self, messages, *, json_mode=False):
        await self.calls.put(messages)
        yield {"type": "accepted"}
        await self.finish.get()
        yield {"type": "content", "text": '{"speak":{"state":"wait"},"actions":[]}'}
        yield {"type": "finish", "reason": "stop"}


def fixture(*, floating=True):
    from voice_terminal.devices.manager import Devices
    provider = Provider()
    ep = _speaking_runtime(provider)
    ep._start_heartbeat_clock_sync = lambda: None  # 不发送心跳，证明空闲模型由松键直接唤醒。
    wakes = []
    runtime = SimpleNamespace(controller=SimpleNamespace(episode=ep, workspace=None),
                              history=ep.ledger, llm=provider, conversation=ep.conversation,
                              root_mailbox=SimpleNamespace(trigger=lambda *args: wakes.append(args)),
                              state=SimpleNamespace(listening=True), devices=Devices(server_id="program-host"))
    runtime.devices.connect("server")
    runtime.floating_display = ep.floating_display = FloatingDisplaySession(runtime)
    ep.floating_display.set_mode("fixture", {"enabled": floating, "generation": 3})
    inbox = SelectionInbox(runtime, "fixture")
    return runtime, ep, provider, wakes, inbox


def message(runtime, stage, key="aff-1"):
    row = {"stage": stage, "generation": 3, "id": key, "conversation_id": runtime.conversation.conversation_id}
    if stage == "images":
        row["packet"] = material()
    return row


@contextmanager
def wire_message(row):
    if row["stage"] != "images":
        yield row
        return
    key = uuid4().hex
    body = {k:v for k,v in row.items() if k != "stage"}
    raw = json.dumps(body).encode()
    memory = SharedMemory(name=rf"Local\VoxLock.Region.{key}", create=True, size=len(raw))
    try:
        memory.buf[:] = raw
        yield {**{k:v for k,v in row.items() if k != "packet"},
               "material":{"key":key,"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest()}}
    finally:
        memory.close()
        memory.unlink()


async def send(inbox, row):
    with wire_message(row) as payload:
        return await inbox.receive(payload)


@pytest.mark.asyncio
async def test_workbench_selection_registration_still_rejects_old_generation_and_foreign_connection():
    runtime, ep, provider, wakes, inbox = fixture(floating=False)
    try:
        assert runtime.floating_display.target() is None
        original = message(runtime, "release")
        inbox.scope(original)
        with pytest.raises(ValueError, match="失效"):
            SelectionInbox(runtime, "foreign-window").scope(original)
        assert not runtime.floating_display.set_mode("fixture", {"enabled": False, "generation": 2})
        inbox.scope(original)
        assert runtime.floating_display.set_mode("fixture", {"enabled": False, "generation": 4})
        with pytest.raises(ValueError, match="失效"):
            inbox.scope(original)
        current = {**original, "generation": 4}
        inbox.scope(current)
        runtime.floating_display.disconnect("fixture")
        with pytest.raises(ValueError, match="失效"):
            inbox.scope(current)
        assert not wakes and provider.calls.empty()
    finally:
        await ep.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("floating", [False, True])
async def test_idle_and_busy_image_request_without_speech_or_heartbeat(floating):
    runtime, ep, provider, wakes, inbox = fixture(floating=floating)
    assert (runtime.floating_display.target() is not None) is floating
    assert runtime.floating_display.selection_target() is not None
    assert not ep.input_scope_closed
    try:
        await send(inbox, message(runtime, "release"))
        assert provider.calls.empty() and not wakes
        await send(inbox, message(runtime, "images"))
        first = await asyncio.wait_for(provider.calls.get(), 2)
        parts = [p for m in first if isinstance(m["content"], list) for p in m["content"] if p.get("type") == "image"]
        assert [p["data"] for p in parts] == [a["base64"] for a in material()["attachments"]]
        assert ep.active_request_source_turn_id == "aff-1" and not ep.input_scope_closed
        assert runtime.state.listening
        for stage in ("release", "images"):
            await send(inbox, message(runtime, stage, "aff-2"))
        assert provider.calls.empty() and wakes == [("voice_request","aff-1"),("voice_request","aff-2")]
        assert [row.content["message_id"] for row in ep.ledger.entries if row.kind == "observation"] == ["aff-1"]
        provider.finish.put_nowait(True)
        await asyncio.wait_for(provider.calls.get(), 2)
        assert ep.active_request_source_turn_id == "aff-2"
        assert [f.content["message_id"] for f in ep.ledger.shadow_context_snapshot().frames if f.kind == "observation"] == ["aff-1","aff-2"]
        for stage in ("release", "images"):
            await send(inbox, message(runtime, stage, "aff-2"))
        assert len(wakes) == 2 and len(ep.ledger.image_records) == 2
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_attachment_keeps_release_turn_and_uses_normal_voice_dispatch():
    runtime, ep, provider, wakes, inbox = fixture()
    runtime.state.listening = True
    runtime.controller.workspace = SimpleNamespace(turn_id="turn-a")
    await send(inbox, message(runtime, "release"))
    runtime.controller.workspace = SimpleNamespace(turn_id="turn-b")
    try:
        await send(inbox, message(runtime, "images"))
        assert provider.calls.empty() and wakes == [("voice_request","aff-1")]
        [observation] = ep.ledger.shadow_context_snapshot().frames
        assert observation.kind == "observation" and observation.content["message_id"] == "aff-1"
        ep._wake("USER_SEGMENT_UPDATED", turn_id="turn-a")
        await ep._on_heartbeat(0.4)
        messages = await asyncio.wait_for(provider.calls.get(), 2)
        assert any(isinstance(m["content"], list) and any(p["type"] == "image" for p in m["content"]) for m in messages)
        assert ep.active_request_source_turn_id == "turn-a"
        assert wakes == [("voice_request","aff-1")]
        assert ep.ledger.shadow_context_snapshot().frames == (observation,)
        assert not ep.ledger.has_input("turn-a")
        assert ep.ledger.image_records[0]["turn_id"] == "turn-a"
        assert not ep.region_input.pending
        ep.ledger.commit_input("turn-a", "你好")
        frames = ep.ledger.shadow_context_snapshot().frames
        assert [f.kind for f in frames] == ["observation", "user_input"]
        assert frames[-1].content["turn_id"] == "turn-a"
        assert frames[-1].content["transcript"] == "你好"
        assert wakes == [("voice_request","aff-1")]
    finally:
        provider.finish.put_nowait(True)
        await ep.stop()


@pytest.mark.asyncio
async def test_stale_scope_corrupt_image_and_missing_release_never_dispatch():
    runtime, ep, provider, wakes, inbox = fixture()
    try:
        with pytest.raises(ValueError, match="松键"):
            await send(inbox, message(runtime,"images"))
        await send(inbox, message(runtime,"release"))
        bad = message(runtime,"images")
        bad["packet"]["attachments"][1]["width"] = 321
        with pytest.raises(ValueError, match="尺寸"):
            await send(inbox, bad)
        await send(inbox, message(runtime,"release"))
        ep.floating_display.set_mode("fixture", {"enabled": True, "generation": 4})
        with pytest.raises(ValueError, match="失效"):
            await send(inbox, message(runtime,"images"))
        assert not wakes and provider.calls.empty() and not ep.ledger.image_records
    finally:
        await ep.stop()


@pytest.mark.asyncio
async def test_material_ticket_cannot_substitute_or_repeat_a_release():
    runtime, ep, provider, wakes, inbox = fixture()
    try:
        await send(inbox, message(runtime, "release"))
        wrong = message(runtime, "images", "aff-2")
        with wire_message(wrong) as cross:
            with pytest.raises(ValueError, match="松键不匹配"):
                await inbox.receive({**cross, "id": "aff-1"})
        await send(inbox, message(runtime, "release"))
        with wire_message(message(runtime, "images")) as row:
            with pytest.raises(ValueError, match="摘要不符"):
                await inbox.receive({**row, "material": {**row["material"], "sha256": "0"*64}})
        await send(inbox, message(runtime, "release"))
        await send(inbox, message(runtime, "abort"))
        with pytest.raises(ValueError, match="松键记录"):
            await send(inbox, message(runtime, "images"))
        assert not wakes and provider.calls.empty()
    finally:
        await ep.stop()


@pytest.mark.parametrize("floating", [False, True])
@pytest.mark.parametrize("legacy_window_image", [False, True])
def test_product_socket_routes_region_to_voice_and_shared_root_images(tmp_path, floating, legacy_window_image):
    from tests.test_dsh_floating_display import local_client
    from voice_terminal.config import AppConfig
    from voice_terminal.server.websocket import SessionRuntime

    runtime = SessionRuntime(AppConfig(), runtime_data_dir=tmp_path / "core")
    provider = runtime.llm = Provider()
    ep = _speaking_runtime(provider)
    ep.ledger = runtime.history
    ep.conversation = runtime.conversation
    ep.episode_id = runtime.conversation.conversation_id
    ep.floating_display = runtime.floating_display
    ep._start_heartbeat_clock_sync = lambda: None
    runtime.state.listening = True
    runtime.controller = SimpleNamespace(episode=ep, workspace=None)
    wakes = []
    runtime.root_mailbox = SimpleNamespace(trigger=lambda *args: wakes.append(args))
    with local_client(runtime) as client, ExitStack() as materials:
        with client.websocket_connect("/ws", headers={"origin": "http://testserver"}) as ws:
            def send(kind, body):
                ws.send_json({"type": "command", "request_id": "region-test", "command": kind, "payload": body})

            send("display.mode", {"enabled": floating, "generation": 3})
            async def registered_window():
                for _ in range(100):
                    target = runtime.floating_display.selection_target()
                    if target is not None:
                        return target
                    await asyncio.sleep(0.01)
                raise AssertionError("可信窗口未完成框选登记")
            trusted_target = client.portal.call(registered_window)
            with client.websocket_connect("/ws") as foreign:
                foreign.send_json({"type": "command", "request_id": "untrusted-mode", "command": "display.mode",
                                   "payload": {"enabled": False, "generation": 99}})
                for _ in range(50):
                    response = foreign.receive_json()
                    if response["type"] == "error":
                        assert response["payload"]["code"] == "DISPLAY_MODE_INVALID"
                        break
                else:
                    raise AssertionError("未拒绝缺少可信来源的窗口登记")
                assert runtime.floating_display.selection_target() == trusted_target
            for stage in ("release", "images"):
                row = message(runtime, stage)
                if stage == "images":
                    row["packet"]["windows"] = [{"windowId": 42, "processId": 14, "className": "Fixture",
                        "title": "仅供模型上下文的测试窗口", "executablePath": "fixture.exe", "rect": [-32,0,0,24],
                        "foreground": True, "intersection": [-24,3,-8,11], "visible_pixels": 128}]
                    if legacy_window_image:
                        row["packet"]["attachments"].append(image("window", (32, 24)))
                        row["packet"]["window_image"] = {"window_id":42, "captured_at":1730000000.26,
                            "screen_rect":[-32,0,0,24], "image_rect":[8,3,24,11]}
                send("display.selection", materials.enter_context(wire_message(row)))
            async def received():
                return await asyncio.wait_for(provider.calls.get(), 3)
            try:
                model_input = client.portal.call(received)
                frames = [f for f in runtime.history.shadow_context_snapshot().frames if f.kind == "observation"]
                assert len(frames) == 1 and wakes == [("voice_request","aff-1")]
                actual = [p for m in model_input if isinstance(m["content"], list) for p in m["content"] if p.get("type") == "image"]
                for part, voice in zip(frames[0].content["parts"][1:], actual, strict=True):
                    root = runtime.history.screen_attachment(ep.episode_id, part["attachment_id"])
                    assert root["base64"] == voice["data"] and root["sha256"] == part["sha256"]
                assert len(actual) == 2
                context_text = frames[0].content["parts"][0]["text"]
                assert "仅供模型上下文的测试窗口" in context_text and '"visible_pixels":128' in context_text
                assert "window_image" not in context_text and "第三张" not in context_text
                voice_text = "\n".join(p["text"] for m in model_input if isinstance(m["content"], list)
                                       for p in m["content"] if p.get("type") == "text")
                assert "仅供模型上下文的测试窗口" in voice_text and '"processId":14' in voice_text
                public = runtime.history.conversation.snapshot()
                assert "仅供模型上下文的测试窗口" not in json.dumps(public, ensure_ascii=False)
                captures = [e for e in public["entries"] if e.get("capture_scope") == "selection"]
                assert len(captures) == 1 and captures[0]["text"] == "用户框选"
                assert [a["role"] for a in captures[0]["attachments"]] == ["global", "local"]
                assert not {"windows", "window_image", "window_error"} & captures[0].keys()
            finally:
                client.portal.call(provider.finish.put_nowait, True)
                client.portal.call(ep.stop)
