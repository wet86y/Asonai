/**
 * Model-facing `job_output`, `job_list`, and `job_kill` tools over
 * `ctx.jobs`. Loading the plugin attaches the controller required by
 * producers. It also delivers completions the model has not already
 * collected to the owning agent: injected into a busy owner's next step, or
 * opening a turn on an idle one under the default `wakeup` delivery, unbounded
 * unless `maxConsecutiveWakes` caps it per owner. A notice carries the job's
 * output and result when it fits `inlineOutputBytes`, and `job_output`
 * withdraws a notice still pending.
 * @module @deepseek-ai/dsh-tool-jobs
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { boundContextSummary, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, MessageId } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { VoiceNotices, original, markPromoted } from './voice.js'
import { originalPage, previewBlocks } from './original.js'
import { agentRole } from '../../subagents/roles.js'
import { voiceScope, backgroundResult, jobNoticeId, toolResultWakeEnabled } from '../../shared/voice-scope.js'
import { record } from '../../shared/json-record.js'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobEvent, JobView, JobRead } from '@deepseek-ai/dsh-jobs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import { publicJob, renderModelDelta, statusLine } from './render.js'
import type { PublicJobSnapshot } from './render.js'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tool-jobs': { kind: 'tool-jobs' } & ContextFormed
  }
}

export const name = 'tool-jobs'
export const inject = ['tools', 'jobs', 'systemPrompt']

/**
 * How an uncollected completion reaches an owner that is already idle: `wakeup`
 * opens a turn for it, `quiet` leaves it pending until something else wakes the
 * owner. A busy owner is injected either way.
 */
export type CompletionDelivery = 'quiet' | 'wakeup'

/** Configures bounded `job_output` waits and completion-notice delivery. */
export interface Config {
  /** Wait duration applied when `job_output` sets `wait` without `timeout_ms` (default 30s). */
  waitTimeoutMs?: number
  /** Hard cap on any single wait; a larger model-supplied `timeout_ms` is clamped down to it (default 10min). */
  maxWaitTimeoutMs?: number
  /** Whether a completion opens a turn on an idle owner (default `wakeup`). */
  completionDelivery?: CompletionDelivery
  /**
   * Turns one owner may have opened by completion wakes before the next
   * notice degrades to injection, reset by any user-authored input. Absent by
   * default: every idle completion wakes its owner. Set it to bound the
   * self-exciting chain where a woken turn starts the job whose completion
   * wakes it again, at the cost of notices past the cap waiting silently for
   * the next user input.
   */
  maxConsecutiveWakes?: number
  /**
   * Largest complete completion notice, in UTF-8 bytes, that carries the
   * job's output and final result inline (default 2048); a larger one, or one
   * over the producer's `outputLimitBytes`, leaves them for `job_output`. 0
   * never inlines.
   */
  inlineOutputBytes?: number
}

export const Config: z<Config> = z.object({
  waitTimeoutMs: z.number().min(1).default(30_000),
  maxWaitTimeoutMs: z.number().min(1).default(600_000),
  completionDelivery: z.union(['quiet', 'wakeup'] as const).default('wakeup'),
  maxConsecutiveWakes: z.number().min(1),
  inlineOutputBytes: z.natural().default(2048),
})

/** Shared schema for job-control outputs. */
const PUBLIC_JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    label: { type: 'string', required: true },
    status: {
      type: 'string',
      required: true,
      enum: ['running', 'stopping', 'completed', 'killed', 'failed'],
    },
    detail: { type: 'string' },
    startedAt: { type: 'integer', required: true },
    finishedAt: { type: 'integer' },
  },
} as const

const encoder = new TextEncoder()

// 按完整 UTF-8（统一字符编码）边界保留前段或末段，避免引入新的宿主依赖。
function retainTail(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text)
  let start = Math.max(0, bytes.length - maxBytes)
  while (start < bytes.length && (bytes[start]! & 192) === 128) start++
  return new TextDecoder().decode(bytes.subarray(start))
}

