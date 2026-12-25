// 旧协议基线夹具。仅用于历史回执、旧观察工具及性能对照，不参与插件构建。
import { AsyncLocalStorage } from 'node:async_hooks'
import { record } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/json-record.js'
import { pendingReceipt } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/batch-continuation.js'
import { randomUUID } from 'node:crypto'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { operationFingerprint as approvalFingerprint } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/device-operation.js'
import type { JobId, JobOutcome, JobHandle } from '@deepseek-ai/dsh-jobs'
import type { Context } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/services.js'
import { redactSensitive, type Json } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/protocol.js'
import { bindingCallback } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/callbacks.js'
export function sendApprovalActivity(binding: Binding, activationId: string,
  activity: Extract<RuntimeActivity, { stream: 'approval' }>, signal?: AbortSignal): Promise<Record<string, Json>> {
  return bindingCallback(binding, '/api/internal/dsh-bridge/shadow.activity', {
    request_id: randomUUID(), voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
    epoch: binding.epoch, context_revision: binding.revision, activation_id: activationId,
    action_seq: ++binding.actionSeq, activity,
  }, signal)
}

import type { Binding } from './contracts.js'
import { RuntimeAuthorization } from './legacy-runtime-authorization.ts'
import { programAuthority } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/program-authority.js'
import { CATEGORY_LABELS, type AuthorizationCategory } from './legacy-categories.ts'
import { readContextMetadata, type ReadContextMetadata } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/read-context.js'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { 'voice-approval': 'voice-approval' }
}

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'
const MAX_PENDING = 8
const WAIT_MS = 120_000

function askBridgeApproval(binding: Binding, activationId: string, owner: string, additions: AuthorizationCategory[], toolName: string, reason: string,
  signal: AbortSignal, approvalId: string, voiceEligible = true, deviceId = binding.execution?.serverId ?? '', category?: ApprovalJob['category'], summary?: string): Promise<{outcome: ApprovalOutcome; leaseToken?: number}> {
  if (binding.state !== 'active' || binding.activationId !== activationId
      || signal.aborted || (binding.pendingApprovals?.size ?? 0) >= MAX_PENDING) {
    return Promise.resolve({outcome: 'cancelled'})
  }
  const pending = binding.pendingApprovals ??= new Map()
  const scoped = Boolean(category && deviceId && owner)
  const scope = scoped ? (additions.length
    ? `附加权限申请。主项：${CATEGORY_LABELS[category!]}。一并重申：${additions.map(c => CATEGORY_LABELS[c]).join('、')}。同意覆盖本轮本代理在此设备上的上述类别，连续同意仅延长主项。\n`
    : `同意后，本轮后台执行期间本代理可在此设备继续使用${CATEGORY_LABELS[category!]}${category === 'window_control' ? '（含后台输入及真实系统键鼠）' : ''}。\n`) : ''
  const text = (scope + redactSensitive(reason)).slice(0, 12000)
  // 设备与权限范围由主语音目录单独提供。
  const labels = category ? [category,...additions].map(key=>CATEGORY_LABELS[key]).join('、') : ''
  const brief = summary && scoped ? (additions.length ? '主项及附加权限：'+labels+'。' : '')+summary : ''
  const safe = brief && text===scope+reason && brief.length <= 280 && redactSensitive(brief)===brief && !/[\r\n]/.test(brief)
  const activity = { stream: 'approval' as const, item_id: 'approval-' + approvalId, approval_id: approvalId, tool_name: toolName,
    device_id: deviceId, ...(category ? { category } : {}) }
  return new Promise(resolve => {
    const abort = () => settle('cancelled')
    const timer = setTimeout(abort, WAIT_MS)
    timer.unref()
    const settle = (outcome: ApprovalOutcome, leaseToken?: number) => {
      if (!pending.delete(approvalId)) return false
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      const continuous = leaseToken !== undefined
      const authorization = binding.authorization!
      if (outcome === 'allowed-once' && scoped && category) {
        if (binding.activationId !== activationId || binding.state !== 'active' || signal.aborted
          || !authorization.canAttach(activationId, owner, deviceId, additions)) {
          outcome = 'cancelled'
        } else {
          // 先登记同意，再复核具体操作。观察过期等执行错误不撤销本轮权限。
          leaseToken ??= authorization.grantCurrent(activationId, owner, deviceId, category)
          for (const extra of additions) authorization.grantCurrent(activationId, owner, deviceId, extra)
        }
      } else if (outcome === 'rejected' && category) {
        for (const item of [category, ...additions]) authorization.forget(owner, deviceId, item)
      }
      const receipts = binding.approvalReceipts ??= new Map()
      const decision = outcome === 'allowed-once' && continuous ? 'allowed-until-silence' : outcome
      receipts.set(approvalId, { activationId, outcome, decision })
      if (receipts.size > 128) receipts.delete(receipts.keys().next().value!)
      const detail = outcome === 'allowed-once' ? '已同意申请' : outcome === 'rejected' ? '已拒绝本次操作' : '权限请求已取消或到期'
      void sendApprovalActivity(binding, activationId, {
        ...activity, decision, phase: outcome === 'allowed-once' ? 'completed' : 'failed',
        text: (text + '\n\n' + detail).slice(-12000),
      }).catch(() => undefined)
      resolve({outcome, ...(leaseToken === undefined ? {} : {leaseToken})})
      return true
    }
    const started = { ...activity, phase: 'started' as const, text,
      ...(binding.voiceApprovalBatches ? { voice_eligible: voiceEligible && !!safe, ...(safe ? {voice_summary:brief} : {}) } : {}) }
    pending.set(approvalId, { activationId, settle, deviceId, activity: started, ...(category ? { category } : {}),
      ...(additions.length ? { additions, owner } : {}) })
    signal.addEventListener('abort', abort, { once: true })
    void sendApprovalActivity(binding, activationId, started, signal)
      .then(receipt => { if (!['accepted', 'duplicate'].includes(String(receipt.result))) settle('cancelled') }, () => settle('cancelled'))
  })
}

