import { record } from '../shared/json-record.js'
import { LeadingSignatureFilter } from '../shared/signature-filter.js'
import type { Context } from '../shared/services.js'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
/** Event component（事件组件）：观察已提交事件并投影根 Agent 的实时思考与工具动作。 */
import { randomUUID } from 'node:crypto'
import { digest, isDelivered, redactSensitive } from '../shared/protocol.js'
import type { Json } from '../shared/protocol.js'
import { MAX_OBSERVER_RECORDS } from '../shared/identity.js'
import { durableBindingCallback } from './callbacks.js'
import { clearActivationIfCurrent, createBridgeUserMessage, releaseEvaluationInputs } from './messages.js'
import { armRuntimeReminder, reassertContextAfterCompaction, stopRuntimeReminder } from './context.js'
import { observerData, readSessionTelemetry } from './observer.js'
import type { Binding, RuntimeActivity } from './contracts.js'
import { ActivityOutbox } from './activity-outbox.js'
import { executionId } from '../shared/execution-identity.js'
import { notifyPermissions } from './permissions.js'

const THINKING_FLUSH_MS = 60 // thinking flush interval（思考增量合并间隔）。
const THINKING_DELTA_LIMIT = 1800 // delta limit（单次增量上限）：低于服务端协议限制并保留编码余量。

function queueCallback(
  binding: Binding,
  path: string,
  payload: Record<string, Json>,
): Promise<void> {
  if (binding.state !== 'active' || binding.callbacks?.signal.aborted) return Promise.resolve()
  if (!binding.activityOutbox || binding.activityOutbox.stopped) binding.activityOutbox = new ActivityOutbox(binding)
  binding.activityOutbox.enqueue(path, payload)
  return Promise.resolve()
}

export function queueActivityCallback(binding: Binding, activationId: string, payload: Record<string, Json>): Promise<void> {
  const actionSeq = ++binding.actionSeq
  return queueCallback(binding, '/api/internal/dsh-bridge/shadow.activity', {
    request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
    dsh_session_id: binding.dshSessionId, epoch: binding.epoch,
    context_revision: binding.revision, activation_id: activationId,
    action_seq: actionSeq, ...(binding.activationOrigin === 'schedule' ? { run_origin: 'schedule' } : {}), ...payload,
  })
}


export function sendRuntimeActivity(binding: Binding, activationId: string, activity: RuntimeActivity): void {
  if (binding.checklists && activity.stream === 'tool' && activity.tool_name === 'task_status') return
  if (binding.state !== 'active' || !activationId
    || (binding.activationId !== activationId && binding.terminalActivationId !== activationId)) return
  void queueActivityCallback(binding, activationId, { activity }).catch(() => undefined)
}

function flushThinking(binding: Binding): void {
  if (binding.thinkingTimer) clearTimeout(binding.thinkingTimer)
  binding.thinkingTimer = undefined
  const delta = binding.pendingThinkingDelta
  binding.pendingThinkingDelta = ''
  if (!delta || !binding.currentThinkingItemId || !binding.currentThinkingActivationId) return
  binding.currentThinkingVisible = true
  const characters = Array.from(delta)
  for (let offset = 0; offset < characters.length; offset += THINKING_DELTA_LIMIT) {
    sendRuntimeActivity(binding, binding.currentThinkingActivationId, {
      stream: 'thinking', phase: 'delta', item_id: binding.currentThinkingItemId,
      delta: characters.slice(offset, offset + THINKING_DELTA_LIMIT).join(''),
    })
  }
}

function clearCurrentThinking(binding: Binding): void {
  if (binding.currentThinkingAttemptId) finishThinking(binding, binding.currentThinkingAttemptId)
  else flushThinking(binding)
  binding.currentThinkingItemId = undefined
  binding.currentThinkingFilter = undefined
  binding.currentThinkingVisible = undefined
  binding.currentThinkingAttemptId = undefined
  binding.currentThinkingActivationId = undefined
}

function finishThinking(binding: Binding, attemptId: string): void {
  if (binding.currentThinkingAttemptId === attemptId) {
    const trailing = binding.currentThinkingFilter?.finish() ?? ''
    if (trailing) binding.pendingThinkingDelta += redactSensitive(trailing)
    flushThinking(binding)
    if (binding.currentThinkingItemId && binding.currentThinkingActivationId && binding.currentThinkingVisible) {
      sendRuntimeActivity(binding, binding.currentThinkingActivationId, {
        stream: 'thinking', phase: 'completed', item_id: binding.currentThinkingItemId,
      })
    }
    binding.currentThinkingItemId = undefined
    binding.currentThinkingFilter = undefined
    binding.currentThinkingVisible = undefined
    binding.currentThinkingAttemptId = undefined
    binding.currentThinkingActivationId = undefined
  }
}

