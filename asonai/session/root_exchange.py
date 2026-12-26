"""主语音稳定交流投影。账本负责去重和持久化，根信箱只认领修订。"""
from copy import deepcopy

# 用户终稿、同轮精修、已播报、播报中断、动作询问答复。
EXCHANGE_KINDS = frozenset({"user_selection", "user_text", "user_input", "asr_refinement", "delivered_speech",
                            "delivery_interruption", "root_action_reply", "observation_notice", "display_receipt"})


def input_committed(emit, turn_id, text, metadata):
    """每个发言编号交付一次，已就绪的精修和说话人参考随终稿交付。"""
    updates = []
    for item in metadata.get("transcript_updates", []):
        if not isinstance(item, dict) or item.get("kind") not in {"asr_final", "refinement"}:
            continue
        if metadata.get("refinement_complete"):
            # 完整正文已选定，独立声学附注继续保留。
            facts = {k: deepcopy(v) for k, v in item.items()
                     if k not in {"kind", "source", "text", "raw_text", "revision", "complete"}}
            if facts:
                updates.append(facts)
            continue
        update = deepcopy(item)
        value = str(update.get("text") or "").strip()
        if not value or value == text:
            update.pop("text", None)
        if str(update.get("raw_text") or "").strip() in {"", text, value}:
            update.pop("raw_text", None)
        if "text" in update or "raw_text" in update:
            updates.append(update)
    emit("user", "user_input", {
        "turn_id": turn_id, "transcript": text, "input_stage": "final",
        "transcript_updates": updates,
        "speaker_summary": deepcopy(metadata.get("speaker_summary") or {}),
    })


def refinement_committed(emit, turn_id, text, *, complete=False):
    """迟到精修引用原发言编号，不重发用户原文。"""
    emit("user", "asr_refinement", {"turn_id": turn_id, "refined_text": text,
                                    **({"refinement_complete": True} if complete else {})})


def playback(emit, speech_id, heard, delivery, *, root_cause=False):
    """按播报编号交付一个结算事实，未播原文留待主动查询。"""
    identity = {"speech_id": speech_id}
    if root_cause:
        identity["root_cause"] = True  # 根代理引起的播报不单独唤醒根。
    if (delivery.termination in {"interrupted", "replaced", "cancelled"}
            or delivery.termination != "completed" and (heard or delivery.status == "partial")):
        emit("main_agent", "delivery_interruption", {**identity, "heard": heard,
            "uncertain": delivery.uncertain_text, "termination": delivery.termination})
    elif heard:
        emit("main_agent", "delivered_speech", {**identity, "text": heard})
