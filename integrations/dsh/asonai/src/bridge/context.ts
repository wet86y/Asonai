import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { confirmStep, offerClarification, offerPreview } from '../context-reuse/managed.js'
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:asonai/preview-delivery': {epoch:number; voice:string; through:number; receipts:number[]}
  }
}
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-time-context'
import { record } from '../shared/json-record.js'
/** Context component（上下文组件）：安全点合并、压缩恢复与运行提醒。 */
import { randomUUID } from 'node:crypto'
import { BRIDGE_PROTOCOL_VERSION } from '../shared/protocol.js'
import type { Json, Envelope } from '../shared/protocol.js'
import { BRIDGE_NAME as name, MAX_OBSERVER_RECORDS } from '../shared/identity.js'
import { bindingCallback } from './callbacks.js'
import { budgetSource, createBridgeUserMessage } from './messages.js'
import type { Binding, PendingContext } from './contracts.js'
import { exchangeKinds, frameKey, freshFrames, imageContent, knownUserFrames, rememberUserFrames, prepareContextImages } from './images.js'
import { contextHeading, internalObservationFrame } from '../shared/voice-context-rendering.js'
import { contextFrameHashes } from '../shared/voice-context-frames.js'
import { executionId } from '../shared/execution-identity.js'
import { toolResultWakeEnabled } from '../shared/voice-scope.js'
import { environmentGroups, EnvironmentProjection, type EnvironmentGroup } from '../context-reuse/environment.js'

/** 仅替换语音根代理本步新生成的时钟说明，沿用官方注入节奏和持久来源，不改写历史。 */
export function installVoiceTimeContext(agent: Agent): void {
  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  agent.ctx.on('agent/pre-step', async (payload, next) => {
    if (payload.agent !== agent) return next()
    const decision = await next()
    if (decision.kind === 'reject') return decision
    let changed = false
    const messages = decision.messages.map(message => {
      if (message.source.kind !== 'time-context') return message
      changed = true
      const text = `当前时刻（UTC）：${new Date().toISOString()}\n`
        + `未指定时区的日期时间使用最新权威语音会话中的时区；未提供时使用系统时区 ${systemTimeZone}。`
        + '用户明确指定的时区优先，不因浏览器时区缺失而重复询问。'
      return { ...message, content: [{ type: 'text' as const, text }],
        source: { ...message.source, sections: [{ name: 'time-context', text }] } }
    })
    return changed ? { ...decision, messages } : decision
  }, { prepend: true })
}

function currentEnvironment(binding: Binding): Map<string, EnvironmentGroup> | undefined {
  const execution = executionId(binding)
  if (binding.handle && execution && binding.execution) {
    return environmentGroups(binding.execution.view(binding.handle.agent, execution))
  }
}

const toolContinuation = new WeakMap<Binding, boolean>()

/** 空收件检查可能只是结束探测。只有真实工具续步可在没有输入时添加材料。 */
export function canContinueWithoutInput(binding: Binding): boolean {
  return toolContinuation.get(binding) === true
}

/** DSH 工具批次的真实结束决定，用于区分空步骤收尾检查和正常工具续步。 */
export function recordRootToolConclusion(binding: Binding, concluded: boolean): void {
  toolContinuation.set(binding, !concluded)
}

function contextMessage(binding: Binding, pending: PendingContext): UserMessage {
  const declarations: Record<string, import('../context-reuse/types.js').BlockSource> = {}
  const transcripts: Json[] = [] // transcripts（本批发言正文块与完整更正索引）
  const material = imageContent(binding, pending.frames, declarations, transcripts)
  const message = createBridgeUserMessage([{
    type: 'text',
    text: contextHeading(pending.revision, pending.update),
  }, ...material], pending.messageId)
  const keys = contextFrameHashes(binding.epoch, pending.frames) // 仅本批身份；持久投影负责恢复。
  const fresh = freshFrames(binding, pending.frames, true).map(record)
    .filter(frame => Number(frame.revision) > 0 && Number(frame.revision) <= (pending.admittedThrough ?? 0))
  const steer = Boolean(binding.activationId && material.length) && fresh.some(frame => frame.origin === 'user'
    && ['user_selection', 'user_text', 'user_input', 'asr_refinement'].includes(String(frame.kind)))
  const resume = steer || Boolean(binding.activationId && material.length && fresh.length)
  return { ...message, source: { kind: 'plugin:asonai-shadow-bridge', voice_reuse: Object.fromEntries(Object.entries(declarations).map(([index, source]) => [String(Number(index) + 1), source])), ...budgetSource(binding), voice_context: { ...(steer ? { steer } : {}), ...(resume ? { resume } : {}), epoch: binding.epoch, voice_session_id: binding.voiceSessionId, frames: keys, ...(transcripts.length ? { transcripts } : {}) } } }
}

