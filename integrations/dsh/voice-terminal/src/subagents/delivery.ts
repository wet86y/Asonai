import { inspectSession } from '../shared/session-observation.js'
/** 持久待发与接收回执：重试只交付原事实，不重新运行模型或业务工具。 */
import { MessageId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '../shared/services.js'
import { callback } from '../shared/callback.js'
import { digest, redactSensitive, type Json } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import { voiceScope, voiceExecution, retainDelivery, backgroundResult, stableVoiceExecution, toolResultWakeEnabled, jobNoticeId } from '../shared/voice-scope.js'
import { z } from 'zod'

interface Delivery {
  id: string // id（原投递编号）。
  owner: string // owner（持久待发所属根会话）。
  hash: string // hash（目标与正文摘要）。
  voice: string // voice（语音身份）。
  epoch: number // epoch（语音代次）。
  state: 'queued' | 'acknowledged' | 'invalidated' // state（待发、持久受理、失效）。
  receipt?: Record<string, Json> | undefined // receipt（目标原始回执，确认丢失只补保存）。
  target: { kind: 'agent'; id: string; content: readonly ContentBlock[]; park: boolean; activation?: string | undefined; task?: string | undefined; task_owner?:string | undefined } | { kind: 'callback'; path: string; payload: Record<string, Json> }
}
const contentSchema = z.custom<ContentBlock>(value => {
  const block = record(value)
  return block.type === 'text' ? typeof block.text === 'string'
    : block.type === 'image' && typeof record(block.attachment).attachmentId === 'string'
      && typeof record(block.attachment).mediaType === 'string'
}, '投递内容必须是正式文本或图片引用。')
const deliverySchema = z.object({ id: z.string().min(1), owner: z.string().min(1), hash: z.string().min(1),
  voice: z.string().min(1), epoch: z.number().int().nonnegative(), state: z.enum(['queued', 'acknowledged', 'invalidated']),
  receipt: z.record(z.string(), z.json()).optional(), target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('agent'), id: z.string().min(1), content: z.array(contentSchema), park: z.boolean(), activation:z.string().optional(), task:z.string().optional(),task_owner:z.string().optional() }),
    z.object({ kind: z.literal('callback'), path: z.string().startsWith('/api/internal/dsh-bridge/'), payload: z.record(z.string(), z.json()) }),
  ]) })
function deliveryHash(target: Delivery['target']): string {
  return digest(target.kind === 'agent' ? { kind: target.kind, id: target.id, content: target.content, ...(target.activation ? { activation:target.activation } : {}), ...(target.task ? { task:target.task } : {}),
    ...(target.task_owner ? {task_owner:target.task_owner} : {}) } : target)
}

function backgroundExecution(message: UserMessage): string | undefined {
  const source = message.source
  return source.kind === 'plugin:voice-agent-delivery' ? source.execution_id
    : source.kind === 'plugin:voice-terminal-shadow-bridge' ? source.voice_job?.execution_id : undefined
}
function canonicalJobNotice(message: UserMessage): UserMessage {
  const source = message.source
  if (source.kind !== 'plugin:voice-terminal-shadow-bridge' || !source.voice_job?.original_message_id) return message
  const { original_message_id, ...identity } = source.voice_job
  return { ...message, id: MessageId(original_message_id), source: { ...source, voice_job: identity } }
}

function toolResult(message: UserMessage) {
  return message.source.kind === 'plugin:voice-terminal-shadow-bridge' ? message.source.voice_job : undefined
}
declare module '@deepseek-ai/dsh-session/types' { interface PluginRecordMap {
  'plugin:voice-terminal/delivery': Delivery
  'plugin:voice-terminal/result-delivery': { child: string; notice: Delivery }
} }
declare module '@deepseek-ai/dsh-llm' { interface MessageSourceMap {
  'plugin:voice-agent-delivery': { kind: 'plugin:voice-agent-delivery'; id: string; hash: string; target: string; epoch: number; execution_id?: string }
} }
interface Pending {
  promise: Promise<Record<string, Json>> // promise（本次持久交付确认）。
  resolve: (value: Record<string, Json>) => void // resolve（接受原回执）。
  reject: (error: unknown) => void // reject（停止当前进程内等待，持久待发保留）。
  timer?: ReturnType<typeof setTimeout> // timer（仅失败交付的退避定时器）。
  attempts: number // attempts（交付次数，不是业务执行次数）。
}

