"""主语音交互合同。使用独立内存会话和合成工具回执。"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from voice_terminal.agent.episode import AgentEpisodeRuntime
from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
from voice_terminal.agent.decision_envelope import Action, DecisionEnvelope, SpeechDecision, provider_schema_diagnostics
from voice_terminal.agent.root_scheduler import RootMailbox
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.runtime import ConversationRuntime
from voice_terminal.providers.deepseek import DeepSeekClient


def runtime():
    output = SimpleNamespace(active=False, status="IDLE", speak_snapshot={"queue_status": "empty"})
    ep = AgentEpisodeRuntime(None, VoiceShadowRegistry(available=True, supports_images=True), output, AsyncMock(),
                             conversation=ConversationRuntime(), ledger=SessionLedger())
    ep.episode_id = ep.conversation.conversation_id
    ep._ensure_runner = lambda: None
    ep.last_turn_id = "t"
    ep.inputs["t"] = {"text": "检查", "final": True}
    return ep


def packet(messages):
    return next(json.loads(row["content"]) for row in messages if row.get("context_kind") == "voice_request_context")


@pytest.mark.parametrize("model", ["deepseek-flash", "DeepSeek-Flash"])
def test_interaction_contract(model):
    ep = runtime()
    messages = ep.messages({"USER_SEGMENT_UPDATED"})
    assert packet(messages)["runtime"]["user_update_this_request"]
    schema = ep._decision_schema()
    wire = DeepSeekClient._responses_payload(messages, model=model, schema=schema,
        schema_name="voice_decision_v06", reasoning_effort="low", max_output_tokens=800)
    assert set(schema["required"]) == {"speak", "actions"}
    assert len(schema["properties"]["actions"]["items"]["anyOf"]) == 6
    for retired in ("read_research_card", "recall_observation", "proposal_reply", "record_observation_point",
                    "read_interaction_originals", "resolve_approvals"):
        assert retired not in wire["instructions"]
    examples = [s.split("：", 1)[1] for s in wire["instructions"].splitlines() if s.startswith("合法")]
    assert len(examples) >= 3
    assert all(provider_schema_diagnostics(e, schema)["provider_schema_valid"] for e in examples)
    # 用户明确交办耗时任务时，示例同时回应和交付，避免示范全程静默。
    requests = [json.loads(e) for e in examples if '"request_shadow"' in e]
    assert len(requests) == 1
    assert requests[0]["speak"]["state"] == "speak" and requests[0]["speak"]["text"].strip()
    assert requests[0]["actions"] == [{"name": "request_shadow"}]


@pytest.mark.asyncio
async def test_silent_dispatch_and_independent_environment_wake():
    ep = runtime()
    ep.shadow_waker = AsyncMock(return_value="started")
    class Model:
        transport = "responses"
        def stream_events(self, messages, **opts):
            async def run():
                yield {"type":"content", "text":json.dumps({"speak":{"state":"wait","controls":[],"text":""},
                    "actions":[{"name":"request_shadow"},
                               {"name":"display","arguments":{"content":"无效"}}]})}
                yield {"type":"finish", "reason":"stop"}
            return run()
    ep.provider = Model()
    for i, event in enumerate(("USER_INPUT_FINALIZED", "SHADOW_EVENT_PRIORITY")):
        ep.agent_step_id = str(i)
        ident = (ep.episode_id, str(i))
        ep._identity_turns[ident] = "t"
        await ep._step(ident, {event})
    await asyncio.gather(*tuple(ep._background_tools))
    assert ep.shadow_waker.await_count == 2
    assert "展示不可用" in str(ep.ledger.model_context_messages())
    assert "没有新增交办" not in str(ep.ledger.model_context_messages())


@pytest.mark.asyncio
async def test_activity_is_one_request_only_and_status_is_bound():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="current")
    checklist = {"id":"root", "role":"root", "title":"根代理", "state":"reported", "revision":4,
                 "activation":"old", "basedOn":0, "summary":"旧进度", "todos":[]}
    ep.registry.research_port = SimpleNamespace(checklists=SimpleNamespace(rows={"root":checklist}),
        activity_observation_snapshot=lambda: {"activation_id":"current","text":"临时活动正文"})
    data = packet(ep.messages(set()))
    assert "旧进度" not in str(data) and "尚无已确认进度" in str(data)
    assert "临时活动正文" not in str(data)
    number = next(i["ref"] for i in data["reference_materials"]["items"] if "活动详情" in i["title"])
    await ep.interaction.read(ep, (ep.episode_id, "r"), ep.interaction.view, {"ref":number}, "r")
    checklist.update(activation="current", summary="新进度")
    data = packet(ep.messages(set()))
    assert "临时活动正文" in str(data) and "新进度" in str(data)
    assert "临时活动正文" not in str(ep.ledger.entries)
    ep.ledger.set_shadow_runtime_state(active=False)
    assert "临时活动正文" not in str(packet(ep.messages(set())))


@pytest.mark.asyncio
async def test_root_delivery_history_preserves_prefix():
    ledger = SessionLedger()
    session = SimpleNamespace(context_source=SimpleNamespace(ledger=ledger), request_wake=AsyncMock(return_value="started"))
    box = RootMailbox(session, lambda:False)
    ledger.on_shadow_frame = box.observe
    ledger.commit_input("t", "读取当前资料")
    box.trigger("voice_request", 1)
    before = ledger.model_context_messages()
    assert "已入根信箱" in str(before)
    # 纯环境唤醒不借用最近一句原话的来源。
    assert "主语音 会话 同步修订1" in str(before)
    assert "主语音 记录1" not in str(before)
    await box.task
    box.trigger("voice_request", 1)
    session.request_wake.assert_awaited_once()
    after = ledger.model_context_messages()
    assert after[:len(before)] == before and "宿主已受理" in str(after)
    assert ledger.shadow_input_revision == 1
    assert after[-1]["role"] == "system"


@pytest.mark.asyncio
async def test_single_observation_service_without_slot_directory():
    ep = runtime()
    seen = []
    ep.ledger.screen_observation = SimpleNamespace(
        bound_archive=lambda _: SimpleNamespace(cycle_id="one"), status=lambda: {},
        query_observation=lambda **kwargs: {"assets": []}, queue_recall=lambda key, rows: seen.append(key))
    ep.interaction.freeze(ep, "t", set(), None, None)
    with pytest.raises(ValueError):
        await ep.interaction.read(ep, (ep.episode_id, "r"), ep.interaction.view,
                                  {"at": "2026-12-12T20:21:30+08:00"}, "r")
    assert not seen


@pytest.mark.asyncio
async def test_ambiguous_observation_must_select_source():
    ep = runtime()
    def slot(n):
        return SimpleNamespace(task_id=n, bound_archive=lambda _:SimpleNamespace(cycle_id=n), status=lambda:{},
            query_observation=lambda **kwargs: {"assets":[]}, queue_recall=lambda key,rows:seen.append(n))
    seen = []
    one,two = slot("1"),slot("2")
    one._slots = {"2":two}
    one.task_service = lambda n: one if n == "1" else two
    ep.ledger.screen_observation = one
    ep.interaction.freeze(ep, "t", set(), None, None)
    view = ep.interaction.view
    args = {"at":"2026-12-12T20:21:30+08:00"}
    with pytest.raises(ValueError):
        await ep.interaction.read(ep, (ep.episode_id,"q"),view,args,"q")
    ep.registry.supports_images = False
    def publish(task, index):
        ep.ledger.publish_diary(dict(instance="internal-"+task, task_id=task, worker_id="private-worker",
            revision=1, finding_id=str(index), text=f"进度{task}-{index}", ranges=[]))
    publish("1", 1)
    for i in range(9):
        publish("2", i)
    directory = ep.interaction.freeze(ep, "t", set(), None, None)
    view = ep.interaction.view
    ref = next(n for n, spec in view.refs.items() if spec.get("instance") == "internal-2")
    assert "未读9条" in str(directory)
    with pytest.raises(ValueError):
        await ep.interaction.read(ep, (ep.episode_id,"r"),view,dict(args,ref=ref),"r")
    for i in range(2):
        await ep.interaction.read(ep, (ep.episode_id,"r"), view, {"ref": ref}, str(i))
    assert not seen
    history = str(ep.ledger.model_context_messages())
    assert "进度2-8" not in history and history.count("进度2-7") == 1
    assert "进度1-1" not in history and "private-worker" not in history
    assert not ep.ledger._shadow_frames
    captured = dict(ep.ledger.session_state["diary_pending"])
    publish("2", 9)
    ep.ledger.confirm_diary_pages(captured)
    assert [r["unread"] for r in ep.ledger.diary_slots()] == [1, 2]
    await ep.interaction.read(ep, (ep.episode_id,"r"), view, {"ref": ref}, "more")
    history = str(ep.ledger.model_context_messages())
    assert history.count("进度2-7") == 1 and history.count("进度2-9") == 1

@pytest.mark.asyncio
async def test_combined_reply_and_new_task_preserve_both_effects():
    ep = runtime()
    ep.inputs["t"].update(_proposal_targets=[{"proposal_id":"a","run_seq":1,"question":"甲？"},
                                           {"proposal_id":"b","run_seq":1,"question":"乙？"}])
    ep.root_proposals = SimpleNamespace(is_pending=lambda target:True, reply=AsyncMock(return_value={"result":"accepted"}))
    ep.shadow_waker = AsyncMock(return_value="started")
    view = ep.interaction.freeze(ep,"t",{"USER_INPUT_FINALIZED"},None, None)
    choices = [{"id":item["id"], "decision":"拒绝"} for item in view["待确认事项"]]
    envelope = DecisionEnvelope(SpeechDecision("wait"), (Action("resolve_requests",{"decisions":choices}),
                                Action("request_shadow",{})))
    for _ in range(2):
        await ep.interaction.dispatch(ep,(ep.episode_id,"request"),ep.interaction.view,envelope,"request")
    assert [call.args[:3] for call in ep.root_proposals.reply.await_args_list] == [("a",1,"拒绝"),("b",1,"拒绝")]
    ep.shadow_waker.assert_awaited_once()


def test_recovery_does_not_turn_unfinished_action_into_success(tmp_path):
    directory = tmp_path / "session"
    ledger = SessionLedger()
    ledger.attach_storage(directory, resume=True)
    ledger.commit_input("t","删除之前先检查",details={"input_stage":"cancelled"})
    assert ledger.entries[-1].metadata["input_stage"] == "cancelled"
    assert ledger.shadow_context_snapshot().frames == ()
    ledger.action_fact("k","截图","已排队",source="t",pending=True)
    assert ledger.close_storage()
    resumed = SessionLedger()
    resumed.attach_storage(directory,resume=True)
    try:
        assert resumed.entries[0].metadata["input_stage"] == "cancelled"
        assert resumed.shadow_context_snapshot().frames == ()
        entries = [e.content for e in resumed.entries if e.kind=="voice_action"]
        assert [e["动作号"] for e in entries] == [1,1]
        assert "未知" in entries[-1]["状态"]
        assert not resumed.session_state["voice_actions"]["open"]
    finally:
        resumed.close_storage()


def test_action_carry_remains_immutable_after_compaction():
    ledger = SessionLedger()
    ledger.action_fact("k","请求根代理","已入箱",source="发言2",pending=True)
    ledger.model_context_messages()
    ledger._model_generation.through_seq = 1
    before = ledger.model_context_messages()
    assert "压缩时未结交互" in str(before)
    ledger.action_fact("k","请求根代理","已同步")
    after = ledger.model_context_messages()
    assert before == after[:len(before)] and "已同步" in str(after)

@pytest.mark.asyncio
async def test_retired_approval_events_cannot_prompt_for_permissions_or_enable_replies():
    ep = runtime()
    from tests.legacy_approvals import PendingApproval
    ep.registry.approval_context = lambda: {"items":[PendingApproval("a","run",1,"详情",voice_summary="调整窗口")],
                                            "window":("w",),"continuous":False}
    ep.output.begin = AsyncMock(return_value=SimpleNamespace(speech_id="ask",feed=AsyncMock(),finish=AsyncMock()))
    class Provider:
        transport = "responses"
        async def stream_events(self, *args, **kwargs):
            yield {"type":"content","text":'{"speak":{"state":"speak","controls":[],"text":"同意吗？"},"actions":[]}'}
            yield {"type":"finish","reason":"stop"}
    ep.provider = Provider()
    ep.agent_step_id = "ask"
    ep._identity_turns[ep.identity()] = "t"
    await ep._step(ep.identity(), {"APPROVAL_PENDING"})
    await asyncio.gather(*tuple(ep._background_tools))
    ep.output.begin.return_value.feed.assert_awaited_once_with("同意吗？")
    for kind in ("APPROVAL_PENDING", "APPROVAL_RESULT", "USER_INPUT_FINALIZED"):
        messages = ep.messages({kind})
        request = packet(messages)
        assert "approvals" not in request
        assert all(token not in str(messages) for token in ("新权限申请", "调整窗口", "默认放行", "权限答复", "最新审批结果"))
        assert request["tool_availability"]["resolve_requests"] == "disabled"
        assert not ep.interaction.view.targets


@pytest.mark.asyncio
async def test_device_pending_read_is_shared_and_next_page_uses_frozen_revision():
    ep = runtime()
    ready = asyncio.Event()
    device = SimpleNamespace(directory=[{"id":"d","title":"本机","summary":"可读","revision":5,"sections":["windows"]}])
    def prepare(spec):
        task = asyncio.create_task(ready.wait())
        task.device_target = "d"
        return task
    device.prepare = prepare
    device.ready = lambda args, target: ({"status":"ready","revision":6,"next_offset":1,"items":["窗口"]},None)
    ep.registry.device_materials = device
    ep.messages({"USER_INPUT_FINALIZED"})
    view=ep.interaction.view
    args={"ref":next(iter(view.refs))}
    first=asyncio.create_task(ep.interaction.read(ep,ep.identity(),view,args,"a"))
    await asyncio.sleep(0)
    assert "在途" in await ep.interaction.read(ep,ep.identity(),view,args,"b")
    ready.set()
    await first
    page=ep.ledger.entries[-1].content["result"]["续页短号"]
    assert ep.interaction.pages[page]["revision"] == 6
    assert ep.interaction.pages[page]["offset"] == 1
    assert len(ep.ledger.entries) == 1


@pytest.mark.asyncio
async def test_new_root_activation_does_not_reuse_old_receipt():
    from voice_terminal.shadow_agent.contracts import ShadowEvent
    ledger = SessionLedger()
    ledger.action_fact("old","请求根代理","已同步",source="甲",pending=True,activation="A")
    ledger.action_fact("new","请求根代理","已同步",source="乙",pending=True,activation="B")
    ledger.commit_shadow_event(ShadowEvent("old-result","result","部分完成",12,activation_id="A"))
    assert ledger.entries[-1].content["关联投递"] == [1]
    assert list(ledger.session_state["voice_actions"]["open"]) == ["new"]


def test_partial_action_origin_joins_final_history_without_rewriting_prefix():
    ledger = SessionLedger()
    turn = "private-turn-7821"
    ledger.action_fact("early", "读取资料", "已提交", source=ledger.action_origin(turn), pending=True)
    before = ledger.model_context_messages()
    assert "发言1" in str(before) and turn not in str(before)
    ledger.commit_input(turn, "查一下")
    after = ledger.model_context_messages()
    assert after[:len(before)] == before
    assert "【发言1】查一下" in str(after[-1]) and ledger.action_origin(turn) == "记录2"
    assert ledger.action_origin("another") == "发言2"


@pytest.mark.asyncio
async def test_diary_preview_and_formal_read_share_one_body_and_confirm_on_success():
    ep = runtime()
    ep.registry.supports_images = False
    row = dict(instance="internal-task", task_id="1", worker_id="internal-worker", revision=2,
               finding_id="internal-finding", text="安装进入解压阶段", focus="安装程序",
               ranges=[{"asset_id": "internal-image", "from": "2026-12-19T12:00:00+08:00"}])
    ep.ledger.publish_diary(row)
    box = ep.ledger.secondary_mailbox
    box.publish(source="screen_observer", kind="observation_finding", payload=row, coalesce_key=row["instance"])
    preview = packet(ep.messages(set(), secondary_context=box.snapshot()))
    assert "安装进入解压阶段" in str(preview) and "internal-" not in str(preview)
    assert ep.ledger.diary_slots()[0]["unread"] == 1
    ref = next(item["ref"] for item in preview["reference_materials"]["items"] if "观察日记" in item["title"])
    await ep.interaction.read(ep, (ep.episode_id, "r"), ep.interaction.view, {"ref": ref}, "r")
    assert ep.ledger.diary_slots()[0]["unread"] == 1
    delivered = []
    class Model:
        transport = "responses"
        async def stream_events(self, messages, **opts):
            delivered.append(str(messages))
            yield {"type": "content", "text": json.dumps({"speak": {"state":"wait","controls":[],"text":""},
                                                            "actions": []})}
            yield {"type": "finish", "reason": "stop"}
    ep.provider = Model()
    ep.agent_step_id = "after-read"
    identity = (ep.episode_id, ep.agent_step_id)
    ep._identity_turns[identity] = "t"
    assert await ep._step(identity, {"USER_INPUT_FINALIZED"}) == "completed"
    await asyncio.gather(*tuple(ep._background_tools))
    assert len(delivered) == 1 and delivered[0].count("安装进入解压阶段") == 1
    assert "internal-" not in delivered[0]
    assert ep.ledger.diary_slots()[0]["unread"] == 0
    assert "安装进入解压阶段" in str(ep.ledger.model_context_messages())


@pytest.mark.asyncio
async def test_root_delivery_identity_survives_repair_but_playback_cause_is_independent():
    from voice_terminal.agent.runtime_events import RecoverySignal

    ep = runtime()
    ep.root_request_valid = lambda epoch: epoch == ep.ledger.shadow_context_epoch
    sent = []
    async def submit(*, request_id, turn_id):
        sent.append(request_id)
        return "started"
    ep.shadow_waker = submit
    first = (ep.episode_id, "first")
    ep._bind_root_request(first, {"DURABLE_VOICE_EVENT"}, None)
    request = ep._root_requests[first]
    signal = RecoverySignal("TOOL_PROTOCOL_ERROR", "动作参数待纠正",
                            source_request_id=first[1], root_request=request)
    repair = (ep.episode_id, "repair")
    ep._bind_root_request(repair, {"EXCEPTION_RECOVERY"}, signal)
    assert ep._root_requests[repair] == request
    assert repair[1] in ep.ledger.root_caused_requests
    ep._retry_model_context = {"request_id": repair[1], "root_request": request}
    retry = (ep.episode_id, "retry")
    ep._bind_root_request(retry, {"LLM_RETRY"}, None)
    assert retry[1] in ep.ledger.root_caused_requests
    ep.messages({"USER_INPUT_FINALIZED"})
    envelope = DecisionEnvelope(SpeechDecision("wait"), (Action("request_shadow", {}),))
    await ep.interaction.dispatch(ep, retry, ep.interaction.view, envelope, "logical")
    assert sent == ["first"]
    ep.root_request_valid = lambda epoch: False
    await ep.interaction.dispatch(ep, repair, ep.interaction.view, envelope, "late")
    assert sent == ["first"] and "来源已过期" in str(ep.ledger.model_context_messages())
    ep._bind_root_request((ep.episode_id, "new-input"), {"USER_INPUT_FINALIZED"}, None)
    ep._bind_root_request((ep.episode_id, "fresh"), {"EXCEPTION_RECOVERY"},
                          RecoverySignal("LLM_EMPTY_OUTPUT", "空白", source_request_id="new-input"))
    assert "fresh" not in ep.ledger.root_caused_requests