function exchangeRevisions(frames: Json[]): number[] {
  return [...new Set(frames.map(record).filter(frame => exchangeKinds.has(String(frame.kind)))
    .map(frame => Number(frame.revision)).filter(revision => Number.isSafeInteger(revision) && revision > 0))]
}

function confirmExchange(binding: Binding, frames: Json[], diaryThrough?: number): void {
  const written = exchangeRevisions(frames)
  const { epoch, voiceSessionId, controlGeneration, revision, dshSessionId } = binding
  const execution = executionId(binding)
  const settlements = frames.map(record).filter(f=>f.kind==='observation_settlement').map(f=>String(record(f.content).settlement_id))
  if (!execution || (!written.length && !diaryThrough && !settlements.length)) return
  const send = () => {
    if (binding.state !== 'active' || executionId(binding) !== execution || binding.epoch !== epoch
        || binding.voiceSessionId !== voiceSessionId || binding.controlGeneration !== controlGeneration) return
    void bindingCallback(binding, '/api/internal/dsh-bridge/shadow.exchange', {
      voice_session_id: voiceSessionId, dsh_session_id: dshSessionId, epoch, activation_id: execution,
      context_revision: revision, request_id: randomUUID(),
      ...(written.length ? { written_revisions: written } : {}),
      ...(settlements.length ? { diary_settlement_ids: settlements } : {}),
      ...(diaryThrough ? { diary_through: diaryThrough } : {}),
    }, AbortSignal.timeout(1500)).catch(() => undefined)
  }
  // 只有正式会话记录落盘才确认，失败由后续步骤按持久身份补确认。
  const agent = binding.handle?.agent
  if (agent?.ctx.sessions?.flush) void agent.ctx.sessions.flush(agent.session).then(ok => { if (ok) send() }).catch(() => undefined)
  else send()
}

function discardContext(binding: Binding, batch: PendingContext): void {
  const frames = freshFrames(binding, batch.frames, true)
  if (frames.length) (binding.discardedContexts ??= new Map()).set(batch.messageId, { ...batch, frames })
}

function settleQueueOverlap(binding: Binding, frames: Json[]): void {
  const keys = new Set(frames.map(frame => frameKey(binding, frame)))
  for (const [id, batch] of binding.discardedContexts ?? []) {
    const remaining = batch.frames.filter(frame => !keys.has(frameKey(binding, frame)))
    if (!remaining.length) binding.discardedContexts?.delete(id)
    else if (remaining.length < batch.frames.length) binding.discardedContexts?.set(id, { ...batch, frames: remaining })
  }
  const queued = binding.pendingContext
  if (!queued || !binding.handle) return
  const remaining = queued.frames.filter(frame => !keys.has(frameKey(binding, frame)))
  if (remaining.length === queued.frames.length) return
  const inbox = binding.handle.agent.inbox, id = MessageId(queued.messageId)
  if (!remaining.length && inbox.remove(id)) {
    binding.queuedMessages?.delete(queued.messageId)
    delete binding.pendingContext
  } else if (remaining.length) {
    const updated = { ...queued, frames: remaining }
    if (inbox.replace(id, contextMessage(binding, updated))) binding.pendingContext = updated
  }
}

function formalInput({ source }: UserMessage): boolean {
  return source.kind === 'user' || source.kind === 'schedule'
    || source.kind === 'plugin:asonai-shadow-bridge' && source.voice_context?.resume === true
}

