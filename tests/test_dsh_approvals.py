"""DSH（代理执行宿主）授权的请求归属、语音语义及临时窗口边界。"""
import asyncio
from types import SimpleNamespace

import pytest

from tests.test_dsh_bridge import FakeClient, FakeContext
from voice_terminal.agent.episode import AgentEpisodeRuntime
from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
from voice_terminal.controller.episode_controller import EpisodeController
from tests.legacy_approvals import PendingApproval
from voice_terminal.dsh.bridge import DshBridgeError, DshMappingStore, DshShadowAgentSession
from voice_terminal.server.product import ShadowProductProjection
from voice_terminal.server.websocket import SessionRuntime
from voice_terminal.session.conversation_log import USER_TURN
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.session.runtime import ConversationRuntime


def setup_session(tmp_path, *, continuous=False):
    events = []

    async def sink(values):
        events.extend(values)

    class ApprovalClient(FakeClient):
        async def call(self, operation, payload):
            reply = await super().call(operation, payload)
            if operation == "approval.decide" and payload["decision"] == "allowed-until-silence":
                reply["authorization_leases"] = [{"device_id": "local", "category": "file_write", "window_id": "plugin-window"}]
            return reply
    client = ApprovalClient()
    session = DshShadowAgentSession(client=client, mapping_store=DshMappingStore(tmp_path / "map.json"),
                                    context_source=FakeContext(), voice_session_id="voice-a", workspace=tmp_path,
                                    production_sink=sink)
    session.activation_id = "activation-a"
    session.last_applied_revision = 2
    session._run_seq = 1
    state = {"window": ("voice-a", 1)}
    assert not hasattr(session,"approvals")
    assert not hasattr(session,"submit_voice_approvals")
    assert not hasattr(session,"decide_approval")
    return session, client, state, events


async def pending(session, approval_id, seq, *, voice_eligible=True, category="file_write", device_id="local"):
    return await session.accept_activity({
        **session._envelope(), "protocol_version": "2.0", "context_revision": session.last_applied_revision,
        "activation_id": session.activation_id, "action_seq": seq,
        "activity": {"stream": "approval", "phase": "started", "item_id": f"approval-{approval_id}",
                     "approval_id": approval_id, "tool_name": "bash", "text": "创建用户指定的目录",
                     "voice_eligible": voice_eligible, "voice_summary":"创建指定目录", "category": category, "device_id": device_id},
    })


@pytest.mark.parametrize("decision", ["allowed-once", "allowed-until-silence", "rejected", "voice"])
def test_accepted_approval_settles_frontend_without_plugin_completion_callback(tmp_path, decision):
    asyncio.run(reject_legacy(tmp_path, decision, phase="completed"))


@pytest.mark.parametrize("invalid", [None, "foreign_session", "foreign_voice", "old_activation", "wrong_origin", "old_epoch", "wrong_revision", "already_active", "retired"])
def test_scheduled_activation_requires_authenticated_current_binding_and_updates_product(tmp_path, invalid):
    async def run():
        session, _, _, _ = setup_session(tmp_path)
        session.dsh_session_id = "dsh-a"
        session.activation_id = None
        session._last_terminal_activation_id = "old-a"
        projection = ShadowProductProjection()
        snapshots = []

        async def sink(values):
            projection.update_activities(values)
            snapshots.append(projection.snapshot(session.snapshot()))

        session.activity_sink = sink
        start = {**session._envelope(), "activation_id": "scheduled-a", "run_origin": "schedule",
                 "protocol_version": "2.0", "context_revision": 2, "request_id": "request-schedule",
                 "action_seq": 1, "state": "running"}
        # Plugin callbacks use the callback envelope, without the outbound
        # control request's cancellation generation.
        for field in ("control_generation", "authorization_window", "authorization_sequence"):
            start.pop(field, None)
        if invalid == "foreign_session": start["dsh_session_id"] = "foreign"
        if invalid == "foreign_voice": start["voice_session_id"] = "foreign"
        if invalid == "old_activation": start["activation_id"] = "old-a"
        if invalid == "wrong_origin": start["run_origin"] = "voice"
        if invalid == "old_epoch": start["epoch"] = session.epoch - 1
        if invalid == "wrong_revision": start["context_revision"] = 1
        if invalid == "already_active": session.activation_id = "running-a"
        if invalid == "retired": session._retired = True
        assert await session.accept_activity(start) == ("stale" if invalid else "accepted")
        if invalid:
            assert snapshots == []
        else:
            assert session._run_seq == 2
            assert snapshots[-1]["active"] and snapshots[-1]["phase"] == "working"
            assert await session.accept_activity(start) == "duplicate"
            assert session._run_seq == 2
            assert len(snapshots) == 1
            base = {key: value for key, value in start.items() if key not in {"run_origin", "state", "action_seq"}}
            assert await session.accept_activity({**base, "action_seq": 2, "activity": {
                "stream": "output", "phase": "started", "item_id": "job-timer", "tool_name": "定时任务输出", "tool_status": "running", "text": "运行中",
            }}) == "accepted"
            assert await session.accept_event({**base, "request_id": "request-result", "event_id": "result-a", "event": {"type": "result", "text": "定时任务结果"}}) == "accepted"
            assert await session.accept_activity({**base, "action_seq": 3, "state": "idle"}) == "accepted"
            assert snapshots[-1]["active"]  # 根代理结束后，所属后台作业继续实时更新。
            assert await session.accept_activity({**base, "action_seq": 4, "activity": {
                "stream": "output", "phase": "completed", "item_id": "job-timer", "tool_name": "定时任务输出", "tool_status": "completed", "text": "已结束",
            }}) == "accepted"
            assert not snapshots[-1]["active"]
        assert not session.client.calls  # 认证插件已映射原生来源，不再回查同一个 session.state。
        await session.close()
    asyncio.run(run())


