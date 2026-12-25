import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ResearchMaterial } from '../shared/research-materials.js'
import { record } from '../shared/json-record.js'
import type { Adapter, Command, DispatchContext, Outcome, Row, Task } from './dispatch-types.js'

/** 研究任务与卡片仍由研究服务持有，统一调度只保存其关联。 */
export interface ResearchDispatchState {
  id: string // 研究运行编号
  title?: string // 卡片标题
  card: string // 稳定卡片编号
  session: string // 实际研究代理会话
  kind: string // 研究类型
  status: string // 真实业务状态
  query: string // 本轮方向
  revision?: number // 已发布卡片修订
  guidable: boolean // 原业务当前可受理指导
  executing: boolean // 当前执行器尚未释放
}

export interface ResearchDispatchPort {
  read(id: string): ResearchDispatchState | undefined
  list?(): ResearchDispatchState[]
  capture(paths: string[], exec: ToolRunContext, device?: string): Promise<ResearchMaterial[] | undefined>
  continue(request: string, input: Row, sources: ResearchMaterial[] | undefined): Promise<Row>
}

const ports = new WeakMap<Agent, ResearchDispatchPort>()
const watchers = new WeakMap<Agent, () => void>()
const scheduled = new WeakSet<Agent>()

export function watchResearch(root: Agent, changed: () => void): void { watchers.set(root, changed); researchChanged(root) }
export function listResearch(root: Agent): ResearchDispatchState[] { return ports.get(root)?.list?.() ?? [] }

export function bindResearchDispatch(root: Agent, port: ResearchDispatchPort): () => void {
  ports.set(root, port)
  researchChanged(root)
  return () => { if (ports.get(root) === port) ports.delete(root) }
}

/** 在原业务步骤和结算处发出信号，不等待根的后续管理操作。 */
export function researchChanged(root: Agent): void {
  if (!watchers.has(root) || scheduled.has(root)) return
  scheduled.add(root)
  queueMicrotask(() => {
    scheduled.delete(root)
    watchers.get(root)?.()
  })
}

function updateTask(task: Task, value: Row, port?: ResearchDispatchPort): Row {
  const id = String(value.id ?? task.data.research_task ?? '')
  if (!id) throw new Error('研究任务未返回运行编号。')
  if (task.data.research_task !== id) delete task.agent
  task.data.research_task = id
  const state = port?.read(id)
  const card = state?.card ?? value.card
  if (typeof card === 'string') task.data.card = card
  const status = state?.status ?? value.status
  if (typeof status === 'string') task.status = status
  if (state?.session) task.agent = state.session
  const kind = state?.kind ?? value.kind
  if (typeof kind === 'string') task.data.kind = kind
  if (kind === 'detailed') task.type = 'research'
  return { card_id: task.data.card, research_kind: task.data.kind,
    ...(state?.revision === undefined ? {} : { card_revision: state.revision }),
    ...(state ? { executing: state.executing } : {}) }
}

function kindFor(task: Task, command: Command): string {
  return command.action === 'guide' && command.options.upgrade === true || task.type === 'research' ? 'detailed' : 'temporary'
}

function inputFiles(command: Command): Row {
  return { ...(command.materials.length ? { files: command.materials } : {}),
    ...(typeof command.options.device_id === 'string' ? { device_id: command.options.device_id } : {}) }
}

interface Progress extends Row {
  text_delivered?: boolean // 指导正文已受理
  captured?: boolean // 已按原执行环境捕获资料
  sources?: ResearchMaterial[] // 已授权附件引用及版本
  resumed?: boolean // 原任务已重试
  followup?: Row // 已冻结的续研业务输入
  followed?: boolean // 已新建同卡续研运行
}

function progressFor(task: Task, command: Command): Progress {
  const all = record(task.data.commands)
  const progress = record(all[command.id]) as Progress
  all[command.id] = progress
  task.data.commands = all
  return progress
}

async function getState(ctx: DispatchContext, task: Task, port?: ResearchDispatchPort): Promise<Row> {
  const id = task.data.research_task
  if (typeof id !== 'string') throw new Error('当前逻辑任务尚未绑定研究运行。')
  const state = port?.read(id)
  if (state) return { ...state }
  if (port) throw new Error('研究运行不属于当前根会话及语音代次。')
  return record((await ctx.call('research_tasks', { action: 'status', id }, 'status')).task)
}

