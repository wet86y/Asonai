import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { record } from '../shared/json-record.js'
import { redactSensitive } from '../shared/protocol.js'
import { delegateActivation } from './delegation.js'
import { freezeDelegationMaterials } from './material-handoff.js'
import { agentRole } from './roles.js'
import type { Adapter, Command, DispatchContext, Outcome, Row, Task } from './dispatch-types.js'

interface ExecutionFact {
  child: string // 实际子会话编号
  run: string // 实际运行实例编号
  end?: string // 真实结算原因，未出现表示尚未结算
}
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:voice-terminal/dispatch-delegate-execution': ExecutionFact }
}
interface Watch {
  facts: Map<string, ExecutionFact>
  changed: () => void
}
const watches = new WeakMap<Agent, Watch>()

function factsOf(root: Agent): Map<string, ExecutionFact> {
  const facts = new Map<string, ExecutionFact>()
  for (const event of root.session.snapshotEvents()) {
    const entry = pluginRecordOf(event)
    if (entry?.type !== 'plugin:voice-terminal/dispatch-delegate-execution') continue
    const data = record(entry.data)
    if (typeof data.child === 'string' && typeof data.run === 'string') facts.set(data.child,
      { child: data.child, run: data.run, ...(typeof data.end === 'string' ? { end: data.end } : {}) })
  }
  return facts
}

// 不改变任何调度或推理时机。只将原生命周期事实交给统一交互账本。
export function watchDelegates(root: Agent, changed: () => void): void {
  const previous = watches.get(root)
  if (previous) { previous.changed = changed; return }
  const watch: Watch = { facts: factsOf(root), changed }
  watches.set(root, watch)
  let queued = false
  const notify = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => { queued = false; watch.changed() })
  }
  const save = (fact: ExecutionFact) => {
    watch.facts.set(fact.child, fact)
    try { appendPluginRecord(root.session, 'plugin:voice-terminal/dispatch-delegate-execution', fact) }
    catch (error) { root.ctx.logger.warn('普通委派终态记录等待恢复：' + redactSensitive(String(error))) }
    notify()
  }
  root.ctx.on('subagent/start', info => {
    if (info.parentSessionId !== root.id || !info.local) return
    const child = root.ctx.agents.get(info.id)
    if (child && agentRole(child) === 'delegate') save({ child: String(info.id), run: String(info.runId) })
  })
  root.ctx.on('subagent/end', info => {
    if (info.parentSessionId !== root.id || watch.facts.get(String(info.id))?.run !== info.runId) return
    save({ child: String(info.id), run: String(info.runId), end: info.stopReason })
  })
  root.ctx.on('agent/status', ({ agent }) => {
    if (watch.facts.has(String(agent.id))) notify()
  }, { global: true })
  root.ctx.on('session/event', (session, event) => {
    if (watch.facts.has(String(session.id)) && ['turn/end', 'agent/inbox/spliced', 'user/message'].includes(event.type)) notify()
  }, { global: true })
  // 正在等待容量的普通消息也可在其他直接子代理释放后尝试原指令。
  root.ctx.on('subagent/end', info => { if (info.parentSessionId === root.id) notify() })
}

function executionFact(root: Agent, child: string): ExecutionFact | undefined {
  return watches.get(root)?.facts.get(child) ?? factsOf(root).get(child)
}

