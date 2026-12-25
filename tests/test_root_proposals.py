"""根代理动作询问的受理、用户答复和二等信箱生命周期。所有根唤醒只使用本地测试会话。"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.main_voice_support import main_voice
from tests.test_dsh_floating_display import display_runtime, local_client
from voice_terminal.agent.root_scheduler import RootMailbox
from voice_terminal.server.http_api import _remote_management_request_spec
from voice_terminal.shadow_agent.contracts import request_shadow_action_definition
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.root_proposals import RootActionProposals


def test_authenticated_ui_reply_after_root_turn_ended(display_runtime, monkeypatch):
    runtime, session, payload = display_runtime
    payload.pop("display")
    payload["question"] = "要现在检查日志吗？"
    root = SimpleNamespace(request_wake=AsyncMock(return_value="started"))
    runtime.root_mailbox = RootMailbox(root, lambda: False)
    runtime.root_mailbox.reset(session.epoch)
    monkeypatch.setenv("VOICE_APP_INTERNAL_TOKEN", "isolated-desktop-token")
    headers = {"Authorization": "Bearer isolated-display-token"}
    create = "/api/internal/dsh-bridge/proposal.create"
    decide = "/internal/application/approval"
    with local_client(runtime) as client:
        assert client.post(create, json=payload).status_code == 401
        assert client.post(create, json={**payload, "activation_id": "old"}, headers=headers).status_code == 409
        receipt = client.post(create, json=payload, headers=headers).json()
        assert receipt["result"] == "accepted"
        assert client.post(create, json=payload, headers=headers).json() == {**receipt, "result": "duplicate"}
        assert client.post(create, json={**payload, "question": "看另一个窗口吗？"}, headers=headers).status_code == 409
        assert not hasattr(session,"approvals") and not runtime.state.listening
        root.request_wake.assert_not_awaited()
        session.activation_id = None
        [card] = runtime._shadow_product_snapshot()["pending_proposals"]
        assert card["question"] == payload["question"]
        first = runtime.history.secondary_mailbox.snapshot()
        assert runtime.history.secondary_mailbox.wake_pending()
        body = {"approval_id": card["proposal_id"], "run_seq": card["run_seq"],
                "kind": "root_proposal", "decision": "rejected"}
        assert _remote_management_request_spec("approval.decide", body) == ("POST", decide, body)
        with pytest.raises(ValueError):
            _remote_management_request_spec("approval.decide", {**body, "decision": "allowed-until-silence"})
        assert client.post(decide, json=body, headers=headers).status_code == 403
        desktop = {"Authorization": "Bearer isolated-desktop-token"}
        assert client.post(decide, json={**body, "decision": "allowed-until-silence"}, headers=desktop).status_code == 422
        assert client.post(decide, json=body, headers=desktop).json()["result"] == "accepted"
        assert client.post(decide, json=body, headers=desktop).json()["result"] == "duplicate"
        assert client.post(decide, json={**body, "decision": "allowed-once"}, headers=desktop).status_code == 409
        root.request_wake.assert_awaited_once()
        assert runtime.root_proposals.pending() == [] and not hasattr(session,"approvals")
        runtime.history.secondary_mailbox.consume(first)
        [update] = runtime.history.secondary_mailbox.snapshot().values()
        assert not runtime.history.secondary_mailbox.wake_pending()
        assert update["payload"] == {"proposal_id": card["proposal_id"], "question": card["question"],
                                     "status": "拒绝", "source": "界面"}
        assert runtime.history.shadow_context_snapshot().frames[-1].content == update["payload"]


def service():
    ledger = SessionLedger()
    session = SimpleNamespace(dsh_session_id="root", voice_session_id="voice", epoch=1,
                              request_wake=AsyncMock(return_value="started"))
    owner = SimpleNamespace(history=ledger, shadow_session=session, publish_shadow_product=AsyncMock(),
                            root_mailbox=RootMailbox(session, lambda: False))
    owner.root_mailbox.reset(1)
    ledger.on_shadow_frame = owner.root_mailbox.observe
    return RootActionProposals(owner), owner


def propose(proposals, request="one"):
    return proposals.create({"dsh_session_id": "root", "voice_session_id": "voice", "epoch": 1,
                             "activation_id": "activation", "request_id": request,
                             "question": f"要检查 {request} 日志吗？"}, 3)


@pytest.mark.parametrize("reply, before_history", [("同意", False), ("拒绝", False), ("修改", True), (None, False)])
def test_voice_reply_is_one_marker_bound_to_frozen_question(reply, before_history):
    async def scenario():
        proposals, owner = service()
        ledger = owner.history
        ledger.conversation.append("user_turn", turn_id="old", text="日志好长")
        first = propose(proposals)
        second = propose(proposals, "two")
        assert proposals.voice_target("old") is None
        # 主语音先前已看过创建更新，稍后的用户轮仍有相同的可答对象。
        ledger.secondary_mailbox.consume(ledger.secondary_mailbox.snapshot())
        if not before_history:
            ledger.commit_input("answer", "先看最后一页")
            ledger.conversation.append("user_turn", turn_id="answer", text="先看最后一页")
        seen = []

        class Provider:
            def stream_events(self, messages, **kwargs):
                seen.extend(messages)
                async def stream():
                    yield {"type": "content", "text": json.dumps({
                        "speak": {"state": "wait", "controls": [], "text": ""},
                        "actions": [{"name": "request_shadow"}] if reply == "修改" else [],
                        "proposal_reply": reply}, ensure_ascii=False)}
                    yield {"type": "finish", "reason": "stop"}
                return stream()

        voice, _ = main_voice(Provider(), ledger)
        voice.registry.action_definitions = lambda: [request_shadow_action_definition()]
        voice.shadow_waker = AsyncMock()
        voice.root_proposals = proposals
        await voice.observe("USER_INPUT_FINALIZED", turn_id="answer", text="先看最后一页")
        identity = (voice.episode_id, "request")
        voice.agent_step_id = identity[1]
        voice._identity_turns[identity] = "answer"
        assert "proposal_reply" in voice._decision_schema()["required"]
        assert await voice._step(identity, {"USER_INPUT_FINALIZED"}) == "completed"
        assert first["question"] in json.dumps(seen, ensure_ascii=False)
        assert not ledger.secondary_mailbox
        await asyncio.sleep(0)
        assert voice.shadow_waker.await_count == int(reply == "修改")  # 独立提醒不随答复一并丢弃。
        if reply is None:
            owner.shadow_session.request_wake.assert_not_awaited()
            assert len(proposals.pending()) == 2
        else:
            await owner.root_mailbox.task
            owner.shadow_session.request_wake.assert_awaited_once()
            assert [row["proposal_id"] for row in proposals.pending()] == [second["proposal_id"]]
            assert proposals.voice_target("answer") is None
            fact = ledger.shadow_context_snapshot().frames[-1]
            assert fact.kind == "root_action_reply"
            assert fact.content == {"status": reply, "source": "主语音", "question": first["question"],
                                    "proposal_id": first["proposal_id"], "turn_id": "answer"}
            if before_history:
                assert ledger.shadow_context_snapshot().frames == (fact,)
                assert not ledger.has_input("answer")
                completed_wake = owner.root_mailbox.task
                ledger.commit_input("answer", "先看最后一页")
                frames = ledger.shadow_context_snapshot().frames
                assert [frame.kind for frame in frames] == ["root_action_reply", "user_input"]
                evidence = frames[-1]
                assert evidence.content["turn_id"] == "answer"
                assert evidence.content["transcript"] == "先看最后一页"
                assert owner.root_mailbox.task is completed_wake
                assert "input_settlement" not in owner.root_mailbox.direct
                owner.shadow_session.request_wake.assert_awaited_once()
    asyncio.run(scenario())


@pytest.mark.parametrize("voice_first", [True, False])
def test_racing_decisions_wake_once_and_reset_invalidates_old_target(voice_first):
    async def scenario():
        proposals, owner = service()
        first = propose(proposals)
        later = propose(proposals, "queued")
        target = first["proposal_id"]
        owner.history.conversation.append("user_turn", turn_id="answer", text="改看最后一页")
        frozen = proposals.voice_target("answer")
        assert frozen["proposal_id"] == target
        ui = proposals.reply(target, 3, "同意")
        voice = proposals.reply(frozen["proposal_id"], 3, "修改", turn_id="answer")
        replies = await asyncio.gather(*((voice, ui) if voice_first else (ui, voice)))
        assert [r["result"] for r in replies] == ["accepted", "stale"]
        await owner.root_mailbox.task
        owner.shadow_session.request_wake.assert_awaited_once()
        assert proposals.voice_target("answer") is None
        owner.history.conversation.append("user_turn", turn_id="next", text="现在可以检查")
        assert proposals.voice_target("next")["proposal_id"] == later["proposal_id"]
        # 界面决定在下一次打开录音后仍可读取；语音自己的决定不回投。
        owner.history.secondary_mailbox.clear()
        proposals.restore_unread()
        delivered = [row["payload"] for row in owner.history.secondary_mailbox.snapshot().values()]
        assert any(row["proposal_id"] == target for row in delivered) is not voice_first
        second = propose(proposals, "two")
        owner.history.reset()
        owner.shadow_session.epoch = owner.history.shadow_context_epoch
        assert not proposals.pending()
        assert (await proposals.reply(second["proposal_id"], 3, "同意"))["result"] == "stale"
        owner.shadow_session.request_wake.assert_awaited_once()
    asyncio.run(scenario())


def test_busy_root_retries_until_reply_revision_is_received():
    async def scenario():
        proposals, owner = service()
        owner.shadow_session.last_submitted_revision = 0
        first = propose(proposals)
        await proposals.reply(first["proposal_id"], 3, "拒绝")
        await owner.root_mailbox.task
        assert owner.root_mailbox.direct == {"root_action_reply": first["proposal_id"]}
        owner.shadow_session.last_submitted_revision = owner.history.shadow_input_revision
        owner.root_mailbox.backoff_until = 0
        owner.root_mailbox._advance()
        await owner.root_mailbox.task
        assert not owner.root_mailbox.direct
        assert len(owner.history.shadow_context_snapshot().frames) == 1
    asyncio.run(scenario())


def test_resume_keeps_pending_card_and_only_unread_ui_decision(tmp_path):
    async def scenario():
        proposals, owner = service()
        owner.history.attach_storage(tmp_path, resume=True)
        try:
            first = propose(proposals)
            second = propose(proposals, "two")
            owner.history.secondary_mailbox.consume(owner.history.secondary_mailbox.snapshot())
            await proposals.reply(first["proposal_id"], 3, "同意")
            await owner.root_mailbox.task
        finally:
            assert owner.history.close_storage()
        restored, owner = service()
        owner.history.attach_storage(tmp_path, resume=True)
        try:
            restored.restore_unread()
            assert [row["proposal_id"] for row in restored.pending()] == [second["proposal_id"]]
            [update] = owner.history.secondary_mailbox.snapshot().values()
            assert update["payload"]["status"] == "同意"
            assert update["payload"]["question"] == first["question"]
            assert (await restored.reply(first["proposal_id"], 3, "同意"))["result"] == "duplicate"
            owner.shadow_session.request_wake.assert_not_awaited()
        finally:
            assert owner.history.close_storage()
    asyncio.run(scenario())


def test_retired_desktop_handoff_cannot_be_restored(display_runtime):
    runtime, session, payload = display_runtime
    service = runtime.root_proposals
    assert not hasattr(service, "request_desktop")
    assert not hasattr(service, "wait_handoff")
    assert not service._bound({"desktop_handoff": True})
    assert not hasattr(session,"approvals")


def test_regular_proposals_remain_independent_of_desktop(display_runtime):
    runtime, session, payload = display_runtime
    service = runtime.root_proposals
    receipt = service.create({**payload, "question": "是否开始新的整理任务？"}, session._run_seq)
    assert receipt["proposal_id"] in service.rows
    assert service._bound(service.rows[receipt["proposal_id"]])
    assert not hasattr(session,"approvals")
