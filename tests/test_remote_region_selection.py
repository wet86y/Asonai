"""远端框选：真实签名语音、管理及文件通道，图片最终进入同一模型上下文。"""
import asyncio
import hashlib
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from tests.test_device_business_channels import Socket, context
from tests.test_region_selection import Provider, material
from tests.test_scheduler_staircase import _speaking_runtime


async def eventually(predicate):
    for _ in range(100):
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("框选状态未在限时内到达")


@pytest.mark.parametrize("fault", [None, "picked", "foreign_ticket", "reselected", "cancelled", "file_cancelled"])
@pytest.mark.parametrize("floating", [False, True])
def test_signed_remote_selection_reaches_model_or_rejects_stale_material(context, monkeypatch, fault, floating):
    monkeypatch.setenv("ASONAI_APP_INTERNAL_TOKEN", "isolated-selection-host-token")
    async def scenario():
        runtime = context.runtime
        key, device = Ed25519PrivateKey.generate(), "selection-client"
        runtime.device_host_id = "selection-host"
        runtime.device_trust_store.approve(device, context._ssh_public_key(key))
        lease = await runtime.open_remote_device_session(device, ["audio_stream", "file_transfer", "screen_capture"])
        active = runtime.devices.prepare_switch(device, runtime.devices.generation)
        assert runtime.devices.commit_switch(active)
        provider = runtime.llm = Provider()
        ep = _speaking_runtime(provider)
        ep.ledger, ep.conversation = runtime.history, runtime.conversation
        ep.episode_id = runtime.conversation.conversation_id
        ep.floating_display = runtime.floating_display
        ep._start_heartbeat_clock_sync = lambda: None
        runtime.state.listening = True
        runtime.controller = SimpleNamespace(episode=ep, workspace=None, state=runtime.state)
        runtime.root_mailbox = SimpleNamespace(trigger=lambda *_args: None)
        voice, files = Socket(context), Socket(context)
        common = dict(connection_generation=lease.connection_generation, executor_generation=lease.executor_generation)

        async def command(name, payload):
            await voice.send({"type": "command", "request_id": uuid4().hex, "command": name, "payload": payload})

        async def management(arguments):
            body = {"protocol_version": 1, "request_id": uuid4().hex, "target_host_id": runtime.device_host_id,
                    "session_generation": lease.connection_generation, "operation": "screen.selection.prepare", "arguments": arguments}
            body["fields"] = {name: "中文字段说明" for name in body}
            response, _ = await context._signed_gateway_request(key, device, "/v1/management", body)
            assert response.status_code == 200, response.text
            return response.json()

        await voice.open(key, device, "/v1/voice", **common)
        await files.open(key, device, "/v2/files", **common)
        try:
            await command("display.mode", {"enabled": floating, "generation": 3})
            await eventually(lambda: runtime.floating_display.selection_target() is not None)
            assert (runtime.floating_display.target() is not None) is floating
            base = {"id": "aff-1", "generation": 3, "conversation_id": runtime.conversation.conversation_id}
            packet = material()
            packet["windows"] = [{"windowId": 42, "title": "远端仅供上下文的窗口", "processId": 14,
                                  "rect": [-32,0,0,24], "intersection": [-24,3,-8,11]}]
            if fault == "picked":
                from tests.test_region_selection import image
                packet = {"format": "png", "data": image("server", (32, 24))["base64"],
                          "source": packet["windows"][0]}
            raw = json.dumps({**base, "packet": packet}).encode()
            digest = hashlib.sha256(raw).hexdigest()
            # 上传预留可以先于松键抵达；图片受理必须同时拥有同一松键及上传票据。
            envelope = await management({**base, "expected_bytes": len(raw)})
            assert envelope["status"] == 200, envelope
            ticket = envelope["body"]
            transfer, parent = ticket["transfer_id"], ticket["parent_request_id"]
            inbox = next(iter(runtime._selection_inboxes.values()))
            if fault == "picked":
                await command("display.text", {**base, "stage": "begin"})
                await command("display.text", {**base, "stage": "release", "held": False})
                await eventually(lambda: bool(inbox.gestures) and inbox.gestures["aff-1"].released)
            else:
                await command("display.selection", {**base, "stage": "release"})
                await eventually(lambda: bool(inbox.releases))
            await files.send({"id": "begin", "action": "begin", "transfer_id": transfer, "parent_request_id": parent,
                              "operation": "file.sftp.upload", "maximum_bytes": len(raw)})
            assert (await files.reply("begin"))["status"] == 200
            await files.data(transfer, 0, raw)
            await files.send({"id": "finish", "action": "finish", "transfer_id": transfer, "bytes": len(raw), "sha256": digest})
            assert (await files.reply("finish"))["status"] == 200
            image_ticket = {"transfer_id": transfer, "parent_request_id": parent, "bytes": len(raw), "sha256": digest}
            if fault == "foreign_ticket":
                image_ticket["transfer_id"] = "0" * 32
            elif fault == "reselected":
                runtime.devices.prepare_switch(device, runtime.devices.generation)
                assert runtime.devices.commit_switch(runtime.devices.pending)
            elif fault in {"cancelled", "file_cancelled"}:
                if fault == "file_cancelled":
                    runtime.device_file_transfer_store.close(transfer_id=transfer, device_id=device, **common)
                await command("display.selection", {**base, "stage": "abort"})
                await eventually(lambda: not inbox.uploads)
            if fault == "picked":
                await command("display.text", {**base, "stage": "picture", "material": image_ticket})
                messages = await asyncio.wait_for(provider.calls.get(), 3)
                pics = [p for m in messages if isinstance(m["content"], list) for p in m["content"] if p["type"] == "image"]
                assert len(pics) == 1 and pics[0]["data"] == packet["data"]
                assert "远端仅供上下文的窗口" in str(messages)
                assert runtime.history.live_screen_capture("aff-1")["execution_device_id"] == device
                assert not inbox.uploads and transfer not in runtime.device_file_transfer_store._records
                return
            await command("display.selection", {**base, "stage": "images", "material": image_ticket})
            if fault is None:
                messages = await asyncio.wait_for(provider.calls.get(), 3)
                images = [part for message in messages if isinstance(message.get("content"), list)
                          for part in message["content"] if part.get("type") == "image"]
                assert len(images) == 2
                text = "\n".join(part["text"] for message in messages if isinstance(message.get("content"), list)
                                 for part in message["content"] if part.get("type") == "text")
                assert "远端仅供上下文的窗口" in text
                assert "远端仅供上下文的窗口" not in json.dumps(runtime.history.conversation.snapshot(), ensure_ascii=False)
                assert runtime.history.live_screen_capture("aff-1")["execution_device_id"] == device
                assert not inbox.uploads and transfer not in runtime.device_file_transfer_store._records
            else:
                while True:
                    event = await voice.receive()
                    if event["type"] == "error":
                        assert event["payload"]["code"] == "REGION_SELECTION_FAILED", event
                        break
                assert provider.calls.empty()
        finally:
            provider.finish.put_nowait(True)
            await ep.stop()
            await files.close()
            await voice.close()
            assert not runtime._selection_inboxes
            assert not runtime.device_file_transfer_store._records
            runtime.controller = runtime.root_mailbox = None

    asyncio.run(scenario())


