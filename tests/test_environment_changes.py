"""环境驱动合同。只使用独立会话、模拟时钟与模拟回执。"""
import asyncio
import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest

from tests.test_voice_interaction import runtime, packet
from voice_terminal.agent.decision_envelope import Action, DecisionEnvelope, SpeechDecision
from voice_terminal.shadow_agent.contracts import ShadowEvent
from voice_terminal.server.websocket import SessionRuntime


def test_only_new_utterances_and_distinct_sources_enter_request():
    ep = runtime()
    ep.ledger.commit_input("t", "检查")
    for trigger in ("SYSTEM_CHECK", "SHADOW_EVENT_PRIORITY", "DURABLE_VOICE_EVENT", "APPROVAL_PENDING", "USER_INPUT_FINALIZED"):
        messages = ep.messages({trigger})
        tail = packet(messages)["runtime"]
        assert "transcript_updates" not in tail and "user_request_reference" not in tail
        assert sum("检查" == str(m["content"])[-2:] for m in messages if m["role"] == "user") == 1
    ep._frozen_inputs = {"a": {"text": "请看设备甲"}, "b": {"text": "还有设备乙"}}
    messages = ep.messages({"USER_SEGMENT_UPDATED"}, current_turn_id="b")
    values = [m["content"] for m in messages if m["role"] == "user"]
    assert all(sum(text in v for v in values) == 1 for text in ("请看设备甲", "还有设备乙"))


@pytest.mark.asyncio
@pytest.mark.parametrize("events", [set(), {"SHADOW_EVENT_PRIORITY"}, {"USER_SEGMENT_UPDATED"},
                                    {"USER_INPUT_REFINED"}, {"USER_INPUT_FINALIZED"}])
async def test_reminder_does_not_require_latest_user_or_final(events):
    ep = runtime()
    ep.shadow_waker = AsyncMock(return_value="started")
    ep.inputs["t"]["final"] = "USER_INPUT_FINALIZED" in events
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="run")
    row = dict(id="r", run="r", title="清单", state="reported", role="root", activation="run",
               revision=2, basedOn=1, summary="核验完成", todos=[])
    ep.registry.research_port = NS(checklists=NS(rows={"r": row}))
    for i in range(3):
        ep.ledger.commit_input(str(i), "嗯")
    assert "核验完成" in str(packet(ep.messages(events)))
    view = ep.interaction.view
    ep.last_turn_id = "later"
    request = DecisionEnvelope(SpeechDecision("wait"), (Action("request_shadow", {}),))
    for _ in range(2):
        await ep.interaction.dispatch(ep, (ep.episode_id,"r"), view, request, "logical")
    ep.shadow_waker.assert_awaited_once()


@pytest.mark.asyncio
async def test_deferred_speaker_does_not_block_result_or_leak_voice():
    ep = runtime()
    ep.inputs["t"]["text"] = "不允许泄漏"
    ep.defer_user_turn = lambda source: True
    ep._wake("USER_SEGMENT_UPDATED", turn_id="t")
    ep._wake("SHADOW_EVENT_PRIORITY")
    async def capture(events):
        assert events == {"SHADOW_EVENT_PRIORITY"}
        assert "不允许泄漏" not in json.dumps(ep.messages(events), ensure_ascii=False)
        return True
    ep._start_dispatch = AsyncMock(side_effect=capture)
    await ep._on_heartbeat(0.4)
    ep._start_dispatch.assert_awaited_once()
    assert ep.pending == {"USER_SEGMENT_UPDATED"}