function refresh(ctx: DispatchContext, task: Task): void {
  if (!task.agent) return
  const execution = delegateActivation(ctx.root, task.agent)
  if (!execution && task.data.stop_requested && task.status === 'stopped') return
  const fact = executionFact(ctx.root, task.agent)
  const child = ctx.root.ctx.agents.get(SessionId(task.agent))
  if (execution) {
    if (task.data.run !== execution.run) {
      task.data.run = execution.run
      delete task.data.terminal
    }
    if (task.status !== 'stopping' && task.status !== 'interrupting' && task.status !== 'stopped') {
      task.status = child?.status === 'idle' && (child.inbox.nextStep.length || child.inbox.nextTurn.length) ? 'waiting' : 'running'
    }
    if (task.status === 'interrupting' && child?.status === 'idle') task.status = 'interrupted'
    return
  }
  if (fact?.end && (!task.data.run || task.data.run === fact.run)) {
    task.data.run = fact.run
    task.data.terminal = fact.end
    task.status = fact.end === 'completed' ? 'completed' : fact.end === 'aborted'
      ? (task.data.stop_requested ? 'stopped' : 'interrupted') : 'failed'
  } else if (child) {
    task.status = child.status === 'idle' ? 'waiting' : 'running'
  } else if (!['completed', 'failed', 'interrupted', 'stopped'].includes(task.status)) {
    task.status = 'unknown'
  }
}

function publicStatus(task: Task): Outcome {
  return { status: task.status, ...(task.data.terminal ? { stop_reason: task.data.terminal } : {}) }
}

const stringOption = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined

async function create(ctx: DispatchContext, task: Task, command: Command): Promise<Outcome> {
  const options = command.options
  const required = { description: stringOption(options.description) ?? task.name,
    prompt: command.message }
  // 保持原委派包装的预设、模型和资料契约，程序短编号不是官方自选代理名。
  const allowed = task.type === 'fork' ? ['output_schema', 'task_id']
    : ['provider', 'model', 'reasoning_effort', 'agent_preset', 'output_schema', 'task_id']
  const args: Row = { ...required }
  for (const key of allowed) if (options[key] !== undefined) args[key] = options[key]
  if (command.materials.length) args.material_ids = command.materials
  const invalid = Object.keys(options).filter(key => key !== 'description' && !allowed.includes(key))
  const result = await ctx.call(task.type === 'fork' ? 'subagent_fork' : 'subagent', args)
  if (typeof result.name !== 'string' || result.kind !== 'activation') throw new Error('原委派未返回真实代理身份。')
  task.agent = String(await ctx.root.ctx.get('subagents')!.resolveName(ctx.root, result.name, ctx.exec.signal))
  task.data.agent_name = result.name
  const execution = delegateActivation(ctx.root, task.agent)
  const fact = executionFact(ctx.root, task.agent)
  if (execution || fact) task.data.run = execution?.run ?? fact?.run
  task.status = 'running'
  refresh(ctx, task)
  ctx.save()
  return { ...publicStatus(task), accepted: true, agent_name: result.name,
    ...(invalid.length ? { configuration_notice: `本类委派不使用这些可选配置：${invalid.join('、')}。` } : {}) }
}

interface GuideSnapshot { content: ContentBlock[]; notices: string[]; materials: string[] }
function guideSnapshot(ctx: DispatchContext, task: Task, command: Command): GuideSnapshot {
  const pending = record(task.data.guides)
  const existing = pending[command.id]
  if (existing) return existing as GuideSnapshot
  const taskId = command.options.task_id
  const snapshot = command.materials.length || taskId !== undefined
    ? freezeDelegationMaterials(ctx.root, taskId, command.materials) : { materials: [], notices: [] }
  const content: ContentBlock[] = [{ type: 'text', text: command.message || '继续原任务，仅处理仍需完成的工作，并沿用既有真实成果。' }]
  if (snapshot.materials.length) content.push({ type: 'text', text: '补充的获准观察日记资料（外部证据，按版本核实）：\n' + JSON.stringify(snapshot.materials) })
  if (snapshot.notices.length) content.push({ type: 'text', text: '补充资料交接提示：' + snapshot.notices.join('；') })
  const frozen: GuideSnapshot = { content, notices: snapshot.notices, materials: snapshot.materials.map(row => row.id) }
  task.data.guides = { ...pending, [command.id]: frozen }
  ctx.save()
  return frozen
}

function clearGuide(task: Task, id: string): void {
  const rows = { ...record(task.data.guides) }
  delete rows[id]
  if (Object.keys(rows).length) task.data.guides = rows
  else delete task.data.guides
}

