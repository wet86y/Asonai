"""主语音仅接收业务事实。账本、根代理和信箱仍持有原始记录。"""
from copy import deepcopy
import json
from types import SimpleNamespace

import pytest

from tests.test_voice_interaction import packet, runtime
from voice_terminal.dsh.checklists import checklist_page
from voice_terminal.session.contracts import ToolExchange
from voice_terminal.shadow_agent.contracts import ShadowEvent


def test_voice_history_keeps_business_data_and_original_receipts():
    ep = runtime()
    ledger = ep.ledger
    ledger.commit_semantic_event("durable_voice_event", {
        "event_id": "internal-event", "source_session_id": "internal-session", "text": "提醒提交报告",
        "payload": {"root_boundary": {"epoch": 8}, "root_cause": "internal-call",
                    "topic": "周报", "详情": {"id": "业务单号"}},
    })
    ledger.commit_semantic_event("历史查询返回", {"query_id": "internal-query", "result": "查询成功"})
    ledger.action_fact("key", "请求根代理", "已提交", pending=True, activation="run")
    result = ShadowEvent("internal-result", "result", "已完成", 23, "run")
    assert ledger.commit_shadow_event(result)
    ledger.commit_shadow_event(ShadowEvent("internal-question", "input_required", "请选择", 24,
                                          options=("方案甲", "方案乙")))
    ledger.commit_shadow_event(ShadowEvent("internal-failure", "failed", "连接异常", 25,
                                          failure_code="NETWORK", infrastructure=True))
    ledger.commit_tool(ToolExchange("read_material", {"ref": 42}, {
        "source": "device", "id": "internal-device", "section": "apps", "revision": 123,
        "connection_generation": 7, "executor_generation": 9, "items": [{"id": "业务应用"}],
        "续页短号": 68, "captured_at": "采集时刻",
    }, "2026-12-15T12:00:00+08:00", ep.episode_id))
    original = deepcopy(list(ledger.entries))
    for messages in (ledger.model_context_messages(), ledger.context_messages(""), ep.messages(set())):
        text = str(messages)
        for field in ("internal-", "root_boundary", "root_cause", "依据修订", "connection_generation",
                      "executor_generation", '"options": []', '"failure_code": null', '"infrastructure": false'):
            assert field not in text
        for fact in ("提醒提交报告", "周报", "业务单号", "查询成功", "关联投递", "已完成", "方案甲",
                     "方案乙", "连接异常", "NETWORK", '"infrastructure": true', "业务应用", "采集时刻",
                     '"资料短号": 42', '"续页短号": 68'):
            assert fact in text
    assert list(ledger.entries) == original
    assert "internal-call" in str(ledger.shadow_context_snapshot().frames)
    assert not ledger.commit_shadow_event(result)


def test_request_tail_exposes_short_reference_without_mutating_mailbox():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="current")
    row = dict(id="internal-owner", run="run", role="root", activation="current", revision=7,
               title="任务清单", state="reported", summary="正在检查", todos=[])
    ep.registry.research_port = SimpleNamespace(checklists=SimpleNamespace(rows={row["id"]: row}))
    mailbox = ep.ledger.secondary_mailbox
    mailbox.publish(source="agent_checklists", kind="agent_checklist",
                    payload={"id": row["id"], "revision": 7, "role": "root"})
    mailbox.publish(source="root", kind="model_guidance",
                    payload={"event_id": "internal-event", "root_cause": "internal-origin", "text": "核对结论"})
    mailbox.publish(source="root", kind="action_proposal",
                    payload={"proposal_id": "internal-proposal", "question": "继续吗？", "status": "待答"})
    mailbox.publish(source="screen_observer", kind="observation_finding",
                    payload={"worker_id": "internal-worker", "finding_id": "internal-finding",
                             "text": "窗口已出现", "ranges": [{"from": "开始", "to": "结束"}]})
    captured = mailbox.snapshot()
    original = deepcopy(captured)
    wakes = [{"task_id": "internal-task", "occurrence_id": "internal-occurrence", "text": "到点提醒"}]
    messages = ep.messages({"SCHEDULED_WAKE"}, secondary_context=captured, force_context={"scheduled_wakes": wakes})
    assert "internal-" not in str(messages) and "到点提醒" in str(messages)
    context = packet(messages)
    updates = {item["kind"]: item["payload"] for item in context["runtime"]["secondary_items"]}
    assert updates["agent_checklist"]["ref"] == context["shadow"]["任务状态"][0]["ref"]
    assert updates["model_guidance"] == {"text": "核对结论"}
    assert updates["action_proposal"] == {"question": "继续吗？", "status": "待答"}
    assert updates["observation_finding"] == {"text": "窗口已出现", "ranges": [{"from": "开始", "to": "结束"}]}
    assert captured == original == mailbox.snapshot()
    assert wakes[0]["occurrence_id"] == "internal-occurrence"


