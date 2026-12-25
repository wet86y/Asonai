"""本轮协议修订的正式入口组合回归；复用隔离产品实例及原鉴权。"""
import asyncio

import pytest

from tests.test_device_business_channels import context
from tests.test_dsh_bridge import FakeClient, FakeContext, MutableContext
from voice_terminal.dsh.bridge import DshMappingStore, DshShadowAgentSession


def scheduled(context):
    events = []

    async def publish(values):
        events.extend(values)

    client = FakeClient()
    session = DshShadowAgentSession(client=client, mapping_store=DshMappingStore(context.root / "http-map.json"),
        context_source=FakeContext(), voice_session_id="voice-http", workspace=context.root, production_sink=publish)
    session.dsh_session_id = "dsh-http"
    session.last_applied_revision = 2
    hub = context.runtime.dsh.bridge_hub
    hub.register(session)
    headers = {"authorization": f"Bearer {hub._token}"}
    body = {"protocol_version": "2.0", "voice_session_id": session.voice_session_id,
        "dsh_session_id": session.dsh_session_id, "epoch": session.epoch, "context_revision": 2,
        "activation_id": "schedule-http", "run_origin": "schedule", "request_id": "http-result",
        "event_id": "http-final", "event": {"type": "result", "text": "正式 HTTP 定时结果"}}
    return session, client, events, headers, body