// 宿主最后查箱后到空闲之间到达的正式输入已入箱，但当时的唤醒不会启动下一轮。
// 只在此边界复用原消息和编号。作业与委派由各自的交付入口恢复。
function resumeWaitingInput(agent: Agent, binding: Binding): void {
  if (!binding.waitingForTool || binding.handle?.agent !== agent || binding.state !== 'active'
      || binding.assistantPaused || agent.status !== 'idle' || !toolResultWakeEnabled(agent)) return
  const step = agent.inbox.nextStep.findLast(formalInput)
  const message = step ?? agent.inbox.nextTurn.findLast(formalInput)
  if (!message) return
  const pending = binding.pendingContext
  if (!agent.inbox.remove(message.id)) return
  // 移出原队列会触发撤回通知，重新投递时仍沿用原批次的正式确认。
  if (pending?.messageId === String(message.id)) {
    binding.discardedContexts?.delete(pending.messageId)
    binding.pendingContext = pending
    binding.queuedMessages?.set(pending.messageId, pending.revision)
  }
  agent.send(message, step ? 'next-step' : 'next-turn', true)
}

/** 根的自然推理步骤旁读交流。不入宿主队列，不产生新的运行或打断等待。 */
export function installStepExchange(agent: Agent, binding: Binding): void {
  const path = '/api/internal/dsh-bridge/shadow.exchange'
  const environmentProjection = new EnvironmentProjection()
  let environmentStep: {
    turn: number; step: number; owner: { voice_session_id: string; epoch: number }
    recordStart: number; groups: Map<string, EnvironmentGroup>; attempts: number
    proposed: Set<string>; current: () => boolean
  } | undefined
  // 宿主的重试会重新装配历史。只有压缩移除原件时才补同一步冻结的分组。
  agent.ctx.on('agent/request', async (request, next) => {
    const config = await next()
    const frozen = environmentStep
    if (request.agent !== agent || request.signal.aborted || !frozen?.current()
        || request.turn !== frozen.turn || request.step !== frozen.step) return config
    const recovery = environmentProjection.project(agent, frozen.owner, frozen.recordStart, frozen.groups,
      frozen.attempts++ === 0 ? frozen.proposed : undefined)
    if (recovery) agent.session.append('user/message', recovery, { surfaceOp: 'append' })
    return config
  })
  let prepared: { id: string; commit: () => void } | undefined
  agent.ctx.on('agent/status', ({ agent: owner, status }) => {
    if (owner === agent && status === 'idle' && binding.waitingForTool)
      queueMicrotask(() => resumeWaitingInput(agent, binding))
  })
  agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message }) => {
    if (owner !== agent || binding.handle?.agent !== agent) return
    const pending = binding.pendingContext
    if (pending?.messageId !== String(message.id)) return
    ;(binding.claimedContexts ??= new Map()).set(pending.messageId, pending)
    binding.queuedMessages?.delete(pending.messageId)
    delete binding.pendingContext
  })
  agent.ctx.on('agent/inbox/discarded', ({ agent: owner, message }) => {
    if (owner !== agent || binding.handle?.agent !== agent) return
    const pending = binding.pendingContext
    if (pending?.messageId !== String(message.id)) return
    discardContext(binding, pending)
    binding.queuedMessages?.delete(pending.messageId)
    delete binding.pendingContext
  })
  agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session || binding.handle?.agent !== agent) return
    if (event.type === 'turn/start') {
      toolContinuation.set(binding, false)
    } else if (event.type === 'assistant/message') {
      if (!event.data.interrupted) confirmStep(agent)
      const content = event.data.message.content
      toolContinuation.set(binding, content.some(block => block.type === 'tool-call'))
    } else if (event.type === 'turn/end') {
      toolContinuation.set(binding, false)
      prepared = undefined
      for (const batch of binding.claimedContexts?.values() ?? []) discardContext(binding, batch)
      binding.claimedContexts?.clear()
    } else if (event.type === 'user/message') {
      const id = String(event.data.id)
      const formal = binding.claimedContexts?.get(id)
      if (formal) {
        binding.claimedContexts?.delete(id)
        rememberUserFrames(binding, formal.frames)
        binding.claimedRevision = Math.max(binding.claimedRevision ?? 0, formal.revision)
        settleQueueOverlap(binding, formal.frames)
        confirmExchange(binding, formal.frames)
      }
      if (prepared?.id === id) {
        const batch = prepared
        prepared = undefined
        batch.commit()
      }
    }
  })
  agent.ctx.on('agent/turn-stopping', ({ agent: owner }) => {
    if (owner === agent && binding.handle?.agent === agent) toolContinuation.set(binding, false)
  })
  agent.ctx.on('agent/pre-step', async (step, next) => {
    let decision = await next()
    if (step.agent !== agent || decision.kind === 'reject') return decision
    prepared = undefined
    environmentStep = undefined
    // 领取与准入之间宿主会异步组装提示。使用最新准入水位，尚未提升的被动材料随下一真实输入补交。
    if (binding.waitingForTool && step.messages.length && binding.claimedContexts?.size) {
      const claimed = binding.claimedContexts
      const passive = step.messages.every(message => {
        const context = message.source.kind === 'plugin:asonai-shadow-bridge' && message.source.voice_context
        return context && !context.resume && !context.steer && claimed.has(String(message.id))
      })
      if (passive) {
        const messages = decision.messages.map(message => {
          const batch = claimed.get(String(message.id))
          return batch?.admittedThrough ? contextMessage(binding, batch) : message
        })
        if (!messages.some(message => formalInput(message) || message.source.kind === 'plugin:voice-agent-delivery'
            || message.source.kind === 'plugin:asonai-shadow-bridge' && message.source.voice_job)) {
          for (const message of step.messages) {
            const id = String(message.id)
            discardContext(binding, claimed.get(id)!)
            claimed.delete(id)
          }
          return { ...decision, messages: [] }
        }
        decision = { ...decision, messages }
      }
    }
    // 无输入的首步或已被移除的唤醒不能复活。工具续步可没有新消息。
    if (!decision.messages.length && (step.step === 1 || step.messages.length || toolContinuation.get(binding) === false)) return decision
    // 作业原件可直接启动宿主，不经过服务端显式唤醒。补回收尾时尚未写入的快照，随本步一同确认。
    if (binding.waitingForTool && binding.discardedContexts?.size && decision.messages.length) {
      const restored: UserMessage[] = []
      for (const [id, batch] of binding.discardedContexts) {
        const frames = freshFrames(binding, batch.frames)
        if (!frames.length) continue
        const pending = { ...batch, frames }
        ;(binding.claimedContexts ??= new Map()).set(id, pending)
        restored.push(contextMessage(binding, pending))
      }
      binding.discardedContexts.clear()
      decision = { ...decision, messages: [...restored, ...decision.messages] }
    }
    const { epoch, voiceSessionId, controlGeneration } = binding
    const execution = executionId(binding)
    const current = () => binding.state === 'active' && binding.handle?.agent === agent
      && binding.epoch === epoch && binding.voiceSessionId === voiceSessionId
      && executionId(binding) === execution && binding.controlGeneration === controlGeneration
    if (!execution || !current() || step.signal.aborted) return decision
    const withEnvironment = (messages = decision.messages) => {
      const result = { ...decision, messages }
      if (!current() || step.signal.aborted) return result
      const groups = currentEnvironment(binding)
      if (!groups) return result
      const owner = { voice_session_id: voiceSessionId, epoch }
      const recordStart = binding.archiveStart ?? 0
      const message = environmentProjection.project(agent, owner, recordStart, groups)
      const proposed = new Set(message?.source.kind === 'plugin:voice-execution-environment' ? message.source.groups : [])
      environmentStep = { turn: step.turn, step: step.step, owner, recordStart, groups, attempts: 0, proposed, current }
      return message ? { ...result, messages: [...messages, message] } : result
    }
    const envelope = { voice_session_id: voiceSessionId, dsh_session_id: binding.dshSessionId,
      epoch, activation_id: execution, context_revision: binding.revision }
    const value = await bindingCallback(binding, path, { ...envelope, request_id: randomUUID() },
      AbortSignal.any([step.signal, AbortSignal.timeout(1500)])).catch(() => undefined)
    if (!current() || step.signal.aborted || value?.result !== 'accepted') return withEnvironment()
    offerClarification(agent, value.clarification)
    if (typeof value.audio_available === 'boolean') binding.audioAvailable = value.audio_available
    const exchange = Array.isArray(value.frames) ? value.frames : []
    const revision = Number(value.revision ?? binding.revision)
    if (!Number.isSafeInteger(revision) || revision < 0 || (exchange.length && !revision)) return withEnvironment()
    // 只排除当前正式消息实际包含的重叠帧。其他未确认交流仍随本步交付。
    const queuedKeys = new Set([...(binding.pendingContext?.frames ?? []),
      ...[...(binding.claimedContexts?.values() ?? [])].flatMap(batch => batch.frames)].map(frame => frameKey(binding, frame)))
    const persisted = knownUserFrames(binding)
    const eligible = exchange.filter(frame => !queuedKeys.has(frameKey(binding, frame)) || persisted.has(frameKey(binding, frame)))
    const offered = eligible.filter(frame => !internalObservationFrame(frame))
    const diaryThrough = Number(value.diary_through)
    const freshDiary = Array.isArray(value.diary) && value.diary.length && Number.isSafeInteger(diaryThrough)
      && diaryThrough > 0 && record(value.diary.at(-1)).event_seq === diaryThrough
    const preview = Array.isArray(value.diary_preview) ? value.diary_preview : undefined
    if (Array.isArray(value.diary_settlements)) for (const item of value.diary_settlements) {
      const d = record(item)
      if (d.status === 'completed' && typeof d.settlement_id === 'string' && d.settlement_id && typeof d.text === 'string') {
        offered.push({kind:'observation_settlement',origin:'runtime',revision:Number(d.event_seq),content:item})
      }
    }
    // 业务通知随正式交流确认。预览只在成功响应后推进日记水位。
    const delivered = [...offered, ...[...(binding.claimedContexts?.values() ?? [])].flatMap(batch => batch.frames)]
      .filter(frame => ['observation_notice', 'observation_settlement'].includes(String(record(frame).kind)))
      .map(frame => record(frame).content as Json)
    if (preview || freshDiary) {
      const through = freshDiary ? diaryThrough : 0
      offerPreview(agent, preview ?? (Array.isArray(value.diary) ? value.diary : []), () => {
        if (!current() || !through) return
        try {
          appendPluginRecord(agent.session, 'plugin:asonai/preview-delivery',
            {epoch,voice:voiceSessionId,through,receipts:[]})
          confirmExchange(binding, [], through)
        } catch { /* 未持久保存则保留未确认水位，下次真实步骤重领。 */ }
      }, delivered)
    }
    if (!offered.length) return withEnvironment()
    if (offered.some(frame => record(frame).kind === 'user_selection')) {
      await prepareContextImages(binding, offered)
      if (!current() || step.signal.aborted) return withEnvironment()
    }
    const frames = freshFrames(binding, offered, true)
    const confirm = () => confirmExchange(binding, offered)
    if (!frames.length) { confirm(); return withEnvironment() }
    const message = contextMessage(binding, {
      messageId: randomUUID(), update: 'delta', fromRevision: binding.revision, revision, frames,
    })
    prepared = { id: message.id, commit: () => {
      if (binding.handle?.agent !== agent || binding.epoch !== epoch || binding.voiceSessionId !== voiceSessionId) return
      rememberUserFrames(binding, frames)
      settleQueueOverlap(binding, frames)
      if (current()) confirm()
    } }
    return withEnvironment([...decision.messages, message])
  }, { prepend: true })
}