function retainHead(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text)
  let end = Math.min(maxBytes, bytes.length)
  while (end && end < bytes.length && (bytes[end]! & 192) === 128) end--
  return new TextDecoder().decode(bytes.subarray(0, end))
}

function fitWithSuffix(
  content: string,
  suffix: string,
  maxBytes: number | undefined,
  omitted: string,
): string {
  const complete = `${content}${suffix}`
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const fixed = `${content.endsWith(omitted.trimStart()) ? '' : omitted}${suffix}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes >= maxBytes) return retainTail(fixed, maxBytes)
  return `${retainTail(content, maxBytes - fixedBytes)}${fixed}`
}

/**
 * One-line account of a settled job for the `notice` form's collapsed row.
 * @param job - the settled job.
 * @returns its kind, label, and status, bounded like every notice summary.
 */
function completionSummary(job: JobView): string {
  return boundContextSummary(`${job.kind} ${job.label} ${statusLine(publicJob(job))}`)
}

/**
 * The job's label as a notice names it: the first non-empty line, bounded
 * like a notice summary. The model wrote the full command and holds the job id.
 * @param job - the settled job.
 * @returns ` (kind: label) finished [status: …]`.
 */
function noticeDetail(job: JobView): string {
  const text = job.label.trimStart()
  const newline = text.indexOf('\n')
  const label = boundContextSummary(newline === -1 ? text : `${text.slice(0, newline)}…`)
  return ` (${job.kind}: ${label}) finished ${statusLine(publicJob(job))}`
}

/**
 * The notice that carries the job's output and final result, when the
 * complete text fits both `maxBytes` and the producer's cap.
 * @param job - the settled job.
 * @param output - the consuming read taken at settlement.
 * @param maxBytes - the configured inline bound.
 * @returns the notice text, or undefined when it does not fit.
 */
function inlineCompletionNotice(job: JobView, output: string, maxBytes: number): string | undefined {
  const head = `background job ${job.id}${noticeDetail(job)}`
  const text = output.length === 0 ? `${head}. No new output.` : `${head}. Output:\n${output.replace(/\n$/, '')}`
  const bytes = encoder.encode(text).byteLength
  return bytes <= maxBytes && bytes <= (job.outputLimitBytes ?? Infinity) ? text : undefined
}

function fitCompletionNotice(job: JobView): string {
  const prefix = `background job ${job.id}`
  const detail = noticeDetail(job)
  const action = '\nDone; job_output.'
  const complete = `${prefix}${detail}. Read its output with job_output.`
  const maxBytes = job.outputLimitBytes
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const omitted = '\n[notice truncated]'
  const fixed = `${prefix}${omitted}${action}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes <= maxBytes) {
    return fixedBytes === maxBytes
      ? fixed
      : `${prefix}${retainHead(detail, maxBytes - fixedBytes)}${omitted}${action}`
  }
  const compact = `${prefix}${action}`
  const compactBytes = encoder.encode(compact).byteLength
  if (compactBytes <= maxBytes) return compact
  // A partial UUID cannot identify the job. Point the model at the listing instead.
  const recovery = 'background job ended; use job_list for id.'
  if (encoder.encode(recovery).byteLength <= maxBytes) return recovery
  return retainHead('job_list', maxBytes)
}

function rawSingleText(content: readonly ContentBlock[]): string | undefined {
  if (content.length !== 1) return undefined
  const block = content[0]
  if (block?.type !== 'text') return undefined
  return block.text
}

function boundSingleText(content: readonly ContentBlock[], maxBytes: number): ContentBlock[] | undefined {
  const text = rawSingleText(content)
  if (text === undefined) return undefined
  return [{
    type: 'text',
    text: fitWithSuffix(text, '', maxBytes, '\n[result truncated]'),
  }]
}

