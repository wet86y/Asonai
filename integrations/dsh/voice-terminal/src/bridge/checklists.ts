/** 语音预设的清单索引。每个会话只写自己的待办，根索引保存供界面、查询及目录摘要使用的只读副本。 */
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Context } from '../shared/services.js'
import { record } from '../shared/json-record.js'
import { taskStatusGuidance } from '../shared/checklist-policy.js'
import { digest } from '../shared/protocol.js'
import { installMaintenance, taskItem, updateContract, type settlementContract } from './task-status.js'
import { modelSchema } from '../subagents/result-contracts.js'
import { declareCapability } from '../subagents/roles.js'
import type { Binding } from './contracts.js'
import { createUserMessage } from './messages.js'
import { canContinueWithoutInput } from './context.js'
import { bindingCallback } from './callbacks.js'
import { voiceBoundaryData } from '../shared/voice-session-boundary.js'
import type { TaskView } from '../shared/task-view.js'

const rowSchema = z.object({
  id: z.string().min(1), role: z.enum(['root', 'research', 'screen']), run: z.string().min(1), title: z.string().min(1),
  activation: z.string().optional(), basedOn: z.number().optional(), state: z.string().min(1), summary: z.string().optional(), todos: z.array(taskItem),
})
type Checklist = Omit<z.infer<typeof rowSchema>, 'summary' | 'activation' | 'basedOn'> & { summary?: string; activation?: string; basedOn?: number }
const versioned = rowSchema.extend({ revision: z.number().int().positive() })
  .transform(({ summary, activation, basedOn, ...row }): Checklist & {revision: number} => ({
    ...row, ...(summary ? {summary} : {}), ...(activation ? {activation, basedOn: basedOn ?? 0} : {}),
  }))