export const dispatchResearch: Adapter = async (ctx, task, command): Promise<Outcome> => {
  const port = ports.get(ctx.root)
  if (command.action === 'create') {
    const query = command.message.trim()
    if (!query) return { error: '创建研究需要研究目标。' }
    if (command.options.card_id !== undefined) return { error: '新任务独立建立；同卡续研请管理原任务。' }
    const args = { action: 'start', title: task.name.slice(0, 200) || query.slice(0, 200), query, kind: kindFor(task, command),
      ...(task.type === 'presearch' && !command.materials.length && command.options.reasoning_effort !== 'low' ? { web_only: true } : {}),
      ...(task.type === 'research' && typeof command.options.first === 'string' && command.options.first.trim()
        ? { first: command.options.first.trim() } : {}),
      ...inputFiles(command) }
    const created = record((await ctx.call('research_tasks', args, 'create')).task)
    return updateTask(task, created, port)
  }

  let value = await getState(ctx, task, port)
  let result = updateTask(task, value, port)
  if (command.action === 'query') {
    if (command.options.subscribe === true) {
      const subscription = await ctx.call('research_tasks',{action:'wait',id:task.data.research_task},'subscribe')
      // 订阅时状态可能已变，暂停也不会登记新订阅，不能据此宣称已结算。
      const snapshot = record(subscription.task)
      if (snapshot.id === task.data.research_task) result = updateTask(task, snapshot, port)
      const settled = ['completed','failed','cancelled','interrupted'].includes(task.status)
      const wait = subscription.wait ?? (task.status === 'paused' ? '已暂停' : settled ? '已结算' : '待核实')
      return {...result, wait}
    }
    return result
  }
  if (command.action === 'interrupt') return { ...result, error: '研究服务没有保留运行位置的中断操作；需要停止时可使用 stop（停止）。' }
  if (command.action === 'stop') {
    const stopped = record((await ctx.call('research_tasks', { action: 'cancel', id: task.data.research_task }, 'cancel')).task)
    return updateTask(task, stopped, port)
  }

  const progress = progressFor(task, command)
  if (progress.followed) return result

  if (command.action === 'resume' && !progress.resumed && ['cancelled', 'failed', 'interrupted'].includes(task.status)) {
    if (command.options.retry !== true) return { ...result, error: '原研究已停止或失败；需明确选择按原输入重试（options.retry）。' }
    value = record((await ctx.call('research_tasks', { action: 'retry', id: task.data.research_task }, 'retry')).task)
    result = updateTask(task, value, port)
    progress.resumed = true
    ctx.save()
    if (!command.message.trim() && !command.materials.length) return result
  }

  const message = command.message.trim()
  const upgrade = task.data.kind !== 'detailed' && kindFor(task, command) === 'detailed'
  const needsText = Boolean(message) && !progress.text_delivered
  if (task.status === 'running' && task.data.kind === 'detailed' && needsText && value.guidable !== false && !upgrade) {
    try {
      const receipt = await ctx.call('research_tasks', { action: 'guide', id: task.data.research_task, query: message + (command.materials.length ? '\n新增资料尚未交付，依赖资料的结论请留待核对。' : '') }, 'guide')
      if (receipt.accepted !== true || receipt.delivery !== 'next_step') return { ...result, pending: true, message: '研究指导尚未实际投递。' }
      progress.text_delivered = true
      if (typeof receipt.message_id === 'string') progress.message_id = receipt.message_id
      ctx.save()
    } catch (error) {
      const latest = port?.read(String(task.data.research_task))
      if (!latest || latest.guidable) throw error
      result = updateTask(task, { ...latest }, port)
    }
  }

  // 资料和目标分开记录：文本已受理时不用等待文档捕获，也不重复投递。
  if (command.materials.length && !progress.captured && port) {
    const device = typeof command.options.device_id === 'string' ? command.options.device_id : undefined
    try {
      const sources = await port.capture(command.materials, ctx.exec, device)
      if (sources) progress.sources = sources
    } catch (error) {
      progress.material_error = error instanceof Error ? error.message : '附加资料尚不可用'
    }
    progress.captured = true
    ctx.save()
  }

  if (progress.message_id) result.message_id = progress.message_id
  if (progress.text_delivered) result.delivery = 'next_step'
  if (progress.material_error) result.material_error = progress.material_error
  else if (command.materials.length) result.materials_status = '待随原卡续研交付'
  const remaining = (Boolean(message) && !progress.text_delivered) || (command.materials.length > 0 && !progress.material_error) || upgrade
  if (!remaining && command.action === 'guide') return { ...result, delivery: 'next_step' }
  if (!remaining && progress.resumed) return result
  if (['cancelled', 'failed', 'interrupted'].includes(task.status)) {
    return { ...result, error: '原研究已停止或失败；可继续原任务。' }
  }
  if (['accepted_pending', 'unknown'].includes(task.status)) {
    return { ...result, pending: true, message: '原研究结果尚待核对，补充要求已保留。' }
  }
  if (task.status !== 'completed') {
    return { ...result, pending: remaining, message: remaining ? '补充要求已保留，待原研究可接收或正常结算后继续。' : '原研究正在执行。' }
  }

  // 原业务正常结算后使用原卡片、原修订和既有续研入口。
  const card = task.data.card
  if (typeof card !== 'string') return { ...result, error: '原研究未返回可续接卡片。' }
  const current = port?.read(String(task.data.research_task))
  const revision = current?.revision ?? (await ctx.call('research_cards', { action: 'read', id: card }, 'card')).revision
  const query = needsText && !progress.text_delivered ? message
    : command.materials.length ? '结合本次补充资料核查并完善原研究结论。'
      : message || String(value.query ?? task.name)
  const args = progress.followup ?? { action: upgrade ? 'upgrade' : 'continue', id: card, revision, query, ...(progress.material_error ? {} : inputFiles(command)) }
  progress.followup = args
  ctx.save()
  const continued = record((port && progress.captured
    ? await port.continue(`dispatch:${task.id}:${command.id}:continue`, args, progress.sources)
    : await ctx.call('research_tasks', args, 'continue')).task)
  progress.followed = true
  return {...updateTask(task, continued, port),...(progress.material_error ? {material_error:progress.material_error} : {}),
    ...(command.materials.length && !progress.material_error ? {materials_status:'已交续研准备，尚未确认读取'} : {})}
}