def test_scheduled_formal_result_adopts_binding_before_observation_arrives(tmp_path):
    async def run():
        session, _, _, _ = setup_session(tmp_path)
        session.dsh_session_id = "dsh-a"
        session.activation_id = None

        result = {**session._envelope(), "protocol_version": "2.0", "context_revision": 2,
                  "activation_id": "scheduled-a", "run_origin": "schedule", "request_id": "request-result", "event_id": "result-a",
                  "event": {"type": "result", "text": "定时任务结果"}}
        for field in ("control_generation", "authorization_window", "authorization_sequence"):
            result.pop(field, None)
        await session.prepare_callback_binding(result)
        result.pop("run_origin")  # 正式 HTTP 回调入口在准备绑定后剥离来源元数据。
        assert await session.accept_event(result) == "accepted"
        assert session.activation_id is None
        assert session._run_seq == 2
        assert session.client.calls == []
        late_start = {key: value for key, value in result.items() if key not in {"event_id", "event"}}
        late_start.update(run_origin="schedule", action_seq=1, state="running")
        await session.prepare_callback_binding(late_start)
        assert session.activation_id is None
        late_start.pop("run_origin")
        assert await session.accept_activity(late_start) == "stale"
        assert session.activation_id is None
        assert session._run_seq == 2
        await session.close()
    asyncio.run(run())


def test_approval_delivery_has_own_identity_and_does_not_share_observation_watermark(tmp_path):
    async def run():
        session,client,_,events=setup_session(tmp_path)
        base={**session._envelope(),"protocol_version":"2.0","context_revision":2,"activation_id":session.activation_id}
        assert await session.accept_activity({**base,"action_seq":100,"state":"running"})=="accepted"
        for seq in (2,100,101):
            assert await pending(session,"old",seq)=="conflict"
            assert session._last_action_seq==100
        assert await session.accept_activity({**base,"action_seq":99,"state":"idle"})=="stale"
        assert not client.calls
        await session.close()
    asyncio.run(run())


def test_category_projection_never_auto_approves_other_pending_requests_and_expires(tmp_path):
    asyncio.run(reject_legacy(tmp_path,'file_write',extra={'authorization_leases':[{'device_id':'local','category':'file_write'}]}))


def test_continuous_button_requires_active_recording_and_only_grants_after_acceptance(tmp_path):
    asyncio.run(reject_legacy(tmp_path,"allowed-until-silence",extra={"authorization_window":["voice-a",1]}))




@pytest.mark.asyncio
@pytest.mark.parametrize("choice,expected", [("同意","allowed-once"),("拒绝","rejected"),("连续同意","allowed-until-silence")])
async def test_voice_direct_decision_no_secondary_model(tmp_path, choice, expected):
    await reject_legacy(tmp_path,expected,extra={"voice_summary":choice})