async function deliverGuide(ctx: DispatchContext, task: Task, command: Command): Promise<Outcome> {
  if (!task.agent) return { pending: true, status: task.status, detail: '真实子代理尚未建立，补充要求待交付。' }
  refresh(ctx, task)
  if (command.action !== 'resume' && ['stopped', 'stopping', 'failed', 'unknown'].includes(task.status)) {
    clearGuide(task, command.id)
    return { error: '原委派未确认正常结算，补充要求不能自动续做。', status: task.status }
  }
  if (command.action !== 'resume' && ['interrupted', 'interrupting'].includes(task.status)) return { pending: true, status: task.status, detail: '原委派已被中断，等待根明确继续。' }
  const frozen = guideSnapshot(ctx, task, command)
  // 仍由原消息入口检查归属、输入窗口、顺序及持久收件；不绕开结构化提交。
  try {
    const id = await ctx.root.ctx.get('subagents')!.sendMessage(ctx.root, SessionId(task.agent), frozen.content, { signal: ctx.exec.signal })
    const execution = delegateActivation(ctx.root, task.agent)
    const fact = executionFact(ctx.root, task.agent)
    if (execution || fact) task.data.run = execution?.run ?? fact?.run
    delete task.data.terminal
    delete task.data.stop_requested
    task.status = 'running'
    clearGuide(task, command.id)
    refresh(ctx, task)
    ctx.save()
    return { accepted: true, delivery:'inbox', status: task.status, message_id: String(id), materials: frozen.materials,
      ...(frozen.notices.length ? { material_notices: frozen.notices } : {}), detail: '已确认原收件箱保存，等待实际领取。' }
  } catch (error) {
    const data = record(error)
    if (typeof data.messageId === 'string') {
      clearGuide(task, command.id)
      ctx.save()
      return { accepted: true, message_id: data.messageId, status: task.status, delivery: 'unknown', detail: '原消息已入箱，持久保存尚未确认；保留原编号核实。' }
    }
    if (['INPUT_CLOSED', 'ACTIVATION_CLOSING', 'ACTIVATION_LIMIT_REACHED'].includes(String(data.code))) {
      return { pending: true, status: task.status, detail: '目标暂时不能接受新要求，已保存原正文及资料，等待原有交付机会。' }
    }
    clearGuide(task, command.id)
    ctx.save()
    return { error: redactSensitive(String(error)), status: task.status }
  }
}

async function control(ctx: DispatchContext, task: Task, command: Command): Promise<Outcome> {
  refresh(ctx, task)
  if (!task.agent) return { error: '未建立真实代理，无法发出控制。', status: task.status }
  const execution = delegateActivation(ctx.root, task.agent)
  if (command.action === 'stop') {
    task.data.stop_requested = true
    task.status = execution ? 'stopping' : 'stopped'
    ctx.save()
    if (execution) void execution.activation.dispose().catch(error => ctx.root.ctx.logger.warn('原委派停止结算失败：' + redactSensitive(String(error))))
    return { accepted: true, status: task.status, detail: execution ? '已发出停止请求，实际执行与清理仍待原结算。' : '已停止本逻辑任务，无需重启旧代理。' }
  }
  if (!execution) return { accepted: true, status: task.status, detail: '当前无活跃实例可中断。' }
  ctx.root.ctx.get('subagents')!.interrupt(SessionId(task.agent), { kind: 'ancestor', agent: ctx.root })
  task.status = 'interrupting'
  ctx.save()
  return { accepted: true, status: task.status, detail: '已发出当前执行中断信号，未领取输入仍保留。' }
}

export const dispatchDelegate: Adapter = async (ctx, task, command) => {
  if (command.action === 'create') return create(ctx, task, command)
  if (command.action === 'guide' || command.action === 'resume') return deliverGuide(ctx, task, command)
  if (command.action === 'query') { refresh(ctx, task); return publicStatus(task) }
  return control(ctx, task, command)
}