type VersionedChecklist = z.infer<typeof versioned>
// 观察摘要只供界面投影，永不进入待办收件箱。
const progress = rowSchema.extend({role:z.literal('screen'), revision:z.number().int()})
const index = z.object({
  observations: z.record(z.string(), progress).optional(),
  revision: z.number(), owners: z.record(z.string(), versioned), pending: z.record(z.string(), z.number()),
  steps: z.number().int().nonnegative().optional(), // steps（本人最近一次状态维护后的有效推理数）。
  clockRun: z.string().optional(), // clockRun（本人计数所属任务，防止复用卡片继承上次计数）。
  lastDecision: z.number().optional(), // 最近有效决策的事件序号
  restore: z.record(z.string(), z.number()).optional(), // 恢复展示不改变业务消费位置
  visibleAt: z.record(z.string(),z.number()).optional(), // 各来源清单的可见依据
  tracking: z.boolean().optional(), // tracking（本人尚有跨轮次工作）。
  boundary: z.string().optional(), // boundary（已处理的持久边界）：防止入箱与正式消费重复清除新清单。
})
type Index = z.infer<typeof index>
const recordType = 'plugin:voice-terminal/checklist'
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:voice-terminal/checklist': VersionedChecklist & { selfAccepted?: boolean }
    'plugin:voice-terminal/observation-progress': z.infer<typeof progress>
    'plugin:voice-terminal/task-clock': { run: string; tracking: boolean }
  }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { voiceChecklists: Index }
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:voice-checklist': { kind: 'plugin:voice-checklist'; id: string; revision: number }
  }
}
export const checklistProjection = {
  key: 'voiceChecklists', stateVersion: 6, stateSchema: index,
  init: (): Index => ({ revision: 0, owners: {}, pending: {} }),
  wire: {
    summary: false,
    viewSchema: z.array(rowSchema.pick({ id: true, role: true, title: true, state: true, summary: true, todos: true })).nullable(),
    view(state: Index): TaskView[] | null {
      const rows = [...Object.values(state.owners), ...Object.values(state.observations ?? {})]
      if (!rows.length) return null
      return rows.sort((a, b) => Number(b.role === 'root') - Number(a.role === 'root'))
        .map(({ id, role, title, state, summary, todos }) =>
          ({ id, role, title, state, ...(summary ? { summary } : {}), todos }))
    },
  },
  apply(state, event) {
    const boundary = record(voiceBoundaryData(event))
    if (typeof boundary.voice_session_id === 'string' && Number.isSafeInteger(boundary.epoch)
        && typeof boundary.request_id === 'string') {
      const identity = JSON.stringify([boundary.voice_session_id, boundary.epoch, boundary.request_id])
      return state.boundary === identity ? state : { revision: 0, owners: {}, pending: {}, boundary: identity }
    }
    if (event.type === 'user/message' && typeof event.surfaceOp === 'object'
        && event.surfaceOp.op === 'replace' && event.sourceEventSeqs && state.visibleAt) {
      const removed = new Set<number>(event.sourceEventSeqs)
      const visibleAt = { ...state.visibleAt }, restore = { ...state.restore }
      for (const [id, seq] of Object.entries(visibleAt)) {
        if (!removed.has(seq)) continue
        delete visibleAt[id]
        const row = state.owners[id]
        if (row && row.state !== 'completed') restore[id] = row.revision
      }
      state = { ...state, restore, visibleAt }
    }
    const saved = pluginRecordOf(event)
    if (saved?.type === 'plugin:voice-terminal/observation-progress') {
      const row = progress.parse(saved.data)
      return {...state, observations:{...state.observations, [row.id]:row}}
    }
    if (saved?.type === 'plugin:voice-terminal/task-clock') {
      const { run, tracking } = record(saved.data)
      if (typeof run !== 'string' || typeof tracking !== 'boolean') return state
      return { ...state, clockRun: run, tracking, steps: 0 }
    }
    // 失败重试为 assistant/attempt（请求尝试），不会计入；子代理清单副本也不能重置根计数。
    if (event.type === 'assistant/message' && !event.data.interrupted) {
      return { ...state, lastDecision: Number(event.seq), steps: (state.steps ?? 0) + 1 }
    }
    if (event.type === 'turn/end' && !state.tracking) return { ...state, steps: 0 }
    if (saved?.type === recordType) {
      const parsed = versioned.safeParse(saved.data)
      if (!parsed.success) return state
      const entry = parsed.data
      if ((state.owners[entry.id]?.revision ?? 0) >= entry.revision) return state
      const pending = { ...state.pending, [entry.id]: entry.revision }
      const visibleAt = { ...state.visibleAt }
      const restore = { ...state.restore }
      delete restore[entry.id]
      delete visibleAt[entry.id]
      if (record(saved.data).selfAccepted === true && state.lastDecision !== undefined) {
        delete pending[entry.id]
        visibleAt[entry.id] = state.lastDecision
      }
      return { ...state, revision: Number(event.seq) + 1, owners: { ...state.owners, [entry.id]: entry }, pending, visibleAt, restore }
    }
    if (event.type !== 'user/message') return state
    const source = event.data.source
    if (source.kind !== 'plugin:voice-checklist' || (state.pending[source.id] ?? state.restore?.[source.id]) !== source.revision) return state
    const pending = { ...state.pending }
    const restore = { ...state.restore }
    delete restore[source.id]
    delete pending[source.id]
    return { ...state, pending, restore, visibleAt: {...state.visibleAt, [source.id]:Number(event.seq)} }
  },
} satisfies ProjectionDefinition<'voiceChecklists', Index>

export class VoiceChecklists {
  private rootUpdate?: (args: unknown) => { accepted: true }

  updateFromProgram(agent: Agent | undefined, args: unknown) {
    if (agent !== this.root || !this.rootUpdate) throw new Error('根任务状态不可用')
    return this.rootUpdate(args)
  }

  private resetRoot?: (tracking: boolean) => void
  private readonly closed = new AbortController()
  private readonly sending = new Set<string>()

  constructor(private ctx: Context, private binding: Binding, private root: Agent) {
    this.contextFor(root)
  }