export function enqueueAuthoritativeContext(
  binding: Binding,
  body: Envelope,
  update: 'snapshot' | 'delta',
): 'inserted' | 'replaced' | 'already_claimed' {
  const revision = Number(body.context_revision)
  const fromRevision = update === 'snapshot' ? 0 : Number(body.from_revision)
  const rawFrames = (Array.isArray(body.frames) ? body.frames : []) as Json[]
  const prior = binding.pendingContext
  const recovering = [...(binding.discardedContexts?.values() ?? [])].flatMap(batch => batch.frames)
  // 兼容旧快照。程序回执只保留在原始档案。
  const source = (update === 'snapshot' ? rawFrames : [...recovering, ...rawFrames]).filter(frame => !internalObservationFrame(frame))
  if (update === 'delta' && rawFrames.length && !source.length
      && !(binding.activationId && body.resume_activation_id === binding.activationId)) return 'already_claimed'
  const claimedKeys = new Set([...(binding.claimedContexts?.values() ?? [])].flatMap(batch => batch.frames.map(frame => frameKey(binding, frame))))
  const frames = freshFrames(binding, source, true).filter(frame => !claimedKeys.has(frameKey(binding, frame)))
  const admittedThrough = binding.activationId && body.resume_activation_id === binding.activationId
    ? revision : binding.activationId && body.resume_activation_id === undefined && frames.some(frame => record(frame).origin === 'user')
      ? revision : prior?.admittedThrough ?? 0
  // 正式提升和全量重同步都可能只命中刚刚领取的帧，此时去重后没有新正文入箱。
  if (binding.waitingForTool && binding.activationId && body.resume_activation_id === binding.activationId)
    for (const batch of binding.claimedContexts?.values() ?? []) batch.admittedThrough = Math.min(batch.revision, revision)
  if (prior) {
    const merged: PendingContext = update === 'snapshot'
      ? { messageId: prior.messageId, update, fromRevision: 0, revision, frames }
      : {
          messageId: prior.messageId,
          update: prior.update,
          fromRevision: prior.fromRevision,
          revision,
          frames: [...new Map([...prior.frames, ...frames].map(frame => [frameKey(binding, frame), frame])).values()]
            .sort((left, right) => Number(record(left).revision) - Number(record(right).revision)),
        }
    merged.admittedThrough = admittedThrough
    if (binding.handle!.agent.inbox.replace(MessageId(prior.messageId), contextMessage(binding, merged))) {
      binding.pendingContext = merged
      binding.queuedMessages?.set(merged.messageId, revision)
      binding.discardedContexts?.clear()
      if (binding.waitingForTool && admittedThrough === revision) resumeWaitingInput(binding.handle!.agent, binding)
      console.info('[voice-shadow-bridge] context merge', {
        action: 'replaced', from_revision: merged.fromRevision,
        context_revision: revision, frame_count: merged.frames.length,
        target: 'next_step',
        message_id: merged.messageId,
      })
      return 'replaced'
    }
  }
  // 领取事件已移动在途消息；旧宿主测试或事件竞态也不得把仍在途的旧材料视为已写入。
  if (prior) {
    ;(binding.claimedContexts ??= new Map()).set(prior.messageId, prior)
    delete binding.pendingContext
  }
  const remaining = [...new Map(freshFrames(binding, source).map(frame => [frameKey(binding, frame), frame])).values()]
    .sort((left, right) => Number(record(left).revision) - Number(record(right).revision))
  if (!remaining.length) {
    binding.discardedContexts?.clear()
    return 'already_claimed'
  }
  const pending: PendingContext = {
    messageId: randomUUID(), update, fromRevision, revision, frames: remaining, admittedThrough,
  }
  binding.pendingContext = pending
  binding.queuedMessages?.set(pending.messageId, revision)
  const agent = binding.handle!.agent
  const message = contextMessage(binding, pending)
  if (!binding.assistantPaused && agent.status === 'idle' && binding.activationId && admittedThrough === revision) agent.steer(message)
  else agent.inject(message)
  binding.discardedContexts?.clear()
  const action = prior ? 'already_claimed' : 'inserted'
  console.info('[voice-shadow-bridge] context merge', {
    action, from_revision: fromRevision, context_revision: revision,
    frame_count: frames.length, target: 'next_step', message_id: pending.messageId,
  })
  return action
}

