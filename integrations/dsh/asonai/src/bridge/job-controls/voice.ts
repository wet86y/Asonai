/** 语音作业的归属与交付。持久收件箱保存内容及附件引用，登记表保留原始输出游标。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MAX_OBSERVER_RECORDS } from '../../shared/identity.js'
import type { JobView, JobId } from '@deepseek-ai/dsh-jobs'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { record } from '../../shared/json-record.js'
import { pendingReceipt } from '../../shared/batch-continuation.js'
import type { Binding } from '../contracts.js'
import { readContextMetadata } from '../read-context.js'
import { digest } from '../../shared/protocol.js'
import { JOB_RESULT_PREFIX } from '../messages.js'
import type { BlockSource } from '../../context-reuse/types.js'
import { previewBlocks } from './original.js'
import { executionId } from '../../shared/execution-identity.js'
import { backgroundResult, toolResultWakeEnabled, jobNoticeId } from '../../shared/voice-scope.js'

export interface JobIdentity {
  voice_session_id: string // 语音会话
  epoch: number // 语音代次
  activation_id: string // 原评估编号（诊断）
  execution_id?: string // 稳定执行身份
  owner: string // 执行所有者
  job_id: string // 原作业
  call_id?: string // 原工具调用
  receipt_id?: string // 首次后续步骤可配对的正式运行回执编号
  failed?: boolean // 原工具执行失败
  original_message_id?: string // 宿主恢复唤醒所复用的原结果消息编号
}
const bindings = new WeakMap<Agent, Binding>()
export function markPromoted(owner: Agent, call: string, turn: number, step: number, id: string) {
  bindings.get(owner)?.toolJobs?.markPromoted(owner, call, turn, step, id)
}
export function bindJobs(agent: Agent, binding: Binding) {
  if (bindings.get(agent) === binding) return
  bindings.set(agent, binding)
  // 已落盘但未领取的旧回执只能留作审计。特别防止冷恢复复活已撤销的审批。
  agent.ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (payload.agent !== agent || decision.kind === 'reject') return decision
    let changed = false
    const messages = decision.messages.filter(message => {
      const identity = record(message.source).voice_job
      return !identity || current(agent, binding, identity as JobIdentity)
    }).map(message => {
      const source = message.source
      if (source.kind !== 'plugin:asonai-shadow-bridge' || !source.voice_job?.call_id) return message
      const job = source.voice_job
      const row = binding.toolJobs?.lookup(job.job_id, agent)
      const receipt = row?.promoted
      if (!row || !receipt || receipt.turn !== payload.turn || receipt.step + 1 !== payload.step
        || row.exec.callId !== job.call_id || (row.status !== 'completed' && row.status !== 'failed')) return message
      // 只给正式准入的消息副本标注回执，拒绝、补交和跨步到达均不能改写旧请求。
      changed = true
      return { ...message, source: { ...source, voice_job: { ...job, receipt_id: receipt.id, failed: row.status === 'failed' } } }
    })
    return changed || messages.length !== decision.messages.length ? { ...decision, messages } : decision
  })
}

function current(owner: Agent, binding: Binding, id: JobIdentity) {
  return owner === binding.handle?.agent && binding.state === 'active' && id.owner === owner.id
    && executionId(binding) === (id.execution_id ?? id.activation_id) && binding.epoch === id.epoch && binding.voiceSessionId === id.voice_session_id
}

export function voiceJob(owner: Agent, job: JobView) {
  const binding = bindings.get(owner)
  const execution = binding && executionId(binding)
  if (!binding || !execution || binding.handle?.agent !== owner) return
  const identity: JobIdentity = { voice_session_id: binding.voiceSessionId, epoch: binding.epoch,
    activation_id: binding.activationId ?? execution, execution_id: execution, owner: String(owner.id), job_id: String(job.id) }
  return { owner, binding, identity }
}
type Owned = NonNullable<ReturnType<typeof voiceJob>>

/** 只使用执行后策略确认的内容。命令或审批的中间受理回执交由内层真实作业结算。 */
export function original(owned: Owned, id: JobId, _notification = false) {
  const { owner, binding } = owned
  const row = binding.toolJobs?.lookup(id, owner)
  if (row?.result) return { call: row.exec, content: row.result.content,
    nested: !row.result.isError && pendingReceipt(row.result.value), extra: row.result.additionalContexts }
  return undefined
}

