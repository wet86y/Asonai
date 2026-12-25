"""根代理自然语言澄清。使用隔离信箱、真实交流账本和合成宿主回执。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tests.test_root_delivery import runtime
from tests.test_voice_interaction import packet, runtime as voice_runtime
from voice_terminal.agent.root_scheduler import RootMailbox
from voice_terminal.dsh.bridge import DshMappingStore, DshShadowAgentSession
from voice_terminal.server.product import ShadowProductProjection
from voice_terminal.shadow_agent.context import ShadowContextProjector
from voice_terminal.shadow_agent.contracts import ShadowEvent
from voice_terminal.shadow_agent.durable_mailbox import DurableVoiceMailbox


def change(step, question=None, *, order=0, execution="work", options=()):
    body = dict(event_id=f"test-{execution}-{step}-{order}", source_session_id="voice-shadow-root",
                voice_session_id="voice-1", epoch=1, execution_id=execution,
                clarification=dict(action="ask" if question else "close", step=step, order=order))
    if question:
        body.update(text=question, delivery="user_notice", payload=dict(
            root_cause="private-call", kind="clarification", options=list(options)))
    return body


def setup_root(tmp_path):
    owner = runtime(tmp_path)
    session = owner.shadow_session
    owner.shadow_product = ShadowProductProjection()
    session.execution_id = "work"
    session.activation_id = None
    session.context_source = ShadowContextProjector(owner.history)
    session.epoch = owner.history.shadow_context_epoch
    session.request_wake = AsyncMock(return_value="started")
    session.snapshot = lambda: dict(available=True, active=bool(session.activation_id),
                                    activation_id=session.activation_id, user_input_required=False)
    session.latest_context = lambda pos: DshShadowAgentSession.latest_context(session, pos)
    owner.root_mailbox = box = RootMailbox(session, lambda: False, now=0, clarification=owner._current_clarification)
    box.reset(session.epoch)
    owner.history.on_shadow_frame = box.observe
    return owner, box


async def settled(box):
    for _ in range(3):
        await asyncio.sleep(0)
        if box.task:
            await box.task


@pytest.mark.asyncio
async def test_user_speech_continues_open_question_without_polling_or_pairing(tmp_path):
    owner, box = setup_root(tmp_path)
    session = owner.shadow_session
    question = change(1, "你希望哪天出发？", options=["周一", "周二"])
    session.activation_id = "first"
    owner.history.set_shadow_runtime_state(available=True, active=True, activation_id="first")
    assert await owner.publish_voice_event(question) == "accepted"
    assert await owner.publish_voice_event(question) == "duplicate"
    assert owner._shadow_product_snapshot()["phase"] == "working"
    assert owner._shadow_product_snapshot()["user_input_required"] is True
    # 问题经主语音持久事件入史，不能作为用户发言或关闭根评估。
    voice = voice_runtime()
    voice.ledger = owner.history
    owner.controller = SimpleNamespace(episode=voice, accept_durable_voice_event=voice.accept_durable_voice_event)
    owner.state.listening = True
    await owner._deliver_voice_mailbox()
    assert not await owner._voice_mailbox.pending()
    assert "DURABLE_VOICE_EVENT" in voice.pending
    messages = voice.messages({"DURABLE_VOICE_EVENT"})
    assert packet(messages)["shadow"]["user_input_required"] is True
    visible = str(messages)
    assert visible.count("你希望哪天出发？") == 1
    assert "周一" in visible and "周二" in visible and "private-call" not in visible
    assert "用户按自己的方式回答" in visible
    assert session.activation_id == "first"
    session.activation_id = None
    owner.shadow_product.update_events([ShadowEvent("end", "no_action", "", 1, activation_id="first")])
    owner.history.set_shadow_runtime_state(active=False)
    waiting = owner._shadow_product_snapshot()
    assert packet(voice.messages(set()))["shadow"]["user_input_required"] is True
    assert waiting["phase"] == "waiting" and waiting["user_input_required"] and not waiting["root_running"]
    for now in (4, 8, 12):
        box.notify()
        await settled(box)
    session.request_wake.assert_not_awaited()
    # 即使普通交流唤醒已关闭，新用户原话也可唤醒本次待答。换话题和部分回答均不自动结清。
    box.set_auto_exchange(False)
    for n, text in enumerate(("先说说天气", "这周不行", "下周五下午吧"), 1):
        owner.history.commit_input(str(n), text)
        await settled(box)
        assert session.request_wake.await_count == n
        offer = box.step_exchange(session, 1, "work")
        assert offer["clarification"] == {"question": "你希望哪天出发？", "options": ["周一", "周二"]}
        [frame] = offer["frames"]
        assert frame["kind"] == "user_input" and frame["content"]["transcript"] == text
        assert box.step_exchange(session, 1, "work", written=[frame["revision"]]) == {}
        assert not box.step_exchange(session, 1, "work")["frames"]
    owner.shadow_product.update_events([ShadowEvent("report", "result", "其他任务已完成", 4)])
    assert owner._shadow_product_snapshot()["user_input_required"]
    assert await owner.publish_voice_event(change(2)) == "accepted"
    assert not owner._shadow_product_snapshot()["user_input_required"]
    assert packet(voice.messages(set()))["shadow"]["user_input_required"] is False
    assert "clarification" not in box.step_exchange(session, 1, "work")
    assert not await owner._voice_mailbox.pending()
    owner.history.commit_input("4", "普通新话题")
    await settled(box)
    assert session.request_wake.await_count == 3
    await box.close()


@pytest.mark.asyncio
async def test_clarification_persists_after_delivery_and_old_operations_cannot_reopen_or_close(tmp_path):
    owner, box = setup_root(tmp_path)
    first, follow, close = change(5, "何时？"), change(5, "还需要地点", order=1), change(8)
    assert await owner.publish_voice_event(first) == "accepted"
    await owner._voice_mailbox.acknowledge(first["event_id"])
    owner._voice_mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
    assert owner._current_clarification()["question"] == "何时？"
    assert await owner.publish_voice_event(first) == "duplicate"
    assert await owner.publish_voice_event(follow) == "accepted"
    assert await owner.publish_voice_event(change(5, "同版本冲突", order=1)) == "conflict"
    assert await owner.publish_voice_event(change(4)) == "stale"
    assert owner._current_clarification()["question"] == "还需要地点"
    assert await owner.publish_voice_event(dict(first, event_id="notice", payload={}, clarification=None)) == "accepted"
    assert await owner.publish_voice_event(close) == "accepted"
    owner._voice_mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
    assert await owner.publish_voice_event(close) == "duplicate"
    assert await owner.publish_voice_event(follow) == "stale"
    assert owner._current_clarification() is None
    assert [item.event_id for item in await owner._voice_mailbox.pending()] == ["notice"]
    assert await owner.publish_voice_event(change(9, "新的问题")) == "accepted"
    assert await owner.publish_voice_event(close) == "stale"
    assert owner._current_clarification()["question"] == "新的问题"
    await box.close()


@pytest.mark.asyncio
async def test_clarification_cancellation_and_generation_changes_invalidate_only_old_questions(tmp_path):
    owner, box = setup_root(tmp_path)
    assert await owner.publish_voice_event(change(1, "旧问题")) == "accepted"
    owner.shadow_session.execution_id = "next"
    assert not owner._current_clarification()
    assert await owner.publish_voice_event(change(2)) == "stale"
    received = []
    owner.controller = SimpleNamespace(episode=SimpleNamespace(closed=False),
                                       accept_durable_voice_event=AsyncMock(side_effect=received.append))
    owner.state.listening = True
    await owner._deliver_voice_mailbox()
    assert not received
    assert await owner.publish_voice_event(change(1, "新问题", execution="next")) == "accepted"
    assert [row.text for row in received] == ["新问题"]
    assert await owner.publish_voice_event(dict(change(3, execution="next"), epoch=2)) == "stale"
    assert owner._current_clarification()["question"] == "新问题"
    await box.close()


@pytest.mark.asyncio
async def test_clarification_save_failure_rolls_back_question_and_pending_delivery(tmp_path, monkeypatch):
    owner, box = setup_root(tmp_path)
    mailbox = owner._voice_mailbox
    ask, close = change(1, "什么时候？"), change(2)
    def fail():
        raise OSError("模拟写入失败")
    with monkeypatch.context() as patch:
        patch.setattr(mailbox, "_save", fail)
        with pytest.raises(OSError, match="模拟写入失败"):
            await owner.publish_voice_event(ask)
        assert not await mailbox.pending() and not owner._current_clarification()
    assert await owner.publish_voice_event(ask) == "accepted"
    with monkeypatch.context() as patch:
        patch.setattr(mailbox, "_save", fail)
        with pytest.raises(OSError, match="模拟写入失败"):
            await owner.publish_voice_event(close)
        assert len(await mailbox.pending()) == 1 and owner._current_clarification()
    assert await owner.publish_voice_event(close) == "accepted"
    assert not await mailbox.pending()
    await box.close()


@pytest.mark.asyncio
async def test_clarification_restores_original_binding_without_waking_or_repeating_the_question(tmp_path):
    from tests.test_dsh_bridge import FakeClient

    owner = runtime(tmp_path)
    owner._closed = False
    owner.shadow_product = ShadowProductProjection()
    owner.publish_shadow_product = AsyncMock()
    store = DshMappingStore(tmp_path / "mappings.json")
    def create(client):
        return DshShadowAgentSession(client=client, mapping_store=store,
            context_source=ShadowContextProjector(owner.history), voice_session_id="voice-1", workspace=tmp_path)

    original = owner.shadow_session = create(FakeClient())
    await original.request_wake()
    body = change(10, "恢复后再问", execution=original.execution_id)
    body["source_session_id"] = original.dsh_session_id
    assert await owner.publish_voice_event(body) == "accepted"
    assert await original.accept_event(dict(protocol_version="2.0", request_id="done", event_id="done",
        voice_session_id="voice-1", dsh_session_id=original.dsh_session_id, epoch=original.epoch,
        context_revision=original.last_applied_revision, activation_id=original.activation_id,
        event={"type":"result","text":"另一项工作已完成"})) == "accepted"
    assert not original.root_running and owner._current_clarification()
    client = FakeClient()
    cold = owner.shadow_session = create(client)
    owner._voice_mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
    owner.controller = SimpleNamespace(episode=SimpleNamespace(closed=False), accept_durable_voice_event=AsyncMock())
    owner.state.listening = True
    await owner._deliver_voice_mailbox()
    assert len(await owner._voice_mailbox.pending()) == 1
    await owner._restore_clarification(cold)
    assert client.calls == []
    assert cold.execution_id == original.execution_id
    assert owner._current_clarification()["question"] == "恢复后再问"
    assert not await owner._voice_mailbox.pending()
    await owner._restore_clarification(cold)
    owner.controller.accept_durable_voice_event.assert_awaited_once()
    await cold.cancel()
    assert owner._current_clarification() is None
    await cold.close()


@pytest.mark.asyncio
async def test_pending_input_coalesces_with_direct_event_and_forwards_newer_unread_version(tmp_path):
    owner, box = setup_root(tmp_path)
    session = owner.shadow_session
    assert await owner.publish_voice_event(change(1, "什么时间？")) == "accepted"
    started, release = asyncio.Event(), asyncio.Event()
    async def deliver():
        session.last_submitted_revision = owner.history.shadow_input_revision
        started.set()
        await release.wait()
        return "started"
    session.request_wake.side_effect = deliver
    owner.history.commit_input("t", "星期三")
    box.trigger("voice_request", "same")
    await started.wait()
    release.set()
    await settled(box)
    await settled(box)
    assert session.request_wake.await_count == 1
    started.clear()
    release.clear()
    owner.history.commit_input("t2", "上午")
    await started.wait()
    owner.history.update_input_refinement("t2", "上午十点")
    release.set()
    await settled(box)
    await settled(box)
    assert session.request_wake.await_count == 3 and session.last_submitted_revision == 3
    assert [r["kind"] for r in box.step_exchange(session, 1, "work")["frames"]] == [
        "user_input", "user_input", "asr_refinement"]
    owner.history.commit_input("next", "先到这里")
    assert await owner.publish_voice_event(change(2)) == "accepted"
    await settled(box)
    assert session.request_wake.await_count == 3
    await box.close()


def test_clarification_reports_do_not_echo_through_activity():
    from voice_terminal.dsh.activity_observation import DshActivityObservation
    activity = DshActivityObservation()
    for name in ("user_clarification", "request_user_input"):
        assert not activity.update({"stream":"tool", "tool_name":name, "text":"正式问题"})
    assert "正式问题" not in activity.progress("执行中")


@pytest.mark.asyncio
async def test_voice_question_snapshot_is_frozen_for_repair_and_close_only_refreshes_the_ui(tmp_path):
    from voice_terminal.agent.runtime_events import RecoverySignal
    owner, box = setup_root(tmp_path)
    owner.history.set_shadow_runtime_state(available=True, active=False)
    owner.bus = SimpleNamespace(publish=AsyncMock())
    owner._conversation_tasks = set()
    voice = voice_runtime()
    voice.ledger = owner.history
    owner.controller = SimpleNamespace(episode=voice, accept_durable_voice_event=voice.accept_durable_voice_event)
    owner.state.listening = True
    assert await owner.publish_voice_event(change(1, "在哪集合？")) == "accepted"
    await asyncio.gather(*owner._conversation_tasks)
    assert owner.bus.publish.await_args.args[0].payload["user_input_required"] is True
    first = voice.messages({"DURABLE_VOICE_EVENT"})
    assert packet(first)["shadow"]["user_input_required"] is True
    assert str(first).count("在哪集合？") == 1
    signal = RecoverySignal("TOOL_PROTOCOL_ERROR", "纠正动作", interaction_view=voice.interaction.view)
    voice.pending.clear()
    assert await owner.publish_voice_event(change(2)) == "accepted"
    await asyncio.gather(*owner._conversation_tasks)
    assert owner.bus.publish.await_args.args[0].payload["user_input_required"] is False
    assert not voice.pending and not await owner._voice_mailbox.pending()
    repair = voice.messages({"EXCEPTION_RECOVERY"}, recovery_signal=signal)
    assert packet(repair)["shadow"]["user_input_required"] is True
    assert packet(voice.messages(set()))["shadow"]["user_input_required"] is False
    owner.shadow_session.request_wake.assert_not_awaited()
    await box.close()
