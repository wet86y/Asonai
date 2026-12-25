"""主语音协议纠正：即时预算后只在下一有效心跳安排一次后处理。"""
from __future__ import annotations

import time

from .decision_schema import ACTION_SHAPE_GUIDANCE


class ProtocolRecoveryMixin:
    def _clear_heartbeat_recovery(self):
        pending = list(self.heartbeat_recovery_queue)
        self.heartbeat_recovery_queue.clear()
        active = (self.active_dispatch_context or {}).get("system_check_id")
        for signal in pending:
            self._recovery_attempts_by_turn.pop(signal.logical_request_id, None)
            if signal.system_check_id and signal.system_check_id != active and signal.system_check_id not in self._system_check_output_turn_ids:
                self._system_check_turn_ids.discard(signal.system_check_id)
                self._final_system_checks.pop(signal.system_check_id, None)

    def _protocol_input_owner(self, source_turn):
        # 逻辑请求的恢复权属于会话与监听范围，播放和实际动作另行复核。
        return (self.episode_id, self.listening.scope)

    def _protocol_recovery_owned(self, signal):
        if self.closed or self.input_scope_closed or not self.episode_id:
            return False
        if signal.input_owner is not None and signal.input_owner != self._protocol_input_owner(signal.source_turn_id):
            return False
        return not (signal.system_check_id and self._system_check_is_stale(signal.dispatch_context))

    def _protocol_recovery_waiting(self, system_check_id=None):
        return any(system_check_id is None or signal.system_check_id == system_check_id
                   for signal in (*self.recovery_queue, *self.heartbeat_recovery_queue))

    @staticmethod
    def _protocol_reason(signal):
        codes = {
            "LLM_EMPTY_OUTPUT": "模型返回空白，未形成完整决策。",
            "SPEAK_ENVELOPE_INVALID": "决策正文或语音字段未通过校验。",
            "TOOL_PROTOCOL_ERROR": "动作名称、结构或参数未通过校验。",
            "RESPONSES_INCOMPLETE": "模型输出达到长度上限，决策尾部未完成。",
            "RECOVERY_TRANSPORT_FAILED": "纠正请求发生传输故障，未取得完整结果。",
            "DECISION_EXECUTION_UNCONFIRMED": "执行结果尚未确认，需要依据原请求回执核实。",
            "DUPLICATE_FIELD": "同一决策字段重复出现，程序未接受歧义结果。",
            "INVALID_ACTION_SHAPE": ACTION_SHAPE_GUIDANCE,
            "SYSTEM_CHECK_ACTION_FORBIDDEN": "本次系统检查禁止提交动作。",
            "INVALID_WAKE_DECISION": "唤醒确认与当前语音队列状态不符。",
            "ACTION_UNAVAILABLE": "本次动作不在当前可用目录中。",
            "PROPOSAL_TARGET_MISSING": "本次请求没有可答复的原询问，答复字段须为空值。",
            "DECISION_PROCESSING_FAILED": "语音已受理，后续决策处理发生故障，尚未完成。",
        }
        contract = signal.contract_feedback or {}
        reason = codes.get(contract.get("code"), codes.get(signal.code, "决策未满足当前输出或执行约束。"))
        path = contract.get("path")
        if isinstance(path, str) and path != "$":
            reason += "字段位置：" + path[:160] + "。"
        return reason

    @staticmethod
    def _protocol_recovery_feedback(signal):
        return {"error_id": signal.error_id, "code": signal.code, "reason": ProtocolRecoveryMixin._protocol_reason(signal),
                "source_request_id": signal.source_request_id,
                "contract_error": signal.contract_feedback,
                "delivery_feedback": signal.delivery_feedback,
                "retained_speech": bool(signal.retained_speech_id),
                "actions_status": "result_unknown" if signal.actions_locked else "not_applied"}

    async def _protocol_recovery_exhausted(self, signal, prior, *, identity, attempts, limit):
        deferred = bool(signal.retained_speech_id and not (prior and prior.heartbeat_deferred))
        if deferred:
            signal.heartbeat_deferred = True
            signal.heartbeat_after = time.monotonic()
            self.heartbeat_recovery_queue.append(signal)
        else:
            self.deferred_recovery_feedback.append(signal)
        await self.log("LLM_RECOVERY_DEFERRED" if deferred else "LLM_RECOVERY_EXHAUSTED",
                       identity=identity, turn_id=signal.source_turn_id, code=signal.code,
                       attempts=attempts, limit=limit, reason=signal.message,
                       logical_request_id=signal.logical_request_id)
        message = ("语音已保留，本次决策尚未完成，将在下个有效心跳继续处理。" if deferred else
                   "语音已保留，心跳后处理仍未完成；原因已保留供后续评估。" if signal.retained_speech_id else
                   "模型连续返回无效格式，本轮未能生成回复；你可以继续说话。")
        reason = self._protocol_reason(signal)
        initial = (signal.delivery_feedback or {}).get("initial_error", {}).get("reason")
        if initial and initial != reason:
            reason = "原问题：" + initial + "本次纠正：" + reason
        if signal.actions_locked:
            message += "动作可能已提交，停止自动重交。"
        message += "原因：" + reason
        await self.emit("error", {
            "conversation_id": identity[0] if identity else self.episode_id,
            "request_id": identity[1] if identity else self.agent_step_id,
            "turn_id": signal.source_turn_id, "input_id": signal.source_turn_id,
            "code": "LLM_PROTOCOL_RECOVERY_DEFERRED" if deferred else "LLM_PROTOCOL_RECOVERY_EXHAUSTED",
            "message": message, "reason": reason, "problem_code": signal.code,
            "recoverable": True, "retry_after_event": not deferred, "retry_at_heartbeat": deferred,
        })
        latest = self.inputs.get(signal.source_turn_id or "", {})
        if not deferred and latest.get("final") and not self.output.active:
            await self._emit_turn_settled(identity or self.identity(), signal.source_turn_id,
                                          "protocol_recovery_exhausted")

    async def _retire_heartbeat_recovery(self, signal, reason):
        self.deferred_recovery_feedback.append(signal)
        self._recovery_attempts_by_turn.pop(signal.logical_request_id, None)
        await self.log("LLM_RECOVERY_SUPERSEDED", error_id=signal.error_id,
                       turn_id=signal.source_turn_id, reason=reason, cancelled_request=False)
        if signal.system_check_id and signal.system_check_id not in self._system_check_output_turn_ids:
            self._system_check_turn_ids.discard(signal.system_check_id)
            await self._settle_final_system_check(signal.system_check_id)

    async def _start_heartbeat_recovery(self, scheduled_at):
        while self.heartbeat_recovery_queue:
            signal = self.heartbeat_recovery_queue[0]
            if not self._protocol_recovery_owned(signal):
                self.heartbeat_recovery_queue.popleft()
                await self._retire_heartbeat_recovery(signal, "new_input_or_pending_event")
                continue
            if scheduled_at <= signal.heartbeat_after or not self._dispatch_allowed(respect_backoff=False):
                return False
            started = await self._start_dispatch({"EXCEPTION_RECOVERY", signal.code}, recovery_signal=signal)
            if started:
                if self.heartbeat_recovery_queue and self.heartbeat_recovery_queue[0] is signal:
                    self.heartbeat_recovery_queue.popleft()
                signal.consumed = True
            return started
        return False