/** The producer's cap for the job a `job_output` or `job_kill` call names, when it is visible to the caller. */
function visibleOutputLimit(ctx: Context, exec: ToolExecution): number | undefined {
  if (exec.name !== 'job_output' && exec.name !== 'job_kill') return undefined
  const jobId = (exec.arguments as { job_id?: unknown } | null | undefined)?.job_id
  if (typeof jobId !== 'string' || jobId.length === 0) return undefined
  return ctx.jobs.list(exec.agent?.id).find(job => job.id === jobId)?.outputLimitBytes
}

/** Validate the non-empty constraint that ParameterSchemaSpec cannot express. */
function validateJobId(value: string): JobId {
  if (value.length === 0) {
    throw new ToolArgsError([`invalid job_id: expected a non-empty string, got ${JSON.stringify(value)}`])
  }
  return brandString<JobId>(value)
}

/** Pending presentation shared by the three generic job controls. */
function presentJobCall(title: string, kind: 'read' | 'execute', rawInput?: string): GenericCallView {
  return { card: 'generic', title, kind, ...rawInput !== undefined ? { rawInput } : {} }
}

/** A completion notice not yet logged; see the `pending` map in {@link apply}. */
interface PendingNotice {
  readonly owner: NonNullable<JobView['owner']>
  readonly messageId: MessageId
  /** Whether the notice carries `held`; otherwise `job_output` returns it. */
  readonly inline: boolean
  /** The consuming read taken at settlement, absent when the read stayed in the registry. */
  readonly held?: string
}

/** The consuming read as the model sees it: the delta, then the result once, then the status line. */
function readBody(read: JobRead): { text: string; job: PublicJobSnapshot } {
  const delta = renderModelDelta(read.chunks, read.lossy, read.job.output.spillPaths ?? [])
  const text = read.result === undefined
    ? delta
    : `${delta}${delta.length > 0 && !delta.endsWith('\n') ? '\n' : ''}${read.result}`
  return { text, job: publicJob(read.job) }
}

