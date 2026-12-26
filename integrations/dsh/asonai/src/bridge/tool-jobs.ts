import { ExecutionLanes } from './execution-lanes.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolve } from 'node:path'
import type { JobId, JobOutcome, JobHandle } from '@deepseek-ai/dsh-jobs'
import { ToolNotFoundError } from '@deepseek-ai/dsh-tools'
import type { ToolBatchInput, ToolExecutionInput, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline, type ScheduledToolDispatch } from '@deepseek-ai/dsh-tools/pipeline'
import type { Context } from '../shared/services.js'
import { digest } from '../shared/protocol.js'
import { bindJobs } from './job-controls/voice.js'
import { record } from '../shared/json-record.js'
import type { Binding } from './contracts.js'
import type { ExecutionTarget } from '../shared/execution.js'
import { executionPath } from './device-execution.js'
import { recordRootToolConclusion } from './context.js'
import { toolResultWakeEnabled } from '../shared/voice-scope.js'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { 'voice-tool': 'voice-tool' }
}

const controls = new Set(['job_list', 'job_output', 'job_kill', 'wait_agent', 'wake_task_list'])
const direct = new Set(['agent_create','agent_guide','agent_query','agent_control',
  'subagent', 'subagent_fork', 'screen_companion', 'research_tasks', 'propose_action',
  'task_status', 'execution_context', 'request_early_silence', 'wake_task_create', 'wake_task_update', 'wake_task_delete'])
const terminals = new Set(['return_shadow_result', 'finish_shadow_no_action'])
const maxWait = 2_147_483_647
const FOREGROUND_MS = 400 // FOREGROUND_MS（单次普通调用的前台等待毫秒数）。
const PROGRAM_FOREGROUND_MS = 1_000 // PROGRAM_FOREGROUND_MS（单次程序调用的前台等待毫秒数）。
export const isSystemCommand = (name: string) => name === 'pwsh' || name === 'bash' || name === 'host_command'

export function nativeResource(ctx: Context, exec: ToolRunContext, target?: ExecutionTarget): string | undefined {
  if (!exec.agent) return
  if (exec.name === 'plugin_manager') return 'profile'
  const args = record(exec.arguments)
  if (['read', 'read_image', 'write', 'edit'].includes(exec.name) && typeof args.file_path === 'string') {
    const path = target ? executionPath(target, args.file_path) : resolve(ctx.get('workingDirectory')?.get(exec.agent.session) ?? '.', args.file_path)
    return 'file:' + (target?.device_id ?? 'server') + ':' + (process.platform === 'win32' ? path.toLowerCase() : path)
  }
  if (isSystemCommand(exec.name)) return 'shell:' + (target?.device_id ?? 'server') + ':' + exec.agent.id
}

function failure(message: string): ToolExecutionResult {
  return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
}

interface Invocation {
  handle?: JobHandle
  owner: Agent
  exec: ToolRunContext
  controller: AbortController
  jobId?: JobId
  status?: 'completed' | 'failed' | 'cancelled'
  result?: ToolExecutionResult
  receipt: Promise<ToolExecutionResult>
  promoted?: { turn: number; step: number; id: string } // 自动后台回执的轮次、步骤和正式消息编号。
}

/** The Host owns jobs and completion delivery. The binding retains rich output and original call identity. */
export class VoiceToolJobs {
  private readonly calls = new Map<string, Invocation>()
  private stepCalls = new WeakMap<object, Map<string, Invocation>>()
  private readonly byId = new Map<string, Invocation>()
  private readonly running = new Set<Invocation>()

  readonly lanes:ExecutionLanes
  constructor(private readonly ctx: Context, private readonly binding: Binding) { this.lanes=new ExecutionLanes(ctx) }

  target(exec: ToolRunContext): ExecutionTarget | undefined { return this.binding.routedExecution?.target(exec) }

  /** 同一实际模型步骤内重试复用原调用，不同评估可能重复供应商工具编号。 */
  private callsFor(exec: ToolRunContext): Map<string, Invocation> {
    if (!exec.toolStep) return this.calls
    let calls = this.stepCalls.get(exec.toolStep)
    if (!calls) { calls = new Map(); this.stepCalls.set(exec.toolStep, calls) }
    return calls
  }

  progress(exec: ToolRunContext, event: Record<string, unknown>): boolean {
    const row = this.callsFor(exec).get(JSON.stringify([exec.agent?.id, exec.callId]))
    if (!row?.handle || row.result) return false
    if (typeof event.text === 'string') {
      if (event.phase === 'output') row.handle.append(event.text, {channel: event.channel === 'stderr' ? 'stderr' : 'stdout'})
      else row.handle.updateProgress(event.text)
    }
    return true
  }

  active(except?: ToolRunContext): boolean {
    return [...this.running].some(row => row.exec !== except)
  }

  lookup(id: string, owner: Agent | undefined) {
    const row = this.byId.get(id)
    return row && row.owner === owner ? row : undefined
  }