interface ApprovalJobRecord {
  programReadOnly?: boolean // 只读子作业仅交付终态摘要，正文由脚本显式展示。
  done?: Promise<JobOutcome> // done（原作业终态），内部等待不消费宿主完成通知。
  waiters?: Set<ToolRunContext> // waiters（程序等待者），共享审批分别持有。
  deviceId?: string
  category?: ApprovalJob['category']
  handle?: JobHandle
  jobId: string
  approvalId: string
  approvalIds: string[]
  reserved: number
  requestId: string
  operationFingerprint: string
  owner: ToolRunContext['agent']
  status: 'waiting_approval' | 'running' | 'completed' | 'rejected' | 'cancelled' | 'failed'
  controller: AbortController
  result?: Record<string, Json>
  error?: string
  render?: ApprovalJob['render']
  readCall: Pick<ToolRunContext, 'name' | 'arguments' | 'callId'> // readCall（原调用来源；仅成功领取时用于正文复用）。
}

/** 待批作业沿用宿主的拥有者、取消、结果唤醒和作业审计。 */
export class ApprovalJobs {
  private readonly programRows = new WeakMap<ToolRunContext, Set<ApprovalJobRecord>>()
  private readonly operations = new Map<string, ApprovalJobRecord>()
  private readonly jobs = new Map<string, ApprovalJobRecord>()
  private readonly executionLanes = new Map<string, Promise<void>>()
  private readonly lane = new AsyncLocalStorage<{ key: string; dependants: Promise<unknown>[] }>()

  constructor(private readonly ctx: Context, private readonly binding: Binding) { binding.authorization ??= new RuntimeAuthorization() }

  progress(exec: ToolRunContext, event: Record<string, unknown>): boolean {
    const row = this.operations.get(approvalFingerprint([exec.agent?.id ?? null, exec.callId, exec.name]))
    if (!row?.handle || row.status !== 'running') return false
    if (typeof event.text === 'string') {
      if (event.phase === 'output') row.handle.append(event.text, {channel: event.channel === 'stderr' ? 'stderr' : 'stdout'})
      else row.handle.updateProgress(event.text)
    }
    return true
  }

  get active(): boolean {
    return [...this.jobs.values()].some(row => row.status === 'waiting_approval' || row.status === 'running')
  }

  cancel(): void {
    for (const row of this.jobs.values()) row.controller.abort()
    this.jobs.clear()
    this.operations.clear()
  }