@pytest.mark.asyncio
async def test_checklist_completion_cannot_enter_another_activation_even_via_page():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="first")
    row = dict(id="r", run="r", title="清单", state="reported", role="root", activation="first",
               revision=2, basedOn=1, summary="核验完成", todos=[])
    async def read(*args):
        ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="second")
        ep.last_turn_id = "later"
        return {"body":"过期详情", "next_offset":10, "revision":2}
    ep.registry.research_port = NS(checklists=NS(rows={"r": row}))
    ep.registry.read_research = read
    ep.messages(set())
    view = ep.interaction.view
    ref = next(i for i,r in view.refs.items() if r["source"] == "checklist")
    await ep.interaction.read(ep, (ep.episode_id,"read"), view, {"ref":ref}, "read")
    assert not ep.interaction.temporary and not ep.interaction.pages
    assert "过期详情" not in str(ep.messages(set()))


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["结束", "换激活", "修订", "换运行"])
async def test_checklist_read_is_revalidated_when_freezing_materials(change):
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="first")
    row = dict(id="r", run="one", title="清单", state="reported",
               role="research" if change == "换运行" else "root", activation="first",
               revision=2, basedOn=1, summary="原摘要", todos=[])
    ep.registry.research_port = NS(checklists=NS(rows={"r": row}))
    ep.registry.read_research = AsyncMock(return_value={"body":"原详情", "next_offset":10, "revision":2})
    ep.messages(set())
    view = ep.interaction.view
    ref = next(i for i, spec in view.refs.items() if spec["source"] == "checklist")
    await ep.interaction.read(ep, (ep.episode_id, "read"), view, {"ref":ref}, "read")
    assert ep.interaction.temporary and ep.interaction.pages
    page = next(iter(ep.interaction.pages))
    if change == "结束":
        ep.ledger.set_shadow_runtime_state(active=False)
    elif change == "换激活":
        ep.ledger.set_shadow_runtime_state(active=True, activation_id="second")
    elif change == "修订":
        row.update(revision=3, summary="新摘要")
    else:
        row.update(run="two", summary="新摘要")
    data = packet(ep.messages(set()))
    refs = ep.interaction.view.refs
    assert ref not in refs and page not in refs
    assert not ep.interaction.temporary and not ep.interaction.pages
    assert "原详情" not in str(data) and "原摘要" not in str(data)
    catalog = [item for item in data["reference_materials"]["items"] if item.get("title") == "清单"]
    if change in {"结束", "换激活"}:
        assert not catalog and not any(spec["source"] == "checklist" for spec in refs.values())
    else:
        assert "新摘要" in str(data) and len(catalog) == 1
        assert ep.interaction._current_checklist(ep, refs[catalog[0]["ref"]])


def test_voice_approval_only_admitted_user_inputs():
    from tests.legacy_approvals import PendingApproval
    ep = runtime()
    ep.registry.approval_context=lambda: {"items":[PendingApproval("a","x",1,"详情",voice_summary="调整窗口")],
                                          "window":("w",),"continuous":False}
    for event,blocked,can_answer in [("SYSTEM_CHECK",False,False),("USER_INPUT_FINALIZED",True,False),
                                      ("USER_INPUT_FINALIZED",False,True)]:
        ep.defer_user_turn=lambda source: blocked
        ep.messages({event})
        assert not ep.interaction.view.targets, (event,blocked,can_answer)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["result", "failed", "input_required", "durable"])
@pytest.mark.parametrize("follow_up", [False, True])
async def test_playback_completion_only_follows_up_when_requested(kind, follow_up):
    from tests.test_secondary_mailbox import CapturingProvider, wait_for_calls, _finish_blocking_request
    from tests.test_speech_continuation import ContinuationHarness
    from tests.test_speech_continuation_window import complete, expire
    from voice_terminal.shadow_agent.contracts import DurableVoiceEvent

    class Provider(CapturingProvider):
        async def stream_events(self, messages, **kwargs):
            self.messages.append(messages)
            self.calls += 1
            await self.release.wait()
            actions = [{"name": "continue_listening", "arguments": {"count": 1}}]
            yield {"type": "content", "text": json.dumps({
                "speak": {"state": "wait", "controls": [], "text": ""},
                "actions": actions if follow_up and self.calls == 1 else [],
            })}
            yield {"type": "finish", "reason": "stop"}

    ep = runtime()
    ep.inputs.clear()
    ep.last_turn_id = None
    ep.provider = Provider()
    ep.scheduler.start_heartbeat(0)
    harness = ContinuationHarness()
    harness.identity = (ep.episode_id, "original")
    ep.output = harness.output
    try:
        first = await harness.first()
        assert first.admission.closed and ep.output.speech_busy
        if kind == "durable":
            await ep.accept_durable_voice_event(DurableVoiceEvent("event", "发现异常", "session"))
        else:
            await ep.accept_shadow_event(ShadowEvent("event", kind, "发现异常", 1, "work"))
        number = len(ep.ledger.entries)
        await ep._on_heartbeat(0.4)
        await wait_for_calls(ep.provider, 1)
        assert ep._last_model_speak_state["continuation_mode"] == "rewrite_tail"
        assert f"本次新增事件为记录{number}" in str(ep.provider.messages[0])
        await _finish_blocking_request(ep, ep.provider)
        assert ep.listening.snapshot() == {"remaining": 0, "pending": follow_up}
        await complete(harness, first)
        await ep._on_heartbeat(0.8)
        expire(first)
        await ep._on_heartbeat(2.0)
        assert ep.active_request is None and ep.provider.calls == 1
        await ep._on_heartbeat(4.0)
        if follow_up:
            await wait_for_calls(ep.provider, 2)
            assert ep.active_dispatch_context["prompt_kind"] == "secondary_mailbox"
            assert "本次新增事件为" not in str(ep.provider.messages[1])
            await _finish_blocking_request(ep, ep.provider)
        await ep._on_heartbeat(8.0)
        assert ep.active_request is None and ep.provider.calls == 1 + int(follow_up)
        assert ep.listening.snapshot() == {"remaining": 0, "pending": False}
    finally:
        await harness.close()
        await asyncio.gather(*ep._background_tools)