  forget(id: string): void {
    const row = this.byId.get(id)
    if (!row) return
    this.byId.delete(id)
    const key = JSON.stringify([row.owner.id, row.exec.callId])
    if (this.calls.get(key) === row) this.calls.delete(key)
  }

  published(owner: Agent | undefined, callId: string): boolean {
    const row = this.calls.get(JSON.stringify([owner?.id, callId]))
    return row?.jobId !== undefined && this.byId.get(row.jobId) === row
  }

  markPromoted(owner: Agent, callId: string, turn: number, step: number, id: string): void {
    const row = this.calls.get(JSON.stringify([owner.id, callId]))
    if (row?.jobId && this.byId.get(row.jobId) === row) row.promoted = { turn, step, id }
  }

  cancel(): void {
    for (const row of this.running) {
      if (!row.result && !row.jobId) row.controller.abort()
      if (!row.result && row.jobId) {
        // The retiring activation has no reader for a later completion notice.
        void this.ctx.jobs.wait(row.jobId, maxWait, row.owner.id).catch(() => undefined)
        row.controller.abort()
      }
    }
    this.byId.clear()
    this.calls.clear()
    this.stepCalls = new WeakMap()
    this.running.clear()
  }

  private settled(row: Invocation, result: ToolExecutionResult) {
    row.result = result
    row.status = row.exec.signal.aborted ? 'cancelled' : result.isError ? 'failed' : 'completed'
    this.running.delete(row)
    const key = JSON.stringify([row.owner.id, row.exec.callId])
    if (row.exec.toolStep && (!row.jobId || this.byId.get(row.jobId) !== row) && this.calls.get(key) === row)
      this.calls.delete(key)
  }

  run(exec: ToolRunContext, controller: AbortController, execute: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    const owner = exec.agent!
    const key = JSON.stringify([owner.id, exec.callId])
    const calls = this.callsFor(exec)
    const prior = calls.get(key)
    if (prior) return prior.exec.name === exec.name && digest(prior.exec.arguments) === digest(exec.arguments)
      ? (prior.result ? Promise.resolve(prior.result) : prior.receipt) : Promise.resolve(failure('同一调用编号不能更换工具或参数。'))
    const receipt = Promise.withResolvers<ToolExecutionResult>()
    const row: Invocation = { owner, exec, controller, receipt: receipt.promise }
    calls.set(key, row)
    this.calls.set(key, row)
    this.running.add(row)
    void this.start(row, execute).then(receipt.resolve, (error: unknown) => {
      const result = failure(error instanceof Error ? error.message : String(error))
      this.settled(row, result)
      receipt.resolve(result)
    })
    return row.receipt
  }

  private async start(row: Invocation, invoke: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    const { owner, exec, controller } = row
    const jobs = this.ctx.jobs
    if (terminals.has(exec.name) || direct.has(exec.name)) {
      const result = await invoke()
      this.settled(row, result)
      return result
    }
    const id = jobs.start({
      kind: 'voice-tool', owner: owner.id, label: exec.name, toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
      run: job => { row.handle = job; return ({
        cancel: () => controller.abort(),
        done: Promise.resolve().then(invoke).then((result): JobOutcome => {
          if (exec.signal.aborted) {
            this.settled(row, failure('原工具作业已取消。'))
            return { status: 'killed' }
          }
          this.settled(row, result)
          if (result.isError) return { status: 'failed', detail: result.error.message }
          const text = result.content.map(block => block.type === 'text' ? block.text : '').filter(Boolean).join('\n')
          return { status: 'completed', result: text }
        }).catch((error: unknown): JobOutcome => {
          const message = error instanceof Error ? error.message : String(error)
          this.settled(row, failure(message))
          return exec.signal.aborted ? { status: 'killed' } : { status: 'failed', detail: message }
        }),
      }) },
    })
    row.jobId = id
    const budgetMs = exec.name === 'computer_run' || exec.name === 'workflow' || this.binding.programToolNames?.has(exec.name)
      ? PROGRAM_FOREGROUND_MS : FOREGROUND_MS
    await jobs.wait(id, budgetMs, owner.id)
    // 宿主先提交终态再释放等待者。检查与发布之间无异步间隙。
    if (row.result) {
      jobs.remove(id, owner.id)
      return { ...row.result, meta: { ...record(row.result.meta), voice_job: { phase: 'foreground', budget_ms: budgetMs } } }
    }
    if (controller.signal.aborted) return failure('原工具作业已取消。')
    this.byId.set(id, row)
    const target = this.binding.routedExecution?.target(exec)
    const value = { status: 'running', job_id: id, tool: exec.name,
      ...(target ? {device_id: target.device_id, workspace_id: target.workspace_id} : {}) }
    return { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }],
      meta: { voice_job: { phase: 'promoted', budget_ms: budgetMs } } }
  }
}