export class AgentDeliveries {
  private readonly pending = new Map<string, Pending>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly received = new WeakMap<Agent, Map<string, string>>()
  private readonly unwritten = new WeakMap<Agent, Map<string, UserMessage>>()
  private readonly reoffered = new WeakMap<Agent, Set<string>>()
  private readonly claimedTools = new WeakMap<Agent, Set<string>>()
  private readonly loggedTools = new WeakMap<Agent, {through: number; ids: Set<string>}>()
  private readonly indexes = new WeakMap<Agent, { through: number; values: Map<string, Delivery> }>()
  private closed = false
  private readonly controller = new AbortController()
  constructor(private readonly ctx: Context,
    private readonly receive: <T>(root: Agent, target: SessionId, signal: AbortSignal, receive: (agent: Agent) => Promise<T>) => Promise<T>) {
    ctx.on('agent/created', ({ agent }) => { queueMicrotask(() => { void this.resume(agent).catch(this.diagnose) }) })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') queueMicrotask(() => {
        try { this.resumeToolResults(agent) } catch (error) { this.diagnose(error) }
      })
    })
    ctx.on('agent/inbox/claimed', ({agent,message}) => {
      const isTool = this.currentToolResult(agent, message)
      if (isTool) {
        const claimed = this.claimedTools.get(agent) ?? new Set<string>()
        claimed.add(jobNoticeId(message))
        this.claimedTools.set(agent, claimed)
      }
      if (!isTool && (message.source.kind !== 'plugin:voice-agent-delivery' || !voiceScope(agent)
        || !message.source.execution_id || message.source.execution_id !== voiceExecution(agent))) return
      const pending = this.unwritten.get(agent) ?? new Map<string, UserMessage>()
      pending.set(jobNoticeId(message), canonicalJobNotice(message))
      this.unwritten.set(agent, pending)
    })
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind === 'reject' || !voiceScope(payload.agent)) return decision
      const execution = voiceExecution(payload.agent)
      const messages = decision.messages.filter(message => message.source.kind !== 'plugin:voice-agent-delivery'
        || !message.source.execution_id || message.source.execution_id === execution)
      let changed = messages.length !== decision.messages.length
      const entries = this.entries(payload.agent)
      const pending = this.unwritten.get(payload.agent)
      for (const [id,message] of pending ?? []) {
        if (backgroundExecution(message) !== execution || this.consumed(entries, id) || toolResult(message) && this.logged(payload.agent).has(id)) pending?.delete(id)
        else if (!messages.some(row => jobNoticeId(row) === id)) { messages.push(message); changed=true }
      }
      const seen = new Set<string>()
      const unique = messages.flatMap(message => {
        if (!toolResult(message) || !stableVoiceExecution(payload.agent)) return [message]
        const id = jobNoticeId(message)
        if (!this.currentToolResult(payload.agent, message) || seen.has(id) || this.consumed(entries, id) || this.logged(payload.agent).has(id)) {
          changed = true; return []
        }
        seen.add(id)
        const canonical = canonicalJobNotice(message)
        changed ||= canonical !== message
        return [canonical]
      })
      return changed ? { ...decision, messages: unique } : decision
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const owner = ctx.agents.get(session.id)
      if (owner?.session !== session) return
      this.unwritten.get(owner)?.delete(jobNoticeId(event.data))
      const source = event.data.source
      if (source.kind !== 'plugin:voice-agent-delivery' || !source.execution_id) return
      queueMicrotask(() => { void backgroundResult(owner, String(event.data.id), source.execution_id!, true).catch(this.diagnose) })
    })
    ctx.effect(() => () => {
      this.closed = true
      this.controller.abort(new Error('交付宿主已停止。'))
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('宿主停止；原投递保留待恢复。')) }
      this.pending.clear()
    })
  }
  private consumed(entries: Map<string, Delivery>, id: string) {
    return entries.has(`background-consumed:${id}`) || entries.has(`background-host-consumed:${id}`)
  }
  private currentToolResult(owner: Agent, message: UserMessage) {
    const job = toolResult(message), scope = voiceScope(owner), execution = stableVoiceExecution(owner)
    return !!(job && scope && execution && job.execution_id === execution && job.owner === String(owner.id)
      && job.epoch === scope.epoch && job.voice_session_id === scope.voice_session_id)
  }
  private logged(owner: Agent): Set<string> {
    const index = this.loggedTools.get(owner) ?? {through: 0, ids: new Set<string>()}
    for (const event of owner.session.snapshotEvents(SessionLogOffset(index.through))) {
      if (event.type === 'user/message' && toolResult(event.data)) index.ids.add(jobNoticeId(event.data))
    }
    index.through = Number(owner.session.seq)
    this.loggedTools.set(owner, index)
    return index.ids
  }
  /** 宿主收尾最后一次查箱后到达的原件，以及恢复后已在箱中的原件，均通过公开输入入口续接。 */
  private resumeToolResults(owner: Agent, recovering = false): void {
    if (this.closed || owner.status !== 'idle' || this.ctx.agents.get(owner.id) !== owner || !stableVoiceExecution(owner) || !toolResultWakeEnabled(owner)) return
    const queued = [...owner.inbox.nextStep, ...owner.inbox.nextTurn]
    const candidates = recovering ? [...queued, ...(this.unwritten.get(owner)?.values() ?? [])] : queued
    const attempted = this.reoffered.get(owner) ?? new Set<string>()
    const candidatesById = new Map<string, UserMessage>()
    for (const message of candidates) {
      const id = jobNoticeId(message)
      if (!this.currentToolResult(owner, message) || attempted.has(id) || !recovering && this.claimedTools.get(owner)?.has(id)
        || this.logged(owner).has(id) || this.consumed(this.entries(owner), id)) continue
      candidatesById.set(id, canonicalJobNotice(message))
    }
    const first = candidatesById.values().next().value
    if (!first || first.source.kind !== 'plugin:voice-terminal-shadow-bridge' || !first.source.voice_job) return
    // 保留已持久入箱的原件；同编号不能重复入箱，因此恢复时只换队列编号，准入时恢复业务编号并去重。
    const message = queued.some(item => jobNoticeId(item) === first.id) ? {
      ...first, id: MessageId(randomUUID()), source: { ...first.source, voice_job: { ...first.source.voice_job, original_message_id: String(first.id) } },
    } : first
    try {
      for (const id of candidatesById.keys()) attempted.add(id)
      this.reoffered.set(owner, attempted)
      owner.steer(message)
    } catch (error) {
      for (const id of candidatesById.keys()) attempted.delete(id)
      this.diagnose(error)
    }
  }
  private readonly diagnose = (error: unknown) => { console.warn('[voice-agent-delivery] 交付等待恢复：', redactSensitive(String(error)).slice(0, 500)) }

  async callback(owner: Agent, path: string, payload: Record<string, Json>): Promise<Record<string, Json>> {
    const scope = voiceScope(owner)
    if (!scope) return callback(path, payload)
    const id = String(payload.event_id ?? payload.request_id ?? '')
    if (!id) throw new Error('可靠回调缺少稳定投递编号。')
    const event = record(payload.event)
    if (path.endsWith('/shadow.event') && payload.activation_id && ['result', 'input_required', 'no_action', 'failed'].includes(String(event.type))) {
      const terminalId = `root-terminal:${scope.voice_session_id}:${scope.epoch}:${payload.activation_id}`
      const previous = this.entries(owner).get(terminalId)
      if (previous) return this.enqueue(owner, previous)
      const target: Delivery['target'] = { kind: 'callback', path, payload }
      return this.enqueue(owner, { id: terminalId, owner: String(owner.id), hash: deliveryHash(target), voice: scope.voice_session_id,
        epoch: scope.epoch, state: 'queued', target })
    }
    const target: Delivery['target'] = { kind: 'callback', path, payload }
    return this.enqueue(owner, { id, owner: String(owner.id), hash: deliveryHash(target), voice: scope.voice_session_id,
      epoch: scope.epoch, state: 'queued', target })
  }
  async agent(owner: Agent, targetId: string, content: readonly ContentBlock[], id: string, park = false): Promise<Record<string, Json>> {
    const scope = voiceScope(owner)
    if (!scope) throw new Error('可靠代理通知缺少语音根绑定。')
    const target: Delivery['target'] = { kind: 'agent', id: targetId, content: structuredClone(content), park }
    return this.enqueue(owner, { id, owner: String(owner.id), hash: deliveryHash(target), voice: scope.voice_session_id,
      epoch: scope.epoch, state: 'queued', target })
  }

  /** 子代理释放前先持久化通知；接收方暂缺席不会阻塞资源清理。 */
  async queueAgent(owner: Agent, targetId: string, content: readonly ContentBlock[], id: string, source?: Agent, activation?: string): Promise<void> {
    const scope = voiceScope(owner)
    if (!scope) return
    const task = source && this.ctx.get('voiceAgentTasks')?.taskOwner(source)
    const target: Delivery['target'] = { kind: 'agent', id: targetId, content: structuredClone(content), park: targetId === String(owner.id) && !!stableVoiceExecution(owner),
      ...(activation ? {activation} : {}), ...(task ? { task:task.id, ...(task.parent !== targetId ? {task_owner:task.parent} : {}) } : {}) }
    const notice: Delivery = { id, owner: String(owner.id), hash: deliveryHash(target), voice: scope.voice_session_id,
      epoch: scope.epoch, state: 'queued', target }
    return this.queue(owner, notice, source)
  }
  /** 保存业务回调意图后即确认；网络交付沿既有退避，不能阻塞子任务归档。 */
  async queueCallback(owner: Agent, path: string, payload: Record<string, Json>, source?: Agent): Promise<void> {
    const scope = voiceScope(owner)
    if (!scope || payload.voice_session_id !== scope.voice_session_id || payload.epoch !== scope.epoch) throw new Error('旧代次业务回执只能保留原记录。')
    const target: Delivery['target'] = { kind: 'callback', path, payload: structuredClone(payload) }
    return this.queue(owner, { id: String(payload.event_id ?? payload.request_id), owner: String(owner.id), hash: deliveryHash(target),
      voice: scope.voice_session_id, epoch: scope.epoch, state: 'queued', target }, source)
  }
  private async queue(owner: Agent, notice: Delivery, source?: Agent): Promise<void> {
    const previous = this.entries(owner).get(notice.id)
    if (previous && previous.hash !== notice.hash) throw new Error('原生结果通知的稳定编号冲突。')
    if (!previous) appendPluginRecord(owner.session, 'plugin:voice-terminal/delivery', notice)
    if (source) appendPluginRecord(source.session, 'plugin:voice-terminal/result-delivery', { child: String(source.id), notice })
    // 首次落盘失败仍由同一个交付实例补保存，不依赖下一次根恢复。
    const release = notice.target.kind === 'agent' && notice.target.activation
      ? retainDelivery(owner, notice.target.activation, notice.id) : undefined
    void this.enqueue(owner, notice).finally(release).catch(this.diagnose)
    if (source && !await this.ctx.sessions.flush(source.session)) throw new Error('原生子结果的交付意图尚未落盘。')
    if (!await this.ctx.sessions.flush(owner.session)) throw new Error('子代理结果待发记录尚未保存。')
  }

  private entries(owner: Agent): Map<string, Delivery> {
    const index = this.indexes.get(owner) ?? { through: 0, values: new Map<string, Delivery>() }
    const entries = index.values
    for (const event of owner.session.snapshotEvents(SessionLogOffset(index.through))) {
      const saved = pluginRecordOf(event)
      if (saved?.type !== 'plugin:voice-terminal/delivery') continue
      const parsed = deliverySchema.safeParse(saved.data)
      if (parsed.success && parsed.data.owner === owner.id) entries.set(parsed.data.id, parsed.data)
    }
    index.through = Number(owner.session.seq)
    this.indexes.set(owner, index)
    return entries
  }
  async resume(owner: Agent): Promise<void> {
    if (this.closed || !voiceScope(owner)) return
    const entries = this.entries(owner)
    for (const notice of entries.values()) if (notice.state === 'queued') {
      void this.enqueue(owner, notice).catch(this.diagnose)
    }
    // 进程在正式写入与回调记录之间退出时，只恢复交付确认，不补派业务任务。
    const execution = voiceExecution(owner)
    if (execution) {
      const restore = (message: UserMessage, consumed: boolean) => {
        const original = backgroundExecution(message)
        const id = jobNoticeId(message)
        const hostDriven = !!toolResult(message)
        if (original === execution && !this.consumed(entries, id)
          && !entries.has(`background-${hostDriven ? 'host-' : ''}${consumed ? 'consumed' : 'queued'}:${id}`))
          void backgroundResult(owner, id, execution, consumed, hostDriven).catch(this.diagnose)
      }
      const queues = {'next-step': [] as UserMessage[], 'next-turn': [] as UserMessage[]}
      const pending = new Map<string, UserMessage>()
      for (const event of owner.session.snapshotEvents()) {
        if (event.type === 'agent/inbox/spliced') {
          const {target,start,removedCount,inserted,outcome} = event.data
          const removed = queues[target].splice(start, removedCount ?? 0, ...inserted)
          for (const message of removed) {
            const id = jobNoticeId(message)
            if (outcome === 'canceled') pending.delete(id)
            else if (backgroundExecution(message) === execution) pending.set(id, canonicalJobNotice(message))
          }
        } else if (event.type === 'user/message') {
          pending.delete(jobNoticeId(event.data))
          restore(event.data, true)
        }
      }
      for (const message of [...owner.inbox.nextStep, ...owner.inbox.nextTurn]) {
        pending.delete(jobNoticeId(message))
        restore(message, false)
      }
      for (const [id,message] of pending) {
        if (this.consumed(entries, id) || toolResult(message) && this.logged(owner).has(id)) pending.delete(id)
        else restore(message, false)
      }
      this.unwritten.set(owner,pending)
      this.resumeToolResults(owner, true)
    }
    // 根待发的首次落盘若遇中断，从真实子目录读取结果所有者保留的交付意图。
    for (const child of await this.ctx.subagents.listDescendants(owner.id)) {
      if (child.kind !== 'child') continue
      const notices = await inspectSession(this.ctx, child.id, session => session.snapshotEvents().flatMap(event => {
        const entry = pluginRecordOf(event), saved = record(entry?.data)
        if (entry?.type !== 'plugin:voice-terminal/result-delivery' || saved.child !== child.id) return []
        const parsed = deliverySchema.safeParse(saved.notice)
        return parsed.success && parsed.data.owner === owner.id ? [parsed.data] : []
      })).catch(error => { this.diagnose(error); return [] })
      for (const notice of notices) void this.enqueue(owner, notice).catch(this.diagnose)
    }
  }
  private async enqueue(owner: Agent, notice: Delivery): Promise<Record<string, Json>> {
    const key = notice.owner + ':' + notice.id
    await Promise.resolve() // session/event（会话事件）回调禁止重入追加。
    const previous = this.entries(owner).get(notice.id)
    if (previous && previous.hash !== notice.hash) throw new Error('同编号投递的目标或正文不一致。')
    if (previous) notice = previous // 重送沿用首次冻结的调度方式，不按目标瞬时忙闲重算。
    if (previous?.state === 'acknowledged') {
      if (!await this.ctx.sessions.flush(owner.session)) throw new Error('原交付回执等待落盘。')
      return previous.receipt ?? { result: 'duplicate' }
    }
    if (previous?.state === 'invalidated') return { result: 'stale' }
    const active = this.pending.get(key)
    if (active) return active.promise
    if (!previous) appendPluginRecord(owner.session, 'plugin:voice-terminal/delivery', notice)
    const deferred = Promise.withResolvers<Record<string, Json>>()
    const pending: Pending = { ...deferred, attempts: 0 }
    this.pending.set(key, pending)
    const attempt = async () => {
      if (this.closed) return
      if (this.ctx.agents.get(owner.id) !== owner) {
        this.pending.delete(key); pending.reject(new Error('原运行已释放，待新实例恢复原投递。')); return
      }
      pending.attempts++
      try {
        if (!await this.ctx.sessions.flush(owner.session)) throw new Error('原待发事实尚未保存，暂不派发。')
        const saved = this.entries(owner).get(notice.id)
        if (saved && saved.state !== 'queued') {
          this.pending.delete(key); pending.resolve(saved.receipt ?? { result: saved.state === 'acknowledged' ? 'duplicate' : 'stale' }); return
        }
        const scope = voiceScope(owner)
        let response: Record<string, Json>
        if (!scope || scope.voice_session_id !== notice.voice || scope.epoch !== notice.epoch) response = { result: 'stale' }
        else if (notice.target.kind === 'callback') {
          const payload = notice.target.payload
          if (payload.source === 'background_result' && payload.execution_id !== voiceExecution(owner)) response = {result:'stale'}
          else response = await callback(notice.target.path, payload,
            AbortSignal.any([this.controller.signal, AbortSignal.timeout(30_000)]), true)
        }
        else response = await this.deliver(owner, notice)
        if (!['accepted', 'duplicate', 'stale', 'not_found', 'conflict'].includes(String(response.result))) throw new Error('目标没有正式受理。')
        appendPluginRecord(owner.session, 'plugin:voice-terminal/delivery', { ...notice,
          state: ['accepted', 'duplicate'].includes(String(response.result)) ? 'acknowledged' : 'invalidated', receipt: response })
        if (!await this.ctx.sessions.flush(owner.session)) throw new Error('交付确认等待持久保存。')
        this.pending.delete(key); pending.resolve(response)
      } catch (error) {
        this.diagnose(error)
        if (!this.closed) { pending.timer = setTimeout(() => { void attempt() }, Math.min(30_000, 250 * 2 ** Math.min(7, pending.attempts))); pending.timer.unref() }
      }
    }
    void attempt()
    return pending.promise
  }
  private receiptHash(session: Pick<Session, 'snapshotEvents'>, target: string, notice: Delivery): string | undefined {
    for (const event of session.snapshotEvents()) {
      const messages = event.type === 'user/message' ? [event.data] : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
      for (const message of messages) if (message.source.kind === 'plugin:voice-agent-delivery' && message.source.target === target
        && message.source.epoch === notice.epoch && message.source.id === notice.id) return message.source.hash
    }
    return undefined
  }
  private taskCurrent(target: Extract<Delivery['target'], {kind:'agent'}>): boolean {
    if (!target.task) return true
    const owner = this.ctx.agents.get(SessionId(target.task_owner ?? target.id))
    return !!owner && this.ctx.voiceAgentTasks.currentTask(owner) === target.task
  }
  private deliver(owner: Agent, notice: Delivery): Promise<Record<string, Json>> {
    if (notice.target.kind !== 'agent') return Promise.reject(new Error('投递类型错误。'))
    const target = notice.target
    const previous = this.tails.get(target.id) ?? Promise.resolve()
    const operation = previous.catch(() => undefined).then(async () => {
      // 原任务已结束时先查原收件回执；尚未受理的迟到结果不恢复或唤醒旧协作者。
      if (target.activation && target.activation !== voiceExecution(owner)) return {result:'stale'}
      if (!this.taskCurrent(target)) {
        const live = this.ctx.agents.get(SessionId(target.id))
        let accepted: string | undefined
        if (live) {
          if (live !== owner && this.ctx.subagents.rootOf(live) !== owner) return {result:'stale'}
          accepted = this.receiptHash(live.session, target.id, notice)
          if (accepted && !await this.ctx.sessions.flush(live.session)) throw new Error('原收件回执仍等待保存。')
        } else accepted = await inspectSession(this.ctx, SessionId(target.id), session => {
          const role = session.snapshotEvents().map(pluginRecordOf).some(entry => {
            const data = record(entry?.data)
            return entry?.type === 'plugin:voice-terminal/agent-role' && data.child === target.id && data.root === owner.id
              && data.voice_session_id === notice.voice && data.epoch === notice.epoch
          })
          return role ? this.receiptHash(session, target.id, notice) : undefined
        })
        return {result:accepted ? accepted === notice.hash ? 'duplicate' : 'conflict' : 'stale',
          ...(accepted === notice.hash ? {message_id:notice.id,parked:target.park} : {})}
      }
      return this.receive(owner, SessionId(target.id), this.controller.signal, async (agent): Promise<Record<string, Json>> => {
      if (agent !== owner && this.ctx.subagents.rootOf(agent) !== owner) return { result: 'stale' }
      const scope = voiceScope(owner)
      if (!scope || scope.voice_session_id !== notice.voice || scope.epoch !== notice.epoch) return { result: 'stale' }
      let received = this.received.get(agent)
      if (!received) {
        received = new Map()
        for (const event of agent.session.snapshotEvents()) {
          const messages = event.type === 'user/message' ? [event.data] : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
          for (const message of messages) if (message.source.kind === 'plugin:voice-agent-delivery' && message.source.target === target.id) {
            received.set(`${message.source.epoch}:${message.source.id}`, message.source.hash)
          }
        }
        this.received.set(agent, received)
      }
      const receiptKey = `${notice.epoch}:${notice.id}`
      const accepted = received.get(receiptKey)
      if (accepted && accepted !== notice.hash) return { result: 'conflict' }
      if (!accepted) {
        if (target.activation && target.activation !== voiceExecution(owner) || !this.taskCurrent(target)) return { result:'stale' }
        const content = [...target.content]
        const message: UserMessage = { role: 'user', id: MessageId(notice.id), content,
          source: { kind: 'plugin:voice-agent-delivery', id: notice.id, hash: notice.hash, target: target.id, epoch: notice.epoch,
            ...(target.activation && agent === owner ? {execution_id: target.activation} : {}) } }
        if (!toolResultWakeEnabled(owner) || target.park || this.ctx.get('voiceAgentTasks')?.keepsResident(agent) && !this.ctx.voiceAgentTasks.hasTask(agent)) agent.inject(message)
        else if (agent.status === 'idle') agent.followup(message)
        else agent.steer(message)
        received.set(receiptKey, notice.hash)
      }
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('父收件箱已经接纳，等待落盘；重试只补确认。')
      if (target.activation && agent === owner) await backgroundResult(owner, notice.id, target.activation)
      return { result: accepted ? 'duplicate' : 'accepted', message_id: notice.id, parked: target.park }
    })})
    this.tails.set(target.id, operation)
    void operation.finally(() => { if (this.tails.get(target.id) === operation) this.tails.delete(target.id) }).catch(() => undefined)
    return operation
  }
}
