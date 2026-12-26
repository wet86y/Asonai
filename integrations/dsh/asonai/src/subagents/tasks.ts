import { inspectSession } from '../shared/session-observation.js'
/** 受管任务：角色、真实收件身份、结构化捕获和持久回执由程序持有。 */
import { AgentDeliveries } from './delivery.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SubagentActivationSpec, SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Context } from '../shared/services.js'
import { bindChildCompaction, roleBudget } from '../shared/compaction.js'
import { voiceScope, voiceCompactionSettings, toolResultWakeEnabled } from '../shared/voice-scope.js'
import { markPrivateResearchAgent } from '../shared/voice-session-context.js'
import { digest, redactSensitive, type Json } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import { agentRole, capabilityOf, declareCapability, installRole, phaseAllows, type AgentRole } from './roles.js'
import { modelSchema, resolveObservationReferences } from './result-contracts.js'
import { handoffDelegationMaterials, installDelegationReports } from './delegation.js'

interface RoleRecord {
  budget?: number // 本角色的上下文软预算，供会话显示。
  child: string // child（子会话编号，阻止分支继承的父记录冒充当前角色）。
  root: string // root（真实根会话编号）。
  voice_session_id: string // voice_session_id（绑定语音身份）。
  epoch: number // epoch（语音代次）。
  role: AgentRole // role（固定角色）。
  retained: boolean // retained（由业务持有驻留实例）。
  background?: boolean // background（后台任务子树，不阻塞根结算）。
  task?: { parent: string; id: string } // task（创建该协作者的确切父任务）。
}
interface TaskReceipt {
  child: string // child（结果所属的确切子会话，不从分支种子继承提交身份）。
  id: string // id（逻辑任务编号）。
  digest: string // digest（冻结请求摘要）。
  value: Json // value（已接受结果）。
  metadata?: Json // metadata（同次提交的可信来源与操作证据）。
  protocol?: 2 // protocol（新版观察正式提交协议）。
}
interface TaskAdmission { child: string; id: string; digest: string } // TaskAdmission（派发前持久准入；未知结果禁止自动重跑）。
interface TaskFailure extends TaskAdmission { code: string; error: string } // TaskFailure（已明确结束的失败；与没有业务回执的崩溃窗口区分）。
interface DeferredInput { child:string; id:string; voice:string; epoch:number; message:UserMessage; state:'pending'|'requeued' } // DeferredInput（提交边界的迟到输入，原轮空闲后再被动排队）。
const deferredInputSchema = z.object({ child:z.string(),id:z.string(),voice:z.string(),epoch:z.number().int(),state:z.enum(['pending','requeued']),
  message:z.custom<UserMessage>(raw => {
    const value = record(raw)
    return value.role === 'user' && typeof value.id === 'string' && Array.isArray(value.content) && typeof record(value.source).kind === 'string'
  }) }).refine(value => value.id === value.message.id)
interface TaskEvidence { id: string; citations: unknown[]; operations: Record<string, unknown>[] } // TaskEvidence（正式工具成功的取证事实）。
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:asonai/agent-role': RoleRecord
    'plugin:asonai/agent-result': TaskReceipt
    'plugin:asonai/agent-task': TaskAdmission
    'plugin:asonai/agent-task-failed': TaskFailure
    'plugin:asonai/agent-deferred-input': DeferredInput
    'plugin:asonai/agent-evidence': TaskEvidence
  }
}
declare module '@deepseek-ai/cordis' { interface Context { voiceAgentTasks: VoiceAgentTasks } }
declare module '@deepseek-ai/dsh-llm' { interface MessageSourceMap {
  'plugin:voice-agent-task': { kind: 'plugin:voice-agent-task'; task: string; digest: string }
} }