  /** waitForProgram（程序内部等原作业），保留审批卡片和原始设备回执。 */
  async waitForProgram(exec: ToolRunContext, value: Record<string, Json>): Promise<Record<string, Json>> {
    const row = typeof value.job_id === 'string' ? this.jobs.get(value.job_id) : undefined
    const authority = programAuthority(exec)
    if (!row || !row.done || !this.programRows.get(exec)?.has(row) || row.owner !== exec.agent || !authority?.()) throw new Error('程序无权等待该审批作业。')
    const waiters = row.waiters ??= new Set()
    waiters.add(exec)
    const abort = () => {
      waiters.delete(exec)
      if (!waiters.size && row.readCall.callId === exec.callId) row.controller.abort()
    }
    exec.signal.addEventListener('abort', abort, { once: true })
    try {
      if (exec.signal.aborted) { abort(); exec.signal.throwIfAborted() }
      const cancelled = Promise.withResolvers<never>()
      const stopped = () => cancelled.reject(new Error('电脑程序已取消，原任务按编号核查。'))
      exec.signal.addEventListener('abort', stopped, { once: true })
      try { await Promise.race([row.done, cancelled.promise]) }
      finally { exec.signal.removeEventListener('abort', stopped) }
      if (!authority() || exec.signal.aborted) throw new Error('程序执行身份已失效。')
      if (row.status !== 'completed' || !row.result) throw new Error(row.error ?? `操作${row.status === 'rejected' ? '已拒绝' : '未完成'}，原作业 ${row.jobId}。`)
      return row.result
    } finally {
      waiters.delete(exec)
      exec.signal.removeEventListener('abort', abort)
    }
  }