def test_signed_remote_text_without_files(context, monkeypatch):
    monkeypatch.setenv("ASONAI_APP_INTERNAL_TOKEN", "isolated-selection-host-token")
    async def scenario():
        runtime = context.runtime
        key, device = Ed25519PrivateKey.generate(), "selection-client"
        runtime.device_host_id = "selection-host"
        runtime.device_trust_store.approve(device, context._ssh_public_key(key))
        lease = await runtime.open_remote_device_session(device, ["audio_stream"])
        active = runtime.devices.prepare_switch(device, runtime.devices.generation)
        assert runtime.devices.commit_switch(active)
        provider = runtime.llm = Provider()
        ep = _speaking_runtime(provider)
        ep.ledger, ep.conversation = runtime.history, runtime.conversation
        ep.episode_id = runtime.conversation.conversation_id
        ep.floating_display = runtime.floating_display
        ep._start_heartbeat_clock_sync = lambda: None
        runtime.state.listening = True
        runtime.controller = SimpleNamespace(episode=ep, workspace=None)
        runtime.root_mailbox = SimpleNamespace(trigger=lambda *_args: None)
        voice = Socket(context)
        common = dict(connection_generation=lease.connection_generation, executor_generation=lease.executor_generation)

        async def command(name, payload):
            await voice.send({"type": "command", "request_id": uuid4().hex, "command": name, "payload": payload})

        provider.supports_images = False
        await voice.open(key, device, "/v1/voice", **common)
        try:
            await command("display.mode", {"enabled": False, "generation": 3})
            await eventually(lambda: runtime.floating_display.selection_target() is not None)
            base = {"id": "aff-9", "generation": 3, "conversation_id": runtime.conversation.conversation_id}
            await command("display.text", {**base, "stage": "release"})
            await command("display.text", {**base, "stage": "text", "text": "远程原文", "index": 0, "final": True})
            messages = await asyncio.wait_for(provider.calls.get(), 3)
            assert "远程原文" in str(messages)
        finally:
            provider.finish.put_nowait(True)
            await ep.stop()
            await voice.close()
            runtime.controller = runtime.root_mailbox = None

    asyncio.run(scenario())
