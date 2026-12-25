/** 委派时的资料快照。只从父代理实际可见的原件选择，子代理单独持有。 */
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { currentMaterials } from '../context-reuse/managed.js'
import { record } from '../shared/json-record.js'
import { voiceBoundaryData } from '../shared/voice-session-boundary.js'

export interface DelegationMaterial { id: string; version: string; task: string; text: string }
export interface DelegationSnapshot { materials: DelegationMaterial[]; notices: string[] }
type MaterialIdentity = Omit<DelegationMaterial, 'text'>
const RECORD = 'plugin:voice-terminal/delegation-materials' as const
const SOURCE = 'plugin:voice-delegation-materials' as const
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:voice-terminal/delegation-materials': { child: string; parent: string; items: MaterialIdentity[]; notices: string[] } }
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'plugin:voice-delegation-materials': { kind: typeof SOURCE; child: string; parent: string; items: MaterialIdentity[]; notices: string[] } }
}

const key = (row: MaterialIdentity) => JSON.stringify([row.task, row.id, row.version])
const identity = ({ id, version, task }: DelegationMaterial): MaterialIdentity => ({ id, version, task })
function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return record(value)
  try { return record(JSON.parse(value)) } catch { return {} }
}

/** 只认可真正配对的日记查询工具结果，不解释普通文本、图片短引用或压缩摘要。 */
export function visibleDelegationMaterials(messages: readonly Message[], ownIds?: ReadonlySet<string>): DelegationMaterial[] {
  const calls = new Set<string>(), rows: DelegationMaterial[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      calls.clear()
      const seen = new Set<string>()
      for (const part of message.content) {
        if (part.type !== 'tool-call') continue
        if (seen.has(part.id)) calls.delete(part.id)
        else if (part.name === 'recall_observation' && parseJson(part.arguments).material === 'diary') calls.add(part.id)
        seen.add(part.id)
      }
    } else if (message.role === 'tool') {
      if (!calls.delete(message.toolCallId) || message.isError || ownIds && !ownIds.has(message.id)) continue
      for (const part of message.content) {
        if (part.type !== 'text') continue
        const items = record(parseJson(part.text)['观察日记（外部资料）']).items
        if (!Array.isArray(items)) continue
        for (const item of items) {
          const row = record(item)
          if (typeof row.instance !== 'string' || typeof row.event_seq !== 'number' || !Number.isSafeInteger(row.event_seq) || row.event_seq < 1 || typeof row.text !== 'string') continue
          const id = String(row.event_seq)
          const ranges = Array.isArray(row.ranges) ? row.ranges.map(span => {
            const value = record(span)
            return { from: value.from, to: value.to }
          }) : []
          rows.push({ task: row.instance, id, version: String(row.finding_id ?? row.event_seq), text: JSON.stringify({
            观察目标: row.focus, 记录时间: row.recorded_at, 采集时间: ranges, 观察发现: row.text,
          }) })
        }
      }
    } else if (message.role === 'user' && message.source.kind === SOURCE && (!ownIds || ownIds.has(message.id))) {
      for (const part of message.content) {
        if (part.type !== 'text') continue
        const row = parseJson(part.text)
        if (typeof row.id !== 'string' || typeof row.version !== 'string' || typeof row.task !== 'string' || typeof row.text !== 'string') continue
        const value = { id: row.id, version: row.version, task: row.task, text: row.text }
        if (message.source.items.some(item => key(item) === key(value))) rows.push(value)
      }
    }
  }
  return rows
}

function parentVisibleMaterials(agent: Agent): { visible: DelegationMaterial[]; carried: DelegationMaterial[] } {
  const session = agent.session, events = session.snapshotEvents()
  const boundary = events.findLast(event => voiceBoundaryData(event) !== undefined)
  const messages: Message[] = []
  const ownIds = new Set<string>()
  for (const seq of session.surface.nodes) {
    if (boundary && Number(seq) < Number(boundary.seq)) continue
    const event = session.eventAt(seq)
    const message = event && session.deriveEventMessage(event)
    if (!message) continue
    messages.push(message)
    if (Number(seq) >= Number(session.inheritedEventCount)) ownIds.add(message.id)
  }
  const granted = new Set<string>()
  for (const event of events) {
    if (boundary && Number(event.seq) < Number(boundary.seq)) continue
    const entry = pluginRecordOf(event)
    if (entry?.type !== RECORD) continue
    const value = entry.data as {child: string; items: MaterialIdentity[]}
    if (value.child === session.id) for (const item of value.items) granted.add(key(item))
  }
  // 继承的父历史可以包含其他任务；只有自己的查询或正式交接授权可再次转交。
  const own = visibleDelegationMaterials(messages, ownIds)
  const carried = granted.size ? visibleDelegationMaterials(messages).filter(row => granted.has(key(row))) : []
  return { visible: [...own, ...carried], carried }
}

