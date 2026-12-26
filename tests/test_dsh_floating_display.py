"""后台图文工具经正式鉴权回调进入本机悬浮窗，保留共享投递与幂等边界。"""
import asyncio
import base64
import hashlib

import pytest
from fastapi.testclient import TestClient

from tests.test_dsh_bridge import FakeClient, FakeContext
from asonai.agent.display_decision import DisplayDecision
from asonai.config import AppConfig
from asonai.dsh.bridge import DshBridgeHub, DshMappingStore, DshShadowAgentSession
from asonai.server.http_api import create_app
from asonai.server.websocket import SessionRuntime


@pytest.fixture
def display_runtime(tmp_path):
    runtime = SessionRuntime(AppConfig(), runtime_data_dir=tmp_path / "runtime")
    session = DshShadowAgentSession(
        client=FakeClient(), mapping_store=DshMappingStore(tmp_path / "mapping.json"),
        context_source=FakeContext(), voice_session_id=runtime.conversation.conversation_id, workspace=tmp_path,
    )
    session.activation_id = "background-activation"
    session.last_applied_revision = 2
    runtime.shadow_session = session
    runtime.dsh.bridge_hub = DshBridgeHub("isolated-display-token")
    runtime.dsh.bridge_hub.register(session)
    payload = {
        "protocol_version": "2.0", "request_id": "display-1", "voice_session_id": session.voice_session_id,
        "dsh_session_id": session.dsh_session_id, "epoch": session.epoch, "context_revision": 2,
        "activation_id": session.activation_id, "display": [{"content": "# 后台图文", "duration_seconds": 12}],
    }
    return runtime, session, payload


def post(client, payload, *, authorized=True):
    return client.post("/api/internal/dsh-bridge/display.publish", json=payload,
                       headers={"Authorization": "Bearer isolated-display-token"} if authorized else {})


def local_client(runtime):
    app = create_app(runtime)

    async def transport(scope, receive, send):
        # 当前受管 Starlette（测试传输）版本通过 ASGI（服务接口）请求来源模拟本机调用。
        if scope["type"] in {"http", "websocket"}:
            scope = {**scope, "client": ("127.0.0.1", 1234)}
        await app(scope, receive, send)

    return TestClient(transport)


def read(socket, kind):
    for _ in range(12):
        packet = socket.receive_json()
        if packet["type"] == kind:
            return packet
    raise AssertionError("未收到预期事件 " + kind)