export function apply(ctx: Context, config: Config): void {
  const waitDefault = config.waitTimeoutMs ?? 30_000
  const waitCap = config.maxWaitTimeoutMs ?? 600_000
  const delivery = config.completionDelivery ?? 'wakeup'
  const wakeBudget = config.maxConsecutiveWakes
  const inlineBytes = config.inlineOutputBytes ?? 2048

  // Turns this plugin opened on each owner since that owner last consumed
  // human input. Keyed by the exact Agent, so a same-session replacement
  // starts with a full budget.
  const spentWakes = new WeakMap<Agent, number>()
  if (waitDefault > waitCap) {
    throw new Error(`tool-jobs: waitTimeoutMs (${waitDefault}) exceeds maxWaitTimeoutMs (${waitCap})`)
  }
  // A budget is a count of turns: a fraction never names a turn, and
  // `Infinity` would spell an "unbounded" that omitting the field already means.
  if (wakeBudget !== undefined && !Number.isSafeInteger(wakeBudget)) {
    throw new Error(`tool-jobs: maxConsecutiveWakes (${wakeBudget}) must be a whole number of turns`)
  }

  // Each completion notice until the model receives its output. A notice
  // whose job wrote at most `inlineOutputBytes` took the consuming read at
  // settlement. When the complete notice fits, it carries that read until it
  // is logged as a `user/message`; a notice claimed by a step that is then
  // rejected or cancelled leaves the read for `job_output`. Otherwise
  // `job_output` returns the held read. `job_output` also withdraws a notice
  // still pending, which would only repeat its result.
  const pending = new Map<JobId, PendingNotice>()
  const voice = new VoiceNotices()
  // 只在原模型工具调用的正式回执提交后撤回通知，内部重派和被拦截的读取没有消费权。
  const reads = new WeakMap<Agent, Map<string, JobId>>()
  ctx.on('agent/inbox/claimed', ({ message }) => {
    if (message.source.kind === 'plugin:voice-terminal-shadow-bridge' && message.source.voice_job)
      voice.claim(message.source.voice_job.job_id as JobId)
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    // 上一批已领取却在步骤准入前中止。只随下次有效输入补交，不重派动作或另发唤醒。
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const missing = voice.recover(payload.agent, decision.messages)
    return missing.length ? { ...decision, messages: [...missing, ...decision.messages] } : decision
  })
  ctx.on('tools/result', (exec, result) => {
    if (result.isError || !exec.agent || !['approval_job_result', 'job_output'].includes(exec.name)) return
    if (exec.name === 'job_output' && record(exec.arguments).mode === 'original') return
    const id = record(exec.arguments).job_id as JobId
    if (!voice.get(id, exec.agent)) return
    const value = record(result.value)
    const status = exec.name === 'job_output' ? record(value.job).status : value.status
    if (['completed', 'failed', 'rejected', 'cancelled', 'killed'].includes(String(status))) {
      const calls = reads.get(exec.agent) ?? new Map<string, JobId>()
      calls.set(exec.callId, id)
      reads.set(exec.agent, calls)
    }
  })

  if (delivery === 'wakeup' && wakeBudget !== undefined) {
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      // Claiming is the point the human's input actually enters a step; a notice
      // this plugin itself queued must not refill the budget it just spent.
      if (message.source.kind === 'user') spentWakes.delete(agent)
    })
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/result' || event.type === 'step/end') {
      const owner = ctx.get('agents')?.get(session.id)
      if (!owner || owner.session !== session) return
      const calls = reads.get(owner)
      if (event.type === 'step/end') { reads.delete(owner); return }
      const call = event.data.message.toolCallId
      if (record(record(event.data.meta).voice_job).phase === 'promoted')
        markPromoted(owner, call, event.data.turn, event.data.step, event.data.message.id)
      const id = calls?.get(call)
      calls?.delete(call)
      if (id && !event.data.message.isError) queueMicrotask(() => voice.consume(id, owner))
      return
    }
    if (event.type !== 'user/message') return
    if (event.data.source.kind === 'plugin:voice-terminal-shadow-bridge' && event.data.source.voice_job) {
      const owner = ctx.get('agents')?.get(session.id)
      if (owner?.session === session) {
        const job = event.data.source.voice_job
        const id = jobNoticeId(event.data)
        voice.consume(job.job_id as JobId, owner, id)
        if (job.execution_id) queueMicrotask(() => { void backgroundResult(owner, id, job.execution_id!, true, true).catch(error => {
          ctx.logger.warn(`后台作业消费确认等待恢复：${String(error)}`)
        }) })
      }
    }
    if (event.data.source.kind !== 'tool-jobs') return
    for (const [id, notice] of pending) {
      if (notice.messageId !== event.data.id || notice.owner !== session.id) continue
      // A logged notice keeps only a read it did not carry, for `job_output`.
      if (notice.inline || notice.held === undefined) pending.delete(id)
    }
  })

  const outputLimits = new WeakMap<ToolExecution, number>()
  ctx.on('tools/pre-execute', (exec, next) => {
    const maxBytes = visibleOutputLimit(ctx, exec)
    if (maxBytes !== undefined) outputLimits.set(exec, maxBytes)
    return next()
  }, { prepend: true })
  const finalizeJobContent: NonNullable<ToolDefinition['finalizeContent']> = (exec, result) => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec)
    outputLimits.delete(exec)
    if (maxBytes === undefined) return undefined
    if (exec.name === 'job_output' && !result.isError) {
      // This definition owns and schema-validates the canonical value. Preserve
      // its output/status split only while policy left the default rendering intact.
      const value = record(result.value)
      if (typeof value.text !== 'string') return undefined
      const body = value.text.length > 0 ? value.text : '(no new output)'
      const content = body.endsWith('\n') ? body.slice(0, -1) : body
      const suffix = `\n${statusLine(value.job as PublicJobSnapshot)}`
      if (rawSingleText(result.content) === `${content}${suffix}`) {
        return [{
          type: 'text',
          text: fitWithSuffix(content, suffix, maxBytes, '\n[output truncated]'),
        }]
      }
    }
    return boundSingleText(result.content, maxBytes)
  }

  // Producers may start work only while a controller is attached.
  ctx.jobs.attachController('tool-jobs')

  // Cross-call guidance follows the filesystem sections and precedes product sections.
  ctx.systemPrompt.section({
    name: 'tool:jobs',
    retirement: '后台作业工具已卸载，原工具说明不再适用。',
    order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS'),
    text: context => context.agent && (voiceScope(context.agent) || agentRole(context.agent))
      ? '普通作业与委派结果自动送达。受管根的后台工具原结果在空闲时直接续接，运行中随正常步骤领取。可继续独立工作，暂时无事时自然结束本次评估，等待原任务的新信息。job_output（读取作业）用于进度、增量或异常恢复。wait_agent（等待输入）遇消息或完成通知会提前返回，不能用作固定间隔。'
      : 'Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job\'s work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.',
  })

  // Live jobs whose kill the model itself requested through `job_kill`: that
  // tool result is the model's delivery, so the settlement notice would only
  // repeat it. A wait needs no entry here — the registry reports a settlement
  // that released a live wait as `awaited`, whichever plugin was waiting.
  const killedByModel = new Set<JobId>()

  // Waits this plugin ended on next-step input whose consuming read has not
  // committed yet. A settlement inside that window is carried by that read's
  // terminal state and result, so its notice would repeat them; the registry
  // cannot report it `awaited`, because releasing the wait already left the
  // waiter set. One pending claim per released read keeps parallel waits on the
  // same job covered until the last of their reads commits.
  const releasedReads = new Map<JobId, { pending: number }>()
  /** A settlement a released read is expected to carry; delivered at once if that read never commits. */
  const suppressedSettlements = new Map<JobId, SettledEvent>()
  /** A settlement event, the one kind this plugin delivers. */
  type SettledEvent = Extract<JobEvent, { type: 'settled' }>
  const beginReleasedRead = (id: JobId): (() => void) => {
    const claim = releasedReads.get(id) ?? { pending: 0 }
    releasedReads.set(id, claim)
    claim.pending += 1
    return () => {
      claim.pending -= 1
      if (claim.pending !== 0) return
      releasedReads.delete(id)
      // Every released read committed: the result carried the settlement.
      const pending = suppressedSettlements.get(id)
      if (pending === undefined) return
      suppressedSettlements.delete(id)
      deliverSettlement(pending)
    }
  }

  // A busy owner is injected: the notice waits in its next-step inbox, which
  // the turn cannot close over, so jobs settling together cost one step. An
  // idle owner is woken instead, because an undelivered notice is a completion
  // the model never learns about. Either way, disposal before delivery
  // discards it with the owner, and a teardown settlement has no reader left.
  // A settlement this plugin's own released wait is about to collect is
  // skipped too, so the model receives it once, in that tool result.
  //
  // The registry routes each settlement to the scope this plugin was mounted
  // under, so a mount under one preset never sees another preset's agents;
  // this listener owns delivery, not the choice of whom to deliver to.
  /**
   * Deliver one settlement that no caller already collected.
   * @param event - the settlement to announce.
   */
  const deliverSettlement = (event: SettledEvent): void => {
    if (event.cause === 'teardown' || event.job.owner === undefined) return
    if (voice.managed(event.job.id)) {
      const limit = Math.min(65536, event.job.outputLimitBytes ?? Infinity)
      voice.deliver(event.job, () => readBody(ctx.jobs.read(event.job.id, event.job.owner)).text,
        text => fitWithSuffix(text, '', limit, '\n[长输出已裁剪，按原作业或来源补读]'))
      return
    }
    // The destination is the agent registered for the owner session now. An
    // owned job needed the agent registry to start, so the registry is only
    // absent here when it left before settlement — and then no inbox is left.
    const owner = ctx.get('agents')?.get(event.job.owner)
    if (owner === undefined) return
    // A stream longer than the bound cannot fit, so the read stays in the
    // registry. A read whose result makes the notice too long is held for
    // `job_output`, whose result the tool pipeline bounds and spills.
    const held = inlineBytes > 0 && event.job.output.total <= inlineBytes
      ? readBody(ctx.jobs.read(event.job.id, event.job.owner)).text
      : undefined
    const inline = held === undefined ? undefined : inlineCompletionNotice(event.job, held, inlineBytes)
    const message = createUserMessage({
      content: [{
        type: 'text',
        text: inline ?? fitCompletionNotice(event.job),
      }],
      source: {
        kind: 'tool-jobs',
        form: 'notice',
        summary: completionSummary(event.job),
      },
    })
    pending.set(event.job.id, {
      owner: event.job.owner, messageId: message.id, inline: inline !== undefined, ...held === undefined ? {} : { held },
    })
    if (delivery === 'wakeup' && owner.status === 'idle' && toolResultWakeEnabled(owner)) {
      if (wakeBudget === undefined) {
        owner.followup(message)
        return
      }
      const spent = spentWakes.get(owner) ?? 0
      if (spent < wakeBudget) {
        spentWakes.set(owner, spent + 1)
        owner.followup(message)
        return
      }
    }
    owner.inject(message)
  }

  ctx.jobs.events.subscribe({ owners: 'scope' }, (event) => {
    if (event.type === 'registered' && event.job.owner) {
      const owner = ctx.get('agents')?.get(event.job.owner)
      if (owner) voice.register(owner, event.job)
    }
    if (event.type === 'removed') {
      voice.remove(event.job.id)
      killedByModel.delete(event.job.id)
      pending.delete(event.job.id)
      return
    }
    if (event.type !== 'settled') return
    // The model's own kill result and a live waiter's collection both deliver
    // this settlement; only a settlement no caller collected is held for a
    // released read that has not committed yet. Holding an already-delivered
    // settlement would repeat it when that read never commits.
    voice.trace(event.job.id, 'settled')
    if (killedByModel.delete(event.job.id) || event.awaited) return
    if (releasedReads.has(event.job.id)) {
      suppressedSettlements.set(event.job.id, event)
      return
    }
    deliverSettlement(event)
  })

  const pages = new WeakMap<ToolExecution, ReturnType<typeof originalPage>>()
  ctx.tools.register(defineTool({
    name: 'job_output',
    host: 'independent',
    description: '默认读取本人作业的新增输出、终态和进度。受管作业正文被裁剪时可分段补读已保存的图文原件。读取成功不表示原作业成功，以 status（原作业状态）为准。',
    // A timed-out wait returns job state rather than a TOOL_TIMEOUT error, so
    // this tool owns its deadline instead of using ToolDefinition.timeoutMs.
    parameters: {
      job_id: { type: 'string', required: true, description: 'job_id（原作业编号）。' },
      mode: { type: 'string', enum: ['original'], description: 'mode（读取模式）省略时读增量。original（原件）仅限当前有效执行任务的已保存结果，立即读取，不等待、不消费通知。' },
      cursor: { type: 'string', description: 'cursor（原件续读位置）首页省略，续页传上页 next_cursor（下一页位置），空值表示结束。' },
      wait: { type: 'boolean', description: 'wait（等待完成）：受管根登记原任务的异步等待，终态自动送达；普通会话直接等待。超时或取消只结束等待。默认立即读取。' },
      timeout_ms: { type: 'number', description: 'timeout_ms（最长等待毫秒数），缺省 ' + waitDefault + '，上限 ' + waitCap + '。' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
        },
      },
      render: (args, value) => {
        if (args?.mode === 'original') return [{ type: 'text', text: value.text }]
        const body = value.text.length > 0 ? value.text : '(no new output)'
        const separator = body.endsWith('\n') ? '' : '\n'
        return [{ type: 'text', text: `${body}${separator}${statusLine(value.job)}` }]
      },
    },
    projectContent(exec, result) {
      if (result.isError) return
      const id = record(exec.arguments).job_id as JobId
      const owned = voice.get(id, exec.agent)
      const page = pages.get(exec)
      if (page) {
        if (owned && rawSingleText(result.content) === page.text) return [...result.content, ...page.parts]
        return
      }
      const saved = owned && original(owned, id)
      if (!saved || saved.nested || !saved.content.some(part => part.type !== 'text')) return
      return [...result.content, ...saved.content.filter(part => part.type !== 'text')]
    },
    async execute(args, exec) {
      const id = validateJobId(args.job_id)
      if (voice.managed(id) && !voice.get(id, exec.agent)) throw new Error('作业不属于当前有效执行任务。')
      if (args.mode === 'original') {
        const owned = voice.get(id, exec.agent)
        if (!owned) throw Error('当前作业没有可用的受管原件。')
        const job = ctx.jobs.get(id, exec.agent?.id)
        if (job.status === 'running' || job.status === 'stopping') throw Error('作业尚未结算，原件未就绪。')
        const saved = original(owned, id)
        if (!saved || saved.nested || job.status === 'killed') throw Error('作业没有可用的终态原件。')
        const page = originalPage(job, saved.content, args.cursor)
        pages.set(exec, page)
        const snapshot = publicJob(job)
        delete snapshot.detail
        return { text: page.text, job: snapshot }
      }
      if (args.cursor !== undefined) throw Error('续读位置仅用于 original（原件模式）。')
      if (args.timeout_ms !== undefined && (!Number.isFinite(args.timeout_ms) || args.timeout_ms <= 0)) {
        throw new ToolArgsError([`invalid timeout_ms: expected a positive number of milliseconds, got ${JSON.stringify(args.timeout_ms)}`])
      }
      const jobs = ctx.jobs
      const agent = exec.agent
      // A wait this execution ends on next-step input claims the read that
      // follows it: the claim stays open until that read commits, so a
      // settlement landing first is delivered by the result, not a notice.
      // The registry keeps its own abort semantics; this tool's input
      // controller only ends the wait early, and the catch below reads the
      // reason from the caller's signals.
      let endReleasedRead: (() => void) | undefined
      let releasedBy: string | undefined
      try {
        const subscription = args.wait === true && !!voice.get(id, agent)?.binding.executionId
        const waitStatus = voice.waitStatus(id)
        if (args.wait === true && !subscription) {
          const input = new AbortController()
          const checkInput = (): void => {
            if (!agent?.inbox.nextStep.some(message => message.source.kind === 'user'
              || message.source.kind === 'plugin:voice-terminal-shadow-bridge' && message.source.voice_context?.steer === true)) return
            if (endReleasedRead === undefined) {
              endReleasedRead = beginReleasedRead(id)
              releasedBy = 'user steered'
            }
            input.abort()
          }
          // Subscribe before reading pending input; each parallel wait owns its
          // listener. The notification follows the durable insertion commit.
          const unsubscribe = agent === undefined ? () => {} : ctx.on('agent/inbox/inserted', ({ agent: subject }) => {
            if (subject === agent) checkInput()
          })
          try {
            checkInput()
            await jobs.wait(id, Math.min(args.timeout_ms ?? waitDefault, waitCap), agent?.id, AbortSignal.any([exec.signal, input.signal]))
          } catch (error) {
            // The registry reports every abort as a cancellation. A wait this
            // tool released with its own input controller ends the same way,
            // so the abort reason is read from the caller's own signal here.
            if (!input.signal.aborted) throw error
            // An input released this wait, so the read below carries the
            // current state; a cancellation leaves no consumer for that read,
            // and the claim's release delivers the settlement it withheld.
            if (exec.signal.aborted) {
              const aborted = new Error('wait aborted')
              aborted.name = 'AbortError'
              throw aborted
            }
          } finally {
            unsubscribe()
          }
        }
        const owned = voice.get(id, exec.agent)
        if (voice.managed(id) && !owned) throw Error('作业不属于当前有效执行任务。')
        const read = jobs.read(id, exec.agent?.id)
        const body = readBody(read)
        body.text = (voice.held(id) ?? '') + body.text
        if (body.job.status === 'running' || body.job.status === 'stopping') {
          const detail = subscription ? voice.subscribe(id, Math.min(args.timeout_ms ?? waitDefault, waitCap), exec.signal) : waitStatus
          if (detail) body.job.detail = body.job.detail ? `${body.job.detail}\n${detail}` : detail
        }
        // This result carries any settlement the released wait suppressed.
        if (releasedBy !== undefined) suppressedSettlements.delete(id)
        const notice = pending.get(id)
        if (notice !== undefined) {
          pending.delete(id)
          // This result covers everything the pending notice reports.
          ctx.get('agents')?.get(notice.owner)?.inbox.remove(notice.messageId)
          body.text = `${notice.held ?? ''}${body.text}`
        }
        // The result, not the schema, explains an interruption: the model sees
        // why a running job came back early beside its unchanged progress line.
        if (releasedBy !== undefined && (body.job.status === 'running' || body.job.status === 'stopping')) {
          body.job.detail = body.job.detail === undefined ? releasedBy : `${body.job.detail}; ${releasedBy}`
        }
        // 主动领取受管终态时保留原顺序。独立命令仍使用宿主输出流和原有游标。
        const saved = owned && original(owned, id)
        if (saved && !saved.nested && (body.job.status === 'failed'
          || body.job.status === 'completed' && (read.result !== undefined || voice.held(id) !== undefined))) {
          const parts = previewBlocks(read.job, saved.content)
          delete body.job.detail
          body.text = JSON.stringify({ job_id: id, status: body.job.status })
          pages.set(exec, { text: body.text + '\n' + statusLine(body.job), parts })
        }
        return body
      } finally {
        endReleasedRead?.()
      }
    },
    presentCall: args => presentJobCall(`Read output from background job ${args.job_id}`, 'read', args.job_id),
  }))

  ctx.tools.register(defineTool({
    name: 'job_list',
    host: 'independent',
    description: '查询本人作业编号、类型和状态，不消费结果。',
    parameters: {},
    // Listing reads a status snapshot and consumes no output cursor or completion notice.
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'array', items: PUBLIC_JOB_SCHEMA },
      render: (_args, jobs) => [{
        type: 'text',
        text: jobs.length === 0
          ? '(no background jobs)'
          : jobs.map(t => `${t.id} [${t.kind}] ${t.status} — ${t.label}`).join('\n'),
      }],
    },
    execute(_args, exec) {
      const jobs = ctx.jobs.list(exec.agent?.id).filter(job => !voice.managed(job.id) || voice.get(job.id, exec.agent))
      return Promise.resolve(jobs.map(publicJob))
    },
    presentCall: () => presentJobCall('List background jobs', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'job_kill',
    host: 'independent',
    description: '请求取消本人作业。停止请求已受理后仍须按实际结算确认结果。',
    parameters: {
      job_id: { type: 'string', required: true, description: 'job_id（原作业编号）。' },
      reason: { type: 'string', description: 'reason（可选简短原因），写入日志并传给原作业。' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcome: {
            type: 'string',
            required: true,
            enum: ['cancellation-requested', 'already-finished'],
          },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.outcome === 'already-finished'
          ? `job ${value.job.id} had already finished ${statusLine(value.job)}`
          : `requested cancellation of job ${value.job.id}`,
      }],
    },
    execute(args, exec) {
      const id = validateJobId(args.job_id)
      const jobs = ctx.jobs
      if (voice.managed(id) && !voice.get(id, exec.agent)) throw new Error('作业不属于当前有效执行任务。')
      const result = jobs.kill(id, exec.agent?.id, args.reason)
      // The model's own kill is its delivery: the settlement notice would only
      // repeat what this tool result already said.
      if (result === 'requested' && !voice.managed(id)) killedByModel.add(id)
      // A projection describes current state without consuming pending output.
      const job = publicJob(jobs.get(id, exec.agent?.id))
      return Promise.resolve({
        outcome: result === 'already-finished' ? 'already-finished' as const : 'cancellation-requested' as const,
        job,
      })
    },
    presentCall: args => presentJobCall(`Kill background job ${args.job_id}`, 'execute', args.job_id),
  }))
}
