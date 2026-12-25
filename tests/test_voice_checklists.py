from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
from voice_terminal.config import AppConfig
from voice_terminal.dsh.bridge import DshMappingStore, DshShadowAgentSession
from voice_terminal.dsh.checklists import VoiceChecklists
from voice_terminal.server.product import ShadowProductProjection
from voice_terminal.server.websocket import SessionRuntime, create_app
from voice_terminal.session.secondary_mailbox import SecondaryMailbox
from voice_terminal.shadow_agent.contracts import ShadowEvent


def row(identity, text, revision=1, role="root", state="reported"):
    return {"id": identity, "role": role, "revision": revision, "run": "task-" + identity, "title": "当前工作", "state": state,
            "todos": [{"content": text, "status": "in_progress"}]}


def test_workbench_reply_survives_child_and_settlement_but_not_new_activation():
    view, mailbox = VoiceChecklists(), SecondaryMailbox()
    view.accept({**row("child", "查资料", role="research"), "private": "不可见"}, mailbox)
    view.accept(row("root", "核对"), mailbox)
    rows = view.display_rows()
    assert [r["id"] for r in rows] == ["root", "child"]
    assert "private" not in rows[1]
    rows[0]["todos"].clear()
    assert view.rows["root"]["todos"]
    product = ShadowProductProjection()
    runtime = {"available": True, "dsh_session_id": "root", "epoch": 1, "activation_id": "a"}
    product.snapshot(runtime)
    product.update_events([ShadowEvent("answer", "result", "正式答复", 1, activation_id="a")])
    assert product.snapshot(runtime)["root_running"]
    runtime["activation_id"] = None
    for updated in (row("root", "剩余步骤", 2, state="partial"), row("child", "补充", 2, "research")):
        view.accept(updated, mailbox)
        snapshot = product.snapshot({**runtime, "checklist_progress": view.progress()})
        assert not snapshot["root_running"]
        assert snapshot["root_reply"]["text"] == "正式答复"
    assert product.snapshot({**runtime, "activation_id": "b"})["root_reply"] is None
    assert view.display_rows("b")[0]["state"] == "partial"
    view.accept({**row("root", "已完成", 3, state="completed"), "activation": "a"}, mailbox)
    assert [r["id"] for r in view.display_rows("b")] == ["child"]
    assert "activation" not in view.display_rows()[0]
    product.update_events([ShadowEvent("question", "input_required", "请选择", 2, activation_id="b")])
    assert product.snapshot(runtime)["root_reply"]["event_kind"] == "input_required"
    assert product.snapshot({**runtime, "epoch": 2})["root_reply"] is None


def test_checklists_coalesce_independently_and_ack_only_captured_version():
    mailbox, view = SecondaryMailbox(), VoiceChecklists()
    root, child = row("root", "核对目标", 2), row("research-one", "查原文", role="research")
    second, third = row("research-two", "核对另一本手册", role="research"), row("research-three", "跟踪进度", role="research")
    with pytest.raises(ValueError, match="清单字段无效"):
        view.accept(row("screen-one", "已退役的独立观察清单", role="screen"), mailbox)
    assert not mailbox.snapshot() and not view.rows
    assert view.accept(root, mailbox)
    frozen = mailbox.snapshot()
    for independent in (child, second, third):
        assert view.accept(independent, mailbox)
    assert not view.accept(child, mailbox)
    changed = row("root", "复核资料", 3)
    assert view.accept(changed, mailbox)
    assert not view.accept(root, mailbox)
    assert not mailbox.consume(frozen)
    expected = [child, second, third, changed]
    assert [item["payload"] for item in mailbox.snapshot().values()] == [
        {k: row[k] for k in ("id", "revision", "role")} for row in expected]
    assert [view.rows[row["id"]] for row in expected] == expected
    assert len(mailbox.consume(mailbox.snapshot())) == 4
    assert not view.accept(changed, mailbox)
    assert not mailbox and view.rows["research-one"] == child
    with pytest.raises(ValueError):
        view.accept({**changed, "todos": [{"id": "bad"}]}, mailbox)
    assert view.rows["root"] == changed and not mailbox
    view.clear()
    assert not mailbox.valid(frozen)