  submit: SubmitApprovalJob = (exec, spec) => {
    const { agent, signal } = exec
    const admitted = exec.definition
    const nestedAuthority = programAuthority(exec)
    const { activationId, epoch } = this.binding
    if (!agent || !activationId || this.binding.state !== 'active' || signal.aborted) {
      throw new Error('审批作业所属执行已经结束。')
    }
    // 完全权限只豁免原有业务类别，不能代替申请系统管理员身份的明确意愿。
    const categories = [...new Set([spec.category, ...spec.additionalCategories ?? []])]
    const administrator = categories.includes('administrator_access')
    const unrestrictedMode = () => this.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'danger-full-access'
    const fullAccess = () => !administrator && unrestrictedMode()
    const allowedToAsk = () => {
      if (administrator && unrestrictedMode()) return true
      const policy = this.ctx.get('approval')
      return policy !== undefined && (policy.overrideOf(agent.session) ?? policy.config.policy ?? 'ask') === 'ask'
    }
    // 调用身份负责重试去重，参数摘要只防止同一调用换成另一项操作。
    // 同参的新调用必须重新执行，不能复用旧读取或旧写入的成功回执。
    const operation = approvalFingerprint([agent.id, exec.callId, spec.toolName])
    const operationFingerprint = approvalFingerprint([spec.operation, spec.deviceId ?? null, categories.map(category => category ?? null),
      ...(administrator ? [activationId, epoch, spec.toolName] : [])])
    const previous = this.operations.get(operation)
    if (previous) {
      if (previous.operationFingerprint !== operationFingerprint) throw new Error('同一工具调用编号不能用于不同操作。')
      return this.project(previous)
    }
    // 仅合并同一代理、激活和设备代次的相同在途申请。已结算的申请不能用于新调用。
    if (!nestedAuthority && spec.category === 'administrator_access' && spec.toolName === 'device_permission') {
      for (const row of this.jobs.values()) {
        if (row.owner === agent && row.operationFingerprint === operationFingerprint && !row.controller.signal.aborted
            && (row.status === 'waiting_approval' || row.status === 'running')) {
          this.operations.set(operation, row)
          return this.project(row)
        }
      }
    }
    const deviceId = spec.deviceId ?? this.binding.execution?.serverId ?? ''
    const initialFullAccess = fullAccess()
    const ordinary = spec.category !== 'administrator_access' && spec.requiresApproval === false && categories.length === 1
    const authorization = this.binding.authorization!
    authorization.beginActivation(activationId)
    const grants = categories.map(category => ({ category, token: authorization.effective(activationId, agent.id, deviceId, category) }))
    const required = initialFullAccess || ordinary ? [] : grants.filter(item => item.token === undefined)
    const selected = required[0]?.category && deviceId && agent.id && this.binding.handle?.agent === agent
      ? authorization.additions(activationId, agent.id, deviceId).selected : []
    // 工具声明顺序与主项无关。优先将新类别作为主项，已勾选的旧类别随同一笔询问结算。
    const primary = required.find(item => item.category && !selected.includes(item.category))?.category ?? required[0]?.category
    const additions = selected.filter(category => category !== primary)
    const missing = required.filter(item => !item.category || !additions.includes(item.category))
    const unrestricted = missing.length === 0
    if (!unrestricted && !allowedToAsk()) throw new Error('当前 DSH 执行权限需要本次审批，但审批策略未允许发起申请。')
    // 同一轮中尚未进入异步询问的请求也占用名额，复合操作一次预留全部所需位置。
    const reserved = [...this.jobs.values()].reduce((count, job) => count + job.reserved, 0)
    if (!unrestricted && (this.binding.pendingApprovals?.size ?? 0) + reserved + missing.length > MAX_PENDING) {
      throw new Error('当前待批申请数量达到上限，请先处理已有申请。')
    }
    const registry = this.ctx.get('jobs')
    if (!registry) throw new Error('当前 DSH 会话没有可用的作业服务。')
    if (selected.length) authorization.additions(activationId, agent.id, deviceId, [])
    const controller = new AbortController()
    const approvalIds = missing.map(() => randomUUID())
    const row: ApprovalJobRecord = {
      programReadOnly: Boolean(nestedAuthority) && spec.requiresApproval === false,
      approvalIds, reserved: missing.length,
      jobId: '', approvalId: approvalIds[0] ?? randomUUID(), requestId: spec.requestId ?? randomUUID(),
      operationFingerprint, owner: agent, status: unrestricted ? 'running' : 'waiting_approval', controller, render: spec.render,
      deviceId, ...(primary ? {category: primary} : spec.category ? {category: spec.category} : {}),
      readCall: { callId: exec.callId, name: exec.name, arguments: exec.arguments },
    }
    const lane = this.lane.getStore()
    const inheritsLane = lane && lane.key === spec.serialKey
    row.jobId = registry.start({
      kind: 'voice-approval', owner: agent.id, label: spec.toolName + (unrestricted ? ' 执行作业' : ' 审批作业'),
      toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      run: job => {
        row.handle = job
        job.updateProgress(unrestricted ? fullAccess() ? 'DSH 完全权限，正在执行' : spec.requiresApproval === false ? '普通权限，正在执行' : '本设备同类授权有效，正在执行' : '等待用户审批')
        const decisionTask = Promise.resolve().then(async (): Promise<ApprovalOutcome> => {
          row.reserved = 0
          if (controller.signal.aborted || signal.aborted || this.jobs.get(job.id) !== row || !(unrestricted || allowedToAsk())) return 'cancelled'
          const group = new AbortController()
          const waiting = AbortSignal.any([controller.signal, signal, group.signal])
          let refused: Exclude<ApprovalOutcome, 'allowed-once'> | undefined
          await Promise.all(missing.map(async (grant, index) => {
            const decision = await askBridgeApproval(this.binding, activationId, agent.id, index === 0 ? additions : [], spec.toolName, spec.reason,
              waiting, approvalIds[index]!, spec.voiceEligible, deviceId, grant.category, spec.voiceSummary)
            if (decision.outcome !== 'allowed-once') {
              refused ??= decision.outcome
              group.abort()
            } else {
              grant.token = decision.leaseToken
              if (index === 0) for (const item of required) {
                if (!item.category || !additions.includes(item.category)) continue
                item.token = authorization.effective(activationId, agent.id, deviceId, item.category)
                if (item.token === undefined) refused = 'cancelled'
              }
            }
          }))
          if (refused) {
            row.status = refused
            job.updateProgress(refused === 'rejected' ? '用户已拒绝审批' : '审批已取消或到期')
          } else if (missing.length) {
            row.status = 'running'
            job.updateProgress('已批准，等待执行')
          }
          return refused ?? 'allowed-once'
        })
        const dispatch = async (): Promise<JobOutcome> => {
          const outcome = await decisionTask
          if (this.jobs.get(job.id) !== row || signal.aborted || !(unrestricted || allowedToAsk())) {
            row.status = 'cancelled'
            return { status: 'killed', detail: '审批作业已取消' }
          }
          if (outcome === 'rejected') {
            row.status = 'rejected'
            return { status: 'failed', detail: '用户已拒绝审批' }
          }
          const valid = () => !controller.signal.aborted && !signal.aborted
            && (nestedAuthority ? nestedAuthority() : !admitted || (agent.ctx.tools.get(exec.name, agent) === admitted
              && (!exec.toolStep || exec.toolStep.agent === agent && exec.toolStep.declares(admitted))))
            && (fullAccess() || ordinary
            || !initialFullAccess && grants.every(({category, token}) => token === undefined
              ? category !== 'administrator_access' && allowedToAsk() : !!category && authorization.valid(deviceId, category, token, activationId, agent.id)))
            && this.binding.activationId === activationId && this.binding.epoch === epoch
            && this.binding.state === 'active'
          if (outcome !== 'allowed-once' || !valid()) {
            row.status = 'cancelled'
            return { status: 'killed', detail: '审批作业已取消、到期或失效' }
          }
          const execute = async () => {
            if (!valid()) return
            job.updateProgress('准入已确认，正在执行')
            return spec.execute(controller.signal, row.requestId, valid)
          }
          row.status = 'running'
          const value = await execute()
          if (!value) {
            row.status = 'cancelled'
            return { status: 'killed', detail: '派发前已取消或失效' }
          }
          this.holdCommand(agent, value.value ?? value)
          row.result = value
          row.status = 'completed'
          const receipt = this.project(row)
          const noticeOutcome = spec.projectNoticeOutcome?.(value)
          return { status: 'completed', result: JSON.stringify(noticeOutcome ? { ...receipt, outcome: noticeOutcome } : receipt) }
        }
        // 先保留原资源顺序，展示审批不等待前置操作。已在原调用占用的通道上时，持有至真实结算。
        const done = (inheritsLane ? dispatch() : this.executeInOrder(spec.serialKey, dispatch)).catch((error: unknown): JobOutcome => {
          row.status = 'failed'
          row.error = redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 3000)
          return { status: 'failed', detail: row.error }
        })
        row.done = done
        if (inheritsLane) lane.dependants.push(done)
        return { done, cancel: () => controller.abort() }
      },
    })
    this.operations.set(operation, row)
    this.jobs.set(row.jobId, row)
    if (nestedAuthority) {
      this.programRows.set(exec, new Set([row]))
      this.binding.programJob?.(exec, row.jobId)
    }
    return this.project(row)
  }

  /** 显式后台命令仍占用原通道。只观察真实结算，不调用会吞掉完成通知的作业等待入口。 */
  holdCommand(agent: NonNullable<ToolRunContext['agent']>, value: unknown): void {
    const lane = this.lane.getStore()
    const data = record(value)
    if (!lane || typeof data.jobId !== 'string' || !pendingReceipt(data)) return
    const id = data.jobId as JobId
    const registry = this.ctx.jobs
    if (!registry.list(agent.id).some(job => job.owner === agent.id && job.id === id && ['running', 'stopping'].includes(job.status))) return
    const finished = Promise.withResolvers<void>()
    const off = registry.events.subscribe({ owners: 'all' }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && event.job.id === id) { off(); finished.resolve() }
    })
    lane.dependants.push(finished.promise)
  }

  async executeInOrder<T>(key: string | undefined, execute: (queued: boolean) => Promise<T>): Promise<T> {
    if (!key) return execute(false)
    const previous = this.executionLanes.get(key)
    const dependants: Promise<unknown>[] = []
    const current = Promise.resolve(previous).then(() => this.lane.run({ key, dependants }, () => execute(Boolean(previous))))
    const release = async () => {
      // 审批获批后才可能派生后台命令。等待每一轮新增的实际执行，直至没有剩余依赖。
      while (dependants.length) await Promise.allSettled(dependants.splice(0))
    }
    const tail = current.then(release, release)
    this.executionLanes.set(key, tail)
    void tail.then(() => { if (this.executionLanes.get(key) === tail) this.executionLanes.delete(key) })
    return current
  }

  delivery(id: string, owner: ToolRunContext['agent'], notification = false) {
    const row = this.jobs.get(id)
    if (!row || row.owner !== owner || !row.result) return
    const content = notification && row.programReadOnly ? this.programEvidence(id,owner)
      : row.render?.(row.result) ?? [{ type: 'text' as const, text: JSON.stringify(this.project(row)) }]
    return { call: row.readCall, content, nested: pendingReceipt(row.result) || pendingReceipt(row.result.value), extra: undefined }
  }

  /** 程序的操作证据与普通作业完整原件分开，内部读取不自动进入模型正文。 */
  programEvidence(id: string, owner: ToolRunContext['agent']): import('@deepseek-ai/dsh-llm').ContentBlock[] {
    const row=this.jobs.get(id)
    if (!row || row.owner!==owner) return []
    if (row.programReadOnly) return [{type:'text' as const,text:JSON.stringify({job_id:id,request_id:row.requestId,status:row.status})}]
    return this.delivery(id,owner)?.content ?? [{type:'text' as const,text:JSON.stringify(this.project(row))}]
  }

  installResultTool(agentCtx: Context): void {
    const readings = new WeakMap<object, ReadContextMetadata>() // readings（本次已核对拥有者的成功读取元数据）。
    agentCtx.tools.register(defineTool({
      name: 'approval_job_result',
      description: '通过作业编号读取审批或异步工具状态与原始图文结果。相同图文仍在当前模型请求时复用原件并返回最新元数据。待批或运行中可继续独立工作，完成时会收到通知。',
      parameters: {
        job_id: { type: 'string', required: true, description: 'job_id（作业编号）：审批或异步工具返回的作业身份。' },
        force_reload: { type: 'boolean', description: 'force_reload（强制载入）：本次完整附带已保存的图文结果，不重新执行原作业。' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        presentationMeta: (args: object) => {
          const metadata = readings.get(args)
          return metadata ? { voice_read_context: { ...metadata } } : null
        },
        render: (_args: unknown, value: Record<string, Json>) => {
          const row = typeof value.job_id === 'string' ? this.jobs.get(value.job_id) : undefined
          return row?.result && row.render ? row.render(row.result)
            : [{ type: 'text' as const, text: JSON.stringify(value) }]
        },
      },
      projectContent: (exec, result) => {
        const id = (exec.arguments as { job_id?: unknown })?.job_id
        return !result.isError && typeof id === 'string' ? this.binding.toolJobs?.lookup(id, exec.agent)?.result?.content : undefined
      },
      execute: async (args, exec) => {
        readings.delete(args)
        const value = this.resultFor(args.job_id, exec)
        const suspended = this.binding.toolJobs?.lookup(args.job_id, exec.agent)
        const row = this.jobs.get(args.job_id)
        const metadata = suspended?.status === 'completed' && suspended.result && !suspended.result.isError
          ? readContextMetadata(suspended.exec.name, suspended.exec.arguments, suspended.result.content)
          : !suspended && row?.status === 'completed' && row.owner === exec.agent && row.result
            ? readContextMetadata(row.readCall.name, row.readCall.arguments,
              row.render ? row.render(row.result) : [{ type: 'text', text: JSON.stringify(value) }]) : undefined
        if (metadata) readings.set(args, metadata)
        return value
      },
    }))
  }

  private resultFor(jobId: string, exec: ToolRunContext): Record<string, Json> {
    const suspended = this.binding.toolJobs?.lookup(jobId, exec.agent)
    if (suspended) {
      const result = suspended.result
      const status = suspended.status ?? (suspended.exec.signal.aborted ? 'stopping' : 'running')
      return { job_id: jobId, status, ...(result ? { outcome: result.isError ? result.error.message : result.value } : {}) }
    }
    const row = this.jobs.get(jobId)
    if (!row || !exec.agent || row.owner !== exec.agent) throw new Error('未找到当前代理的审批作业。')
    return this.project(row)
  }

  private project(row: ApprovalJobRecord): Record<string, Json> {
    return {
      job_id: row.jobId, approval_id: row.approvalId, ...(row.approvalIds.length > 1 ? { approval_ids: row.approvalIds } : {}), request_id: row.requestId, status: row.status,
      ...(row.deviceId ? {device_id: row.deviceId} : {}), ...(row.category ? {category: row.category} : {}),
      ...(row.result ? { outcome: row.result } : {}),
      ...(row.error ? { error: row.error } : {}),
    }
  }
}