/** 正式提升只变更当前待交付材料的准入水位，通常无需再次传输全文。 */
export function promoteAuthoritativeContext(binding: Binding, body: Envelope): void {
  if (!binding.activationId || body.resume_activation_id !== binding.activationId) return
  const prior = binding.pendingContext
  const discarded = [...(binding.discardedContexts?.values() ?? [])].flatMap(batch => batch.frames)
  if (!prior && !discarded.length && !(binding.waitingForTool && binding.claimedContexts?.size)) return
  enqueueAuthoritativeContext(binding, { ...body, from_revision: binding.revision, frames: discarded }, 'delta')
}

export function restoreUnwrittenContext(binding: Binding, body: Envelope): void {
  if (!binding.discardedContexts?.size) return
  enqueueAuthoritativeContext(binding, { ...body, from_revision: binding.revision,
    resume_activation_id: null, frames: [] }, 'delta')
}

/** 取消或步骤拒绝仅撤销本次队列领取，后续正式唤醒可重新交付。 */
export function preserveUnwrittenContext(binding: Binding): void {
  if (binding.pendingContext) discardContext(binding, binding.pendingContext)
  for (const batch of binding.claimedContexts?.values() ?? []) discardContext(binding, batch)
  binding.claimedContexts?.clear()
  binding.queuedMessages?.clear()
  delete binding.pendingContext
}