interface Owner {
  open(spec: SubagentActivationSpec, resume: boolean): Promise<SubagentActivation>
  receive<T>(root: Agent, target: SessionId, signal: AbortSignal, receive: (agent: Agent) => Promise<T>): Promise<T>
}
interface Registration {
  parent: Agent // parent（当前真实父实例）。
  role: AgentRole // role（固定角色）。
  setup: (ctx: Context, agent: Agent) => void | Promise<void> // setup（本角色业务工具挂载）。
}
interface ActiveTask {
  id: string // id（本任务稳定身份）。
  digest: string // digest（本任务冻结输入摘要）。
  input: unknown // input（程序冻结材料，不从会话普通文本恢复可信控制字段）。
  contract: z.ZodType // contract（程序提供的业务结果契约）。
  current: () => boolean // current（业务身份仍有效）。
  lastError?: string // lastError（最后一次字段校验错误）。
  errors: number // errors（失败尝试总数，上限三次）。
  attemptedStep?: boolean // attemptedStep（本次模型回答已提交，轮末不重复计数）。
  observationCalls?: Map<string, import('@deepseek-ai/dsh-llm').ToolCallBlock> // 已获得本任务动作身份的调用。
  captured?: unknown // captured（权威工具结果确认的候选）。
  submitting?: ToolExecution // submitting（候选工具已执行，权威后置结果待确认；此时关闭新的纠偏受理）。
  guidance: Set<string> // guidance（程序已受理但模型尚未领取的当前任务纠偏编号）。
  messages: Set<string> // messages（本任务程序提交的真实输入编号）。
  turn?: number // turn（认领输入的真实模型轮）。
  liveTurn?: number // liveTurn（当前执行步骤的模型轮）。
  liveStep?: number // liveStep（当前执行步骤，限同一步工具批次）。
  terminal?: Record<string, unknown> // terminal（只属于本任务认领轮的结束原因）。
  evidence: { citations: unknown[]; operations: Record<string, unknown>[] } // evidence（本任务真实客户端取证）。
  deferred: DeferredInput[] // deferred（不在原轮内再次入箱，避免宿主自动开启无业务身份的轮次）。
  completed: boolean // completed（对应模型轮正常结束）。
}

function savedRole(session: Session): RoleRecord | undefined {
  for (const event of session.snapshotEvents().toReversed()) {
    const entry = pluginRecordOf(event)
    if (entry?.type !== 'plugin:asonai/agent-role') continue
    const value = record(entry.data)
    if (value.child === session.id && typeof value.root === 'string' && typeof value.voice_session_id === 'string'
      && typeof value.epoch === 'number' && ['observer', 'research', 'delegate'].includes(String(value.role))) {
      return { child: String(value.child), root: value.root, voice_session_id: value.voice_session_id, epoch: value.epoch,
        role: value.role as AgentRole, ...(typeof value.budget === 'number' ? { budget: value.budget } : {}), retained: value.retained === true, background: value.background === true || value.retained === true,
        ...(typeof record(value.task).parent === 'string' && typeof record(value.task).id === 'string'
          ? { task: { parent: String(record(value.task).parent), id: String(record(value.task).id) } } : {}) }
    }
  }
  return undefined
}

export class VoiceAgentTasks {
  private readonly registrations = new Map<string, Registration>()
  private readonly openings = new Set<string>()
  private readonly configured = new WeakSet<Agent>()
  private readonly retained = new WeakSet<Agent>()
  private readonly background = new WeakSet<Agent>()
  private readonly affiliations = new WeakMap<Agent, { parent: string; id: string }>()
  private readonly active = new WeakMap<Agent, ActiveTask>()
  private readonly indexes = new WeakMap<Agent, { through: number; results: Map<string, TaskReceipt>; admitted: Map<string, string>; failed: Map<string, TaskFailure> }>()
  readonly deliveries: AgentDeliveries // deliveries（同一宿主的持久结果交付）。
  constructor(private readonly ctx: Context, private readonly owner: Owner) { this.deliveries = new AgentDeliveries(ctx, owner.receive) }