def test_root_exchange_uses_bound_execution_across_evaluations(context):
    from types import SimpleNamespace
    from voice_terminal.agent.root_scheduler import RootMailbox
    from voice_terminal.session.ledger import SessionLedger
    from voice_terminal.shadow_agent.context import ShadowContextProjector

    async def run():
        session, _, _, headers, base = scheduled(context)
        previous = context.runtime.root_mailbox
        previous_observation = context.runtime.history.screen_observation
        try:
            observation = context.runtime.history.screen_observation = SimpleNamespace(audio_available=True)
            ledger = SessionLedger()
            session.context_source = ShadowContextProjector(ledger)
            box = context.runtime.root_mailbox = RootMailbox(session, lambda: True)
            ledger.on_shadow_frame = box.observe
            ledger.commit_input("one", "下午")
            ledger.commit_input("two", "明天")
            box.restore_exchange(2, [])
            ledger.commit_input("three", "改成下周")
            body = {k: v for k, v in base.items() if k not in {"event_id", "event"}}
            body.pop("run_origin")
            body["activation_id"] = session.execution_id
            assert session.activation_id is None and session.execution_id
            path = "/api/internal/dsh-bridge/shadow.exchange"
            assert (await context._request("POST", path, json=body)).status_code == 401
            read = await context._request("POST", path, json=body, headers=headers)
            assert read.status_code == 200, read.text
            assert read.json()["audio_available"] is True
            assert [f["content"]["transcript"] for f in read.json()["frames"]] == ["改成下周"]
            assert box.claimed == 2
            session.activation_id = "next-evaluation"
            assert session.execution_id == body["activation_id"]
            ledger.commit_input("four", "周二")
            ack = {**body, "written_revisions": [read.json()["revision"]], "request_id": "ack"}
            stale = {**ack, "activation_id": "other"}
            assert (await context._request("POST", path, json=stale, headers=headers)).status_code == 409
            assert box.claimed == 2
            observation.audio_available = False
            confirmed = await context._request("POST", path, json=ack, headers=headers)
            assert confirmed.status_code == 200
            assert confirmed.json()["audio_available"] is False
            assert (box.claimed, box.pending, session.last_applied_revision) == (3, 4, 2)
            box.diary(ledger.publish_diary(dict(instance="A", task_id="1", finding_id="one", text="安装完成",
                                                worker_id="observer", revision=1)))
            pending = await context._request("POST", path, json={**body, "request_id": "read-diary"}, headers=headers)
            assert pending.json()["diary"][0]["text"] == "安装完成"
            assert pending.json()["diary_through"] == 1 and box.diary_claimed == 0
            assert pending.json()["diary_preview"][0]["text"] == "安装完成"
            assert pending.json()["diary_settlements"] == []
            query = {**body, "query": "observation", "request_id": "query-diary",
                     "parameters": {"material": "diary", "instance": "A"}}
            route = "/api/internal/dsh-bridge/observation.query"
            session.activation_id = None
            page = await context._request("POST", route, json=query, headers=headers)
            assert page.status_code == 200, page.text
            assert page.json()["query_result"]["items"][0]["text"] == "安装完成"
            assert box.diary_claimed == 0
            denied = await context._request("POST", route, json={**query, "worker_request_id": "observer"}, headers=headers)
            assert denied.status_code == 422
            accepted = await context._request("POST", path, json={**body, "request_id": "ack-diary",
                    "diary_through": 1}, headers=headers)
            assert accepted.status_code == 200 and (box.diary_claimed, box.claimed) == (1, 3)
            still_active = await context._request("POST", path, json={**body, "request_id": "read-preview"}, headers=headers)
            assert still_active.status_code == 200 and "diary" not in still_active.json()
            assert still_active.json()["diary_preview"] == pending.json()["diary_preview"]
            assert still_active.json()["diary_settlements"] == []
            # 先行日记已经确认，正式完成结算仍通过独立领取位置交付。
            ledger.set_diary_status("A", "completed")
            ledger.commit_runtime_context("observation_submission", {"instance": "A", "task_id": "1",
                "worker_id": "observer", "assignment_revision": 1, "request_id": "completed-batch",
                "status": "completed", "finding_id": "one", "ranges": []})
            settled = await context._request("POST", path, json={**body, "request_id": "read-settlement"}, headers=headers)
            assert settled.status_code == 200, settled.text
            assert "diary" not in settled.json() and settled.json()["diary_preview"] == []
            assert settled.json()["diary_settlements"][0]["settlement_id"] == "completed-batch"
            assert settled.json()["diary_settlements"][0]["text"] == "安装完成"
            invalid = {**body, "request_id": "bad-settlement", "diary_settlement_ids": ["unknown"]}
            assert (await context._request("POST", path, json=invalid, headers=headers)).status_code == 409
            assert ledger.diary_settlements()
            confirmation = {**body, "request_id": "ack-settlement", "diary_settlement_ids": ["completed-batch"]}
            assert (await context._request("POST", path, json=confirmation, headers=headers)).status_code == 200
            assert ledger.diary_settlements() == [] and box.diary_claimed == 1
            assert (await context._request("POST", path, json=confirmation, headers=headers)).status_code == 200
            await session.cancel()
            assert session.execution_id != body["activation_id"]
            assert (await context._request("POST", path, json=ack, headers=headers)).status_code == 409
            assert (await context._request("POST", route, json=query, headers=headers)).status_code == 422
        finally:
            context.runtime.root_mailbox = previous
            context.runtime.history.screen_observation = previous_observation
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


def test_scheduled_result_authentication_binding_and_strict_dispatch_through_http(context):
    async def run():
        session, client, events, headers, body = scheduled(context)
        try:
            path = "/api/internal/dsh-bridge/shadow.event"
            denied = await context._request("POST", path, json=body)
            assert denied.status_code == 401 and events == [] and session.activation_id is None
            accepted = await context._request("POST", path, json=body, headers=headers)
            assert accepted.status_code == 200 and accepted.json()["result"] == "accepted", accepted.text
            assert len(events) == 1 and events[0].text == body["event"]["text"]
            assert session.activation_id is None and session._run_seq == 1
            duplicate = await context._request("POST", path, json=body, headers=headers)
            assert duplicate.status_code == 200 and duplicate.json()["result"] == "duplicate"
            assert len(events) == 1
            late = {key: value for key, value in body.items() if key not in {"event_id", "event"}}
            late.update(request_id="late-start", action_seq=1, state="running")
            response = await context._request("POST", "/api/internal/dsh-bridge/shadow.activity", json=late, headers=headers)
            assert response.status_code == 409 and session.activation_id is None and session._run_seq == 1
            assert client.calls == []  # 正式结果不反查同一插件的状态。
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