function runtimeReminderMessage(binding: Binding, messageId: string, elapsedMs: number): UserMessage {
  return createBridgeUserMessage([{
    type: 'text',
    text: [
      'VOICE SHADOW RUNTIME ADVISORY',
      `Activation: ${binding.activationId ?? ''}`,
      `Elapsed: ${(elapsedMs / 1000).toFixed(1)} seconds`,
      '',
      '【运行时限提醒】本次 Shadow activation 已运行较长时间。请立即收敛已有信息，停止低收益思考、重复搜索和非必要工具调用，并尽快输出可用结果。',
    ].join('\n'),
  }], messageId)
}

export function deliverRuntimeReminder(
  binding: Binding,
  nowMs = Date.now(),
): false | 'inserted' | 'replaced' | 'already_claimed' {
  // Runtime reminder interval（运行提醒间隔）: 0 or less = disabled (no periodic advisory; the managed
  // one-time system prompt carries the only time-budget guidance), > 0 = advisory every N ms.
  // Guarding here also protects the crossedIntervals division from a zero interval.
  if (!(binding.reminderIntervalMs > 0)) return false
  if (
    binding.state !== 'active' || !binding.activationId
    || binding.activationStartedAt === undefined
  ) return false
  const elapsedMs = Math.max(0, Math.round(nowMs - binding.activationStartedAt))
  if (elapsedMs < binding.nextReminderMs) return false
  const crossedIntervals = Math.max(1, Math.floor(elapsedMs / binding.reminderIntervalMs))
  binding.nextReminderMs = (crossedIntervals + 1) * binding.reminderIntervalMs
  const prior = binding.pendingReminder
  if (prior) {
    const replacement = runtimeReminderMessage(binding, prior.messageId, elapsedMs)
    if (binding.handle!.agent.inbox.replace(MessageId(prior.messageId), replacement)) {
      recordRuntimeReminder(binding, 'replaced', elapsedMs, crossedIntervals)
      return 'replaced'
    }
  }
  const pending = { messageId: randomUUID() }
  binding.handle!.agent.inject(runtimeReminderMessage(binding, pending.messageId, elapsedMs))
  binding.pendingReminder = pending
  const action = prior ? 'already_claimed' : 'inserted'
  recordRuntimeReminder(binding, action, elapsedMs, crossedIntervals)
  return action
}

