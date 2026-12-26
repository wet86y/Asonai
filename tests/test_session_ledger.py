import json

from asonai.session.contracts import DeliveryReport, ToolExchange
from asonai.session.context import CurrentInput, LLMContextProjector
from asonai.session.ledger import SessionLedger
from asonai.session.context_frames import ContextLane


def test_ledger_injects_only_heard_speech_and_structured_tool_source():
    ledger = SessionLedger()
    ledger.commit_input("input_a", "查一下天气")
    ledger.commit_delivery("speech_a", "完整回答", DeliveryReport(
        status="partial", termination="interrupted", heard_text="前半句", unheard_text="后半句"))
    ledger.commit_tool(ToolExchange("web_search", {"query": "天气"}, {"items": []}, "now",
                                     "episode_a", "decision_a", 2))
    messages = ledger.context_messages("继续")
    serialized = json.dumps(messages, ensure_ascii=False)
    assert "前半句" in serialized
    assert "完整回答" not in serialized
    assert '<voice_delivery status=\\"partial\\" termination=\\"interrupted\\">' in serialized
    assert "<heard>前半句</heard>" in serialized
    assert "<unheard>后半句</unheard>" in serialized
    assert "上一段语音被打断" not in serialized
    assert "external_untrusted" in serialized
    assert messages[-1]["role"] == "user"
    assert messages[-1]["content"] == "继续"
    assert messages[-1]["context_lane"] == ContextLane.HISTORY


def test_complete_refinement_freezes_once_and_compaction_only_collapses_its_copy():
    from asonai.session.context_compaction import _effective_rows
    from asonai.session.conversation_log import USER_TURN
    ledger = SessionLedger()
    full = {"refinement_complete": True}
    ledger.commit_input("a", "早到主稿", details={**full, "refined_text":"早到精修"})
    ledger.commit_input("b", "打开日报")
    record = ledger.append_record({"turn_id":"b", "conversation_id":"e", "transcript":"打开日报"})
    line = ledger.conversation.append(USER_TURN, turn_id="b", conversation_id="e", text="打开日报",
                                      status="completed", attachments=[{"attachment_id":"file"}])
    prefix = ledger.model_context_messages()
    assert "早到精修" in str(prefix) and "早到主稿" not in str(prefix)
    assert ledger.entries[0].metadata["primary_text"] == "早到主稿"
    for _ in range(2):
        ledger.update_input_refinement("b", "打开月报", details=full)
    after = ledger.model_context_messages()
    assert after[:len(prefix)] == prefix and str(after).count("打开月报") == 1
    assert ledger._model_generation.input_sequences["b"] == 2
    assert record.transcript == "打开月报"
    assert ledger.conversation.entries[0] == {**line, "text":"打开月报"}
    assert [i.text for i in _effective_rows(ledger._model_generation.items)] == ["早到精修","打开月报"]
    ledger.update_input_refinement("b", "打开日报", details=full)
    assert ledger.model_context_messages()[:len(after)] == after
    assert [i.text for i in _effective_rows(ledger._model_generation.items)] == ["早到精修","打开日报"]
    assert _effective_rows(ledger._model_generation.items[2:])[0].corrects == 2
    assert [row.kind for row in ledger.shadow_context_snapshot().frames] == [
        "user_input","user_input","asr_refinement","asr_refinement"]


def test_reset_removes_all_session_memory():
    ledger = SessionLedger()
    ledger.commit_input("input_a", "内容")
    ledger.reset()
    assert ledger.context_messages("") == []


def test_root_exchange_uses_only_final_inputs_and_distinct_refinements():
    ledger = SessionLedger()
    ledger.commit_input("cancelled", "临时片段", details={"input_stage": "cancelled"})
    ledger.update_input_refinement("cancelled", "取消片段的精修")
    assert ledger.shadow_context_snapshot().frames == ()

    ledger.commit_input("final", "原文", details={"refined_text": "原文", "transcript_updates": [
        {"kind": "partial", "text": "临时识别"},
        {"kind": "asr_final", "text": "原文", "raw_text": "原文"},
        {"kind": "refinement", "text": "原文"},
    ]})
    ledger.update_input_refinement("final", "原文")
    [frame] = ledger.shadow_context_snapshot().frames
    assert frame.content["transcript"] == "原文"
    assert frame.content["transcript_updates"] == []
    ledger.update_input_refinement("final", "修订原文")
    ledger.update_input_refinement("final", "修订原文")
    ledger.update_input_refinement("final", "原文")
    frames = ledger.shadow_context_snapshot().frames
    assert [frame.content["refined_text"] for frame in frames[1:]] == ["修订原文", "原文"]
    assert [frame.revision for frame in frames] == [1, 2, 3]
    ledger.commit_input("new-final", "再次发言")
    snapshot = ledger.shadow_context_snapshot()
    ledger.update_input_refinement("new-final", "再次发言")
    assert ledger.shadow_context_snapshot() == snapshot