@pytest.mark.asyncio
async def test_voice_checklist_redacts_before_pagination_without_changing_source():
    ep = runtime()
    ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="internal-activation")
    fields = dict(title="进展", role="root", state="reported", summary="执行中",
                  todos=[{"content": "检查项目" * 600, "status": "in_progress"}])
    row = dict(fields, id="internal-owner", run="internal-run", activation="internal-activation",
               revision=3, basedOn=10)
    snapshot = {"revision": 3, "checklist": row}

    async def read(query):
        return checklist_page(snapshot, query)

    ep.registry.research_port = SimpleNamespace(checklists=SimpleNamespace(rows={row["id"]: row}),
                                               read_checklists=read)
    data = packet(ep.messages(set()))
    number = data["shadow"]["任务状态"][0]["ref"]
    pages = []
    for index in range(2):
        await ep.interaction.read(ep, ep.identity(), ep.interaction.view, {"ref": number}, str(index))
        data = packet(ep.messages(set()))
        page = data["reference_materials"]["本次临时资料"][-1]
        assert page["revision"] == 3
        pages.append(page["body"])
        number = page.get("续页短号")
    assert number is None and json.loads("".join(pages)) == fields
    assert checklist_page(snapshot, {"id": row["id"], "limit": 5000})["checklist"] == row
    assert row["activation"] == "internal-activation"


def test_checklist_business_history_stays_free_of_routing_identifiers(tmp_path):
    from voice_terminal.dsh.checklists import VoiceChecklists
    from voice_terminal.session.ledger import SessionLedger, SessionLedgerEntry
    from voice_terminal.providers.deepseek import DeepSeekClient

    ep = runtime()
    ep.ledger.attach_storage(tmp_path, resume=True)
    owner = "internal-owner-903217"
    try:
        ep.ledger.set_shadow_runtime_state(active=True, available=True, activation_id="current")
        checklists = VoiceChecklists()
        ep.registry.research_port = SimpleNamespace(checklists=checklists, execution_id="current")
        row = dict(id=owner, run="run", role="root", activation="current", revision=7,
                   title="任务清单", state="reported", summary="正在检查", todos=[])
        checklists.accept(row, ep.ledger.secondary_mailbox)
        captured = ep.ledger.secondary_mailbox.snapshot()
        before = ep.messages({"USER_INPUT_FINALIZED"}, secondary_context=captured)
        assert packet(before)["runtime"]["secondary_items"][0]["payload"]["ref"]
        ep._consume_secondary(captured, prompt_kind="normal")
        after = ep.messages({"USER_INPUT_FINALIZED"})
        for messages in (before, after):
            wire = DeepSeekClient._responses_payload(messages, model="deepseek-flash", schema=ep._decision_schema(),
                schema_name="voice_decision_v06", reasoning_effort="low", max_output_tokens=800)
            assert owner not in str(wire)
        history = str(ep.ledger.model_context_messages())
        assert "正在检查" in history and owner not in history
        ep.ledger._append_entry(SessionLedgerEntry("event", {"kind": "信箱更新（外部资料）", "变化": [
            {"类型": "agent_checklist", "来源": "agent_checklists", "内容": {"id": owner, "revision": 6}}]}))
    finally:
        assert ep.ledger.close_storage()
    restored = SessionLedger()
    restored.attach_storage(tmp_path, resume=True)
    try:
        assert owner in str(restored.entries[-1].content)
        assert owner not in str(restored.context_messages(""))
        assert owner not in str(restored.model_context_messages())
        assert "正在检查" in str(restored.model_context_messages())
    finally:
        assert restored.close_storage()


def test_mailbox_summary_references_only_visible_updates():
    ep = runtime()
    ep.ledger.session_state["diary_pending"] = {"watch": 1}
    ep.ledger.read_diary_page = lambda instance: {"items": [{"finding_id": "already-read"}]}
    box = ep.ledger.secondary_mailbox
    box.publish(source="screen_observer", kind="observation_finding",
                payload={"instance": "watch", "finding_id": "already-read", "text": "已读预览"})
    messages = ep.messages(set(), secondary_context=box.snapshot())
    assert "secondary_items" not in packet(messages)["runtime"]
    assert "【二等信箱更新】" not in str(messages)
    assert "已读预览" not in str(messages)
    box.publish(source="root", kind="model_guidance", payload={"text": "真实引导"})
    messages = ep.messages(set(), secondary_context=box.snapshot())
    assert str(messages).count("【二等信箱更新】") == 1
    assert str(messages).count("真实引导") == 1
    assert "已读预览" not in str(messages)
    assert len(box) == 2


@pytest.mark.parametrize("has_root", [False, True])
def test_main_request_explains_answer_and_reservation_without_obsolete_routes(has_root):
    from voice_terminal.providers.deepseek import DeepSeekClient

    ep = runtime()
    ep.registry.available = has_root
    messages = ep.messages(set())
    wire = DeepSeekClient._responses_payload(messages, model="deepseek-flash", schema=ep._decision_schema(),
        schema_name="voice_decision_v06", reasoning_effort="low", max_output_tokens=800)
    instructions = wire["instructions"]
    assert ("request_shadow" in instructions) == has_root
    assert "单纯答复无需转述" in instructions
    assert "必要问题的答复" not in instructions and "必要答复仍须" not in instructions
    assert "二等信箱评估" not in instructions and "defer" not in instructions
    assert "remaining（待补次数）" in instructions and "pending（已发机会）" in instructions
    assert "user_clarification" not in instructions