function recordRuntimeReminder(
  binding: Binding,
  action: 'inserted' | 'replaced' | 'already_claimed',
  elapsedMs: number,
  crossedIntervals: number,
): void {
  binding.traceRevision += 1
  binding.records.push({
    trace_revision: binding.traceRevision,
    type: 'voice/runtime-reminder',
    data: { elapsed_ms: elapsedMs, crossed_intervals: crossedIntervals, action },
  })
  if (binding.records.length > MAX_OBSERVER_RECORDS) binding.records.splice(0, binding.records.length - MAX_OBSERVER_RECORDS)
  console.info('[voice-shadow-bridge] runtime reminder', {
    activation_id: binding.activationId, elapsed_ms: elapsedMs,
    crossed_intervals: crossedIntervals, action,
  })
}

export function stopRuntimeReminder(binding: Binding, discardPending = false): void {
  if (binding.reminderTimer !== undefined) clearTimeout(binding.reminderTimer)
  binding.reminderTimer = undefined
  binding.activationStartedAt = undefined
  binding.nextReminderMs = binding.reminderIntervalMs
  if (!discardPending || !binding.pendingReminder) return
  const messageId = binding.pendingReminder.messageId
  binding.pendingReminder = undefined
  queueMicrotask(() => {
    try { binding.handle?.agent?.inbox?.remove(MessageId(messageId)) } catch { /* session may be closing */ }
  })
}