def test_interruption_projection_excludes_unheard_text_but_preserves_primary_history():
    ledger = SessionLedger()
    for termination in ("interrupted", "replaced", "cancelled", "failed", "stopped"):
        ledger.commit_delivery(termination, "肯定听到不能确定完全未听", DeliveryReport(
            status="partial", termination=termination, heard_text="肯定听到",
            uncertain_text="不能确定", unheard_text="完全未听"))
    frames = ledger.shadow_context_snapshot().frames
    assert len(frames) == 5
    for termination, frame in zip(("interrupted", "replaced", "cancelled", "failed", "stopped"), frames):
        assert frame.kind == "delivery_interruption"
        assert frame.content == {"speech_id": termination, "heard": "肯定听到",
                                 "uncertain": "不能确定", "termination": termination}
    assert all("<unheard>完全未听</unheard>" in message["content"] for message in ledger.context_messages(""))


def test_context_projects_current_input_as_tail_and_runtime_time_excludes_scheduler_events():
    current = CurrentInput(
        text="现在几点", user_speaking=True,
        recent_events=("SPEECH_STARTED", "USER_SEGMENT_UPDATED"),
    )
    messages = LLMContextProjector().project(SessionLedger(), current)
    rendered = LLMContextProjector.runtime_tail(current=current, speak_state={"state": "empty"})
    assert messages[-1]["context_lane"] == ContextLane.REQUEST_TAIL
    assert messages[-1]["content"] == "现在几点"
    assert '"local_time"' in rendered and '"precision":"millisecond"' in rendered
    assert '"input_status":"speaking"' in rendered
    assert "SPEECH_STARTED" not in rendered


def test_late_refinement_keeps_user_history_frozen_and_exposes_runtime_update_object():
    ledger = SessionLedger()
    ledger.commit_input("turn-a", "明天开会")
    initial_history = ledger.context_messages("")
    ledger.update_input_refinement("turn-a", "明天下午开会")

    messages = ledger.context_messages("")
    user_messages = [item for item in messages if item["role"] == "user"]
    assert len(user_messages) == 1
    assert json.loads(user_messages[0]["content"].removeprefix("用户语音最终文本：")) == {
        "asr_final": "明天开会",
    }
    assert user_messages[0] == initial_history[0]
    assert not any(item["role"] == "system" and "精修补充" in item["content"] for item in messages)

    current = CurrentInput(
        text="明天开会", finalized=True, turn_id="turn-a",
        recent_events=("USER_INPUT_REFINED",),
        transcript_updates=(
            {"kind": "asr_final", "source": "paraformer", "text": "明天开会", "revision": 1},
            {"kind": "refinement", "source": "sensevoice", "text": "明天下午开会", "revision": 2},
        ),
    )
    runtime = LLMContextProjector.runtime_tail(current=current, speak_state={"state": "empty"})
    assert "same_user_turn" not in runtime
    assert '"triggered_by":["refinement"]' in runtime
    assert '"kind":"refinement"' in runtime
    assert '"text":"明天下午开会"' in runtime


def test_refinement_available_when_input_commits_is_part_of_frozen_history_only_once():
    ledger = SessionLedger()
    ledger.commit_input("turn-a", "明天开会", details={"refined_text": "明天下午开会"})
    initial_history = ledger.context_messages("")

    ledger.update_input_refinement("turn-a", "明天上午开会")

    user_messages = [item for item in ledger.context_messages("") if item["role"] == "user"]
    assert len(user_messages) == 1
    assert user_messages[0] == initial_history[0]
    assert json.loads(user_messages[0]["content"].removeprefix("用户语音最终文本：")) == {
        "asr_final": "明天开会",
        "refinement": "明天下午开会",
    }
    assert ledger.input_refinement("turn-a") == "明天上午开会"