@pytest.mark.parametrize("change", [
    {"protocol_version": "1.0"}, {"voice_session_id": "other"}, {"dsh_session_id": "other"},
    {"epoch": 0}, {"context_revision": 1}, {"run_origin": "voice"}, {"extra": "unknown"},
    {"event": {"type": "result", "text": "invalid", "extra": True}},
])
def test_scheduled_http_callback_rejects_foreign_or_malformed_envelopes(context, change):
    async def run():
        session, _, events, headers, body = scheduled(context)
        try:
            response = await context._request("POST", "/api/internal/dsh-bridge/shadow.event",
                                              json={**body, **change}, headers=headers)
            assert response.status_code >= 400, response.text
            assert events == []
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


@pytest.mark.parametrize("state", ["retired", "active"])
def test_scheduled_http_callback_cannot_take_over_a_retired_or_active_binding(context, state):
    async def run():
        session, _, events, headers, body = scheduled(context)
        try:
            if state == "retired":
                session._retired = True
            else:
                session.activation_id = "another-active-run"
            previous = session.activation_id
            response = await context._request("POST", "/api/internal/dsh-bridge/shadow.event", json=body, headers=headers)
            assert response.status_code == 409 and events == [] and session.activation_id == previous
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


def test_formal_approval_http_is_independent_of_the_display_watermark(context):
    async def run():
        session, client, _, headers, body = scheduled(context)
        base = {key: value for key, value in body.items() if key not in {"event_id", "event"}}
        path = "/api/internal/dsh-bridge/shadow.activity"
        try:
            display = await context._request("POST", path, json={**base, "action_seq": 90, "state": "running"}, headers=headers)
            assert display.status_code == 200, display.text
            approval = {**base, "request_id": "http-approval", "action_seq": 1, "activity": {
                "stream": "approval", "phase": "started", "item_id": "approval-http", "approval_id": "http-request",
                "tool_name": "device_file", "text": "读取本次隔离测试文件", "voice_eligible": False}}
            response = await context._request("POST", path, json=approval, headers=headers)
            # 历史分类审批不再能创建待批任务；当前根的动作询问独立于展示序号。
            assert response.status_code == 409 and response.json()["result"] == "conflict"
            assert not session.snapshot().get("pending_approval_ids")
            from unittest.mock import patch
            proposal = {k: v for k, v in base.items() if k != "run_origin"}
            proposal.update(request_id="http-proposal", question="查看本轮结果吗？")
            runtime = context.runtime
            with patch.object(runtime, "shadow_session", session), \
                    patch.object(runtime.conversation, "conversation_id", session.voice_session_id):
                url = "/api/internal/dsh-bridge/proposal.create"
                result = await context._request("POST", url, json=proposal, headers=headers)
                assert result.status_code == 200 and result.json()["result"] == "accepted", result.text
                repeat = await context._request("POST", url, json=proposal, headers=headers)
                assert repeat.status_code == 200 and repeat.json()["result"] == "duplicate", repeat.text
                stale = await context._request("POST", url, json={**proposal, "activation_id": "other"}, headers=headers)
                assert stale.status_code == 409 and stale.json()["result"] == "stale", stale.text
            assert not any(operation == "session.state" for operation, _ in client.calls)
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


def test_host_step_ownership_is_not_execution_permission(context):
    async def run():
        session, _, events, headers, body = scheduled(context)
        try:
            path = "/api/internal/dsh-bridge/shadow.event"
            execution = session.execution_id
            assert execution == "3266e78bc1a24c4739f755f82ebc7b6b"
            first = dict(body, execution_id=execution, run_origin="host")
            denied = await context._request("POST", path, json={**first, "execution_id": "wrong"}, headers=headers)
            assert denied.status_code == 409 and not events and not session.root_running
            response = await context._request("POST", path, json=first, headers=headers)
            assert response.status_code == 200 and response.json()["result"] == "accepted"
            assert session.execution_id == execution and not session.root_running and len(events) == 1
            response = await context._request("POST", path, json=first, headers=headers)
            assert response.json()["result"] == "duplicate" and len(events) == 1
            await session.cancel()
            assert session.execution_id != execution
            response = await context._request("POST", path, json=first, headers=headers)
            assert response.status_code == 409 and not session.root_running
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())