  /** 在管理器的创建/恢复配置末尾调用；此处已有可信根，不依赖尚未发布的目录推断。 */
  async setup(ctx: Context, agent: Agent, root: Agent): Promise<void> {
    const registration = this.registrations.get(String(agent.id)), previous = savedRole(agent.session)
    const scope = voiceScope(root)
    const parent = agent.session.header.parentSession && this.ctx.agents.get(agent.session.header.parentSession)
    if (!scope) {
      if (registration || previous) throw new Error('语音子代理缺少有效根绑定，不能恢复旧角色。')
      if (parent) handoffDelegationMaterials(parent, agent)
      return
    }
    const changed = previous && (previous.root !== root.id || previous.voice_session_id !== scope.voice_session_id || previous.epoch !== scope.epoch)
    if (registration && (registration.parent !== root || previous && previous.role !== registration.role)) throw new Error('角色编号、直接父代理或固定角色不匹配。')
    if (changed && (!registration || previous.root !== root.id || previous.role !== registration.role)) {
      throw new Error('旧语音代次的子代理不能进入当前任务。')
    }
    const role = registration?.role ?? previous?.role ?? 'delegate'
    const retained = registration !== undefined || previous?.retained === true
    const parentTask = parent && this.active.get(parent)
    const task = previous?.task ?? (parentTask && parent ? { parent: String(parent.id), id: parentTask.id }
      : parent && this.affiliations.get(parent))
    const taskAgent = task && this.ctx.agents.get(SessionId(task.parent))
    if (task && (!taskAgent || this.active.get(taskAgent)?.id !== task.id
      || parent && parent !== taskAgent && this.affiliations.get(parent)?.parent !== task.parent
      || parent && parent !== taskAgent && this.affiliations.get(parent)?.id !== task.id)) throw new Error('旧任务的协作者不能恢复到新的业务任务。')
    const background = retained || previous?.background === true || Boolean(parent && this.background.has(parent))
    const settings = voiceCompactionSettings(root)
    const budget = settings && roleBudget(settings, role)
    if (!previous || changed || previous.budget !== budget) appendPluginRecord(agent.session, 'plugin:asonai/agent-role', {
      ...(budget ? { budget } : {}),
      child: String(agent.id), root: String(root.id), ...scope, role, retained, background, ...(task ? { task } : {}),
    })
    if (retained) { this.retained.add(agent); markPrivateResearchAgent(agent) }
    if (background) this.background.add(agent)
    if (task) this.affiliations.set(agent, task)
    this.restoreDeferred(agent, scope.voice_session_id, scope.epoch)
    if (registration) { await registration.setup(ctx, agent); this.configured.add(agent) }
    // 调研卡片由调研服务挂载专属范围；观察与普通委派仅继承预算及根代次。
    if (settings && role !== 'research') {
      await bindChildCompaction(ctx, agent, settings, { role, context: () => {
        const live = voiceScope(root)
        return live?.voice_session_id === scope.voice_session_id && live.epoch === scope.epoch
          ? { voiceSessionId: live.voice_session_id, epoch: live.epoch } : undefined
      } })
    }
    const materialRoot = root.ctx.get('workingDirectory')?.get(root.session) ?? root.session.header.cwd
    if (!materialRoot) throw new Error('固定角色缺少受托资料根。')
    ctx.get?.('voiceContextReuse')?.bind(agent)
    installRole(ctx, agent, role, materialRoot)
    installDelegationReports(agent)
    if (retained) this.installSubmission(ctx, agent)
    else if (!previous && parent) handoffDelegationMaterials(parent, agent)
  }
  keepsResident(agent: Agent): boolean { return this.retained.has(agent) }
  isBackground(agent: Agent): boolean { return this.background.has(agent) }
  taskOwner(agent: Agent): { parent: string; id: string } | undefined { return this.affiliations.get(agent) }
  currentTask(agent: Agent): string | undefined { return this.active.get(agent)?.id }
  hasTask(agent: Agent): boolean { return this.active.has(agent) }
  observationActionId(agent: Agent, exec: ToolExecution): string {
    const task = this.active.get(agent)
    if (!task || agentRole(agent) !== 'observer' || !task.current() || !this.stepCalls(agent,task,exec).length)
      throw new Error('独立动作缺少当前模型步骤的受托调用身份。')
    const call = this.stepCalls(agent,task,exec).find(item => item.id === exec.callId)
    if (call) (task.observationCalls ??= new Map()).set(String(call.id),call)
    return `${task.turn}:${task.liveStep}:${String(exec.callId)}`
  }
  acceptsGuidance(agent: Agent): boolean { const task = this.active.get(agent); return Boolean(task && task.captured === undefined && !task.submitting && task.current()) }
  guide(agent: Agent, message: UserMessage): void {
    const task = this.active.get(agent)
    if (!task || !this.acceptsGuidance(agent)) throw new Error('本任务已进入提交确认，不能受理新的纠偏；请在完成后明确继续。')
    task.guidance.add(String(message.id))
    try { agent.inject(message) } catch (error) { task.guidance.delete(String(message.id)); throw error }
  }
  evidence(agent: Agent, id?: string): { citations: unknown[]; operations: Record<string, unknown>[] } {
    const active = this.active.get(agent)
    if (active && (!id || active.id === id)) return active.evidence
    for (const event of agent.session.snapshotEvents().toReversed()) {
      const entry = pluginRecordOf(event)
      const data = record(entry?.data)
      if (entry?.type === 'plugin:asonai/agent-evidence' && (!id || data.id === id)
        && Array.isArray(data.citations) && Array.isArray(data.operations)) {
        return { citations: data.citations, operations: data.operations.map(record) }
      }
    }
    return { citations: [], operations: [] }
  }
  input(agent: Agent): unknown { return this.active.get(agent)?.input }
  private requeue(agent: Agent, value: DeferredInput): void {
    const message = value.message
    const existing = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(item => item.id === message.id)
      || agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === message.id)
    if (!existing) agent.inject(message)
    appendPluginRecord(agent.session, 'plugin:asonai/agent-deferred-input', {...value,state:'requeued'})
  }
  private restoreDeferred(agent: Agent, voice: string, epoch: number): void {
    const values = new Map<string, DeferredInput>()
    const materialized = new Set([...agent.inbox.nextStep,...agent.inbox.nextTurn].map(message => String(message.id)))
    for (const event of agent.session.snapshotEvents()) {
      if (event.type === 'user/message') materialized.add(String(event.data.id))
      const entry = pluginRecordOf(event)
      if (entry?.type !== 'plugin:asonai/agent-deferred-input') continue
      const parsed = deferredInputSchema.safeParse(entry.data)
      if (parsed.success && parsed.data.child === agent.id && parsed.data.voice === voice && parsed.data.epoch === epoch) values.set(parsed.data.id, parsed.data)
    }
    for (const value of values.values()) if (!materialized.has(value.id)) this.requeue(agent, value)
  }
  metadata(agent: Agent, id: string): unknown {
    return this.index(agent).results.get(id)?.metadata
  }
  hasAccepted(agent: Agent, id: string): boolean { return this.index(agent).results.has(id) }
  private index(agent: Agent) {
    const index = this.indexes.get(agent) ?? { through: 0, results: new Map<string, TaskReceipt>(), admitted: new Map<string, string>(), failed: new Map<string, TaskFailure>() }
    for (const event of agent.session.snapshotEvents(SessionLogOffset(index.through))) {
      const entry = pluginRecordOf(event), saved = record(entry?.data)
      if (saved.child !== agent.id || typeof saved.id !== 'string' || typeof saved.digest !== 'string') continue
      if (entry?.type === 'plugin:asonai/agent-task') index.admitted.set(saved.id, saved.digest)
      if (entry?.type === 'plugin:asonai/agent-task-failed' && typeof saved.code === 'string' && typeof saved.error === 'string') {
        index.failed.set(saved.id, { child: String(saved.child), id: saved.id, digest: saved.digest, code: saved.code, error: saved.error })
      }
      if (entry?.type === 'plugin:asonai/agent-result') {
        const parsed = z.object({ child: z.string(), id: z.string(), digest: z.string(), value: z.json(), metadata: z.json().optional(), protocol: z.literal(2).optional() }).safeParse(saved)
        if (parsed.success) index.results.set(saved.id, {child:parsed.data.child,id:parsed.data.id,digest:parsed.data.digest,value:parsed.data.value,
          ...(parsed.data.metadata === undefined ? {} : {metadata:parsed.data.metadata}), ...(parsed.data.protocol === 2 ? {protocol:2} : {})})
      }
    }
    index.through = Number(agent.session.seq); this.indexes.set(agent, index)
    return index
  }
  /** 查回执必须早于修改模型表面；没有最终回执的已派发任务保持未知。 */
  async lookup<T>(agent: Agent, id: string, input: unknown, contract: z.ZodType<T>): Promise<T | undefined> {
    const hash = digest(input)
    const index = this.index(agent), saved = index.results.get(id), admission = index.admitted.get(id)
    if (admission !== undefined && admission !== hash || saved && saved.digest !== hash) throw new Error('同编号任务的冻结正文不一致。')
    if (saved) {
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('原任务回执等待落盘确认。')
      if (saved.protocol === 2) {
        // 退役的待补译意图只在读取旧回执时剥离，不恢复调度。
        const clean = (value:unknown) => {
          if (!value || typeof value !== 'object') return value
          const {pending_translation_ids: _obsolete,...rest} = record(value)
          return rest
        }
        return contract.parse(record(input).tasks === undefined ? clean(saved.value)
          : Object.fromEntries(Object.entries(record(saved.value)).map(([id,value])=>[id,clean(value)])))
      }
      return contract.parse(saved.value)
    }
    const failed = index.failed.get(id)
    if (failed) {
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('原任务失败回执等待落盘确认。')
      throw Object.assign(new Error(failed.error), { code: failed.code })
    }
    if (admission !== undefined && agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === id
      || event.type === 'agent/inbox/spliced' && event.data.inserted.some(item => item.id === id))) {
      throw Object.assign(new Error('原任务已派发但没有可确认的最终结果；请查询原运行，不自动重复执行。'), { code: 'TASK_OUTCOME_UNKNOWN' })
    }
    return undefined
  }
  async accepted(sessionId: string, task: string, stage?: 'documents'): Promise<{ id: string; value: unknown; metadata: unknown } | undefined> {
    return inspectSession(this.ctx, SessionId(sessionId), session => {
      for (const event of session.snapshotEvents().toReversed()) {
        const entry = pluginRecordOf(event), saved = record(entry?.data)
        if (entry?.type === 'plugin:asonai/agent-result' && saved.child === sessionId && typeof saved.id === 'string'
          && (stage ? saved.id === `${task}:${stage}` : saved.id.startsWith(task + ':') && !saved.id.endsWith(':documents'))) return { id: saved.id, value: saved.value, metadata: saved.metadata }
      }
      return undefined
    })
  }
  async failure(sessionId: string, task: string, stages?: readonly string[]): Promise<{code:string;error:string} | undefined> {
    const matching = stages && new Set(stages.map(stage => task + ':' + stage))
    return inspectSession(this.ctx, SessionId(sessionId), session => {
      for (const event of session.snapshotEvents().toReversed()) {
        const entry = pluginRecordOf(event), saved = record(entry?.data)
        if (entry?.type === 'plugin:asonai/agent-task-failed' && saved.child === sessionId && typeof saved.id === 'string'
          && (matching ? matching.has(saved.id) : saved.id.startsWith(task + ':')) && typeof saved.code === 'string' && typeof saved.error === 'string') return {code:saved.code,error:saved.error}
      }
      return undefined
    })
  }
  async unknown(sessionId: string, task: string): Promise<boolean> {
    return inspectSession(this.ctx, SessionId(sessionId), session => {
      const inputs = new Set<string>()
      const dispatched = new Set<string>(), settled = new Set<string>()
      for (const event of session.snapshotEvents()) {
        const entry = pluginRecordOf(event), saved = record(entry?.data)
        if (saved.child === session.id && typeof saved.id === 'string' && saved.id.startsWith(task + ':')) {
          if (entry?.type === 'plugin:asonai/agent-task') inputs.add(saved.id)
          if (entry?.type === 'plugin:asonai/agent-result' || entry?.type === 'plugin:asonai/agent-task-failed') settled.add(saved.id)
        }
        const messages = event.type === 'user/message' ? [event.data] : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
        for (const message of messages) if (inputs.has(String(message.id))) dispatched.add(String(message.id))
      }
      // 模型轮结束不是业务回执；已排队未领取同样不可用新编号重派。
      return [...dispatched].some(id => !settled.has(id))
    })
  }

  async open(parent: Agent, id: string, role: AgentRole, setup: Registration['setup'], options: AgentOptions,
    signal = new AbortController().signal): Promise<AgentHandle> {
    if (this.openings.has(id)) throw new Error('同编号角色正在创建或恢复。')
    this.openings.add(id)
    this.registrations.set(id, { parent, role, setup })
    try {
      const existing = await this.ctx.sessionPersistence.stat(SessionId(id))
      const activation = await this.owner.open({ childId: SessionId(id), parent, provider: 'spawn',
        label: role === 'observer' ? '屏幕观察' : role === 'research' ? '调研卡片' : '核查协作者', delivery: 'caller', signal, prompt: [], agentOptions: options }, Boolean(existing))
      const agent = this.ctx.agents.get(SessionId(id))
      if (!agent || agentRole(agent) !== role) { await activation.dispose(); throw new Error('原生角色启动未建立正确归属。') }
      if (!this.configured.has(agent)) { await setup(agent.ctx, agent); this.configured.add(agent) }
      try { if (!await this.ctx.sessions.flush(agent.session) || !await this.ctx.sessions.flush(parent.session)) throw new Error('角色会话或父目录持久保存未确认。') }
      catch (error) { await activation.dispose(); throw error }
      return { agent, dispose: () => activation.dispose() }
    } finally { this.registrations.delete(id); this.openings.delete(id) }
  }

  /** 每批只驱动原消息一次；重复请求返回已落盘回执，未知执行不自动重跑。 */
  async run<T>(agent: Agent, id: string, input: unknown, message: UserMessage, contract: z.ZodType<T>,
    current: () => boolean, signal?: AbortSignal, metadata?: () => Json, fromText?: (text: string) => T | undefined): Promise<T> {
    signal?.throwIfAborted()
    if (!current()) throw new Error('任务身份已失效，不能读取或提交结果。')
    if (this.active.has(agent)) throw new Error('本角色仍有任务在途。')
    const hash = digest(input)
    const replay = await this.lookup(agent, id, input, contract)
    if (replay !== undefined) return replay
    if (this.active.has(agent)) throw new Error('本角色已有任务在途，重复请求不能再次派发。')
    const admitted = this.index(agent).admitted.has(id)
    const task: ActiveTask = { id, digest: hash, input, contract, current, errors: 0, completed: false, messages: new Set([id]), evidence: { citations: [], operations: [] }, deferred:[],guidance:new Set() }
    this.active.set(agent, task)
    const suspended = () => !toolResultWakeEnabled(this.ctx.subagents.rootOf(agent))
    const abort = () => agent.cancel({ kind: 'hook', reason: 'voice-task-cancelled' }, { keepInbox: suspended() })
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      if (!admitted) appendPluginRecord(agent.session, 'plugin:asonai/agent-task', { child: String(agent.id), id, digest: hash })
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('任务准入尚未落盘，本次未派发。')
      signal?.throwIfAborted()
      if (!current()) throw new Error('任务归属在保存期间已变更，本次未派发。')
      const source = { kind: 'plugin:voice-agent-task' as const, task: id, digest: hash }
      agent.followup({ ...message, id: MessageId(id), source })
      while (true) {
        await agent.whenIdle()
        signal?.throwIfAborted()
        if (!current()) throw new Error('任务身份已过期，丢弃旧结果。')
        // 仅研究任务可显式接收普通回答。绝不把历史草稿、失败工具或截断正文当作提交。
        if (fromText && agentRole(agent) === 'research' && task.completed && task.captured === undefined
          && !task.submitting && !task.attemptedStep && !task.guidance.size && task.liveTurn === task.turn) {
          const last = agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
          if (last?.type === 'assistant/message' && last.data.turn === task.turn && last.data.step === task.liveStep
            && !last.data.interrupted && !last.data.message.content.some(block => block.type === 'tool-call')) {
            const response = record(record(last.data.message.source.replayState).response)
            if (response.stop_reason === 'end_turn') {
              const text = last.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
              const candidate = fromText(text)
              if (candidate !== undefined) task.captured = candidate
            }
          }
        }
        if (task.captured !== undefined && task.completed) {
          const value = contract.parse(task.captured)
          const serializable = JSON.parse(JSON.stringify(value)) as Json
          appendPluginRecord(agent.session, 'plugin:asonai/agent-result', { child: String(agent.id), id, digest: hash, value: serializable,
            ...(record(input).observation_protocol === 2 ? {protocol: 2 as const} : {}), ...(metadata ? { metadata: metadata() } : {}) })
          if (!await this.ctx.sessions.flush(agent.session)) throw new Error('任务结果保存失败；不得重做已接受业务。')
          return value
        }
        if (task.terminal && task.terminal.kind !== 'completed' && task.errors < 3) {
          const failure = record(task.terminal.error)
          throw Object.assign(new Error(String(failure.message ?? task.terminal.kind)),
            typeof failure.code === 'string' ? { code: failure.code } : {})
        }
        if (!task.attemptedStep) task.errors++ // 最后一步只有正文，未提交结果。
        if (task.errors >= 3) throw Object.assign(new Error('结果提交超过首次加两次纠正预算。' + (task.lastError ?? '缺少有效结构化结果。')), { code: 'INVALID_RESULT' })
        const correction = randomUUID()
        task.messages.add(correction)
        delete task.captured; task.completed = false
        agent.followup({ role: 'user', id: MessageId(correction), source, content: [{ type: 'text',
          text: fromText ? '请根据已有证据直接给出完整最终结论与来源，首段写出独立可读的摘要。不要重复已完成的业务动作。' : '本任务没有有效提交。请按 structured_output（结构化提交工具）的实际定义修正并提交；不要输出正文代替提交，不重复已经完成的业务动作。' }] })
      }
    } catch (error) {
      // 崩溃前已完成模型轮但尚未写业务回执的窗口仍保持未知；明确失败才持久结算。
      if (task.terminal && !suspended() && !(task.captured !== undefined && task.completed) && !this.index(agent).results.has(id)) {
        const code = typeof record(error).code === 'string' ? String(record(error).code) : signal?.aborted ? 'TASK_CANCELLED' : 'TASK_FAILED'
        appendPluginRecord(agent.session, 'plugin:asonai/agent-task-failed', { child: String(agent.id), id, digest: hash,
          code, error: redactSensitive(String(error)) })
        try { if (!await this.ctx.sessions.flush(agent.session)) throw new Error('失败回执未保存。') }
        catch { throw Object.assign(new Error('原失败结算尚未落盘；只查询原任务。'), { code: 'TASK_OUTCOME_UNKNOWN' }) }
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
      this.active.delete(agent)
      if (this.ctx.agents.get(agent.id) === agent) {
        const scope = voiceScope(this.ctx.subagents.rootOf(agent))
        for (const value of task.deferred) if (scope?.voice_session_id === value.voice && scope.epoch === value.epoch) this.requeue(agent, value)
      }
      for (const child of this.ctx.agents.list()) {
        const affiliation = this.affiliations.get(child)
        if (affiliation?.parent !== agent.id || affiliation.id !== id || suspended()) continue
        try { this.ctx.subagents.interrupt(child.id, { kind:'ancestor',agent }) }
        catch { this.ctx.logger.warn(`旧任务协作者 ${child.id} 等待管理器统一回收。`) }
      }
    }
  }

  private installSubmission(ctx: Context, agent: Agent): void {
    const staged = new Map<ToolExecution, { value: unknown; task: ActiveTask; turn: number }>()
    const attempts = new Map<ToolExecution, ActiveTask>() // attempts（通过任务门槛的真实提交，按权威结果只结算一次）。
    // 结构参数在任务开窗后由本次契约提供，工具本身只挂载一次。
    const tool = declareCapability({ name: 'structured_output', description: agentRole(agent) === 'observer'
      ? '一次提交本批已读材料的观察结果，无需另写正文。需要主动通知时另调唤醒工具。继续观察由系统调度下一批。'
      : agentRole(agent) === 'research' ? '提交本轮完整结果，成功即结束本轮，无需重复作答。'
      : '提交当前任务的唯一最终结构化结果，成功后无需最终正文。',
      parameters: { type: 'object', additionalProperties: true },
      isConcurrencySafe: () => agentRole(agent) === 'observer' && record(this.active.get(agent)?.input).observation_protocol === 2,
      output: { schema: { type: 'object' as const, additionalProperties: true }, render: () => [{ type: 'text' as const, text: '本轮结果已校验；业务应用与后续交付各有独立回执。' }] },
      execute: async (args: unknown, exec: import('@deepseek-ai/dsh-tools').ToolRunContext) => {
        const task = this.active.get(agent)
        if (!task || exec.agent !== agent || !task.current() || task.turn === undefined || task.liveTurn !== task.turn) throw new Error('当前没有有效的受托任务。')
        if (task.captured !== undefined || task.submitting) throw new Error('本任务已经提交。')
        if (task.guidance.size) throw new Error('已受理的新任务方向尚未进入本次决策；当前候选未提交。请先处理本步骤的纠偏消息，再提交完整最新结果。')
        attempts.set(exec, task)
        const input = record(task.input)
        if (agentRole(agent) === 'observer' && input.observation_protocol === 2) {
          const calls = this.stepCalls(agent,task,exec)
          const grouped = input.tasks !== undefined
          const ids = grouped ? Object.keys(record(input.tasks)) : [String(record(input.assignment).task_id ?? '1')]
          const reuse = new Set(ids.filter(id => record(grouped ? record(record(input.tasks)[id]).assignment : input.assignment).record_display === true))
          args = resolveObservationReferences(args,calls,ids,grouped,reuse,[...(task.observationCalls?.values() ?? [])])
        }
        const parsed = task.contract.safeParse(args)
        if (!parsed.success) {
          const violations = parsed.error.issues.map(issue => {
            let actual: unknown = args
            for (const part of issue.path) actual = actual && typeof actual === 'object' ? Reflect.get(actual, part) : undefined
            return `${issue.path.join('.') || 'value'}（字段路径）: expected（预期）=${String(record(issue).expected ?? issue.message)}; actual（实际类型）=${actual === null ? 'null（空）' : Array.isArray(actual) ? 'array（数组）' : typeof actual}; ${issue.message}`
          })
          if (record(input).observation_protocol === 2 && (Object.hasOwn(record(args),'finding_ref') ||
            Object.values(record(args)).some(value=>Object.hasOwn(record(value),'finding_ref')))) {
            violations.push('finding_ref（正文短引用）须对应同任务本步骤唯一有效的正文短标签，不能与直接正文同时填写。若引用正文超过2000字符，改填简短 finding（发现摘要）。其他情况可直接填正文，无需重复已执行动作。')
          }
          task.lastError = violations.join('; ')
          throw new ToolArgsError(violations)
        }
        staged.set(exec, { value: parsed.data, task, turn: task.turn })
        task.submitting = exec
        exec.concludeTurn()
        return { recorded: true }
      },
    }, 'report')
    ctx.tools.register(tool)
    ctx.on('agent/inbox/claimed', ({ message, turn }) => {
      const task = this.active.get(agent)
      task?.guidance.delete(String(message.id))
      if (task?.messages.has(String(message.id))) { task.turn = turn; task.completed = false; delete task.captured; delete task.terminal }
    })
    ctx.on('agent/pre-step', async (payload, next) => {
      const task = this.active.get(agent)
      if (task) { task.liveTurn = payload.turn; task.liveStep = payload.step }
      if (!task || task.turn !== payload.turn || !task.current() || task.errors >= 3) return { kind: 'reject' as const }
      if (task.captured !== undefined) {
        // 迟到上下文留给下个业务批次；本轮已经提交，不新增确认专用模型步骤。
        const scope = voiceScope(this.ctx.subagents.rootOf(agent))
        for (const message of payload.messages) {
          if (!scope) continue
          const value: DeferredInput = {child:String(agent.id),id:String(message.id),voice:scope.voice_session_id,epoch:scope.epoch,message,state:'pending'}
          task.deferred.push(value)
          appendPluginRecord(agent.session, 'plugin:asonai/agent-deferred-input', value)
        }
        return { kind: 'enter' as const, messages: [] }
      }
      task.attemptedStep = false
      return next()
    }, { prepend: true })
    // 工具目录在 pre-step（步骤前）之前组装，动态读取当前任务的同源结构。
    Object.defineProperty(tool, 'parameters', { get: () => {
      const task = this.active.get(agent)
      if (!task) return { type:'object',additionalProperties:false }
      const schema=modelSchema(task.contract),input=record(task.input)
      if (agentRole(agent)!=='observer' || input.observation_protocol!==2) return schema
      const hide = (raw:unknown) => {
        const value=record(raw),properties={...record(value.properties)}
        delete properties.finding_ref
        properties.finding={...record(properties.finding),description:'finding（发现正文）。本任务同文记录，普通展示一条正文时可省略本字段，由系统自动记录。另写摘要、异常通知或多条候选时填写；实时字幕使用 translations（逐句译文），显式空值表示无其他新发现。'}
        return {...value,properties}
      }
      if (input.tasks===undefined) return record(input.assignment).record_display===true ? hide(schema) : schema
      const properties=Object.fromEntries(Object.entries(record(schema.properties)).map(([id,value])=>[id,
        record(record(record(input.tasks)[id]).assignment).record_display===true ? hide(value) : value]))
      return {...schema,properties}
    }, configurable: false })
    ctx.tools.guard(exec => {
      if (exec.agent !== agent) return
      const task = this.active.get(agent)
      const definition = exec.parent ? exec.definition : ctx.tools.get(exec.name, agent)
      const capability = definition && capabilityOf(definition)
      const role = agentRole(agent)
      if (role && capability && !phaseAllows(role, task?.input, capability)) return '当前研究阶段只使用已授权证据，不能新增取证。'
      if (!task || !task.current()) return '当前任务已结束或过期。'
      if (role === 'observer' && capability && ['observation-action','observation-program','materials'].includes(capability) && this.stepCalls(agent,task,exec).length) return undefined
      return task.captured !== undefined || task.submitting !== undefined || task.errors >= 3 ? '当前任务已结束、正在提交确认或纠正预算已耗尽。' : undefined
    })
    ctx.on('tools/result', (exec, result) => {
      const active = this.active.get(agent)
      const attempt = attempts.get(exec)
      attempts.delete(exec)
      if (active && attempt === active && !exec.signal.aborted && active.current()) {
        active.attemptedStep = true
        if (result.isError) {
          active.errors++
          active.lastError = redactSensitive(result.error.message)
        }
      }
      if (active && exec.agent === agent && !result.isError && ['web_search', 'web_fetch'].includes(exec.name)) {
        active.evidence.operations.push({ type: 'client_tool_use', name: exec.name, call_id: String(exec.callId) })
        const value = record(result.value)
        const sources = exec.name === 'web_search' && Array.isArray(value.sources) ? value.sources
          : exec.name === 'web_fetch' && Number(value.statusCode) >= 200 && Number(value.statusCode) < 300
            && record(value.body).content ? [{ url: value.url }] : []
        for (const raw of sources) {
          const source = record(raw)
          try { if (['https:', 'http:'].includes(new URL(String(source.url)).protocol)) active.evidence.citations.push(source) } catch { /* 无效网址不是取证来源。 */ }
        }
        appendPluginRecord(agent.session, 'plugin:asonai/agent-evidence', { id: active.id,
          citations: [...active.evidence.citations], operations: [...active.evidence.operations] })
      }
      if (!staged.has(exec)) return
      const value = staged.get(exec); staged.delete(exec)
      const task = this.active.get(agent)
      if (task?.submitting === exec) delete task.submitting
      if (task && !result.isError && !exec.signal.aborted && task.current()) task.captured = value?.task === task && value.turn === task.turn ? value.value : undefined
    })
    ctx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      const task = this.active.get(agent)
      if (task && event.data.turn === task.turn) {
        task.terminal = record(event.data.reason)
        task.completed = task.terminal.kind === 'completed'
        if (!task.completed) delete task.captured
      }
    })
  }

  /** 宿主先落完整助手消息，随后才并行或串行执行同一批工具。 */
  private stepCalls(agent: Agent, task: ActiveTask, exec: ToolExecution) {
    if (!exec.toolStep || task.liveTurn !== task.turn) return []
    if (exec.parent && (!exec.definition || capabilityOf(exec.definition)!=='observation-program')) return []
    for (const event of agent.session.snapshotEvents().toReversed()) {
      if (event.type !== 'assistant/message') continue
      if (event.data.turn !== task.turn || event.data.step !== task.liveStep || event.data.interrupted) return []
      const calls = event.data.message.content.filter(block => block.type === 'tool-call')
      return calls.some(call => exec.parent ? call.id === exec.rootCallId && call.name === 'computer_run' : call.id === exec.callId && call.name === exec.name) ? calls : []
    }
    return []
  }
}