/** The original preparation, guards, execution, rich projections and post-policy run once per real invocation. */
class SuspendedPipeline extends ToolExecutionPipeline {
  private readonly controllers = new WeakMap<ToolRunContext, AbortController>()
  private readonly delivered = new WeakSet<ToolRunContext>()
  constructor(private readonly host: Context, private readonly jobs: VoiceToolJobs, batch: ToolBatchInput,
    private readonly lanes: ExecutionLanes, private readonly root: boolean) {
    // 准入同时绑定模型步骤、代理和实际定义，队列等待期间始终复查当前注册对象。
    const owner = batch.agent
    const admitted = new Map((batch.toolStep?.declarations ?? host.tools.getAll(owner)).map(tool => [tool.name, tool]))
    const lookup = (name: string) => {
      const tool = admitted.get(name)
      return tool && host.tools.get(name, owner) === tool ? tool : undefined
    }
    super(host, {
      get: (name, scope, step) => {
        const tool = scope === owner ? lookup(name) : undefined
        return tool && (!step || step.agent === owner && step.declares(tool)) ? tool : undefined
      },
      reject: exec => exec.agent === owner && (!exec.toolStep || exec.toolStep.agent === owner) && lookup(exec.name)
        ? undefined : new ToolNotFoundError(exec.name, [...admitted.keys()].filter(name => lookup(name))),
    })
  }

  private async invoke(exec: ToolRunContext): Promise<ToolExecutionResult> {
    // 根直接派发的命令各自持有进程和工作目录。父程序、子代理及文件操作沿用原通道。
    if (this.root && !exec.parent && isSystemCommand(exec.name)) return this.executePrepared(exec, false)
    const resource = nativeResource(this.host, exec, this.jobs.target(exec))
    const execute = (queued: boolean) => this.executePrepared(exec, queued)
    return this.lanes && resource ? this.lanes.executeInOrder(resource, execute) : execute(false)
  }

  private async executePrepared(exec: ToolRunContext, queued: boolean): Promise<ToolExecutionResult> {
    let dispatch: ScheduledToolDispatch
    if (queued) {
      // A conflicting operation released its lane. Reapply current guards and approval to the frozen call.
      const prepared = await super.prepare(exec)
      exec = prepared.exec
      dispatch = prepared.kind === 'dispatch' ? await super.dispatch(exec) : prepared
    } else dispatch = await super.dispatch(exec)
    const result = await super.complete(exec, dispatch)
    if (!result.isError && (!this.root || exec.parent) && (exec.name === 'pwsh' || exec.name === 'bash'))
      this.lanes?.holdCommand(exec.agent!, result.value)
    return result
  }

  override async prepare(input: ToolExecutionInput) {
    if (controls.has(input.name)) return super.prepare(input)
    const controller = new AbortController()
    const prepared = await super.prepare({ ...input,
      signal: AbortSignal.any([controller.signal, input.signal]) })
    if (prepared.kind === 'dispatch') this.controllers.set(prepared.exec, controller)
    return prepared
  }

  override async dispatch(exec: ToolRunContext): Promise<ScheduledToolDispatch> {
    const controller = this.controllers.get(exec)
    if (!controller) return super.dispatch(exec)
    this.delivered.add(exec)
    const result = await this.jobs.run(exec, controller, () => this.invoke(exec))
    return { kind: 'final-result', result }
  }

  override complete(exec: ToolRunContext, outcome: ScheduledToolDispatch): Promise<ToolExecutionResult> {
    return this.delivered.delete(exec) ? Promise.resolve(outcome.result) : super.complete(exec, outcome)
  }
}

export class VoiceToolExecutor {
  constructor(private readonly host: Context, private readonly binding: Binding, private readonly jobs: VoiceToolJobs) {
  }
  async execute(input: ToolBatchInput) {
    // Internal native redispatch (including a granted call) already belongs to its original job.
    if (!input.log || !input.agent || this.binding.state !== 'active') throw new Error('语音工具批次的任务绑定已失效。')
    bindJobs(input.agent, this.binding)
    const root = input.agent === this.binding.handle?.agent
    const execution = this.binding.executionId
    const pipeline = new SuspendedPipeline(this.host, this.jobs, input, this.jobs.lanes, root)
    const result = await executeToolBatch(input, pipeline)
    if (!root || input.agent !== this.binding.handle?.agent || execution !== this.binding.executionId) return result
    // 只认本次受管作业的自动转后台回执。显式后台、混合结果及错误仍交给模型。
    // 宿主在自然收尾前会领取已经入箱的有效消息，空闲后由原作业终态直接续接。
    const waiting = Boolean(execution && this.binding.continuous && !result.concluded && !input.signal.aborted
        && !result.additionalContexts.length && result.results.length > 0
        && result.results.every(({ result: item }) => !item.isError && record(record(item.meta).voice_job).phase === 'promoted')
        && toolResultWakeEnabled(input.agent))
    this.binding.waitingForTool = waiting
    recordRootToolConclusion(this.binding, waiting || result.concluded)
    return waiting ? { ...result, concluded: true } : result
  }
}