@pytest.mark.asyncio
async def test_real_unplayed_audio_waits_for_model_review_and_resumes_only_once():
    from tests.test_playback_hold import make_held_output
    controller, output, handle = make_held_output("off")
    ep = runtime()
    ep.provider = NS()
    ep.output = output
    controller.episode = output.runtime = ep
    audio = b"\x01\x00" * 320
    output.player.enqueue(handle.workspace.playback_key, audio)
    assert output.hold_unplayed() == handle.speech_id
    assert ep.request_held_review()
    assert ep.pending == {"HELD_SPEECH_REVIEW"}
    rendered = bytearray(640)
    output.player._callback(rendered, 320, None, None)
    assert not any(rendered)
    ep._release_reviewed_speech("wait")
    output.player._callback(rendered, 320, None, None)
    assert rendered == audio
    assert ep._held_review is None
    handle.task.cancel()


@pytest.mark.asyncio
async def test_heartbeat_before_first_utterance_no_empty_invocations():
    ep = runtime()
    ep.inputs.clear()
    ep.last_turn_id = None
    ep.scheduler.start_heartbeat(0)
    from tests.test_secondary_mailbox import CapturingProvider, wait_for_calls, _finish_blocking_request
    ep.provider = CapturingProvider()
    await ep._on_heartbeat(4)
    assert ep.provider.calls == 0 and not ep.active_request
    ep.ledger.secondary_mailbox.publish(source="fixture", kind="observation", payload={"信息":"就绪"})
    await ep._on_heartbeat(8)
    assert ep.provider.calls == 0
    ep.listening.request(1, scope=ep.listening.scope, logical_id="listen")
    await ep._on_heartbeat(12)
    await wait_for_calls(ep.provider, 1)
    assert ep.active_dispatch_context["prompt_kind"] == "secondary_mailbox"
    assert "就绪" in json.dumps(ep.provider.messages[-1], ensure_ascii=False)
    await _finish_blocking_request(ep, ep.provider)


@pytest.mark.asyncio
async def test_multiple_inputs_preserve_all_sources_and_later_refinement_at_root():
    ep = runtime()
    ep.shadow_waker = AsyncMock(return_value="started")
    for source, text in (("first", "试试甲"), ("second", "同时看乙")):
        ep.inputs[source] = {"text": text, "refined_text": "", "final": False}
        ep._wake("USER_SEGMENT_UPDATED", turn_id=source)
    async def freeze(events):
        ep._frozen_inputs = ep._dispatch_inputs
        sources = list(ep._dispatch_inputs)
        assert sources == ["first", "second"]
        ep.messages(events, current_turn_id=sources[-1])
        return True
    ep._start_dispatch = freeze
    await ep._on_heartbeat(0.4)
    view = ep.interaction.view
    ep.inputs["first"]["refined_text"] = "不要试甲"
    command = DecisionEnvelope(SpeechDecision("wait"), (Action("request_shadow", {}),))
    await ep.interaction.dispatch(ep, (ep.episode_id,"r"), view, command, "r")
    ep.shadow_waker.assert_awaited_once()
    assert not ep.ledger.shadow_context_snapshot().frames
    for source in ("first", "second"):
        live = ep.inputs[source]
        assert not ep.ledger.has_input(source)
        ep.ledger.commit_input(source, live["text"], details={"refined_text": live["refined_text"]})
    frames = [row.content for row in ep.ledger.shadow_context_snapshot().frames
              if row.kind == "user_input"]
    assert [frame["turn_id"] for frame in frames] == ["first", "second"]
    assert frames[0]["transcript"] == "试试甲"
    assert frames[0]["transcript_updates"][-1]["text"] == "不要试甲"
    assert frames[1]["transcript"] == "同时看乙"
    ep.shadow_waker.assert_awaited_once()


def test_late_accepted_result_is_historical_and_does_not_clear_new_state():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True,available=True,activation_id="new")
    ep.ledger.shadow_user_input_required = True
    ep.ledger.latest_shadow_information = {"text": "新任务信息"}
    previous = ShadowEvent("result-a", "result", "此前工作完成", 2, "previous")
    assert ep.ledger.commit_shadow_event(previous)
    assert not ep.ledger.commit_shadow_event(previous)
    assert ep.ledger.shadow_activation_id == "new" and ep.ledger.shadow_user_input_required
    assert ep.ledger.latest_shadow_information == {"text":"新任务信息"}
    assert "此前工作完成" in str(ep.ledger.model_context_messages())