@pytest.mark.asyncio
async def test_authenticated_checklist_updates_idle_voice_and_existing_reader(tmp_path):
    runtime = SessionRuntime(AppConfig(), runtime_data_dir=tmp_path / "runtime")
    source = SimpleNamespace(ledger=runtime.history, shadow_context_epoch=1)
    client = SimpleNamespace(call=AsyncMock())
    port = DshShadowAgentSession(client=client, mapping_store=DshMappingStore(tmp_path / "map.json"),
        context_source=source, voice_session_id="voice", workspace=tmp_path)
    port._opened = True
    port.prepare_callback_binding = AsyncMock()
    runtime.dsh.bridge_hub.register(port)
    registry = VoiceShadowRegistry(available=True, research_port=port)
    body = {"protocol_version": "2.0", "request_id": "one", "voice_session_id": "voice",
            "dsh_session_id": port.dsh_session_id, "epoch": 1, "checklist": row(port.dsh_session_id, "查证", 12)}
    route = "/api/internal/dsh-bridge/checklist.publish"
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(runtime)), base_url="http://test") as http:
            headers = {"authorization": "Bearer " + runtime.dsh.bridge_hub._token}
            assert (await http.post(route, json=body)).status_code == 401
            assert (await http.post(route, json=body, headers=headers)).json()["result"] == "accepted"
            assert (await http.post(route, json=body, headers=headers)).json()["result"] == "duplicate"
            assert (await http.post(route, json={**body, "epoch": 2}, headers=headers)).status_code in (404, 409)
        mailbox = runtime.history.secondary_mailbox
        runtime.shadow_session = port
        assert runtime._shadow_product_snapshot()["agent_checklists"] == [body["checklist"]]
        runtime.shadow_session = None
        assert port.activation_id is None and len(mailbox.consume(mailbox.snapshot())) == 1
        product = ShadowProductProjection()
        assert "查证" in product.snapshot(port.snapshot())["summary"]
        assert len(product.snapshot(port.snapshot())["timeline"]) == 1
        assert registry.service_status("read_research_card") == "READY"
        meta = {k: v for k, v in body["checklist"].items() if k != "todos"}
        client.call.return_value = {"entries": [meta], "revision": 88, "result": "accepted"}
        assert (await registry.read_research({"source": "checklist"}, "catalog"))["entries"] == [meta]
        client.call.return_value = {"checklist": body["checklist"], "revision": 12, "result": "accepted"}
        lookup = {"source": "checklist", "id": port.dsh_session_id}
        result = await registry.read_research(lookup, "read")
        assert result["checklist"] == body["checklist"] and result["revision"] == 12 and not mailbox
        assert client.call.await_args.args[0] == "checklist.read"
        with pytest.raises(ValueError, match="修订|更新"):
            await registry.read_research({**lookup, "revision": 4}, "old-page")
    finally:
        runtime.dsh.bridge_hub.unregister(port)
        await runtime.close_background_services()
        await runtime.dsh.close()


@pytest.mark.asyncio
async def test_child_progress_consumption_does_not_republish_or_wake_root_for_own_rows(tmp_path):
    from voice_terminal.agent.root_scheduler import RootMailbox
    runtime = SessionRuntime(AppConfig(), runtime_data_dir=tmp_path / "runtime")
    session = DshShadowAgentSession(client=SimpleNamespace(call=AsyncMock()),
        mapping_store=DshMappingStore(tmp_path / "map.json"),
        context_source=SimpleNamespace(ledger=runtime.history, shadow_context_epoch=1),
        voice_session_id="voice", workspace=tmp_path)
    session._opened = True
    session.prepare_callback_binding = AsyncMock()
    runtime.dsh.bridge_hub.register(session)
    box = runtime.root_mailbox = RootMailbox(session, lambda: False)
    box.reset(1)
    route = "/api/internal/dsh-bridge/checklist.publish"
    body = {"protocol_version": "2.0", "voice_session_id": "voice", "dsh_session_id": session.dsh_session_id, "epoch": 1}
    headers = {"authorization": "Bearer " + runtime.dsh.bridge_hub._token}
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(runtime)), base_url="http://test") as http:
            async def publish(req, entry, consumed=False):
                response = await http.post(route, json={**body, "request_id": req, "checklist": entry,
                    "root_consumed": consumed}, headers=headers)
                assert response.status_code == 200
                return response.json()["result"]
            own = dict(row(session.dsh_session_id, "等待"), summary="等待核查结果", todos=[])
            assert await publish("own", own) == "accepted"
            assert "等待核查结果" in session.checklists.progress()["text"]
            assert box.task is None
            child = row("child", "待核查", role="research")
            child["todos"][0]["status"] = "waiting"
            assert await publish("child", child) == "accepted"
            box._advance()
            assert box.task is None
            assert child in session.checklists.display_rows()
            frozen = runtime.history.secondary_mailbox.snapshot()
            assert await publish("read", child, True) == "duplicate"
            box._advance()
            assert box.task is None
            assert runtime.history.secondary_mailbox.valid(frozen)
            assert await publish("replay", child) == "duplicate"
            box._advance()
            assert box.task is None
    finally:
        await box.close()
        runtime.dsh.bridge_hub.unregister(session)
        await runtime.close_background_services()
        await runtime.dsh.close()


def test_blocked_checklist_wakes_once_and_keeps_unread_notice_across_updates():
    mailbox, view = SecondaryMailbox(), VoiceChecklists()
    view.accept(row("root", "普通进度"), mailbox)
    assert not mailbox.wake_pending()
    blocked = row("root", "需要资料", 2)
    blocked["todos"][0]["status"] = "blocked"
    view.accept(blocked, mailbox)
    assert mailbox.wake_pending()
    view.accept({**blocked, "revision": 3, "summary": "修改受阻说明"}, mailbox)
    assert mailbox.wake_pending()
    mailbox.consume(mailbox.snapshot())
    view.accept({**blocked, "revision": 4, "summary": "继续核查"}, mailbox)
    assert not mailbox.wake_pending()
    view.accept({**blocked, "revision": 5, "state": "blocked"}, mailbox)
    assert not mailbox.wake_pending()