/**
 * Stop buffered UI activity（停止缓冲界面活动），供激活替换、取消及组件卸载使用。
 * @param binding - Bound root Agent（已绑定根代理）。
 */
export function resetProgram(binding: Binding): void {
  const status = binding.programCleanup = { state: 'pending' } as NonNullable<Binding['programCleanup']>
  try {
    const cleanup = binding.resetComputerProgram?.()
    if (!cleanup) status.state = 'released'
    else void cleanup.then(() => { status.state = 'released' }, () => { status.state = 'unknown' })
  } catch {
    status.state = 'unknown'
  }
}

export function stopRuntimeActivity(binding: Binding): void {
  binding.closingEvaluation = binding.predecessor = undefined
  binding.waitingForTool = false
  resetProgram(binding)
  binding.pendingResults?.clear()
  binding.paused = false
  binding.toolJobs?.cancel()
  for (const cancel of binding.nativeJobs?.values() ?? []) cancel()
  binding.nativeJobs?.clear()
  binding.toolArguments?.clear()
  if (binding.thinkingTimer) clearTimeout(binding.thinkingTimer)
  binding.thinkingTimer = undefined
  binding.pendingThinkingDelta = ''
  binding.currentThinkingItemId = undefined
  binding.currentThinkingFilter = undefined
  binding.currentThinkingVisible = undefined
  binding.currentThinkingAttemptId = undefined
  binding.currentThinkingActivationId = undefined
  binding.activityOutbox?.stop()
  binding.activityOutbox = undefined
}

function onAssistantStream(binding: Binding, frame: AssistantStreamFrame): void {
  const activationId = binding.activationId
  if (binding.state !== 'active' || !activationId) return
  if (!Number.isSafeInteger(frame.revision) || frame.revision <= binding.assistantStreamRevision) return
  binding.assistantStreamRevision = frame.revision
  if (frame.type === 'start') {
    clearCurrentThinking(binding)
    binding.currentThinkingAttemptId = String(frame.attemptId)
    binding.currentThinkingActivationId = activationId
    return
  }
  if (binding.currentThinkingAttemptId !== String(frame.attemptId)
    || binding.currentThinkingActivationId !== activationId) return
  if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
    const rawText = typeof frame.chunk.text === 'string' ? frame.chunk.text : ''
    if (!rawText) return
    const attemptId = String(frame.attemptId)
    const itemId = `thinking-${attemptId}-${frame.chunk.index}`.slice(0, 160)
    if (binding.currentThinkingItemId !== itemId
      || binding.currentThinkingActivationId !== activationId) {
      clearCurrentThinking(binding)
      binding.currentThinkingItemId = itemId
      binding.currentThinkingAttemptId = attemptId
      binding.currentThinkingActivationId = activationId
      binding.currentThinkingFilter = new LeadingSignatureFilter()
      binding.currentThinkingVisible = false
    }
    const text = redactSensitive(binding.currentThinkingFilter?.push(rawText) ?? '')
    if (!text) return
    binding.pendingThinkingDelta += text
    if (binding.pendingThinkingDelta.length >= THINKING_DELTA_LIMIT) flushThinking(binding)
    else if (!binding.thinkingTimer) {
      binding.thinkingTimer = setTimeout(() => flushThinking(binding), THINKING_FLUSH_MS)
    }
    return
  }
  if (frame.type === 'end') finishThinking(binding, String(frame.attemptId))
}