function scheduleRuntimeReminder(binding: Binding, activationId: string): void {
  if (
    binding.state !== 'active' || binding.activationId !== activationId
    || binding.activationStartedAt === undefined
  ) return
  const dueAt = binding.activationStartedAt + binding.nextReminderMs
  const delayMs = Math.max(0, dueAt - Date.now())
  binding.reminderTimer = setTimeout(() => {
    binding.reminderTimer = undefined
    if (
      binding.state !== 'active' || binding.activationId !== activationId
    ) return
    deliverRuntimeReminder(binding)
    scheduleRuntimeReminder(binding, activationId)
  }, delayMs)
  ;(binding.reminderTimer as { unref?: () => void }).unref?.()
}

export function armRuntimeReminder(binding: Binding): void {
  stopRuntimeReminder(binding, true)
  // A disabled interval must never arm a timer: a 0 ms interval would reschedule itself on every tick.
  if (!(binding.reminderIntervalMs > 0)) return
  binding.activationStartedAt = Date.now()
  binding.nextReminderMs = binding.reminderIntervalMs
  scheduleRuntimeReminder(binding, String(binding.activationId ?? ''))
}

export function discardResumedAuthoritativeContext(binding: Binding): void {
  const pending = [...(binding.handle!.agent.inbox.nextStep ?? [])]
  let removed = 0
  for (const message of pending) {
    const source = message?.source
    const content = message?.content?.[0]
    if (
      source?.kind === `plugin:${name}`
      && content?.type === 'text'
      && content.text.startsWith('VOICE AUTHORITATIVE CONTEXT')
      && binding.handle!.agent.inbox.remove(message.id)
    ) removed += 1
  }
  if (removed) console.info('[voice-shadow-bridge] context merge', { action: 'resume_discarded', count: removed })
}

export function reassertContextAfterCompaction(binding: Binding): void {
  const since = binding.claimedRevision ?? 0
  // Persisted frame identity survives surface replacement. Queued deltas already have a producer.
  if (since >= binding.revision || binding.pendingContext) return
  const epoch = binding.epoch, voiceId = binding.voiceSessionId, through = binding.revision
  const current = () => binding.state === 'active' && !binding.callbacks?.signal.aborted
    && binding.epoch === epoch && binding.voiceSessionId === voiceId
  void bindingCallback(binding, '/api/internal/dsh-bridge/shadow.context.read', {
    request_id: randomUUID(), voice_session_id: voiceId, dsh_session_id: binding.dshSessionId, epoch, since_revision: since,
  }).then(async value => {
    if (!current() || value.result !== 'accepted' || !Array.isArray(value.frames)) return
    const sourceFrames = value.frames.filter(frame => Number(record(frame).revision) <= through)
    const frames = freshFrames(binding, sourceFrames)
    await prepareContextImages(binding, sourceFrames)
    if (!frames.length) return
    if (current()) enqueueAuthoritativeContext(binding, {
      protocol_version: BRIDGE_PROTOCOL_VERSION, request_id: randomUUID(), voice_session_id: voiceId,
      dsh_session_id: binding.dshSessionId, epoch, from_revision: since,
      context_revision: Math.min(Number(value.revision ?? through), through), frames,
    }, 'delta')
  }).catch(() => undefined)
}