def test_display_originals_use_bound_window_and_report_actual_outcome(display_runtime, tmp_path):
    from PIL import Image
    from tests.test_observation_coordinator import material
    from asonai.screen_observation.archive import ObservationArchive

    runtime, session, payload = display_runtime
    cid = session.voice_session_id
    root = runtime._runtime_data_dir / "workspace"
    root.mkdir(exist_ok=True)
    path = root / "测试 图片 (1).png"
    Image.new("RGB", (200, 200), (1, 2, 3)).save(path, compress_level=0)
    raw = path.read_bytes()
    archive = ObservationArchive(tmp_path, "cycle")
    archive.add_batch([material(1)])
    runtime.history.screen_observation._archive = archive
    runtime.history.screen_observation._voice_session_id = cid
    runtime.history.image_records.append({
        "conversation_id": cid, "attachments": [{"attachment_id": "capture-local", "mime_type": "image/png",
            "base64": base64.b64encode(raw).decode("ascii"), "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}]})
    with local_client(runtime) as client:
        with client.websocket_connect("/ws", headers={"origin": "http://testserver"}) as desktop:
            desktop.send_json({"type": "command", "request_id": "mode", "command": "display.mode",
                               "payload": {"generation": 7, "selection_generation": 1}})
            desktop.send_json({"type": "command", "request_id": "subscribe", "command": "subscribe", "payload": {}})
            read(desktop, "runtime.snapshot")
            for number, (source, expected) in enumerate([
                ("./" + path.name, raw), (str(path), raw), ("server:" + path.name, raw),
                ("attachment:capture-local", raw), ("observation:cycle/1", material(1)[1]),
                ("observation:old/1", None), ("attachment:expired", None),
            ], 1):
                text = f"![示例]({source})"
                receipt = post(client, {**payload, "request_id": f"card-{number}",
                    "display": [{"content": text, "duration_seconds": 12}]}).json()
                assert receipt["status"] == "submitted"
                command = read(desktop, "display.command")["payload"]
                assert command["delivery"] == number and command["content"] == text
                if expected is not None:
                    info = command["image"]
                    assert info["conversation_id"] == cid and "base64" not in info
                    assert info["sha256"] == hashlib.sha256(expected).hexdigest()
                    chunks = [read(desktop, "conversation.image")["payload"]]
                    for index in range(1, chunks[0]["total"]):
                        chunks.append(read(desktop, "conversation.image")["payload"])
                    assert all(m["attachment_id"] == info["attachment_id"] for m in chunks)
                    assert base64.b64decode("".join(m["data"] for m in chunks)) == expected
                else:
                    assert command["image_error"] and "image" not in command
                status = "visible" if expected else "rejected"
                desktop.send_json({"type": "command", "request_id": f"ack-{number}", "command": "display.receipt",
                    "payload": {"generation": 7, "delivery": number, "status": status, "reason": command.get("image_error")}})
                desktop.send_json({"type": "command", "request_id": "sync", "command": "subscribe", "payload": {}})
                read(desktop, "runtime.snapshot")
                fact = runtime.history.shadow_context_snapshot().frames[-1]
                assert fact.kind == "display_receipt" and fact.content["root_cause"] == f"card-{number}"
                assert fact.content["status"] == status and fact.content["reason"] == command.get("image_error")


@pytest.mark.asyncio
async def test_display_remote_path_stays_on_client_and_stale_images_never_replace_card(display_runtime, monkeypatch):
    from asonai.server import floating_display

    runtime, session, _ = display_runtime
    display = runtime.floating_display
    device = runtime.devices.connect("paired", capabilities=("execution_v1",))
    runtime.devices.commit_switch(runtime.devices.prepare_switch("paired", runtime.devices.generation))
    assert display.set_mode("viewer", {"generation": 8, "selection_generation": 1}, device)
    target = display.target()
    monkeypatch.setattr(runtime.device_remote_sessions, "execution_workspaces", lambda device_id: [
        {"default": True, "workspace_id": "desk", "scope_id": "physical", "path": r"D:\图片"}])
    packets = []
    async def publish(packet):
        packets.append(packet.payload)
    monkeypatch.setattr(runtime.bus, "publish", publish)
    async def show(text):
        await display.submit(target, session.voice_session_id, None, DisplayDecision(text, 15))
    await show("![本机](./截图 1.png)")
    await asyncio.gather(*display._background)
    assert packets[-1]["local_image"] == {
        "device_id": device.device_id, "core_session_id": runtime.core_session_id,
        "path": r"D:\图片\截图 1.png", "workspace_id": "desk", "scope_id": "physical",
        "connection_generation": device.connection_generation, "executor_generation": device.executor_generation}
    assert "image" not in packets[-1] and display._ready_image is None
    await show("![本机](C:/其他目录/图.png)")
    await asyncio.gather(*display._background)
    assert packets[-1]["local_image"]["path"] == r"C:\其他目录\图.png"
    await show("![核心](server:不存在.png)")
    await asyncio.gather(*display._background)
    assert "image_error" in packets[-1] and "local_image" not in packets[-1]
    started, release = asyncio.Event(), asyncio.Event()
    async def slow(*args):
        started.set()
        await release.wait()
        return {"image": {"attachment_id": "stale"}}, "old"
    monkeypatch.setattr(floating_display, "prepare_image", slow)
    await show("![旧图](server:old.png)")
    await started.wait()
    await show("更新后的卡片")
    release.set()
    await asyncio.gather(*display._background)
    assert [p["delivery"] for p in packets] == [1, 2, 3, 5]
    assert packets[-1]["content"] == "更新后的卡片"


@pytest.mark.asyncio
async def test_server_image_to_remote_stops_on_window_rejection(display_runtime, monkeypatch):
    from PIL import Image
    from asonai.server.http_api import _send_image_chunks, _VoiceSocketWriter
    from asonai.server.snapshot import ProtocolSequencer

    runtime, session, _ = display_runtime
    display = runtime.floating_display
    device = runtime.devices.connect("paired", capabilities=("execution_v1",))
    runtime.devices.commit_switch(runtime.devices.prepare_switch("paired", runtime.devices.generation))
    assert display.set_mode("viewer", {"generation": 3, "selection_generation": 1}, device)
    root = runtime._runtime_data_dir / "workspace"
    root.mkdir(exist_ok=True)
    Image.new("RGB", (200, 200), (1, 2, 3)).save(root / "原件.png", compress_level=0)
    packets = []
    async def publish(packet):
        packets.append(packet.payload)
    monkeypatch.setattr(runtime.bus, "publish", publish)
    await display.submit(display.target(), session.voice_session_id, None, DisplayDecision("![原图](server:./原件.png)", 12))
    await asyncio.gather(*display._background)
    packet = packets[0]
    assert "local_image" not in packet and "image" in packet
    assert not display.accepts_command("different", packet)
    sent = []
    class Window:
        async def send_json(self, frame):
            sent.append(frame["payload"])
            assert display.receive("viewer", {"generation": 3, "delivery": 1, "status": "rejected", "reason": "图片排版失败"})
    image = packet["image"]
    display.send_image(1, lambda encoded: _send_image_chunks(
        _VoiceSocketWriter(Window()), ProtocolSequencer(session.voice_session_id), session.voice_session_id,
        image["attachment_id"], image["mime_type"], encoded, request_id="picture",
        allowed=lambda: display.accepts_command("viewer", packet)))
    await asyncio.gather(*display._background)
    assert len(sent) == 1 and sent[0]["total"] > 1 and "图片排版失败" in display.feedback


def test_background_show_clear_and_voice_decisions_share_one_delivery_sequence(display_runtime):
    runtime, session, payload = display_runtime
    with local_client(runtime) as client:
        with client.websocket_connect("/ws", headers={"origin": "http://testserver"}) as desktop:
            desktop.send_json({"type": "command", "request_id": "mode", "command": "display.mode",
                               "payload": {"enabled": True, "generation": 7}})
            desktop.send_json({"type": "command", "request_id": "subscribe", "command": "subscribe", "payload": {}})
            read(desktop, "runtime.snapshot")
            assert runtime.state.listening is False
            first = post(client, payload)
            assert first.status_code == 200
            assert first.json()["status"] == "submitted"
            assert first.json()["delivery"] == 1
            assert read(desktop, "display.command")["payload"]["content"] == "# 后台图文"
            replay = post(client, payload)
            assert replay.json()["result"] == "duplicate"
            assert replay.json()["delivery"] == 1
            assert post(client, {**payload, "display": [{"cancel": True}]}).status_code == 409
            assert client.portal is not None
            client.portal.call(runtime.floating_display.submit, runtime.floating_display.target(),
                               runtime.conversation.conversation_id, "voice-turn", DisplayDecision("语音侧补充", 5))
            assert read(desktop, "display.command")["payload"]["delivery"] == 2
            cleared = post(client, {**payload, "request_id": "clear-1", "display": [{"cancel": True}]})
            assert cleared.json()["delivery"] == 3
            cancel = read(desktop, "display.command")["payload"]
            assert cancel["content"] is None and cancel["duration_seconds"] is None
            assert runtime.state.listening is False
            assert session.activation_id == "background-activation"


def test_background_display_rejects_unavailable_mode_and_old_activation(display_runtime):
    runtime, session, payload = display_runtime
    with local_client(runtime) as client:
        assert post(client, payload, authorized=False).status_code == 401
        unavailable = post(client, payload)
        assert unavailable.status_code == 409
        assert unavailable.json()["result"] == "unavailable"
        session.activation_id = "different-activation"
        assert post(client, payload).json()["result"] == "stale"
        session.activation_id = None
        assert post(client, payload).json()["result"] == "stale"
        assert runtime.floating_display._delivery == 0


def test_background_display_does_not_adopt_a_mode_changed_during_binding_check(display_runtime):
    runtime, session, payload = display_runtime
    original = session._callback_matches_or_reconcile

    async def check_and_switch(value):
        matched = await original(value)
        target = runtime.floating_display.target()
        assert target is not None
        runtime.floating_display.set_mode(target.connection_id, {"enabled": True, "generation": 8})
        return matched

    session._callback_matches_or_reconcile = check_and_switch
    with local_client(runtime) as client:
        with client.websocket_connect("/ws", headers={"origin": "http://testserver"}) as desktop:
            desktop.send_json({"type": "command", "request_id": "mode", "command": "display.mode",
                               "payload": {"enabled": True, "generation": 7}})
            desktop.send_json({"type": "command", "request_id": "subscribe", "command": "subscribe", "payload": {}})
            read(desktop, "runtime.snapshot")
            response = post(client, payload)
            assert response.status_code == 409
            assert response.json()["result"] == "unavailable"
            assert runtime.floating_display._delivery == 0


@pytest.mark.parametrize("display", [[], [{"cancel": False}], [{"content": "正文", "duration_seconds": 4}],
                                     [{"content": "正文", "duration_seconds": True}], [{"cancel": True}, {"cancel": True}]])
def test_background_display_validates_shared_content_contract(display_runtime, display):
    runtime, _, payload = display_runtime
    with local_client(runtime) as client:
        assert post(client, {**payload, "display": display}).status_code == 422
        assert runtime.floating_display._delivery == 0


def test_concurrent_background_retries_publish_once_and_retry_unavailable_is_allowed(display_runtime):
    runtime, session, payload = display_runtime

    async def run():
        calls = []

        async def unavailable():
            return {"result": "unavailable", "reason": "悬浮窗未启用"}

        async def publish():
            calls.append(True)
            await asyncio.sleep(0)
            return {"result": "accepted", "status": "submitted", "generation": 5, "delivery": 9}

        assert (await session.accept_display(payload, unavailable))["result"] == "unavailable"
        first, second = await asyncio.gather(session.accept_display(payload, publish),
                                             session.accept_display(payload, publish))
        assert first["result"] == "accepted"
        assert second["result"] == "duplicate"
        assert first["delivery"] == second["delivery"] == 9
        assert calls == [True]
        invalid = {**payload, "request_id": "unexpected", "device_id": "remote"}
        assert (await session.accept_display(invalid, publish))["result"] == "conflict"
        assert runtime.state.listening is False

    asyncio.run(run())