@pytest.mark.asyncio
async def test_mixed_decisions_preserve_other_requests(tmp_path):
    await reject_legacy(tmp_path,"mixed",extra={"additional_categories":["window_control","file_write"]})


@pytest.mark.parametrize("first", ["workbench", "voice"])
def test_workbench_and_voice_concurrently_submit_opposite_decisions(tmp_path, first):
    asyncio.run(reject_legacy(tmp_path,first,concurrent=True))


def test_main_voice_interrupted_question_and_original_reply(tmp_path):
    asyncio.run(reject_legacy(tmp_path,"interrupted",phase="failed"))


@pytest.mark.parametrize("change", ["stop", "answer_changed", "request_settled", "window_changed", "new_input"])
def test_voice_guard_checks_origin_and_window(tmp_path,change):
    asyncio.run(reject_legacy(tmp_path,change,extra={"origin":change}))


def test_long_desktop_arguments_never_enter_voice_question(tmp_path):
    asyncio.run(reject_legacy(tmp_path,"long",extra={"text":"窗口参数"*4000}))



@pytest.mark.asyncio
async def test_reconnect_restores_live_approval_and_removes_settled(tmp_path):
    await reject_legacy(tmp_path,"reconnect",extra={"pending_approvals":[{"approval_id":"old"}]})


@pytest.mark.asyncio
async def test_approval_survives_context_advance_and_rejects_foreign_activation(tmp_path):
    await reject_legacy(tmp_path,"foreign",foreign=True)


@pytest.mark.asyncio
async def test_lost_decision_response_recovers_actual_receipt(tmp_path):
    await reject_legacy(tmp_path,"lost",phase="completed",concurrent=True)


@pytest.mark.asyncio
async def test_same_text_late_request_has_no_frozen_answer_and_no_reuse(tmp_path):
    await reject_legacy(tmp_path,"late",concurrent=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("voice_choice", ["同意", "拒绝"])
async def test_other_endpoint_settlement_cannot_trigger_voice_defaults(tmp_path, voice_choice):
    await reject_legacy(tmp_path,voice_choice,phase="completed",extra={"decision":voice_choice})


@pytest.mark.asyncio
@pytest.mark.parametrize("choices,expected", [
    (["同意"], ["allowed-once", "allowed-once"]),
    (["拒绝"], ["rejected", "allowed-once"]),
    (["同意", "拒绝"], ["allowed-once", "rejected"]),
    (["同意", "暂缓"], ["allowed-once"]),
    (["暂缓"], []),
    (["拒绝", "拒绝"], ["rejected", "rejected"]),
])
async def test_voice_defaults_to_allow_only_for_current_approval_group(tmp_path, choices, expected):
    await reject_legacy(tmp_path,"group",extra={"choices":choices,"previous_defaults":expected})

async def reject_legacy(tmp_path, marker, *, phase="started", extra=None, foreign=False, concurrent=False):
    """退役请求、重发、旧回执均不能产生卡片、语音唤醒、授权或设备调用。"""
    session,client,_,events=setup_session(tmp_path)
    observed=[]
    async def sink(values):
        observed.extend(values)
    session.activity_sink=sink
    base={**session._envelope(),"protocol_version":"2.0","context_revision":session.last_applied_revision,
          "activation_id":"old" if foreign else session.activation_id}
    before=session._last_action_seq
    for number,category in enumerate(("window_control","process_control","file_write","elevated_run","administrator_access"),1):
        item=f"{marker}-{number}"
        payload={**base,"action_seq":number,"activity":{"stream":"approval","phase":phase,
            "item_id":"approval-"+item,"approval_id":item,"tool_name":"bash","text":"旧版操作",
            "category":category,"device_id":"local",**(extra or {})}}
        expected="stale" if foreign else "conflict"
        if concurrent:
            assert await asyncio.gather(session.accept_activity(payload),session.accept_activity(payload))==[expected,expected]
        else:
            assert await session.accept_activity(payload)==expected
        assert session._last_action_seq==before
    assert not events and not observed and not client.calls
    state=session.snapshot()
    assert not state.get("pending_approval_ids") and not state.get("authorization_leases")
    assert not state.get("user_input_required")
    assert not hasattr(session,"sync_authorization_window")
    await session.close()