export function registerSessionEvents(ctx: Context, bindings: Map<string, Binding>): void {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const binding = bindings.get(String(agent?.id ?? ''))
    if (!binding || binding.handle?.agent !== agent) return
    onAssistantStream(binding, frame)
  })

  ctx.on('session/event', (session, event) => {
    const binding = bindings.get(String(session.id))
    if (!binding || binding.state !== 'active' || binding.handle?.agent.session !== session) return
    const type = event.type
    if (['permission/preset', 'sandbox/mode', 'approval/policy'].includes(type)) notifyPermissions(ctx, binding)
    const data = record(event.data)
    const message = record(data.message)
    const first = record(Array.isArray(message.content) ? message.content[0] : undefined)
    if (type === 'step/start') {
      binding.waitingForTool = false
      // 只有宿主真正开始的步骤才记评估；定时、作业、普通消息共用一条路径。
      // executionId（执行作用域）独立于评估追踪号，不随唤醒改变。
      if (binding.executionId && (!binding.activationId || binding.closingEvaluation === binding.activationId)) {
        binding.predecessor = binding.activationId
        binding.closingEvaluation = undefined
        binding.activationOrigin = 'host'
        binding.activationId = randomUUID()
        binding.terminalActivationId = undefined
        binding.actionSeq = 0
        binding.continuous = true
        armRuntimeReminder(binding)
        void queueActivityCallback(binding, binding.activationId, { state: 'running' })
      }
      const execution = executionId(binding)
      binding.stepOwner = execution ? { execution, evaluation: binding.activationId, sequence: event.seq } : undefined
    }
    if (!['assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/start', 'turn/end', 'compaction/start', 'compaction/end'].includes(type)) return
    binding.traceRevision += 1
    binding.records.push({ trace_revision: binding.traceRevision, type, data: observerData(event, binding) })
    if (binding.records.length > MAX_OBSERVER_RECORDS) binding.records.splice(0, binding.records.length - MAX_OBSERVER_RECORDS)
    if (type === 'compaction/end' && !data.error) reassertContextAfterCompaction(binding)
    if (type === 'tool/call') {
      clearCurrentThinking(binding)
      const callId = String(data.callId ?? binding.traceRevision).slice(0, 120)
      const name = redactSensitive(String(data.name ?? '工具调用')).slice(0, 160)
      const activationId = binding.activationId
      const argumentsText = redactSensitive(JSON.stringify(data.arguments ?? {}, null, 2)).slice(0, 12000)
      binding.toolArguments ??= new Map()
      binding.toolArguments.set(callId, argumentsText)
      if (binding.toolArguments.size > 96) binding.toolArguments.delete(binding.toolArguments.keys().next().value!)
      binding.pendingTools.set(callId, name)
      if (activationId) {
        binding.pendingToolActivations.set(callId, activationId)
        sendRuntimeActivity(binding, activationId, {
          stream: 'tool', phase: 'started', item_id: `tool-${callId}`.slice(0, 160),
          tool_name: name, tool_status: 'running', text: argumentsText,
        })
      }
    }
    if (type === 'tool/result') {
      const callId = String(first.toolCallId ?? record(message.source).callId ?? '').slice(0, 120)
      if (binding.toolJobs?.published(binding.handle?.agent, callId)) return
      const name = binding.pendingTools.get(callId)
      const activationId = binding.pendingToolActivations.get(callId)
      const failed = Boolean(data.error) || message.isError === true || first.isError === true
      if (name && activationId) {
        const settlement = failed
          ? { phase: 'failed', tool_status: 'failed' } as const
          : { phase: 'completed', tool_status: 'completed' } as const
        sendRuntimeActivity(binding, activationId, {
          stream: 'tool', ...settlement, item_id: `tool-${callId}`.slice(0, 160),
          tool_name: name,
          text: redactSensitive(`参数：\n${binding.toolArguments?.get(callId) ?? ''}\n\n结果：\n${JSON.stringify(message.content ?? data, null, 2)}`).slice(-12000),
        })
      }
      binding.pendingTools.delete(callId)
      binding.pendingToolActivations.delete(callId)
      binding.toolArguments?.delete(callId)
    }
    if (type === 'step/end') {
      binding.committedSteps += 1
      void queueActivityCallback(binding, binding.activationId ?? binding.terminalActivationId ?? '', {
        trace_revision: binding.traceRevision, committed_steps: binding.committedSteps,
        telemetry: readSessionTelemetry(binding, ctx.get('sessionProjections')),
        state: binding.agentState,
      }).catch(() => undefined)
    }
    if (type === 'turn/end' && binding.activationId && (!binding.stepOwner || binding.stepOwner.evaluation === binding.activationId)) {
      if (binding.continuous && record(data.reason).kind === 'completed') {
        const activationId = binding.activationId
        binding.closingEvaluation = activationId
        // 工具等待只让模型休息，持续输入仍归原执行范围。真正完成、取消及重置沿用原清理。
        if (!binding.waitingForTool) releaseEvaluationInputs(binding)
        void durableBindingCallback.bind(null, ctx, binding)('/api/internal/dsh-bridge/shadow.event', {
          request_id: digest(['root-settled', binding.dshSessionId, activationId]),
          event_id: digest(['root-settled-event', binding.dshSessionId, activationId]),
          voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId, epoch: binding.epoch,
          context_revision: binding.revision, activation_id: activationId, event: { type: 'no_action' },
        }).then(response => {
          if (isDelivered(response) && clearActivationIfCurrent(binding, activationId, false)) stopRuntimeReminder(binding, true)
        }).catch(() => undefined)
        return
      }
      const reason = record(data.reason)
      const executionError = reason.kind !== 'completed' ? { ...record(reason.error),
        message: record(reason.error).message ?? `后台结束原因：${String(reason.kind ?? 'unknown')}（未正常完成）。` } : undefined
      if (executionError === undefined && !binding.protocolRecoveryAttempted) {
        binding.protocolRecoveryAttempted = true
        // turn/end is published while Session.append() still rejects reentrant
        // durable inbox writes.  Arm the recovery here, then enqueue it from the
        // following running→idle status edge (the public Agent safe boundary).
        binding.protocolRecoveryPending = true
      } else {
        const activationId = binding.activationId
        releaseEvaluationInputs(binding)
        void (async () => {
          const response = await durableBindingCallback.bind(null, ctx, binding)('/api/internal/dsh-bridge/shadow.event', {
            request_id: digest({ scope: 'protocol-recovery-request', dsh_session_id: binding.dshSessionId, activation_id: activationId }),
            event_id: digest({ scope: 'protocol-recovery-event', dsh_session_id: binding.dshSessionId, activation_id: activationId }),
            voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
            epoch: binding.epoch, context_revision: binding.revision,
            activation_id: activationId,
            event: {
              type: 'failed',
              message: executionError === undefined
                ? 'DSH 后台在一次协议恢复后仍未调用结束回合工具。'
                : redactSensitive(`DSH 后台执行失败：${String(executionError.message ?? '未知执行错误')}`).slice(0, 1200),
              code: executionError === undefined ? 'missing_terminal_tool' : reason.kind === 'aborted' ? 'agent_cancelled'
                : reason.kind === 'blocked' ? 'agent_blocked' : reason.kind === 'max-tokens' ? 'agent_output_limit' : 'agent_execution_error',
              infrastructure: true,
            },
          })
          if (isDelivered(response) && clearActivationIfCurrent(binding, activationId, false)) {
            stopRuntimeReminder(binding, true)
          }
        })().catch(() => undefined)
      }
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const binding = bindings.get(String(agent?.id ?? ''))
    if (!binding || binding.state !== 'active' || binding.handle?.agent !== agent) return
    binding.traceRevision += 1
    binding.agentState = String(status ?? '')
    binding.records.push({ trace_revision: binding.traceRevision, type: 'agent/status', data: { state: String(status ?? '') } })
    if (status === 'idle') {
      binding.stepOwner = undefined
      if (binding.currentThinkingAttemptId) finishThinking(binding, binding.currentThinkingAttemptId)
      else flushThinking(binding)
    }
    const protocolRecovery = status === 'idle' && binding.protocolRecoveryPending && Boolean(binding.activationId)
    if (protocolRecovery) {
      binding.protocolRecoveryPending = false
      binding.handle!.agent.followup(createBridgeUserMessage([
        { type: 'text', text: '协议恢复。本次评估缺少终态回执。核对最新权威上下文，调用 return_shadow_result（返回最终结果）或 finish_shadow_no_action（无动作结束）之一完成结算。已投递的问题无需重复询问。' },
      ]))
    }
    const callbackActivationId = binding.activationId ?? binding.terminalActivationId ?? ''
    void queueActivityCallback(binding, callbackActivationId, {
      trace_revision: binding.traceRevision,
      telemetry: readSessionTelemetry(binding, ctx.get('sessionProjections')),
      state: protocolRecovery ? 'running' : String(status ?? ''),
    }).catch(() => undefined)
    void queueCallback(binding, '/api/internal/dsh-bridge/mainline.activity', {
      dsh_session_id: binding.dshSessionId, epoch: binding.epoch,
      state: String(status ?? ''),
    }).catch(() => undefined)
  })
}