export class VoiceNotices {
  // 领取只从收件箱移出消息，不代表正文已进入正式上下文。
  private readonly claimed = new Set<JobId>()
  claim(id: JobId) {
    if (!this.notices.has(id)) return
    this.claimed.add(id)
    this.trace(id, 'claimed')
  }
  recover(owner: Agent, messages: readonly UserMessage[]): UserMessage[] {
    const recovered: UserMessage[] = []
    for (const id of this.claimed) {
      const notice = this.notices.get(id)
      if (notice && this.get(id, owner) && !messages.some(row => jobNoticeId(row) === notice.message.id))
        recovered.push(notice.message)
    }
    return recovered
  }
  private readonly owners = new Map<JobId, Owned>()
  private readonly notices = new Map<JobId, { message: UserMessage; held: string }>()
  private readonly overflow = new Map<JobId, string>()
  private readonly inflight = new Map<Agent, Map<JobId, UserMessage>>()
  private readonly waits = new Map<JobId, { deadline: number; signal: AbortSignal }>()
  subscribe(id: JobId, timeoutMs: number, signal: AbortSignal): string {
    this.waits.set(id, { deadline: Date.now() + timeoutMs, signal })
    return `已登记此作业的等待（最长 ${timeoutMs} 毫秒）。原任务完成会自动通知；等待到期或取消不停止原任务。根可以继续其他工作。`
  }
  waitStatus(id: JobId): string | undefined {
    const wait = this.waits.get(id)
    if (!wait) return
    if (wait.signal.aborted || Date.now() >= wait.deadline) {
      this.waits.delete(id)
      return wait.signal.aborted ? '上次等待已取消，原作业未因此取消。' : '上次等待已到期，原作业未因此取消。'
    }
  }
  register(owner: Agent, job: JobView) {
    const entry = voiceJob(owner, job)
    if (entry) this.owners.set(job.id, entry)
  }
  remove(id: JobId) {
    this.waits.delete(id)
    const entry = this.owners.get(id)
    if (entry) {
      entry.binding.toolJobs?.forget(id)
      entry.binding.pendingResults?.delete(id)
      this.inflight.get(entry.owner)?.delete(id)
    }
    this.overflow.delete(id)
    this.claimed.delete(id)
    this.owners.delete(id)
    this.notices.delete(id)
  }
  get(id: JobId, owner: Agent | undefined) {
    const entry = this.owners.get(id)
    return entry && entry.owner === owner && current(entry.owner, entry.binding, entry.identity) ? entry : undefined
  }
  managed(id: JobId) { return this.owners.has(id) }
  held(id: JobId) { return this.notices.get(id)?.held ?? this.overflow.get(id) }
  trace(id: JobId, phase: string) {
    const owned = this.owners.get(id)
    if (!owned?.binding.records) return
    const { binding, identity } = owned
    binding.records.push({ trace_revision: ++binding.traceRevision, type: 'voice/job', data: { ...identity, phase, at_ms: Date.now() } })
    if (binding.records.length > MAX_OBSERVER_RECORDS) binding.records.shift()
  }
  consume(id: JobId, owner: Agent, logged?: string) {
    if (!logged) this.overflow.delete(id)
    const notice = this.notices.get(id)
    if (!notice || this.owners.get(id)?.owner !== owner || logged && logged !== notice.message.id) return
    const identity = this.owners.get(id)?.identity
    if (!logged && identity?.execution_id) this.schedule(owner, notice.message, identity.execution_id, true)
    this.claimed.delete(id)
    this.notices.delete(id)
    this.inflight.get(owner)?.delete(id)
    this.owners.get(id)?.binding.pendingResults?.delete(id)
    this.trace(id, logged ? 'logged' : 'manual')
    if (!logged) for (const message of [...owner.inbox.nextStep, ...owner.inbox.nextTurn]) {
      if (jobNoticeId(message) === notice.message.id) owner.inbox.remove(message.id)
    }
  }
  private schedule(owner: Agent, message: UserMessage, execution: string, consumed = false) {
    const notify = () => { void backgroundResult(owner, String(message.id), execution, consumed, true).catch(error => {
      owner.ctx.logger.warn(`后台作业交付确认等待恢复：${String(error)}`)
    }) }
    if (consumed) notify()
    else queueMicrotask(notify)
  }
  private insert(id: JobId, owner: Agent, message: UserMessage, wake: boolean, retry = 0) {
    if (!this.get(id, owner) || !this.notices.has(id)) return
    try {
      if (![...owner.inbox.nextStep, ...owner.inbox.nextTurn].some(m => jobNoticeId(m) === message.id)) {
        if (wake && toolResultWakeEnabled(owner)) owner.steer(message)
        else owner.inject(message)
      }
      const identity = this.owners.get(id)?.identity
      if (identity?.execution_id) this.schedule(owner, message, identity.execution_id)
      this.trace(id, 'inserted')
    } catch {
      this.trace(id, 'pending')
      // 只补发同一消息。取消、退役及正式消费均使后续重试自动失效。
      const timer = setTimeout(() => this.insert(id, owner, message, wake, retry + 1), Math.min(30000, 250 * 2 ** Math.min(retry, 7)))
      timer.unref()
    }
  }
  deliver(job: JobView, read: () => string, limit: (text: string) => string) {
    this.waits.delete(job.id)
    const owned = this.owners.get(job.id)
    if (!owned || !current(owned.owner, owned.binding, owned.identity)) { this.trace(job.id, 'stale'); return }
    const { owner, identity } = owned
    const source = original(owned, job.id, true)
    if (source?.nested) return
    const held = read()
    const content: ContentBlock[] = source
      ? previewBlocks(job, source.content)
      : held ? [{ type: 'text', text: limit(held) }] : []
    if (!source && held && limit(held) !== held) this.overflow.set(job.id, held)
    if (source) identity.call_id = String(source.call.callId)
    const metadata = source && job.status === 'completed'
      ? readContextMetadata(source.call.name, source.call.arguments, source.content) : undefined
    const reuse: Record<string, BlockSource> = {}
    if (metadata) content.forEach((_, i) => {
      reuse[String(i + 1)] = { scope: metadata.tool + ':' + metadata.resource, text: metadata.text,
        force: metadata.force, paths: ['body', 'text', 'lines', 'items', 'elements', 'windows', 'processes'].map(key => [key]) }
    })
    const message: UserMessage = { role: 'user', id: MessageId(digest(['voice-job', identity])),
      source: { kind: 'plugin:asonai-shadow-bridge', voice_job: identity, voice_reuse: reuse },
      content: [{ type: 'text', text: JOB_RESULT_PREFIX + JSON.stringify({
        job_id: job.id, tool: job.label, status: job.status,
        detail: source && content.some(part => part.type === 'text' && part.text) ? undefined : job.detail }) }, ...content] }
    const pending = owned.binding.pendingResults ??= new Set()
    pending.add(job.id)
    this.notices.set(job.id, { message, held })
    this.trace(job.id, 'queued')
    for (const extra of source?.extra ?? []) owner.inject(extra)
    // 忙时直接交给下一正常步骤。空闲根同一轮已就绪的结果一起入箱，最后一条启动宿主。
    const managed = !!owned.binding.executionId
    if (owner.status !== 'idle' || (managed && !owned.binding.continuous)) {
      this.insert(job.id, owner, message, managed)
      return
    }
    let batch = this.inflight.get(owner)
    if (batch) { batch.set(job.id, message); return }
    batch = new Map([[job.id, message]])
    this.inflight.set(owner, batch)
    const flush = () => {
      this.inflight.delete(owner)
      const ready = [...batch].filter(([id]) => this.get(id, owner) && this.notices.has(id))
      for (const [i, [id, item]] of ready.entries()) {
        this.insert(id, owner, item, i === ready.length - 1 && (managed || owner.status === 'idle'))
      }
    }
    if (managed) queueMicrotask(flush)
    else setImmediate(flush)
  }
}
