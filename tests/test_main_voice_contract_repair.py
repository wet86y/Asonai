"""主语音契约修复：有界纠正、明确回执和持久交付，全部使用独立内存/临时夹具。"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from tests.main_voice_support import main_voice
from tests.test_dsh_approvals import reject_legacy
from voice_terminal.agent.decision_application import validate_decision_context
from voice_terminal.agent.decision_envelope import (
    Action, DecisionEnvelope, EnvelopeError, SpeechDecision, SpeechDecisionEnvelopeStream,
    parse_compatible_decision_envelope, provider_schema_diagnostics,
)
from voice_terminal.agent.decision_schema import decision_schema
from voice_terminal.agent.prompts import decision_prompts
from voice_terminal.agent.shadow_registry import VoiceShadowRegistry
from voice_terminal.agent.runtime_events import RecoverySignal
from voice_terminal.config import AppConfig, PersonaConfig
from voice_terminal.dsh.bridge import DshBridgeError
from voice_terminal.providers.deepseek import DeepSeekClient, DeepSeekResponseTerminalError
from voice_terminal.server.websocket import SessionRuntime
from voice_terminal.session.context_frames import ContextFrame, ContextLane
from voice_terminal.session.ledger import SessionLedger
from voice_terminal.shadow_agent.contracts import DurableVoiceEvent, ShadowEvent
from voice_terminal.shadow_agent.durable_mailbox import DurableVoiceMailbox


def test_optional_observation_and_all_complete_prompt_examples_match_contract():
    for display in (False, True):
        for proposal in (False, True):
            for shadow in (False, True):
                prompt, _ = decision_prompts(include_display=display, include_proposal=proposal, include_shadow=shadow)
                schema = decision_schema([], include_display=display, include_proposal=proposal)
                assert "observation_note" not in schema["required"]
                for line in prompt.splitlines():
                    if line.startswith(("合法新播报示例：", "合法等待示例：")):
                        raw = line.split("：", 1)[1]
                        assert provider_schema_diagnostics(raw, schema)["provider_schema_valid"]
                        parser = SpeechDecisionEnvelopeStream(require_controls=True)
                        parser.feed(raw)
                        assert not hasattr(parser.finish(), 'observation_note')
    parser = SpeechDecisionEnvelopeStream()
    parser.feed('{"speak":{"state":"wait","controls":[],"text":""},"actions":[],"observation_note":{}}')
    with pytest.raises(EnvelopeError):
        parser.finish()


@pytest.mark.parametrize("raw", [
    '{"speak":{"state":"speak","controls":[],"text":"先到正文"},"speak":{"state":"wait","controls":[],"text":""},"actions":[]}',
    '{"speak":{"state":"wait","controls":[],"text":"","text":"后到正文"}}',
])
def test_duplicate_decision_fields_cannot_be_silently_repaired(raw):
    parser = SpeechDecisionEnvelopeStream(require_controls=True)
    parser.feed(raw)
    with pytest.raises(EnvelopeError) as failure:
        parser.finish()
    assert failure.value.code == "DUPLICATE_FIELD"
    with pytest.raises(EnvelopeError):
        parse_compatible_decision_envelope(raw)
    assert provider_schema_diagnostics(raw, decision_schema([]))["provider_schema_error_code"] == "DUPLICATE_FIELD"


def test_wake_context_uses_original_scene_and_frozen_queue():
    wait = DecisionEnvelope(SpeechDecision("wait", controls=()), ())
    context = {"prompt_kind": "exception_recovery", "origin_prompt_kind": "kws_wake"}
    validate_decision_context(wait, context, {"queue_status": "playing"})
    with pytest.raises(EnvelopeError):
        validate_decision_context(wait, context, {"queue_status": "empty"})
    validate_decision_context(wait, context, {"queue_status": "empty"}, continuation=True)


@pytest.mark.parametrize("transport,limit,final_bad", [
    ("responses", 1, False), ("chat_completions", 1, False),
    ("responses", 1, True), ("responses", 0, False),
])
def test_retained_speech_recovery_uses_budget_then_only_one_new_heartbeat(transport, limit, final_bad):
    async def run():
        bad = '{"speak":{"state":"speak","controls":[],"text":"我来处理。"},"actions":[{"name":"bad"}]}'
        good = json.dumps({"speak": {"state": "speak", "controls": [], "text": "不要重复播报。"},
                           "actions": [{"name": "request_shadow"}]})
        script = [bad, *( [" "] if limit else []), " " if final_bad else good]
        requests, feeds, begins = [], [], []

        class Provider:
            protocol_recovery_limit = limit
            def stream_events(self, messages, **kwargs):
                requests.append(messages)
                async def stream():
                    yield {"type": "content", "text": script.pop(0)}
                    yield {"type": "finish", "reason": "completed"}
                return stream()

        provider = Provider()
        provider.transport = transport
        runtime, events = main_voice(provider, SessionLedger())
        runtime.registry = VoiceShadowRegistry(available=True)
        runtime._ensure_runner = lambda: None
        runtime.last_turn_id = "turn"
        runtime.inputs["turn"] = {"text": "帮我处理", "final": True}
        runtime.shadow_waker = AsyncMock(return_value="started")

        class Handle:
            speech_id = "retained"
            async def feed(self, text): feeds.append(text)
            async def finish(self): pass
        async def begin(*args, **kwargs):
            begins.append(1)
            return Handle()
        runtime.output.begin = begin

        async def step(request, signal=None):
            identity = (runtime.episode_id, request)
            runtime._identity_turns[identity] = "turn"
            runtime.agent_step_id = request
            return await runtime._step(identity, {"EXCEPTION_RECOVERY"} if signal else {"USER_INPUT_FINALIZED"},
                                       recovery=signal is not None, recovery_signal=signal)
        await step("root")
        if limit:
            signal = runtime.recovery_queue.popleft()
            await step("immediate", signal)
        assert len(runtime.heartbeat_recovery_queue) == 1
        signal = runtime.heartbeat_recovery_queue[0]
        assert signal.retained_speech_id == "retained" and signal.logical_request_id == "root"
        assert signal.delivery_feedback["initial_error"]["reason"]
        original_start = runtime._start_dispatch
        runtime._start_dispatch = AsyncMock(return_value=True)
        assert not await runtime._start_heartbeat_recovery(signal.heartbeat_after - .01)
        runtime._start_dispatch.assert_not_awaited()
        assert await runtime._start_heartbeat_recovery(signal.heartbeat_after + .4)
        runtime._start_dispatch.assert_awaited_once()
        runtime._start_dispatch = original_start
        await step("heartbeat", signal)
        await asyncio.gather(*tuple(runtime._background_tools))
        assert feeds == ["我来处理。"] and len(begins) == 1
        assert not runtime.heartbeat_recovery_queue and not runtime.recovery_queue
        assert len(requests) == limit + 2
        assert not await runtime._start_heartbeat_recovery(signal.heartbeat_after + 4)
        assert runtime.shadow_waker.await_count == int(not final_bad)
        feedback = "\n".join(frame.get("content", "") for frame in requests[-1])
        assert "已受理语音继续保留" in feedback and "initial_error" in feedback and "reason" in feedback
        if final_bad:
            assert any(kind == "error" and value.get("code") == "LLM_PROTOCOL_RECOVERY_EXHAUSTED"
                       and value.get("reason") for kind, value in events)
    asyncio.run(run())


@pytest.mark.parametrize("choice",["同意","拒绝"])
def test_direct_approval_needs_no_retry_provider(tmp_path,choice):
    asyncio.run(reject_legacy(tmp_path,choice,extra={"decision":choice}))


def test_durable_publish_failure_retries_real_save(tmp_path, monkeypatch):
    async def run():
        mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
        event = DurableVoiceEvent("retry", "测试消息", "source")
        save = mailbox._save
        monkeypatch.setattr(mailbox, "_save", lambda: (_ for _ in ()).throw(OSError("合成保存失败")))
        with pytest.raises(OSError): await mailbox.publish(event)
        assert await mailbox.pending() == []
        monkeypatch.setattr(mailbox, "_save", save)
        assert await mailbox.publish(event) == "accepted"
        assert await DurableVoiceMailbox(tmp_path / "mailbox.json").pending() == [event]
    asyncio.run(run())


def test_shadow_semantic_event_survives_pause_restart_and_consumer_failure(tmp_path):
    async def run():
        runtime = SessionRuntime(AppConfig(model_dir=tmp_path / "models", persona=PersonaConfig(directory=tmp_path / "persona")),
                                 runtime_data_dir=tmp_path / ".local")
        runtime._voice_mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
        runtime.publish_shadow_product = AsyncMock(side_effect=RuntimeError("合成界面刷新失败"))
        await runtime._on_shadow_events([ShadowEvent("result", "result", "任务已完成", 1)])
        runtime._voice_mailbox = DurableVoiceMailbox(tmp_path / "mailbox.json")
        consumer = AsyncMock(side_effect=RuntimeError("合成消费失败"))
        runtime.controller = SimpleNamespace(episode=SimpleNamespace(closed=False), accept_shadow_events=consumer)
        runtime.state.listening = True
        with pytest.raises(RuntimeError): await runtime._deliver_voice_mailbox()
        assert len(await runtime._voice_mailbox.pending()) == 1
        consumer.side_effect = None
        await runtime._deliver_voice_mailbox()
        assert consumer.await_count == 2 and consumer.call_args.args[0][0].event_id == "result"
        assert not await DurableVoiceMailbox(tmp_path / "mailbox.json").pending()
    asyncio.run(run())


def test_response_block_done_must_match_present_final_body():
    async def run():
        def respond(request):
            events = [{"type": "response.output_text.delta", "delta": "第一份"},
                      {"type": "response.output_text.done", "text": "第一份"},
                      {"type": "response.completed", "response": {"status": "completed", "output": [
                          {"type": "message", "content": [{"type": "output_text", "text": "另一份"}]}]}}]
            return httpx.Response(200, text="\n\n".join("data: " + json.dumps(item) for item in events) + "\n\n")
        client = DeepSeekClient(base_url="https://example.invalid", model="test", api_key="synthetic", transport="responses")
        client._client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        try:
            with pytest.raises(DeepSeekResponseTerminalError) as failure:
                _ = [item async for item in client.stream_events([ContextFrame.make(ContextLane.HISTORY, "user", "测试")], schema=decision_schema([]))]
            assert failure.value.reason == "completed_text_mismatch"
        finally:
            await client.close()
    asyncio.run(run())


def test_real_heartbeat_processes_retained_decision_once_and_stops_on_failure():
    async def run():
        calls, feeds, finished = [], [], asyncio.Event()
        script = ['{"speak":{"state":"speak","controls":[],"text":"我来处理。"},"actions":[{}]}', ' ', ' ']
        class Provider:
            transport = "responses"
            protocol_recovery_limit = 1
            def stream_events(self, messages, **kwargs):
                calls.append(messages)
                async def stream():
                    assert script, "心跳后处理失败后不得继续自行请求模型"
                    yield {"type": "content", "text": script.pop(0)}
                    yield {"type": "finish", "reason": "completed"}
                return stream()
        runtime, events = main_voice(Provider(), SessionLedger())
        runtime.registry = VoiceShadowRegistry(available=True)
        class Handle:
            speech_id = "one-speech"
            async def feed(self, text): feeds.append(text)
            async def finish(self): pass
        runtime.output.begin = AsyncMock(return_value=Handle())
        runtime.output.cancel_all = lambda reason: None
        runtime.output.close = AsyncMock()
        original_emit = runtime.emit
        async def emit(kind, payload):
            await original_emit(kind, payload)
            if kind == "error" and payload.get("code") == "LLM_PROTOCOL_RECOVERY_EXHAUSTED":
                assert "原因：" in payload["message"] and "原问题：" in payload["message"]
                finished.set()
        runtime.emit = emit
        try:
            await runtime.observe("USER_INPUT_FINALIZED", turn_id="turn", text="帮我处理")
            await asyncio.wait_for(finished.wait(), 3)
            await asyncio.sleep(.85)
            assert len(calls) == 3 and feeds == ["我来处理。"]
            assert runtime.output.begin.await_count == 1
            assert not runtime.recovery_queue and not runtime.heartbeat_recovery_queue
        finally:
            await runtime.stop()
    asyncio.run(run())


def test_new_input_during_retained_recovery_preserves_fact_only_wake():
    async def run():
        entered, release = asyncio.Event(), asyncio.Event()
        class Provider:
            def stream_events(self, messages, **kwargs):
                async def stream():
                    entered.set()
                    await release.wait()
                    yield {"type": "content", "text": json.dumps({"speak": {"state": "wait", "controls": [], "text": ""},
                        "actions": [{"name": "request_shadow"}]})}
                    yield {"type": "finish", "reason": "completed"}
                return stream()
        runtime, _ = main_voice(Provider(), SessionLedger())
        runtime.registry = VoiceShadowRegistry(available=True)
        runtime._ensure_runner = lambda: None
        runtime.shadow_waker = AsyncMock(return_value="started")
        runtime.last_turn_id = "old"
        runtime.inputs["old"] = {"text": "旧操作", "final": True}
        signal = RecoverySignal("TOOL_PROTOCOL_ERROR", "原动作格式错误", source_turn_id="old", logical_request_id="root",
                                retained_speech_id="old-speech", input_owner=runtime._protocol_input_owner("old"))
        identity = (runtime.episode_id, "retry")
        runtime._identity_turns[identity] = "old"
        task = asyncio.create_task(runtime._step(identity, {"EXCEPTION_RECOVERY"}, recovery=True, recovery_signal=signal))
        await entered.wait()
        await runtime.observe("USER_INPUT_FINALIZED", turn_id="new", text="现在不要做旧操作")
        release.set()
        assert await task == "completed"
        runtime.shadow_waker.assert_awaited_once()
        assert "USER_INPUT_FINALIZED" in runtime.pending
    asyncio.run(run())


def test_heartbeat_queue_can_be_closed_during_dispatch_without_index_error():
    async def run():
        runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
        runtime._ensure_runner = lambda: None
        signal = RecoverySignal("TOOL_PROTOCOL_ERROR", "错误", retained_speech_id="retained", heartbeat_deferred=True)
        runtime.heartbeat_recovery_queue.append(signal)
        async def close_during_start(*args, **kwargs):
            runtime.close_input_scope()
            return True
        runtime._start_dispatch = close_during_start
        assert await runtime._start_heartbeat_recovery(1)
        assert not runtime.heartbeat_recovery_queue
    asyncio.run(run())


@pytest.mark.asyncio
async def test_unknown_approval_submission_is_not_automatically_replayed(tmp_path):
    await reject_legacy(tmp_path,'unknown',phase='failed',concurrent=True)


@pytest.mark.asyncio
async def test_delayed_host_receipt_settles_once(tmp_path):
    await reject_legacy(tmp_path,'delayed',phase='completed',concurrent=True)


def test_duplicate_stream_member_keeps_only_the_first_accepted_text():
    parser = SpeechDecisionEnvelopeStream(require_controls=True)
    assert parser.feed('{"speak":{"state":"speak","controls":[],"text":"原正文"') == "原正文"
    assert parser.feed(',"text":"另一份正文不能拼入语音"},"actions":[]}') == ""
    assert parser.speak_prefix().text == "原正文"
    with pytest.raises(EnvelopeError) as failure:
        parser.finish()
    assert failure.value.code == "DUPLICATE_FIELD"


@pytest.mark.parametrize("stage", ["LLM_RECOVERY_FAILED", "LLM_RECOVERY_QUEUED", "LLM_RECOVERY_STARTING"])
def test_closing_input_during_recovery_logging_cannot_restore_old_queue(stage):
    async def run():
        runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
        runtime._ensure_runner = lambda: None
        async def log(kind, **_fields):
            if kind == stage:
                runtime.close_input_scope()
        runtime.log = log
        if stage == "LLM_RECOVERY_STARTING":
            runtime.recovery_queue.append(RecoverySignal("LLM_EMPTY_OUTPUT", "空白"))
            assert not await runtime._start_recovery()
        else:
            runtime.active_recovery = RecoverySignal("LLM_EMPTY_OUTPUT", "空白", logical_request_id="original")
            assert await runtime._queue_recovery("LLM_EMPTY_OUTPUT", "空白") is None
        assert runtime.input_scope_closed and not runtime.recovery_queue and not runtime.heartbeat_recovery_queue
    asyncio.run(run())


def test_reopening_listening_invalidates_original_recovery_owner():
    runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
    signal = RecoverySignal("LLM_EMPTY_OUTPUT", "空白", input_owner=runtime._protocol_input_owner(None))
    runtime.close_input_scope()
    runtime.open_input_scope()
    assert not runtime._protocol_recovery_owned(signal)


def test_dispatch_assembly_reserves_the_only_model_request_slot():
    async def run():
        runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
        entered, release = asyncio.Event(), asyncio.Event()
        async def step(*args, **kwargs):
            entered.set()
            await release.wait()
        runtime._step = step
        assert await runtime._start_dispatch({"USER_INPUT_FINALIZED"})
        await entered.wait()
        assert runtime.active_request is None and runtime._dispatch_task is not None
        assert not runtime._dispatch_allowed(respect_backoff=False)
        release.set()
        await runtime._dispatch_task
        await runtime._finish_active_request(runtime._dispatch_task)
    asyncio.run(run())


def test_transport_retry_cannot_replenish_the_original_protocol_budget():
    async def run():
        class Transient(RuntimeError):
            retryable = True
            error_layer = "transport"
        script, calls = [" ", Transient("合成传输故障"), " "], []
        class Provider:
            transport = "responses"
            protocol_recovery_limit = 1
            transport_retry_limit = 1
            def stream_events(self, *args, **kwargs):
                calls.append(1)
                async def stream():
                    result = script.pop(0)
                    if isinstance(result, Exception):
                        raise result
                    yield {"type": "content", "text": result}
                    yield {"type": "finish", "reason": "completed"}
                return stream()
        runtime, events = main_voice(Provider(), SessionLedger())
        runtime._ensure_runner = lambda: None
        runtime.last_turn_id = "turn"
        runtime.inputs["turn"] = {"text": "测试请求", "final": True}
        async def finish():
            task = runtime._dispatch_task
            await asyncio.gather(task, return_exceptions=True)
            await runtime._finish_active_request(task)
        assert await runtime._start_dispatch({"USER_INPUT_FINALIZED"})
        await finish()
        logical = runtime.recovery_queue[0].logical_request_id
        assert await runtime._start_recovery()
        await finish()
        assert "LLM_RETRY" in runtime.pending
        assert runtime._recovery_attempts_by_turn[logical] == 1
        runtime.backoff_until = 0
        runtime.pending.clear()
        assert await runtime._start_dispatch({"LLM_RETRY"})
        await finish()
        assert len(calls) == 3 and not runtime.recovery_queue
        assert any(kind == "error" and body.get("code") == "LLM_PROTOCOL_RECOVERY_EXHAUSTED" for kind, body in events)
        assert logical not in runtime._recovery_attempts_by_turn
    asyncio.run(run())


@pytest.mark.parametrize("failure_stage", ["finish", "action", "action_value_error"])
def test_accepted_speech_failure_preserves_audio_and_distinguishes_action_status(failure_stage):
    async def run():
        script = [json.dumps({"speak": {"state": "speak", "controls": [], "text": "我来处理。"}, "actions": []}),
                  '{"speak":{"state":"wait","controls":[],"text":""},"actions":[]}']
        class Provider:
            transport = "responses"
            def stream_events(self, *args, **kwargs):
                async def stream():
                    yield {"type": "content", "text": script.pop(0)}
                    yield {"type": "finish", "reason": "completed"}
                return stream()
        runtime, events = main_voice(Provider(), SessionLedger())
        runtime._ensure_runner = lambda: None
        runtime.last_turn_id = "turn"
        runtime.inputs["turn"] = {"text": "测试", "final": True}
        feeds, finishes, actions = [], [], []
        class Handle:
            speech_id = "retained"
            async def feed(self, text): feeds.append(text)
            async def finish(self):
                finishes.append(1)
                if failure_stage == "finish": raise RuntimeError("合成收尾失败")
        runtime.output.begin = AsyncMock(return_value=Handle())
        async def dispatch(identity, *args, **kwargs):
            actions.append(identity)
            runtime._actions_started_identity = identity
            raise (ValueError if failure_stage == "action_value_error" else RuntimeError)("合成动作回执丢失")
        if failure_stage.startswith("action"): runtime._dispatch_actions_v06 = dispatch
        first = (runtime.episode_id, "first")
        runtime._identity_turns[first] = "turn"
        assert await runtime._step(first, {"USER_INPUT_FINALIZED"}) == (
            "compat_speak_only" if failure_stage == "action_value_error" else "recovery_queued")
        signal = runtime.recovery_queue.popleft()
        assert signal.actions_locked == failure_stage.startswith("action")
        assert signal.code == ("DECISION_EXECUTION_UNCONFIRMED" if failure_stage.startswith("action") else "DECISION_PROCESSING_FAILED")
        second = (runtime.episode_id, "second")
        runtime._identity_turns[second] = "turn"
        outcome = await runtime._step(second, {"EXCEPTION_RECOVERY"}, recovery=True, recovery_signal=signal)
        assert outcome == ("execution_unconfirmed" if failure_stage.startswith("action") else "completed")
        assert feeds == ["我来处理。"] and len(finishes) == 1
        if failure_stage.startswith("action"):
            assert len(actions) == 1
            assert any(kind == "error" and body.get("code") == "DECISION_EXECUTION_UNCONFIRMED" and body.get("reason") for kind, body in events)
    asyncio.run(run())


@pytest.mark.parametrize("notification", ["activity_sink", "notify_voice_approval", "_activity"])
def test_host_accepted_approval_survives_notification_failure(tmp_path, notification):
    asyncio.run(reject_legacy(tmp_path,str(notification),phase="completed"))


def test_approval_receipt_after_stop_is_recorded_without_waking_voice():
    from tests.test_voice_interaction import runtime as fixture
    from tests.legacy_approvals import PendingApproval
    runtime=fixture()
    runtime.registry.approval_context=lambda:dict(items=[PendingApproval("x","a",1,"旧审批")],window=("w",),continuous=False)
    runtime.messages({"USER_INPUT_FINALIZED"})
    assert not runtime.interaction.view.targets
    runtime.close_input_scope()
    assert not runtime._background_tools


def test_nonempty_proposal_reply_without_frozen_target_is_rejected_before_effects():
    async def run():
        runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
        envelope = DecisionEnvelope(SpeechDecision("wait", controls=()), (), proposal_reply="同意")
        with pytest.raises(EnvelopeError) as failure:
            await runtime._dispatch_actions_v06((runtime.episode_id, "request"), "answer", envelope)
        assert failure.value.code == "PROPOSAL_TARGET_MISSING"
        assert getattr(runtime, "_actions_started_identity", None) is None
    asyncio.run(run())


@pytest.mark.asyncio
async def test_changed_reply_while_waiting_for_submission_invalidates_decision(tmp_path):
    await reject_legacy(tmp_path,'changed',foreign=True,concurrent=True)


def test_retained_wake_recovery_keeps_one_scene_instruction_and_no_reasoning():
    async def run():
        calls = []
        class Provider:
            transport = "responses"
            supports_decision_schema = True
            model = "deepseek-flash"
            def stream_events(self, messages, **kwargs):
                calls.append((messages, kwargs))
                async def stream():
                    yield {"type": "content", "text": '{"speak":{"state":"wait","controls":[],"text":""},"actions":[]}'}
                    yield {"type": "finish", "reason": "completed"}
                return stream()
        runtime, _ = main_voice(Provider(), SessionLedger())
        runtime._ensure_runner = lambda: None
        runtime.reasoning_mode = "deep"
        signal = RecoverySignal("SPEAK_ENVELOPE_INVALID", "尾部不完整", source_turn_id="wake",
            system_check_id="wake-check", owner_scope="system_check", logical_request_id="original",
            retained_speech_id="spoken", input_owner=runtime._protocol_input_owner("wake"),
            dispatch_context={"prompt_kind": "kws_wake", "system_check_id": "wake-check",
                              "owner_scope": "system_check", "speech_turn_id": "wake", "generation": runtime.scheduler.generation})
        assert await runtime._start_dispatch({"EXCEPTION_RECOVERY"}, recovery_signal=signal)
        await runtime._dispatch_task
        await runtime._finish_active_request(runtime._dispatch_task)
        frames, arguments = calls[0]
        assert arguments["reasoning_effort"] == "none"
        scene = [row["content"] for row in frames if "本次为原唤醒确认的纠正" in str(row.get("content"))]
        assert len(scene) == 1 and "确认语音已受理" in scene[0]
        assert "输出空闲时用speak简短非空确认" not in str(frames)
    asyncio.run(run())


def test_old_final_check_does_not_close_reopened_listening_scope():
    async def run():
        runtime, _ = main_voice(SimpleNamespace(), SessionLedger())
        runtime._final_system_checks["old"] = {"generation": runtime.scheduler.generation, "listening_scope": runtime.listening.scope}
        runtime.close_input_scope()
        runtime.open_input_scope()
        await runtime._settle_final_system_check("old")
        assert runtime.listening.enabled
    asyncio.run(run())


def test_missing_speech_is_not_misreported_as_an_action_error():
    async def run():
        async def stream():
            yield {"type": "content", "text": '{"actions":[]}'}
            yield {"type": "finish", "reason": "completed"}
        runtime, _ = main_voice(SimpleNamespace(transport="responses", stream_events=lambda *args, **kwargs: stream()), SessionLedger())
        runtime._ensure_runner = lambda: None
        assert await runtime._step((runtime.episode_id, "request"), {"USER_INPUT_FINALIZED"}) == "recovery_queued"
        assert runtime.recovery_queue[0].code == "SPEAK_ENVELOPE_INVALID"
    asyncio.run(run())