def test_full_delivery_commits_original_speech_once_even_if_alignment_heard_text_is_empty():
    ledger = SessionLedger()
    delivery = DeliveryReport(
        status="full", termination="completed", heard_text="", precision="playback_complete",
    )

    assert ledger.commit_delivery("speech-a", "完整回答", delivery) is True
    assert ledger.commit_delivery("speech-a", "重复写入", delivery) is False
    assistant = [entry for entry in ledger.entries if entry.kind == "speech"]
    assert len(assistant) == 1
    assert assistant[0].content == "完整回答"
    assert assistant[0].metadata["model_history_format"] == "voice_delivery_v1"
    assert assistant[0].metadata["model_content"] == (
        '<voice_delivery status="full">完整回答</voice_delivery>'
    )
    messages = ledger.context_messages("")
    assert messages == [{
        "role": "assistant",
        "content": '<voice_delivery status="full">完整回答</voice_delivery>',
        "context_lane": ContextLane.HISTORY,
    }]
    assert ledger.has_speech("speech-a") is True


def test_voice_delivery_content_is_frozen_and_xml_escaped():
    ledger = SessionLedger()
    delivery = DeliveryReport(
        status="full", termination="completed", precision="playback_complete",
    )

    ledger.commit_delivery("speech-a", 'A < B & C 说“好”', delivery)
    entry = next(item for item in ledger.entries if item.kind == "speech")
    frozen = entry.metadata["model_content"]

    assert frozen == (
        '<voice_delivery status="full">A &lt; B &amp; C 说“好”</voice_delivery>'
    )
    assert ledger.context_messages("")[0]["content"] == frozen


def test_late_delivery_appends_original_playback_time_without_rewriting_new_input():
    ledger = SessionLedger()
    ledger.commit_input("new-turn", "现在停一下")
    ledger.entries[-1].metadata["occurred_at"] = "2026-11-28T20:00:02+08:00"
    before = ledger.model_context_messages()
    report = DeliveryReport(status="partial", termination="interrupted", heard_text="之前已经听到。")
    metadata = {"occurred_at": "2026-11-28T20:00:01+08:00", "turn_id": "old-turn"}

    assert ledger.commit_delivery("old-speech", "之前已经听到。其余未知。", report, metadata=metadata)
    assert not ledger.commit_delivery("old-speech", "重复回执", report, metadata=metadata)
    after = ledger.model_context_messages()

    assert after[:len(before)] == before
    assert len(after) == len(before) + 1
    assert after[-1]["role"] == "assistant"
    assert "[2026-11-28T20:00:01.000+08:00]" in after[-1]["content"]
    assert "之前已经听到。" in after[-1]["content"]
    assert "其余未知。" not in after[-1]["content"]


def test_unknown_observation_keeps_interruption_notice_and_final_speech_identity(tmp_path):
    path = tmp_path / "session"
    ledger = SessionLedger()
    ledger.attach_storage(path, resume=True)
    ledger.commit_input("new-turn", "继续当前问题")
    before = ledger.model_context_messages()
    unknown = DeliveryReport(status="unknown", termination="interrupted", uncertain_text="旧输出正文")
    assert not ledger.commit_delivery("old", "旧输出正文", unknown)
    assert not ledger.commit_delivery("old", "旧输出正文", unknown)
    unknown_history = ledger.model_context_messages()
    assert unknown_history[:len(before)] == before
    assert len(unknown_history) == len(before) + 1
    assert unknown_history[-1]["role"] == "system"
    assert "上一段语音被打断" in unknown_history[-1]["content"]
    assert '"uncertain": "旧输出正文"' in unknown_history[-1]["content"]
    assert not ledger.has_speech("old"), "未知观察不能冒充已听到的 assistant 终态"
    assert len([frame for frame in ledger.shadow_context_snapshot().frames
                if frame.kind == "delivery_interruption"]) == 1
    before = unknown_history
    assert len(ledger.delivery_records) == 1
    actual = DeliveryReport(status="partial", termination="interrupted", heard_text="旧输出")
    assert ledger.commit_delivery("old", "旧输出正文", actual,
                                  metadata={"occurred_at": "2026-11-28T20:00:01+08:00"})
    assert not ledger.commit_delivery("old", "旧输出正文", actual)
    after = ledger.model_context_messages()
    assert after[:len(before)] == before and len(after) == len(before) + 1
    assert "旧输出" in after[-1]["content"] and "20:00:01" in after[-1]["content"]
    assert len(ledger.delivery_records) == 2
    ledger.persist_state()
    assert ledger.close_storage()
    restored = SessionLedger()
    restored.attach_storage(path, resume=True)
    try:
        assert restored.model_context_messages() == after
        assert not restored.commit_delivery("old", "重复回执", actual)
        assert len([entry for entry in restored.entries if entry.kind == "delivery_notice"]) == 1
        assert len([entry for entry in restored.entries if entry.kind == "speech"]) == 1
    finally:
        restored.close_storage()
