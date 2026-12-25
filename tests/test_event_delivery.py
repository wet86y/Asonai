"""事件交付跨边界回归。使用真实根信箱和会话桥接，替代宿主网络。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.test_dsh_bridge import ReconciliationClient
from tests.test_observation_diary import submission
from tests.test_root_delivery import runtime
from tests.test_user_clarification import change
from voice_terminal.agent.root_scheduler import RootMailbox
from voice_terminal.dsh.bridge import DshBridgeHub, DshMappingStore, DshShadowAgentSession
from voice_terminal.server.product import ShadowProductProjection
from voice_terminal.shadow_agent.context import ShadowContextProjector


class Host(ReconciliationClient):
    """可模拟请求受理前后丢回执的独立宿主。"""

    def __init__(self):
        super().__init__()
        self.scope = "isolated-binding"
        self.accepted = set()
        self.written = set()
        self.settlements = set()

    @property
    def wakes(self):
        return [body for op, body in self.calls if op == "wake"]

    async def call(self, operation, body):
        if operation == "wake" and operation not in self.fail_without_apply:
            self.accepted.add(body["request_id"])
        if operation == "session.cancel":
            self.activation_id = ""
        reply = await super().call(operation, body)
        if operation in {"session.open", "session.state"}:
            reply["wake_scope"] = self.scope
        if operation == "session.state":
            if "wake_request_id" in body:
                reply["wake_status"] = ("accepted" if body["wake_request_id"] in self.accepted
                                       else "missing" if body["wake_scope"] == self.scope else "unknown")
            reply["written_revisions"] = sorted(self.written.intersection(body.get("exchange_revisions", ())))
            reply["written_settlements"] = sorted(self.settlements.intersection(body.get("settlement_ids", ())))
        return reply


def attach(owner, base, client):
    owner._application_session_ready = True
    owner._closed = owner._cleanup_in_progress = False
    owner.shadow_product = ShadowProductProjection()
    owner.publish_shadow_product = AsyncMock()
    owner.dsh = SimpleNamespace(bridge_hub=DshBridgeHub("isolated"))
    session = owner.shadow_session = DshShadowAgentSession(
        client=client, mapping_store=DshMappingStore(base / "mapping.json"),
        context_source=ShadowContextProjector(owner.history), voice_session_id="voice-1", workspace=base)
    box = owner.root_mailbox = RootMailbox(session, owner._root_dispatch_blocked,
        changed=owner._save_root_mailbox, clarification=owner._current_clarification)
    box.reset(session.epoch)
    session.on_unread_context = box.requeue_unread
    session.on_mailbox_change = box.notify
    owner.history.on_shadow_frame = box.observe
    owner.history.on_diary_change = box.notify
    return box, session


def manual_input(history, text):
    # 沿用发送方的正式交流帧，测试根收件与确认，不依赖某一客户端的快捷键实现。
    history._commit_shadow_input("user", "user_text", {"id": "text", "turn_id": None, "text": text})


async def flush(box):
    for _ in range(5):
        await asyncio.sleep(0)
        if box.task:
            await box.task
        if box._probe_task:
            await box._probe_task


async def finish(session, unread=0):
    activation = session.activation_id
    session.client.activation_id = ""
    assert await session.accept_event(dict(
        protocol_version="2.0", request_id="end-" + activation, event_id="result-" + activation,
        voice_session_id=session.voice_session_id, dsh_session_id=session.dsh_session_id,
        epoch=session.epoch, context_revision=session.last_applied_revision, activation_id=activation,
        unread_revision=unread, event={"type": "no_action"})) == "accepted"


async def ask(owner):
    session = owner.shadow_session
    question = change(1, "请说明时间", execution=session.execution_id)
    question["source_session_id"] = session.dsh_session_id
    assert await owner.publish_voice_event(question) == "accepted"
    await owner._voice_mailbox.acknowledge(question["event_id"])


@pytest.mark.asyncio
@pytest.mark.parametrize("applied", [True, False])
@pytest.mark.parametrize("exchange", [True, False])
@pytest.mark.parametrize("cold", [True, False])
async def test_original_identity_survives_lost_wake(tmp_path, applied, exchange, cold):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    if exchange:
        owner.history.commit_input("t", "检查")
    (host.fail_after_apply if applied else host.fail_without_apply).add("wake")
    host.fail_without_apply.add("session.state")
    box.trigger("voice_request", "first")
    await flush(box)
    assert len(host.wakes) == 2 and box._probe_timer and not box._timer
    key = host.wakes[0]["request_id"]
    saved = owner.history.session_state["root_mailbox"]["unconfirmed"]
    assert saved[key]["direct"] == {"voice_request": "first"}
    assert "execution_snapshot" not in saved[key]["ticket"]
    if cold:
        await box.close()
        box, session = attach(owner, tmp_path, host)
        for frame in owner.history.shadow_context_snapshot().frames:
            box.observe(session.epoch, frame, restoring=True)
        box.restore_unconfirmed(saved)
    host.fail_after_apply.clear()
    host.fail_without_apply.clear()
    box._start_probe()
    await flush(box)
    assert len(host.wakes) == (2 if applied else 3)
    assert {p["request_id"] for p in host.wakes} == {key}
    assert {p["activation_id"] for p in host.wakes} == {host.activation_id} == {session.activation_id}
    assert session.root_running and not box.unconfirmed and not box._timer
    await box.close()


@pytest.mark.asyncio
async def test_missing_receipt_after_host_replacement_is_not_proof_of_failure(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    host.fail_without_apply.update({"wake", "session.state"})
    owner.history.commit_input("t", "核对材料")
    box.trigger("voice_request", "first")
    await flush(box)
    host.fail_without_apply.clear()
    host.scope = "replacement"
    box._start_probe()
    await flush(box)
    assert box.unconfirmed and not box._timer and not box._probe_timer
    assert len(host.wakes) == 2 and not session.root_running
    box.trigger("research_completed", "new")
    await flush(box)
    assert len(host.wakes) == 3 and session.root_running
    assert box.unconfirmed
    await box.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("confirmed", [False, True])
@pytest.mark.parametrize("kind", ["ordinary", "answer", "text", "proposal", "notice", "settlement"])
async def test_end_reoffers_only_unwritten_independent_events(tmp_path, kind, confirmed, enabled):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    history = owner.history
    box.set_auto_exchange(enabled)
    if kind == "settlement":
        seq = history.publish_diary(dict(instance="target", worker_id="observer", task_id="1",
            revision=1, finding_id="found", text="已完成"))
        box.diary(seq)
        history.commit_runtime_context("observation_submission", {
            **submission("done", "1", 1, "found"), "status": "completed", "instance": "target"})
    else:
        await session.request_wake()
        if kind == "answer":
            await ask(owner)
            history.commit_input("answer", "明天上午")
        elif kind == "ordinary":
            history.commit_input("t", "天气")
        elif kind == "text":
            manual_input(history, "查看进度")
            box.trigger("voice_request", "text")
        elif kind == "proposal":
            history.commit_root_proposal_reply({"proposal_id": "p1", "decision": "同意"}, box)
        elif kind == "notice":
            notice = history.publish_observation_notice(dict(id="n", request_id="n", worker_id="observer",
                task_id="1", assignment_revision=1, status="blocked", error="合成错误"))
            box.trigger("screen_observer", notice)
    await flush(box)
    assert len(host.wakes) == 1
    if confirmed:
        box.step_exchange(session, session.epoch, session.execution_id)
        receipt = ({"diary_settlement_ids": ["done"]} if kind == "settlement"
                   else {"written": [history.shadow_input_revision]})
        assert box.step_exchange(session, session.epoch, session.execution_id, **receipt) == {}
    await finish(session, 0 if confirmed else session.last_applied_revision)
    await flush(box)
    assert len(host.wakes) == (1 if confirmed or kind == "ordinary" else 2)
    assert bool(box._timer) == (kind == "ordinary" and enabled and not confirmed)
    if kind == "answer":
        assert owner._current_clarification()
    if kind == "settlement":
        assert bool(history.pending_diary_ids()) != confirmed
    await box.close()


@pytest.mark.asyncio
async def test_written_settlement_survives_lost_callback_without_new_inference(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    owner.history.publish_diary(dict(instance="target", worker_id="observer", task_id="1",
        revision=1, finding_id="found", text="已完成"))
    owner.history.commit_runtime_context("observation_submission", {
        **submission("done", "1", 1, "found"), "status": "completed", "instance": "target"})
    await flush(box)
    batch = box.step_exchange(session, session.epoch, session.execution_id)
    assert batch["diary_settlements"][0]["settlement_id"] == "done"
    host.settlements.add("done")
    await finish(session)
    await flush(box)
    assert not owner.history.pending_diary_ids() and len(host.wakes) == 1
    await box.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("answer", ["before", "after", "none"])
async def test_question_recovery_only_admits_speech_after_question(tmp_path, answer):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    box.set_auto_exchange(False)
    owner.history.commit_input("old", "提问前的旧闲聊")
    await session.request_wake()
    await ask(owner)
    await finish(session)
    await box.close()
    box, session = attach(owner, tmp_path, host)
    box.set_auto_exchange(False)
    for frame in owner.history.shadow_context_snapshot().frames:
        box.observe(session.epoch, frame, restoring=True)
    if answer == "before":
        owner.history.commit_input("new", "周二")
    await owner._restore_clarification(session)
    if answer == "after":
        owner.history.commit_input("new", "周二")
    await flush(box)
    assert len(host.wakes) == (1 if answer == "none" else 2)
    assert owner._current_clarification()
    await box.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["ordinary", "direct", "background"])
async def test_archive_cancel_does_not_reactivate_retiring_session(tmp_path, source):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    clock = 0
    box.anchor = 0
    box._now = lambda: clock
    await session.request_wake()
    if source == "ordinary":
        owner.history.commit_input("t", "进度")
    elif source == "direct":
        box.backoff_until = 4
        box.trigger("voice_request", "old")
    else:
        box.background_result("old")
    await flush(box)
    clock = 5
    await owner._settle_session_for_archive()
    await flush(box)
    assert not session.root_running and not box._timer and len(host.wakes) == 1
    owner.history.reset()
    box.reset(owner.history.shadow_context_epoch)
    owner._archive_phase(False)
    await flush(box)
    assert len(host.wakes) == 1 and not box.direct and not box.unconfirmed
    await box.close()


@pytest.mark.asyncio
async def test_failed_archive_resumes_old_mail_and_still_accepts_completed_writes(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    owner.history.commit_input("a", "记录")
    box.trigger("voice_request", "current")
    await flush(box)
    execution = session.execution_id
    owner._archive_phase(True)
    assert box.step_exchange(session, 1, execution, written=[1]) == {}
    box.trigger("voice_request", "during")
    await flush(box)
    assert len(host.wakes) == 1 and box.direct == {"voice_request": "during"}
    await finish(session)
    owner._archive_phase(False)
    await flush(box)
    assert len(host.wakes) == 2 and not box.direct and box.claimed == 1
    await box.close()


@pytest.mark.asyncio
async def test_repeated_unread_backs_off_without_delaying_an_independent_task(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    box.set_auto_exchange(False)
    manual_input(owner.history, "消息")
    box.trigger("voice_request", "text")
    await flush(box)
    await finish(session, 1)
    await flush(box)
    assert len(host.wakes) == 2
    await finish(session, 1)
    await flush(box)
    assert len(host.wakes) == 2 and box._timer
    box.trigger("research_completed", "new")
    await flush(box)
    assert len(host.wakes) == 3
    assert box.step_exchange(session, 1, session.execution_id, written=[1]) == {}
    await finish(session)
    await flush(box)
    assert len(host.wakes) == 3 and not box._timer
    await box.close()


@pytest.mark.asyncio
async def test_unknown_delivery_is_not_polled_on_activity_or_replayed_after_cancel(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    host.fail_without_apply.update({"wake", "session.state"})
    box.trigger("voice_request", "first")
    await flush(box)
    host.fail_without_apply.clear()
    host.scope = "changed"
    box._start_probe()
    await flush(box)
    count = len(host.calls)
    for _ in range(15):
        session._notify_runtime_state()
        await asyncio.sleep(0)
    await flush(box)
    assert len(host.calls) == count and box.unconfirmed
    await session.cancel()
    box.recovered()
    await flush(box)
    assert not box.unconfirmed and len(host.wakes) == 2
    await box.close()


@pytest.mark.asyncio
async def test_cold_written_exchange_and_settlement_are_reconciled_without_waking(tmp_path):
    owner, host = runtime(tmp_path), Host()
    box, session = attach(owner, tmp_path, host)
    history = owner.history
    manual_input(history, "已处理")
    history.publish_diary(dict(instance="target", worker_id="observer", task_id="1",
        revision=1, finding_id="found", text="已完成"))
    history.commit_runtime_context("observation_submission", {
        **submission("done", "1", 1, "found"), "status": "completed", "instance": "target"})
    box.trigger("voice_request", "text")
    await flush(box)
    box.step_exchange(session, session.epoch, session.execution_id)
    host.written.add(1)
    host.settlements.add("done")
    await box.close()
    host.activation_id = ""
    box, session = attach(owner, tmp_path, host)
    for frame in history.shadow_context_snapshot().frames:
        box.observe(session.epoch, frame, restoring=True)
    box.restore_exchange(0, [])
    box.notify()
    await flush(box)
    assert box.claimed == 1 and not history.pending_diary_ids()
    assert len(host.wakes) == 1 and not session.root_running
    await box.close()


@pytest.mark.asyncio
async def test_changed_host_during_immediate_reconciliation_does_not_replay(tmp_path):
    class Replacement(Host):
        async def call(self, operation, body):
            if operation == "wake":
                self.scope = "replacement"
            return await super().call(operation, body)

    owner, host = runtime(tmp_path), Replacement()
    box, _ = attach(owner, tmp_path, host)
    host.fail_without_apply.add("wake")
    box.trigger("voice_request", "first")
    await flush(box)
    assert len(host.wakes) == 1 and len(box.unconfirmed) == 1
    host.fail_without_apply.clear()
    box._start_probe()
    await flush(box)
    assert len(host.wakes) == 1 and len(box.unconfirmed) == 1
    assert not box._timer and not box._probe_timer
    await box.close()
