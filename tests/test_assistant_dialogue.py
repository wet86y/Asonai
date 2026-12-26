"""验证持续收音、对话准入、开关持久化和原会话续办。"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from tests.test_continuous_input import controller, frame, result, flush_results
from asonai.config import WakeConfig
from asonai.core.state import RuntimeState
from asonai.server.assistant_runtime import AssistantRuntimeMixin
from asonai.session.transcripts import Transcript, TranscriptStore, DAY_MS


def listening():
    c, capture, events = controller()
    capture.stop = AsyncMock()
    c.asr.close = AsyncMock()
    c._revoke_asr_stream()
    c.configure_text_wake(WakeConfig(keyword="小七", keywords=("小七",)))
    c._grant_asr_stream()
    c.episode.arm_silence_window = AsyncMock()
    c.episode.schedule_system_check = AsyncMock()
    return c, capture, events


def activity(onset=None, end=None, speaking=False):
    return SimpleNamespace(is_speech=speaking, speech_started=onset is not None, speech_ended=end is not None,
                           speech_start_sample=onset, speech_end_sample=end)


@pytest.mark.asyncio
@pytest.mark.parametrize("offline_first", [True, False])
async def test_quiet_closed_span_sent_once_and_promoted_with_same_identity(offline_first):
    from asonai.audio_enhancements import AudioEnhancements
    from asonai.asr.hotwords import HotwordService
    c, _, _ = listening()
    c.audio_enhancements = AudioEnhancements(True, False, False)
    c.hotwords = HotwordService()
    c.hotwords.set_wake(["小七"])
    c.hotwords.set_tasks([{"enabled": True, "keywords": ["打开浏览器"]}])
    c._asr_sender = asyncio.create_task(c._send_asr_loop())
    try:
        await c.set_silenced(True)
        c.vad.feed = Mock(return_value=activity())
        await c.handle_frame(frame(0))
        await c._asr_queue.join()
        c.asr.send_audio.assert_not_awaited()
        c.vad.feed.return_value = activity(320, speaking=True)
        await c.handle_frame(frame(1))
        c.hotwords.set_tasks([])
        c.vad.feed.return_value = activity(speaking=True)
        for i in range(2, 70):
            await c.handle_frame(frame(i))
        c.vad.feed.return_value = activity(end=70*320)
        await c.handle_frame(frame(70))
        await c._asr_queue.join()
        c.asr.send_audio.assert_awaited_once()
        job = c.asr.send_audio.await_args.args[0]
        assert job.hotwords == ("小七", "打开浏览器") and len(job.pcm) == 69*640
        assert c.workspace is None and c.state.silenced
        primary = "打开浏览器，小七"
        refined = "打开浏览器，小七，但先不要播放"
        msg = {**job.to_dict(), "type":"asr.refined", "text":refined}
        if offline_first:
            await c._on_asr_result({**msg, "revision":2})
            assert c.state.silenced
            await c._on_asr_result(msg)
        await c._on_asr_result({"type":"asr.transcript", "stream_id":c._source_text.source,
            "segments":[{"audio_start_sample":320, "audio_end_sample":70*320, "text_delta":primary}]})
        assert not c.state.silenced
        assert c._wake_seed == (320, 70*320, refined if offline_first else primary)
        c.vad.feed.return_value = activity()
        await c.handle_frame(frame(71))
        ws = c.workspace
        assert c._enhancement_streams[job.turn_id]["workspace"] is ws
        await c._on_asr_result(msg)
        await c._on_asr_result(msg)
        await asyncio.gather(*tuple(c._refinement_tasks))
        assert ws.refinement_complete and ws.refined_text == refined
        await c._on_asr_result(result(c, "", 70*320, kind="final"))
        await flush_results(c)
        await c._completion_task
        await c._asr_queue.join()
        assert c.history.records[0].transcript == refined
        assert c.history.conversation.entries[0]["text"] == refined
        assert len(c.history.shadow_context_snapshot().frames) == 1
        c.asr.send_audio.assert_awaited_once()
        c.episode.arm_silence_window.assert_awaited_once()
        c.episode.schedule_system_check.assert_not_awaited()
    finally:
        await c.close()
        c.hotwords.close()


@pytest.mark.asyncio
async def test_quiet_spans_are_separate_and_manual_reset_retires_old_result():
    from asonai.audio_enhancements import AudioEnhancements
    c, _, _ = listening()
    try:
        c.audio_enhancements = AudioEnhancements(True, False, False)
        await c.set_silenced(True)
        for i in range(14):
            c.vad.feed = Mock(return_value=activity(i*320 if i in (0,7) else None,
                i*320 if i in (6,13) else None, i not in (6,13)))
            await c.handle_frame(frame(i))
        first, second = c._wake_spans.values()
        assert first.job != second.job
        def emit(span, text):
            return c._on_asr_result({"type":"asr.refined", "turn_id":span.job, "segment_id":span.job,
                "start_sample":span.start, "end_sample":span.end, "text":text})
        await emit(first, "上一句环境话")
        assert c.state.silenced
        c.observe_wake_rows([Transcript(c._source_text.source, 0, 1920, 1, "上一句环境话"),
                             Transcript(c._source_text.source, 2240, 4160, 2, "打开浏览器小七")])
        assert c._wake_seed == (2240, 4160, "打开浏览器小七")
        await c.set_silenced(True)
        await emit(second, "小七打开浏览器")
        assert c.state.silenced and c._wake_seed is None
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_late_complete_revision_enters_real_request_once_and_does_not_repeat_action():
    c, _, _ = listening()
    try:
        await c.handle_frame(frame(0))
        ws = c.workspace
        ws.final_text = ws.paraformer_final = "小七，打开流浪器，但先不要播放"
        await c._refinement_completed(ws, {"source_revision": 1, "text": "小七，打开浏览器。", "complete":False})
        await c._input_committed(ws, ws.token)
        assert c.history.conversation.entries[0]["text"] == ws.final_text
        assert not ws.refinement_available
        before = c.episode.messages({"USER_INPUT_FINALIZED"}, current_turn_id=ws.turn_id)
        assert str(before).count(ws.final_text) == 1
        final = "小七，打开浏览器，但先不要播放"
        for n in (2, 2, 3):
            await c._refinement_completed(ws, {"source_revision": n, "text":final, "complete":True})
        after = c.episode.messages({"USER_INPUT_REFINED"}, current_turn_id=ws.turn_id)
        assert str(after).count(final) == 1
        assert str(after).count(ws.final_text) == 1
        assert c.episode.inputs[ws.turn_id]["text"] == final
        assert len(c.history.conversation.entries) == 1 and c.history.conversation.entries[0]["text"] == final
        assert len(c.history.shadow_context_snapshot().frames) == 2
        assert c.history.records[0].transcript == final
        assert c.history.records[0].details["primary_text"] == ws.final_text
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_quiet_near_sound_and_task_only_results_share_only_dedicated_wake_words():
    from asonai.audio_enhancements import AudioEnhancements
    c, _, _ = listening()
    try:
        c.audio_enhancements = AudioEnhancements(True, False, False)
        c.configure_text_wake(WakeConfig(keyword="七三", keywords=("七三",)))
        await c.set_silenced(True)
        c.vad.feed = Mock(return_value=activity(speaking=True))
        for i in range(21):
            c.vad.feed.return_value = activity(i*320 if i%7 == 0 else None, i*320 if i%7 == 6 else None, i%7 != 6)
            await c.handle_frame(frame(i))
        for span, text in zip(c._wake_spans.copy().values(), ["退一下", "字幕", "打开浏览器，其三"]):
            assert c.state.silenced
            await c._on_asr_result({"type":"asr.refined", "turn_id":span.job, "segment_id":span.job,
                "start_sample":span.start, "end_sample":span.end, "text":text})
        assert not c.state.silenced and c._wake_seed[2] == "打开浏览器，其三"
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_silent_echo_is_not_submitted_and_partial_name_can_have_a_command_tail():
    from asonai.audio_enhancements import AudioEnhancements
    c, _, _ = listening()
    try:
        c.audio_enhancements = AudioEnhancements(True, False, False)
        await c.set_silenced(True)
        c._queue_asr = Mock()
        for i in range(8):
            f = frame(i)
            c._recent.append(f)
            c._observe_quiet_audio(f, [(0,f.end_sample)] if i == 7 else [], True)
        c._queue_asr.assert_not_called()
        assert c.state.silenced
        for i in range(8, 16):
            f = frame(i)
            c._recent.append(f)
            c._observe_quiet_audio(f, [(8*320,f.end_sample)] if i == 15 else [], False)
        c._queue_asr.assert_called_once()
        c.observe_wake_rows([Transcript(c._source_text.source, 8*320, 11*320, 2, "小七")])
        assert not c.state.silenced and c._wake_seed[2] == "小七"
        await asyncio.sleep(0)
        c.episode.schedule_system_check.assert_not_awaited()
    finally:
        await c.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", ["", "打开浏览器"])
async def test_stream_wakes_before_end_but_only_an_isolated_call_gets_acknowledged(tail):
    c, _, _ = listening()
    try:
        c._on_kws_activated = AsyncMock()
        await c.set_silenced(True)
        for i in range(7):
            c.vad.feed = Mock(return_value=activity(0 if i == 0 else None, speaking=True))
            await c.handle_frame(frame(i))
        c.observe_wake_rows([Transcript(c._source_text.source, 0, 2240, 1, "小七")])
        assert not c.state.silenced and c._wake_seed == (0, 2240, "小七")
        await c.handle_frame(frame(7))
        ws = c.workspace
        await c._on_asr_result(result(c, tail, 2560, kind="final"))
        await flush_results(c)
        ws.final_text = ws.paraformer_final = c._sub_parts[c._sub_id]
        await c._input_committed(ws, ws.token)
        await asyncio.sleep(0)
        if tail:
            c._on_kws_activated.assert_not_awaited()
            assert c.history.records[0].transcript == "小七" + tail
        else:
            c._on_kws_activated.assert_awaited_once()
            assert not c.history.has_input(ws.turn_id)
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_manual_quiet_preserves_reply_and_input_stream():
    c, capture, _ = listening()
    owner = capture.owners[-1]
    c.episode.cancel_active_request = Mock()
    c.episode.active_request_identity = ("session", "reply")
    try:
        assert await c.set_silenced(True)
        assert not await c.set_silenced(True)
        await c.handle_frame(frame(0))
        assert c.workspace is None and c.state.input_owner == "asr"
        assert c._quiet_request == ("session", "reply")
        c.episode.cancel_active_request.assert_not_called()
        assert await c.set_silenced(False)
        assert not await c.set_silenced(False)
        assert capture.owners[-1] == owner
        c.episode.schedule_system_check.assert_not_awaited()
        c.episode.arm_silence_window.assert_awaited_once()
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_first_hit_keeps_entire_current_speech_including_name():
    c, capture, _ = listening()
    try:
        await c.set_silenced(True)
        stream = c._asr_stream["stream_id"]
        for index, delta in enumerate(("打开浏览器", "说完了，小", "七，打开")):
            await c.handle_frame(frame(index))
            await c._on_asr_result({"type":"asr.transcript", "stream_id":stream, "segments":[{
                "audio_start_sample":index*320, "audio_end_sample":(index+1)*320, "text_delta":delta}]})
            assert c.state.silenced is (index != 2)
            assert c.workspace is None
        await c.handle_frame(frame(3))
        assert c._asr_claims[c._sub_id]["start_sample"] == 960
        await c._on_asr_result(result(c, "浏览器", 1280))
        await flush_results(c)
        assert c._sub_parts[c._sub_id] == "打开浏览器说完了，小七，打开浏览器"
        assert c.workspace.raw_partial == c._sub_parts[c._sub_id]
        c.episode.schedule_system_check.assert_not_awaited()
        assert capture.owners[-1][0] == stream
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_wake_mode_closes_on_completion_after_multiple_replies():
    c, _, _ = listening()
    c.state.dialogue_mode = "wake"
    try:
        for text in ("文件保存到哪儿？", "还要发给谁？", "已经保存。"):
            c.settle_dialogue({"text":text, "status":"completed", "request_id":"r", "conversation_id":"s"})
            await asyncio.sleep(.01)
            assert c.state.silenced == text.endswith("。")
        assert await c.activate_asr_for_model_speech()
        assert not c.state.silenced and c.state.dialogue_mode == "wake"
        c.episode.reply_expected[("s","r")] = True
        c.settle_dialogue({"text":"请提供时间。","status":"completed","request_id":"r","conversation_id":"s"})
        await asyncio.sleep(.01)
        assert not c.state.silenced
    finally:
        await c.close()


def test_reference_page_does_not_archive_or_restore_expired_text(tmp_path):
    now = [1735689600]
    store = TranscriptStore(tmp_path / "records.db", "voice", clock=lambda: now[0])
    store.append("voice",[Transcript("a",i,i+1,1735689600000+i,"预算八万元") for i in range(3)])
    args = dict(start="2024-12-31T23:00:00Z",end="2025-01-01T01:00:00Z",cursor="",limit=2)
    page = store.page("voice", **args)
    assert page["count"] == 2 and "预算" not in str(page)
    assert store.page("voice", **args, through=page["through"], project=True)["rows"][0]["text"] == "预算八万元"
    assert store.page("voice", **{**args,"cursor":page["next_cursor"]})["count"] == 1
    now[0] += DAY_MS / 1000 + 1
    assert store.page("voice", **args, through=page["through"], project=True)["rows"] == []
    store.clear("voice","new")
    with pytest.raises(ValueError):
        store.page("new", **{**args,"cursor":page["next_cursor"]})


@pytest.mark.asyncio
async def test_total_power_interrupts_all_and_persists_choice(tmp_path):
    def restore():
        runtime = AssistantRuntimeMixin()
        runtime._session_root = tmp_path
        runtime.state = RuntimeState()
        runtime._load_assistant()
        return runtime
    runtime = restore()
    assert runtime.state.assistant_enabled
    runtime._listen_stop_revision = 0
    runtime.state.dialogue_mode = "wake"
    runtime.conversation = SimpleNamespace(conversation_id="voice")
    runtime.controller = c = Mock()
    c.episode.inputs = {"t":{"text":"帮我查一下"}, "next":{"text":"明天的天气","final":True},
                        "other":{"text":"无关谈话","final":True}}
    c.episode._input_changes = {"next":{"USER_INPUT_FINALIZED"}, "other":{"USER_INPUT_FINALIZED"}}
    c.episode.defer_user_turn = lambda turn: False
    c.episode.admit_user_turn = lambda turn: turn != "other"
    c.episode.active_request_source_turn_id = "t"
    c.episode.active_request_identity = ("v","r")
    c.episode._background_tools = set()
    c.episode.ensure_episode = AsyncMock()
    runtime.shadow_session = SimpleNamespace(root_running=True, activation_id="a", dsh_session_id="root",
                                              pause_work=AsyncMock(),continue_work=AsyncMock())
    runtime.stop_listening = AsyncMock()
    runtime.start_listening = AsyncMock()
    runtime.root_mailbox = Mock()
    runtime.bus = AsyncMock()
    runtime.snapshot = Mock()
    await runtime.set_assistant_enabled(False)
    c.output.request_cancel_all.assert_called_once_with("stopped")
    c.episode.cancel_active_request.assert_called_once_with("assistant_off")
    runtime.shadow_session.pause_work.assert_awaited_once()
    runtime.stop_listening.assert_awaited_once()
    restored = restore()
    assert not restored.state.assistant_enabled and restored.state.dialogue_mode == "wake"
    assert restored._paused_work["activation"] == "a"
    assert restored._paused_work["turns"] == {"t":"帮我查一下","next":"明天的天气"}
    c.episode.inputs.clear()
    runtime.state.listening = True
    await runtime.set_assistant_enabled(True)
    runtime.shadow_session.continue_work.assert_awaited_once_with(
        {key:value for key,value in restored._paused_work.items() if key != "turns"})
    assert [item.kwargs["turn_id"] for item in c.episode._wake.call_args_list] == ["t", "next"]
    assert c.episode.inputs["next"]["text"] == "明天的天气"
    assert restore().state.assistant_enabled and not restore()._paused_work


@pytest.mark.asyncio
@pytest.mark.parametrize("voice", ["current", "retired"])
async def test_repeated_stop_keeps_only_current_paused_work(tmp_path, voice):
    runtime = AssistantRuntimeMixin()
    runtime._session_root = tmp_path
    runtime.state = RuntimeState()
    runtime._load_assistant()
    runtime.state.assistant_enabled = False
    runtime.state.dialogue_mode = "wake"
    runtime._paused_work = {"voice": voice, "turns": {"t": "原事项"}, "root": "old-root"}
    runtime._save_assistant()
    runtime._load_assistant()
    runtime.conversation = SimpleNamespace(conversation_id="current")
    runtime.controller = runtime.shadow_session = None
    runtime.bus, runtime.stop_listening = AsyncMock(), AsyncMock()
    runtime.snapshot, runtime._listen_stop_revision = Mock(), 0
    await runtime.set_assistant_enabled(False)
    runtime._load_assistant()
    assert not runtime.state.assistant_enabled and runtime.state.dialogue_mode == "wake"
    assert runtime._paused_work["voice"] == "current"
    if voice == "current":
        assert runtime._paused_work["turns"] == {"t": "原事项"} and runtime._paused_work["root"] == "old-root"
    else:
        assert set(runtime._paused_work) == {"ticket", "voice"}


@pytest.mark.asyncio
@pytest.mark.parametrize("old,new,turn", [(False, True, "t"), (True, False, "t"), (False, False, "t2")])
async def test_settle_uses_last_accepted_revision(old, new, turn):
    c, _, _ = listening()
    try:
        c.state.dialogue_mode = "wake"
        c._dialogue_turn = turn
        c.episode.reply_expected.update({("s", "old"): old, ("s", "rev"): new})
        c.settle_dialogue(dict(status="completed", text="请补充预算。" if new else "完成了。",
                               user_response=True, conversation_id="s", request_id="old", turn_id="t",
                               revision_source_turn_id=turn, revision_request_id="rev"))
        await asyncio.sleep(.01)
        assert c.state.silenced is not new
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_manual_quiet_during_passive_hours_lets_accepted_reply_finish():
    from asonai.quiet_hours import QuietHoursPolicy
    from asonai.server.handoff_runtime import HandoffRuntimeMixin
    c, _, _ = listening()
    try:
        q = c.quiet_policy = c.episode.quiet_policy = QuietHoursPolicy()
        q.within_hours = lambda *_: True
        q.user_interaction = True
        c.state.current["quiet_hours"] = q.snapshot()
        c.output.cancel_all_confirmed = AsyncMock()
        c.episode.active_request_identity = ("s", "r")
        await c.set_silenced(True)
        runtime = SimpleNamespace(controller=c, quiet_policy=q, state=c.state, bus=AsyncMock(), snapshot=Mock())
        await HandoffRuntimeMixin._refresh_quiet_policy(runtime)
        c.output.cancel_all_confirmed.assert_not_awaited()
        assert not c.episode.should_defer_speech()
        c.episode.active_request_identity = None
        await asyncio.sleep(.04)
        assert c.episode.should_defer_speech() and c.state.silenced
    finally:
        await c.close()


@pytest.mark.parametrize("marker,wanted", [(True, True), ("true", True), (1, True), ("否", False),
                                           (0, False), ("False", False), (None, None), ([], None), ("未知", None)])
def test_window_marker_never_invalidates_a_valid_action(marker, wanted):
    import json
    from asonai.agent.decision_envelope import parse_compatible_decision_envelope
    result = parse_compatible_decision_envelope(json.dumps({
        "speak":{"state":"speak","controls":[],"text":"我来查一下。"},
        "actions":[{"name":"request_shadow"}], "expects_reply": marker})).envelope
    assert result.expects_reply is wanted
    assert result.speak.text == "我来查一下。"
    assert [a.name for a in result.actions] == ["request_shadow"]


@pytest.mark.asyncio
async def test_real_voice_request_has_recall_route_and_no_previous_emotion():
    from asonai.agent.shadow_registry import VoiceShadowRegistry
    from asonai.providers.deepseek import DeepSeekClient
    c, _, _ = listening()
    try:
        c.registry = VoiceShadowRegistry(available=True, supports_images=True)
        c.episode = c._make_episode()
        c.episode._ensure_runner = lambda: None
        c.episode.schedule_system_check = AsyncMock()
        c.perception["voice_emotion"] = "旧情绪标签"
        c._emotion_pcm.extend(bytes(3200))
        await c.set_silenced(True)
        await c.handle_frame(frame(0))
        await c._on_asr_result({"type":"asr.transcript","stream_id":c._asr_stream["stream_id"],
            "segments":[{"audio_start_sample":0,"audio_end_sample":320,"text_delta":"小七"}]})
        await asyncio.sleep(.01)
        assert not c.state.silenced and not c._emotion_pcm
        await c.episode.ensure_episode()
        messages = c.episode.messages({"SYSTEM_CHECK"}, prompt_kind="kws_wake")
        request = DeepSeekClient._responses_payload(messages,model="test",schema=c.episode._decision_schema(),
            schema_name="voice_decision_v06",reasoning_effort="off",max_output_tokens=600)
        assert "旧情绪标签" not in str(request)
        prompt = request["instructions"]
        assert "请根代理回查" in prompt and "旁人发言只作参考" in prompt
        assert '"expects_reply":true' in prompt and '"expects_reply":false' in prompt
        assert "情绪只帮助调整语气" in prompt and "自然、简洁" in prompt
        assert "expects_reply" in request["text"]["format"]["schema"]["required"]
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_silent_final_decision_publishes_turn_settlement():
    from tests.test_scheduler_staircase import _BlockingProvider, _speaking_runtime, _finish_blocking_request

    class Wait(_BlockingProvider):
        def stream_events(self, messages, *, json_mode=False):
            self.calls += 1
            async def send():
                await self.release.wait()
                yield {"type":"content","text":'{"speak":{"state":"wait","controls":[],"text":""},"actions":[],"expects_reply":false}'}
                yield {"type":"finish","reason":"stop"}
            return send()

    provider = Wait()
    ep = _speaking_runtime(provider, defer_silence_until_output=True)
    ep.dialogue_windows = True
    ep.emit = AsyncMock()
    try:
        await ep.observe("USER_INPUT_FINALIZED", turn_id="t", text="不用回答了")
        for _ in range(80):
            if provider.calls:
                break
            await asyncio.sleep(.01)
        await _finish_blocking_request(ep, provider)
        settled = [args.args[1] for args in ep.emit.await_args_list if args.args[0]=="agent.turn_settled"]
        assert len(settled) == 1 and settled[0]["outcome"] == "completed"
    finally:
        await ep.stop()


@pytest.mark.asyncio
async def test_resume_preserves_admitted_partial_batch_and_manual_material(tmp_path):
    c, _, _ = listening()
    try:
        runtime = AssistantRuntimeMixin()
        runtime._session_root, runtime.state = tmp_path, c.state
        runtime._load_assistant()
        runtime.controller, runtime.shadow_session, runtime.conversation = c, None, c.conversation
        ep = c.episode
        ep.inputs = {"t":{"text":"发给小王","final":False},
                     "other":{"text":"周三","final":True,"refined_text":"周四"}}
        ep._frozen_inputs = dict(ep.inputs)
        ep.active_request_identity = ep._actions_started_identity = ("s","r")
        ep.action_progress = {"r:0":{"动作":"request_shadow","状态":"已处理，结果以回执为准"},
                              "r:1":{"动作":"display","状态":"尚未提交"}}
        ep.active_request_source_turn_id = "t"
        ep.region_input.pending["k"] = {"capture_id":"k","turn_id":"","text":"选中文字"}
        runtime._interrupt_assistant()
        runtime._save_assistant()
        runtime._load_assistant()
        ep.inputs.clear()
        ep.ensure_episode, ep._wake = AsyncMock(), Mock()
        await runtime._continue_assistant()
        assert ep.inputs["t"]["final"] is False
        assert ep.inputs["other"]["refined_text"] == "周四"
        assert [item.args[0] for item in ep._wake.call_args_list] == ["USER_SEGMENT_UPDATED", "USER_INPUT_FINALIZED"]
        assert ep.region_input.pending["k"]["text"] == "选中文字"
        assert ep.resumed_actions["progress"]["r:1"]["状态"] == "尚未提交"
        assert not runtime._paused_work
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_reopen_after_clear_resumes_binding_without_old_work(tmp_path):
    r = AssistantRuntimeMixin()
    r._session_root, r.state = tmp_path, RuntimeState()
    r._load_assistant()
    r.conversation = SimpleNamespace(conversation_id="new")
    r.shadow_session = SimpleNamespace(needs_power_sync=True, dsh_session_id="root", continue_work=AsyncMock())
    await r._continue_assistant()
    resume = r.shadow_session.continue_work.await_args.args[0]
    assert resume["voice"] == "new" and resume["root"] == "root" and "activation" not in resume
    assert not r._paused_work


@pytest.mark.asyncio
async def test_unreadable_cleanup_preserves_unknown_owner_on_next_handoff(tmp_path):
    import json
    from asonai.server.handoff_runtime import HandoffRuntimeMixin

    r = HandoffRuntimeMixin()
    r._session_root = tmp_path / "data/history/session-v3"
    r._session_root.mkdir(parents=True)
    r._transcript_cleanup = r._session_root / "transcript-clear.json"
    r.controller, r.bus = SimpleNamespace(), AsyncMock()
    r.conversation = SimpleNamespace(conversation_id="current")
    original = TranscriptStore(r._session_root / "transcripts.sqlite", "unknown")
    r._transcript_cleanup.write_bytes(b'{"previous":"unknown",')
    await r._open_transcripts()
    assert r.transcript_store is None and r._transcript_conflict
    r.conversation.conversation_id = "next"
    await r._clear_transcripts("current", "next")
    assert json.loads(r._transcript_cleanup.read_text(encoding="utf-8")) == {
        "previous": "current", "target": "next", "predecessors": []}
    preserved, = r._session_root.glob("transcript-clear-unmatched-*.json")
    assert preserved.read_bytes() == b'{"previous":"unknown",'
    await r._open_transcripts()
    assert r.transcript_store is None and r._transcript_cleanup.exists()
    with original._transaction() as db:
        assert original._owner(db) == "unknown"


@pytest.mark.asyncio
async def test_clear_with_offline_database_reconciles_only_old_owner(tmp_path):
    import time
    from asonai.server.handoff_runtime import HandoffRuntimeMixin
    r = HandoffRuntimeMixin()
    r._session_root, r._transcript_cleanup = tmp_path, tmp_path / "transcript-clear.json"
    r.controller, r.bus = SimpleNamespace(), AsyncMock()
    db = TranscriptStore(tmp_path / "transcripts.sqlite", "old")
    row = Transcript("stream", 0, 320, int(time.time()*1000), "旧会话")
    db.append("old", [row])
    r.transcript_store = None
    await r._clear_transcripts("old", "second")
    await r._clear_transcripts("second", "third")
    assert r._transcript_cleanup.exists()
    r.conversation = SimpleNamespace(conversation_id="third")
    await r._open_transcripts()
    assert not r._transcript_cleanup.exists()
    assert not db.read("old", 0, 10**14, limit=4)
    assert not db.append("old", [row])
    assert db.append("third", [row]) == 1
    db.clear("third", "next")


@pytest.mark.asyncio
async def test_first_mixed_block_keeps_post_silence_command_and_rejects_echo():
    c, _, _ = listening()
    try:
        source = c._source_text
        c._last_frame = frame(0)
        source.observe(0, 320, 1000, playback=False, near=True)
        await c.set_silenced(True)
        source.observe(320, 5760, 1020, playback=False, near=True)
        source.pending.append(dict(audio_start_sample=0,audio_end_sample=5760,text_delta="旧谈话，小七打开浏览器"))
        c._flush_source_text(source)
        claim, _, start, end, store = source.reading
        assert (start, end, store) == (320,5760,False)
        await c._on_asr_result({**claim, "type":"asr.final", "text":"小七打开浏览器"})
        assert not c.state.silenced and c._wake_seed == (320,5760,"小七打开浏览器")
        await c.set_silenced(True)
        source.observe(5760, 11200, 1360, playback=True, near=False)
        source.observe(11200, 11520, 1700, playback=True, near=True)
        source.pending.append(dict(audio_start_sample=5760,audio_end_sample=11520,text_delta="小七"))
        c._flush_source_text(source)
        assert c.state.silenced
        claim, _, start, end, store = source.reading
        assert (start,end,store) == (11200,11520,True)
        await c._on_asr_result({**claim,"type":"asr.final","text":"嗯"})
        assert c.state.silenced
        assert not source.reading and not source.slices
        c.output._playback_ranges.append([1.0,2.0])
        assert c.output.playing_at(1.5) and not c.output.playing_at(2.1)
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_silence_boundary_with_no_earlier_speech_opens_immediately():
    c, _, _ = listening()
    try:
        source = c._source_text
        c._last_frame = frame(0)
        source.observe(0, 320, 1000, playback=False, near=False)
        await c.set_silenced(True)
        source.observe(320, 5760, 1020, playback=False, near=True)
        source.pending.append(dict(audio_start_sample=0,audio_end_sample=5760,text_delta="小七打开浏览器"))
        c._flush_source_text(source)
        assert not source.reading
        assert not c.state.silenced and c._wake_seed == (320,5760,"小七打开浏览器")
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_pause_and_resume_retry_without_new_host_process(tmp_path):
    r = AssistantRuntimeMixin()
    r._session_root, r.state = tmp_path, RuntimeState()
    r._load_assistant()
    r._listen_stop_revision = 0
    r.conversation = SimpleNamespace(conversation_id="voice")
    r.controller = None
    r.root_mailbox = Mock()
    r.bus, r.snapshot = AsyncMock(), Mock()
    r.start_listening, r.stop_listening = AsyncMock(), AsyncMock()
    r.shadow_session = session = SimpleNamespace(root_running=True, dsh_session_id="root", activation_id="a",
        pause_work=AsyncMock(side_effect=[OSError(),None]), continue_work=AsyncMock(side_effect=[OSError(),None]))
    await r.set_assistant_enabled(False)
    await asyncio.wait_for(r._power_retry, 3)
    assert session.pause_work.await_count == 2
    ticket = r._paused_work["ticket"]
    await r.set_assistant_enabled(True)
    await asyncio.wait_for(r._power_retry, 3)
    assert session.continue_work.await_count == 2
    assert all(call.args[0]["ticket"] == ticket for call in session.continue_work.await_args_list)
    assert not r._paused_work


@pytest.mark.asyncio
async def test_resumed_delegation_reuses_mailbox_identity_and_allows_new_requests():
    from tests.test_voice_interaction import runtime, packet
    from asonai.agent.decision_envelope import Action, DecisionEnvelope, SpeechDecision

    ep = runtime()
    ep.resumed_actions = {"turns":["t"],"regions":[],
        "progress":{"r:0":{"动作":"request_shadow","委派编号":"original","状态":"已提交"}}}
    ep._submit_shadow_actions = AsyncMock(return_value=True)
    envelope = DecisionEnvelope(SpeechDecision("wait"), (Action("request_shadow",{}),))
    messages = ep.messages({"USER_INPUT_FINALIZED"}, current_turn_id="t")
    assert "原动作进度" in str(packet(messages)) and "original" in str(packet(messages))
    await ep.interaction.dispatch(ep, (ep.episode_id,"r2"), ep.interaction.view, envelope, "r2")
    assert ep._submit_shadow_actions.await_args.kwargs["request_key"] == "original"
    ep.inputs["new"] = {"text":"请再检查一次","final":True}
    ep.messages({"USER_INPUT_FINALIZED"}, current_turn_id="new")
    await ep.interaction.dispatch(ep, (ep.episode_id,"r3"), ep.interaction.view, envelope, "r3")
    assert ep._submit_shadow_actions.await_args.kwargs["request_key"] == "r3"


@pytest.mark.asyncio
async def test_program_release_does_not_block_resume_or_start_new_actions():
    from asonai.dsh.bridge import DshShadowAgentSession
    session = SimpleNamespace(power_enabled=lambda:False, dsh_session_id="dsh",
                              client=SimpleNamespace(call=AsyncMock(return_value={"program_cleanup":"released"})),
                              _envelope=lambda:{})
    work = {"root":"dsh","release_pending":True}
    await DshShadowAgentSession.check_program_release(session, work)
    assert "release_pending" not in work
    session.client.call.assert_awaited_once_with("session.state", {})


@pytest.mark.asyncio
async def test_delayed_post_boundary_text_joins_next_wake_syllable_in_sample_order():
    c, _, _ = listening()
    try:
        source = c._source_text
        c._last_frame = frame(0)
        source.observe(0, 320, 1000, playback=False, near=True)
        await c.set_silenced(True)
        source.observe(320, 11520, 1020, playback=False, near=True)
        source.pending.extend([
            dict(audio_start_sample=0, audio_end_sample=5760, text_delta="上一句，小"),
            dict(audio_start_sample=5760, audio_end_sample=11520, text_delta="七，打开浏览器")])
        c._flush_source_text(source)
        assert c.state.silenced
        claim = source.reading[0]
        await c._on_asr_result({**claim, "type":"asr.final", "text":"小"})
        assert not c.state.silenced
        assert c._wake_seed == (320,11520,"小七，打开浏览器")
        assert not c._wake_rows
        await c._on_asr_result({**claim, "type":"asr.final", "text":"小"})
        assert not c._wake_rows
    finally:
        await c.close()