@pytest.mark.parametrize("predecessor", [None, "earlier"])
def test_host_terminal_can_arrive_before_context_sync_response(context, predecessor):
    async def run():
        session, client, events, headers, base = scheduled(context)
        source = session.context_source = MutableContext()
        session.activation_id = predecessor
        source.advance("已在途交付的新交流")
        terminal = dict(base, activation_id="next-host", run_origin="host",
                        execution_id=session.execution_id, context_revision=3)
        if predecessor:
            terminal["previous_evaluation"] = predecessor
        original = client.call

        async def call(operation, payload):
            if operation == "context.update":
                assert session.last_applied_revision == 2
                path = "/api/internal/dsh-bridge/shadow.event"
                denied = await context._request("POST", path, json={**terminal, "context_revision": 4}, headers=headers)
                assert denied.status_code == 409 and not events
                denied = await context._request("POST", path, json={**terminal, "execution_id": "revoked"}, headers=headers)
                assert denied.status_code == 409 and not events
                response = await context._request("POST", path, json=terminal, headers=headers)
                assert response.status_code == 200 and response.json()["result"] == "accepted", response.text
                assert session.last_applied_revision == 3
                assert session.activation_id is None and len(events) == 1
            return await original(operation, payload)

        client.call = call
        try:
            await asyncio.wait_for(session._sync_context(), 5)
            assert session.last_applied_revision == 3 and len(events) == 1
            assert not session.root_running
            assert not any(operation == "session.state" for operation, _ in client.calls)
        finally:
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()

    asyncio.run(run())


def test_background_receipt_and_delayed_host_settlement(context):
    from voice_terminal.agent.root_scheduler import RootMailbox

    async def run():
        session, _, events, headers, base = scheduled(context)
        previous = context.runtime.root_mailbox
        try:
            box = context.runtime.root_mailbox = RootMailbox(session, lambda: True)
            prefix = "/api/internal/dsh-bridge/"
            async def post(path, payload):
                return await context._request("POST", prefix + path, json=payload, headers=headers)
            request = {k:v for k,v in base.items() if k not in {"activation_id","event_id","event","run_origin"}}
            task = dict(request, execution_id=session.execution_id, source="background_result")
            assert (await post("root.trigger",task)).json()["result"] == "accepted"
            assert (await post("root.trigger",task)).json()["result"] == "duplicate"
            assert box.pending_background == {task["request_id"]} and not session.root_running
            assert (await post("root.trigger",dict(task,consumed=True))).status_code == 200
            assert (await post("root.trigger",task)).json()["result"] == "duplicate"
            assert not box.pending_background

            session.activation_id = "earlier"
            start = dict(request,execution_id=session.execution_id, run_origin="host", action_seq=1,
                         previous_evaluation="earlier",activation_id="later",state="running")
            assert (await post("shadow.activity", start)).status_code == 200
            assert session.activation_id == "later" and session.root_running
            late = dict(base, activation_id="earlier", run_origin="host",execution_id=session.execution_id)
            assert (await post("shadow.event",late)).status_code == 409
            assert session.activation_id == "later" and not events
            finish = dict(late,activation_id="later",event_id="later-result", request_id="later-request")
            assert (await post("shadow.event", finish)).status_code == 200
            assert (await post("shadow.event",late)).status_code == 409
            assert not session.root_running and len(events) == 1
            await session.cancel()
            stale = await post("root.trigger", task)
            assert stale.status_code == 409 and stale.json()["result"] == "stale"
        finally:
            context.runtime.root_mailbox = previous
            context.runtime.dsh.bridge_hub.unregister(session)
            await session.close()
    asyncio.run(run())
