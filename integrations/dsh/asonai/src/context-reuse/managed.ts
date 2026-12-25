import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { inheritRequestView } from './request-view.js'
import { record } from '../shared/json-record.js'
import type { Json } from '../shared/protocol.js'

/** 自动材料按接收代理分开。重试复用同一逻辑步骤，不把临时正文写入宿主工作面。 */
export interface ManagedMaterial {
  id: string // 日记序号
  version: string // 发现版本
  task: string // 任务实例
  text: string // 当前证据
  slot?: string // 观察槽位
  time?: string // 记录时间
  spans?: {from:unknown; to:unknown}[] // 采集时段
}
interface Step {
  reminder?: string
  clarification?: string // 当前根执行范围的待答问题，仅当步可见。
  materials?: readonly ManagedMaterial[]
  notices?: readonly ManagedMaterial[] // 明确唤醒，独立于每个活动实例的最新预览。
  claim?: () => void
  emitted?: boolean
  tail?: ReturnType<typeof createUserMessage>
}
const steps = new WeakMap<Agent, Step>()
function state(agent: Agent): Step {
  const current = steps.get(agent)
  if (current) return current
  const value: Step = {}
  steps.set(agent, value)
  return value
}
export function setReminder(agent: Agent, reminder: string): void {
  state(agent).reminder = reminder
}
export function offerClarification(agent: Agent, snapshot: Json | undefined): void {
  const pending = record(snapshot)
  if (typeof pending.question === 'string' && pending.question) {
    const options = Array.isArray(pending.options) && pending.options.length ? pending.options : undefined
    state(agent).clarification = '【待答询问】' + JSON.stringify({ 问题: pending.question, 参考选项: options })
  }
}
export function currentMaterials(agent: Agent, requested: readonly string[] = []): readonly ManagedMaterial[] {
  const step = steps.get(agent)
  const active = step?.materials ?? []
  // 主动唤醒可能来自已结束的任务，只能按本步实际看到的编号显式补充。
  if (!step?.notices?.length || !requested.length) return active
  return [...active, ...step.notices.filter(row => requested.includes(row.id))]
}
function asMaterial(item: Json): ManagedMaterial | undefined {
  const d = record(item)
  if (typeof d.instance !== 'string' || !d.instance || typeof d.text !== 'string' || !Number.isSafeInteger(d.event_seq)) return
  return { task:d.instance, id:String(d.event_seq), version:String(d.finding_id ?? d.event_seq), text:d.text,
    slot:String(d.task_id ?? ''), time:String(d.recorded_at ?? ''),
    ...(Array.isArray(d.ranges) && d.ranges.length ? {spans:d.ranges.map(x=>({from:record(x).from,to:record(x).to}))} : {}) }
}

export function offerPreview(agent: Agent, rows: Json[], claim: () => void, notices: Json[] = []): void {
  const latest = new Map<string, ManagedMaterial>()
  for (const item of rows) {
    const row = asMaterial(item)
    if (!row) continue
    const prior = latest.get(row.task)
    if (!prior || Number(row.id) > Number(prior.id)) latest.set(row.task, row)
  }
  const step = state(agent)
  step.materials = [...latest.values()]
  // 已有正式通知正文的日记仍可按编号委派，本步无需再显示一遍。
  step.notices = notices.flatMap(item => {
    const row = asMaterial(item)
    return row ? [row] : []
  })
  step.materials = step.materials.filter(row => !step.notices?.some(n => n.task === row.task && n.id === row.id))
  step.claim = claim
}
export function confirmStep(agent: Agent): void {
  const step = steps.get(agent)
  if (!step?.emitted || !step.claim) return
  const claim = step.claim
  delete step.claim
  queueMicrotask(claim)
}
export function finishStep(agent: Agent): void {
  steps.delete(agent)
}
export function projectManaged(agent: Agent, options: GenerateOptions): GenerateOptions {
  const step = steps.get(agent)
  if (!step || options.purpose !== undefined || options.sessionId !== agent.id) return options
  if (!step.emitted) {
    const block = (row: ManagedMaterial, title: string) => ({type:'text' as const,
      text:title+'（外部资料，仅本步）：'+JSON.stringify({任务编号:row.slot,任务实例:row.task,记录序号:row.id,记录时间:row.time,采集范围:row.spans,发现:row.text})})
    const content = [
      ...(step.materials ?? []).map(row => block(row,'最新观察日记')),
    ]
    if (step.reminder) content.push({type:'text',text:step.reminder})
    if (step.clarification) content.push({type:'text',text:step.clarification})
    if (content.length) step.tail = createUserMessage({source:{kind:'user'},content})
    step.emitted=true
  }
  if (!step.tail || options.messages.includes(step.tail)) return options
  const messages = [...options.messages,step.tail]
  inheritRequestView(options.messages,messages)
  return {...options,messages}
}