  private contextFor(agent: Agent, run?: string) {
    return agent.ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (step.agent !== agent || decision.kind === 'reject') return decision
      const state = this.ctx.voiceProjections.checklists.stateOf(agent.session)
      const { owners } = state
      const pending = { ...(decision.messages.length || (step.step > 1 && (agent !== this.root || canContinueWithoutInput(this.binding))) ? state.restore : {}), ...state.pending }
      // 子清单的完整原件供查询和界面使用，根只接收自己清单的历史恢复。
      const ids = Object.keys(pending).filter(id => id === agent.id && (agent === this.root || owners[id]?.run === run))
      const updates = ids.map(id => createUserMessage({
        source: { kind: 'plugin:voice-checklist', id, revision: pending[id]! },
        content: [{ type: 'text', text: '单个代理的待办更新（只读进度资料）。\n' + JSON.stringify(owners[id]) }],
      }))
      return updates.length ? { ...decision, messages: [...decision.messages, ...updates] } : decision
    })
  }

  writer(agent: Agent, owner: Pick<Checklist, 'role' | 'run' | 'title'>, current: () => boolean) {
    const id = String(agent.id)
    const local = () => this.ctx.voiceProjections.checklists.stateOf(agent.session)
    const reset = (tracking = true) => {
      appendPluginRecord(agent.session, 'plugin:voice-terminal/task-clock', { run: owner.run, tracking })
    }
    if (agent === this.root) this.resetRoot = reset
    else if (local().clockRun !== owner.run) reset()
    const valid = () => current() && this.live()
    const updateStatus = (args: unknown) => {
      if (!valid()) throw new Error('清单写入作用域已结束')
      const update = updateContract.parse(args)
      if (!update.unchanged) {
        const old = this.state().owners[id]
        // 清单随受托工作保留，新的评估不清除同一执行范围里的未完成分项。
        const activation = this.binding.executionId ?? this.binding.activationId
        const basis = activation ? { activation, basedOn: this.binding.claimedRevision ?? 0 } : {}
        const previous = old?.run === owner.run && old.state !== 'completed' && old.activation === activation ? old : undefined
        const todos = update.items ?? previous?.todos ?? []
        const summary = update.summary
        this.write({ ...owner, ...basis, id, state: 'reported', todos, ...(summary ? { summary } : {}) }, agent,
          Boolean((update.items && summary) || (summary && !todos.length) || (update.items && !previous?.summary)))
      }
      reset(!update.unchanged || local().tracking === true)
      return { accepted: true } as const
    }
    const tool: ToolDefinition = {
      name: 'task_status', description: '用一句话或完整分项维护当前任务。' + (agent === this.root
        ? '持续工作每第五次有效推理须维护，提前更新后重新计数。' + taskStatusGuidance
        : '首次工作建立目标和进度，等待委派时保留任务。'),
      parameters: { ...modelSchema(updateContract) },
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: '本次任务状态已确认。' }] },
      execute: async (args, exec) => {
        if (exec.agent !== agent) throw new Error('清单写入作用域已结束')
        return updateStatus(args)
      },
    }
    const unregister = agent.ctx.tools.register(agent === this.root ? tool : declareCapability(tool, 'checklist'))
    if (agent === this.root) this.rootUpdate = updateStatus
    const removeMaintenance = installMaintenance(agent, valid, () => local().steps ?? 0, agent === this.root,
      agent === this.root ? () => canContinueWithoutInput(this.binding) : undefined)
    const removeContext = agent !== this.root ? this.contextFor(agent, owner.run) : undefined
    return () => {
      if (this.rootUpdate === updateStatus) delete this.rootUpdate
      removeContext?.(); removeMaintenance(); unregister()
    }
  }

  /** 正式结果送达后才结算。部分完成保留剩余目标，无需另一次维护推理。 */
  settleRoot(result: z.infer<typeof settlementContract>, caller?: ToolRunContext) {
    if (!this.live() || !result.settlement) return
    const id = String(this.root.id), state = result.settlement
    const row = this.state().owners[id]
    if (row && this.binding.executionId && row.activation !== this.binding.executionId) return
    const waiting = row?.todos.filter(item => item.status === 'waiting') ?? []
    if (row && state === 'completed' && waiting.length && this.binding.executionId &&
        (this.binding.nativeJobs?.size || this.binding.pendingResults?.size || this.binding.toolJobs?.active(caller))) {
      // 其他工作完成，原委派仍有结果在途，不能代替原任务完成。
      this.write({ ...row, state: 'partial', todos: waiting, summary: result.text }, this.root)
      this.resetRoot?.(true)
      return
    }
    if (row || state !== 'completed') {
      const summary = result.remaining ?? result.text
      this.write({ ...(row?.activation ? { activation: row.activation, basedOn: row.basedOn ?? 0 } : {}), id, run: id, role: 'root', title: '根代理', state, summary,
        todos: state === 'partial' ? [{ content: summary, status: 'in_progress' }]
          : state === 'completed' ? [] : row?.todos ?? [] })
    }
    this.resetRoot?.(state !== 'completed')
  }

  private state(): Index { return this.ctx.voiceProjections.checklists.stateOf(this.root.session) }
  private live(): boolean {
    return !this.closed.signal.aborted && this.binding.state === 'active' && this.binding.handle?.agent === this.root
  }

  directory() {
    const { revision, owners } = this.state()
    return { revision, entries: Object.values(owners).map(({ todos: _todos, ...entry }) => entry) }
  }

  /** 失败回执只带同一调研运行尚未完成的清单项目。 */
  unfinishedResearch(id: string, run: string): string[] {
    const row = this.state().owners[id]
    if (row?.role !== 'research' || row.run !== run) return []
    return row.todos.filter(item => item.status !== 'completed').map(item => item.content)
  }

  /** 当步目录只提供该受托任务的最新进度摘要，完整分项仍由清单查询读取。 */
  progressSummary(id: string, run: string) {
    const row = this.state().owners[id]
    if (!row || row.role === 'root' || row.run !== run) return undefined
    const labels = { pending: '待办', in_progress: '进行中', completed: '已完成', waiting: '等待', blocked: '受阻' }
    const summary = row.summary || Object.entries(labels).flatMap(([status, label]) => {
      const count = row.todos.filter(item => item.status === status).length
      return count ? [`${label} ${count} 项`] : []
    }).join('，')
    return { state: row.state, revision: row.revision, summary }
  }
  read(id?: unknown) {
    if (id === undefined) return this.directory()
    const owners = this.state().owners
    if (typeof id !== 'string' || !Object.hasOwn(owners, id)) throw new Error('当前根下没有此会话的清单')
    return { revision: owners[id]!.revision, checklist: owners[id]! }
  }

  observationProgress(data: unknown, start = false): void {
    const parsed = progress.safeParse(data)
    if (!this.live() || !parsed.success) return
    const row = parsed.data
    const previous = this.state().observations?.[row.id]
    if (previous && !start && (previous.run !== row.run || previous.revision >= row.revision)) return
    if (previous && isDeepStrictEqual({...previous, revision:row.revision}, row)) return
    appendPluginRecord(this.root.session, 'plugin:voice-terminal/observation-progress', row)
  }

  write(row: Checklist, owner?: Agent, selfAccepted=false): void {
    if (!this.live() || row.role === 'screen') return
    const previous = this.state().owners[row.id]
    const revision = previous?.revision ?? 0
    if ((!previous && !row.todos.length && !row.summary) || (previous && isDeepStrictEqual(previous, { ...row, revision }))) return
    if (owner && owner !== this.root) {
      if (String(owner.id) !== row.id || owner.session.header.parentSession !== this.root.id) throw new Error('子代理清单归属不匹配')
      appendPluginRecord(owner.session, recordType, { ...row, revision: revision + 1, ...(selfAccepted ? {selfAccepted} : {}) })
    }
    appendPluginRecord(this.root.session, recordType, { ...row, revision: revision + 1, ...(selfAccepted && owner === this.root ? {selfAccepted} : {}) })
    this.sync(row.id)
  }

  finish(id: string, run: string, state: string, owner?: Agent): void {
    if (!this.live()) return
    const row = this.state().owners[id]
    if (row?.run === run) {
      if (state === 'interrupted' && row.state === 'paused') return
      const { revision: _previous, ...own } = row
      this.write({ ...own, state }, owner)
    }
  }

  /** 一个来源一个发送水位。重连从根日志逐份重发，慢请求与重试只占用各自会话。 */
  sync(id: string): void {
    if (!this.live() || this.sending.has(id)) return
    this.sending.add(id)
    void this.deliver(id)
  }
  replay(): void { for (const id of Object.keys(this.state().owners)) this.sync(id) }
  private async deliver(id: string): Promise<void> {
    const epoch = this.binding.epoch, signal = this.closed.signal
    try {
      while (this.live() && this.binding.epoch === epoch) {
        const { owners } = this.state()
        const entry = owners[id]
        if (!entry) return
        try {
          if (!await this.ctx.sessions.flush(this.root.session)) throw new Error('清单日志未保存')
          if (!this.live() || this.binding.epoch !== epoch) return
          const receipt = await bindingCallback(this.binding, '/api/internal/dsh-bridge/checklist.publish', {
            request_id: digest([epoch, id, entry.revision]), dsh_session_id: this.binding.dshSessionId,
            voice_session_id: this.binding.voiceSessionId, epoch, checklist: entry,
          }, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
          if (receipt.result !== 'accepted' && receipt.result !== 'duplicate') throw new Error('清单投递未确认')
          const latest = this.state()
          if (latest.owners[id]?.revision === entry.revision) return
        } catch {
          if (signal.aborted) return
          await delay(1000, undefined, { signal, ref: false }).catch(() => {})
        }
      }
    } finally { this.sending.delete(id) }
  }
  close(): void { this.closed.abort() }
}