export function selectDelegationMaterials(active: readonly DelegationMaterial[], visible: readonly DelegationMaterial[], task: string | undefined, requested: readonly string[], requestedTask?: string): DelegationSnapshot {
  const candidates = new Map([...active, ...visible].map(row => [key(row), row]))
  const selected = new Map<string, DelegationMaterial>()
  const notices: string[] = []
  // 自动交接当前关联任务的最新预览，不自动携带全部历史查询页。
  const latest = task ? active.filter(row => row.task === task).reduce<DelegationMaterial | undefined>(
    (prior, row) => !prior || Number(row.id) > Number(prior.id) ? row : prior, undefined) : undefined
  if (latest) selected.set(key(latest), latest)
  else if (requestedTask) notices.push(`关联任务 ${requestedTask} 当前没有可自动交接的日记。`)
  for (const id of requested) {
    const matches = [...candidates.values()].filter(row => row.id === id && (!requestedTask || row.task === requestedTask))
    if (matches.length !== 1) {
      notices.push(`资料 ${id} 无法唯一对应父代理当前获准日记。`)
      continue
    }
    selected.set(key(matches[0]!), matches[0]!)
  }
  return { materials: [...selected.values()].map(row => ({ ...row })), notices }
}

export function freezeDelegationMaterials(agent: Agent, task: unknown, requested: unknown): DelegationSnapshot {
  const notices: string[] = []
  if (task !== undefined && (typeof task !== 'string' || !task.trim())) notices.push('task_id（观察任务实例编号）无效。')
  if (requested !== undefined && (!Array.isArray(requested) || requested.some(value => typeof value !== 'string' || !value.trim()))) {
    notices.push('material_ids（补充日记资料编号）中有无法识别的编号。')
  }
  const specifiedTask = typeof task === 'string' && task.trim() ? task : undefined
  if (task !== undefined && !specifiedTask) return { materials: [], notices }
  const requestedIds = Array.isArray(requested) ? requested.filter((value): value is string => typeof value === 'string' && !!value.trim()) : []
  const currentTask = agent.ctx.get('voiceAgentTasks')?.currentTask(agent) ?? agent.ctx.get('voiceAgentTasks')?.taskOwner(agent)?.id
  const grant = specifiedTask ?? currentTask
  if (!grant && !requestedIds.length) return { materials: [], notices }
  const active = currentMaterials(agent, requestedIds).map(row => ({ ...identity(row), text: JSON.stringify({
    任务编号: row.slot, 记录时间: row.time, 采集范围: row.spans, 观察发现: row.text,
  }) }))
  let history: ReturnType<typeof parentVisibleMaterials> = {visible: [], carried: []}
  if (requestedIds.length || grant && !active.some(row => row.task === grant)) {
    try { history = parentVisibleMaterials(agent) }
    catch { notices.push('父代理已读日记暂无法核对，原委派继续。') }
  }
  const selected = selectDelegationMaterials([...active, ...history.carried], history.visible, grant, requestedIds, specifiedTask)
  return { materials: selected.materials, notices: [...notices, ...selected.notices] }
}

/** 在子会话真实继承的历史形成后执行。只排入原有首步，不创建单独模型轮。 */
export function receiveDelegationMaterials(parent: Agent, child: Agent, items: readonly DelegationMaterial[], notices: readonly string[] = []): void {
  if ((!items.length && !notices.length) || child.session.header.parentSession !== parent.id) return
  const granted = items.map(identity)
  const prior = child.session.snapshotEvents().some(event => {
    const entry = pluginRecordOf(event)
    if (entry?.type !== RECORD) return false
    const value = entry.data as {child: string; parent: string; items: MaterialIdentity[]; notices: string[]}
    return value.child === child.id && value.parent === parent.id && value.items.map(key).join('\n') === granted.map(key).join('\n')
      && JSON.stringify(value.notices) === JSON.stringify(notices)
  })
  const pending = [...child.inbox.nextStep, ...child.inbox.nextTurn]
  const messages = [...child.session.deriveMessages(), ...pending]
  const actual = new Set(visibleDelegationMaterials(messages).map(key))
  const missing = items.filter(row => !actual.has(key(row)))
  const newNotices = notices.length && !messages.some(message => message.role === 'user' && message.source.kind === SOURCE
    && message.source.child === child.id && JSON.stringify(message.source.notices) === JSON.stringify(notices)) ? [...notices] : []
  if (!prior) appendPluginRecord(child.session, RECORD, { child: String(child.id), parent: String(parent.id), items: granted, notices: [...notices] })
  if (!missing.length && !newNotices.length) return
  child.inject(createUserMessage({
    source: { kind: SOURCE, child: String(child.id), parent: String(parent.id), items: missing.map(identity), notices: newNotices },
    content: [{ type: 'text', text: '父代理委派时交接的观察日记资料（外部证据，按采集时间核实；仅此版本）。id（日记序号）、version（发现版本）、task（任务实例）、text（证据正文）。' },
      ...missing.map(row => ({ type: 'text' as const, text: JSON.stringify(row) })),
      ...(newNotices.length ? [{ type: 'text' as const, text: '资料交接提示（原委派照常执行，确需缺失原件时向父代理报告）：\n' + newNotices.join('\n') }] : [])],
  }))
}