@pytest.mark.asyncio
async def test_result_is_not_redelivered_when_receipt_is_retried():
    from voice_terminal.shadow_agent.contracts import DurableVoiceEvent
    ep = runtime()
    event = DurableVoiceEvent("durable-1", "触发一次", "agent")
    await ep.accept_durable_voice_event(event)
    assert ep.pending == {"DURABLE_VOICE_EVENT"}
    ep.pending.clear()
    await ep.accept_durable_voice_event(event)
    assert not ep.pending
    assert str(ep.ledger.model_context_messages()).count("触发一次") == 1


@pytest.mark.asyncio
async def test_final_cites_the_actual_heard_record_not_an_unrelated_reply():
    from voice_terminal.session.contracts import DeliveryReport

    ep = runtime()
    ep.inputs.clear()
    ep.last_turn_id = None
    ep.scheduler.start_heartbeat(0)
    ep.output.speak_snapshot = {"queue_status": "empty", "text_only_queue": True}
    handle = NS(speech_id="answer", feed=AsyncMock(), finish=AsyncMock())
    ep.output.begin = AsyncMock(return_value=handle)

    async def stream(*args, **kwargs):
        yield {"type": "content", "text": json.dumps({
            "speak": {"state": "speak", "controls": [], "text": "六十"}, "actions": []})}
        yield {"type": "finish", "reason": "stop"}

    ep.provider = NS(stream_events=stream)
    text = "三十乘二"
    await ep.observe("USER_SEGMENT_UPDATED", turn_id="source", text=text)
    await ep._on_heartbeat(.4)
    task = ep._dispatch_task
    await task
    await ep._finish_active_request(task)
    handle.finish.assert_awaited_once()
    for speech, answer in (("answer", "六十"), ("other", "导出完成")):
        ep.ledger.commit_delivery(speech, answer, DeliveryReport(
            status="full", termination="completed", heard_text=answer))
    ep.ledger.commit_input("source", text)
    await ep.observe("USER_INPUT_FINALIZED", turn_id="source", text=text)
    ep._frozen_inputs = {}
    def context():
        return packet(ep.messages({"USER_INPUT_FINALIZED"}, current_turn_id="source"))["runtime"]

    note = context()["pending_context"][0]
    assert "记录3" in note and "记录1" in note and "记录2" not in note and text not in note
    ep.inputs["source"]["text"] = "三十乘三"
    assert "pending_context" not in context()
    ep.inputs["source"]["text"] = text
    ep.inputs["source"]["_observed_segment"] = (text, "never-played")
    assert "记录1" not in context()["pending_context"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("with_secondary", [False, True])
async def test_new_result_records_are_referenced_once_even_before_an_unrelated_delivery(with_secondary):
    from voice_terminal.session.contracts import DeliveryReport

    ep = runtime()
    seen = []
    async def stream(messages, **kwargs):
        seen.append(messages)
        yield {"type": "content", "text": json.dumps({
            "speak": {"state": "wait", "controls": [], "text": ""}, "actions": []})}
        yield {"type": "finish", "reason": "stop"}
    ep.provider = NS(stream_events=stream)
    if with_secondary:
        ep.ledger.secondary_mailbox.publish(source="fixture", kind="observation", payload={"信息": "正在核对"})
    for index, text in enumerate(("导出完成", "备份失败")):
        await ep.accept_shadow_event(ShadowEvent(f"result-{index}", "result", text, 1, "work"))
    ep.ledger.commit_delivery("unrelated", "十七", DeliveryReport(
        status="full", termination="completed", heard_text="十七"))
    await ep._on_heartbeat(.4)
    task = ep._dispatch_task
    await task
    await ep._finish_active_request(task)
    assert len(seen) == 1
    note = packet(seen[0])["runtime"]["pending_context"][0]
    assert "记录1、记录2" in note and "记录3" not in note
    if with_secondary:
        assert packet(seen[0])["runtime"]["secondary_items"][0]["payload"]["信息"] == "正在核对"
        assert "二等信箱更新" in str(seen[0])
        assert "不要求发声" not in str(seen[0])
    assert all(str(seen[0]).count(text) == 1 for text in ("导出完成", "备份失败"))
    assert not ep._new_results
    assert "pending_context" not in packet(ep.messages(set()))["runtime"]


def test_interruption_lists_only_root_receipts_for_the_active_execution():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="new")
    for key in ("old", "new"):
        ep.ledger.action_fact(key, "请求根代理", "宿主已受理", pending=True, activation=key)
    ep.ledger.action_fact("display", "展示", "处理中", pending=True, activation="new")
    def links():
        notes = packet(ep.messages({"HELD_SPEECH_REVIEW"}))["runtime"]["pending_context"]
        return [row for row in notes if "根信箱动作号" in row]

    assert links() == ["当前后台运行已关联根信箱动作号 2，交付状态见原回执。"]
    ep.ledger.set_shadow_runtime_state(active=False)
    assert links() == []
