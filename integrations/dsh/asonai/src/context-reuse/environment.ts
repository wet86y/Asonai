/** Execution environment（执行环境）：按接收会话有效工作面逐组发布当前状态。 */
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { record } from '../shared/json-record.js'
import type { Json } from '../shared/protocol.js'

const SOURCE = 'plugin:voice-execution-environment'
const PREFIX = '当前执行环境：'
export type EnvironmentGroup = { name: string; value: Record<string, Json> }
type Owner = { voice_session_id: string; epoch: number }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:voice-execution-environment': { kind: typeof SOURCE; owner: Owner; groups: string[] }
  }
}

/** 目录列出完整成员，成员按独立身份与业务信息分组。空目录明确撤销旧成员。 */
export function environmentGroups(view: Record<string, Json>): Map<string, EnvironmentGroup> {
  const groups = new Map<string, EnvironmentGroup>()
  const put = (key: unknown[], name: string, value: Record<string, Json>) => {
    groups.set(JSON.stringify(key), { name, value })
  }
  const { devices, hosts, activation: _activation, revision: _revision, ...target } = view
  put(['target'], '当前执行目标', target)
  for (const [kind, rows, idField, label] of [
    ['device', devices, 'device_id', '设备'], ['host', hosts, 'host_id', '独立主机'],
  ] as const) {
    if (!Array.isArray(rows)) continue
    const entries = rows.map(record).filter(row => typeof row[idField] === 'string')
    put([kind, 'catalog'], label + '目录（当前完整成员）', { [kind + '_ids']: entries.map(row => String(row[idField])).sort() })
    for (const raw of entries) {
      const row = raw as Record<string, Json>
      const id = row[idField]!
      const identity = { [idField]: id }
      const { capabilities, workspaces, ...connection } = row
      put([kind, id, 'connection'], label + '连接', connection)
      if (Array.isArray(capabilities)) put([kind, id, 'capabilities'], label + '可用能力', {
        ...identity, capabilities: capabilities.slice().sort(),
      })
      if (!Array.isArray(workspaces)) continue
      const entries = workspaces.map(record).filter(item => typeof item.workspace_id === 'string')
      put([kind, id, 'workspace-catalog'], label + '工作区目录（当前完整成员）', {
        ...identity, workspace_ids: entries.map(item => String(item.workspace_id)).sort(),
      })
      for (const workspace of entries) put([kind, id, 'workspace', workspace.workspace_id], label + '工作区', {
        ...identity, ...(workspace as Record<string, Json>),
      })
    }
  }
  return groups
}

/** 只读取仍在工作面上的原件。增量尾部复用索引，替换或换代时重新建立。 */
export class EnvironmentProjection {
  private generation: number | undefined
  private last: unknown
  private cursor = 0
  private owner?: Owner
  private recordStart?: number
  private visible = new Map<string, EnvironmentGroup>()
  private calls = new Set<string>()

  private accept(key: string, group: EnvironmentGroup): void {
    this.visible.set(key, group)
    const path = JSON.parse(key) as unknown[]
    if (path[1] === 'catalog') {
      const members = group.value[String(path[0]) + '_ids']
      if (!Array.isArray(members)) return
      for (const candidate of this.visible.keys()) {
        const item = JSON.parse(candidate) as Json[]
        if (item.length > 2 && item[0] === path[0] && !members.includes(item[1]!)) this.visible.delete(candidate)
      }
    } else if (path[2] === 'workspace-catalog') {
      const members = group.value.workspace_ids
      if (!Array.isArray(members)) return
      for (const candidate of this.visible.keys()) {
        const item = JSON.parse(candidate) as Json[]
        if (item[0] === path[0] && item[1] === path[1] && item[2] === 'workspace'
            && !members.includes(item[3]!)) this.visible.delete(candidate)
      }
    }
  }

  private sync(agent: Agent, owner: Owner, recordStart: number): void {
    const session = agent.session
    const surface = session?.surface
    if (!surface || !session.deriveEventMessage) return
    const { nodes, contentGeneration } = surface
    if (!isDeepStrictEqual(this.owner, owner) || this.recordStart !== recordStart
        || contentGeneration !== this.generation || nodes.length < this.cursor
        || this.cursor > 0 && nodes[this.cursor - 1] !== this.last) {
      this.visible.clear()
      this.calls.clear()
      this.cursor = 0
      this.owner = owner
      this.recordStart = recordStart
      this.generation = contentGeneration
    }
    for (let index = this.cursor; index < nodes.length; index++) {
      const seq = nodes[index]!
      if (Number(seq) < recordStart) continue
      const event = session.eventAt(seq)
      const message = event && session.deriveEventMessage(event)
      if (!message) continue
      if (message.role === 'user' && message.source.kind === SOURCE
          && isDeepStrictEqual(message.source.owner, owner)) {
        const part = message.content[0]
        if (message.content.length !== 1 || part?.type !== 'text' || !part.text.startsWith(PREFIX)) continue
        try {
          const groups: unknown = JSON.parse(part.text.slice(PREFIX.length))
          if (Array.isArray(groups) && groups.length === message.source.groups.length) {
            for (const [position, group] of groups.entries()) {
              if (typeof group?.name === 'string' && group.value && typeof group.value === 'object') {
                this.accept(message.source.groups[position]!, group as EnvironmentGroup)
              }
            }
          }
        } catch { /* 裁剪或损坏的原件不作为当前基准。 */ }
      } else if (message.role === 'assistant') {
        for (const part of message.content) {
          if (part.type === 'tool-call' && part.name === 'execution_context') this.calls.add(String(part.id))
        }
      } else if (message.role === 'tool' && !message.isError && this.calls.has(String(message.toolCallId))
          && event?.type === 'tool/result' && event.surfaceOp === 'append') {
        const part = message.content[0]
        const raw = record(record(event?.data).message).content
        if (message.content.length !== 1 || part?.type !== 'text' || !isDeepStrictEqual(raw, message.content)) continue
        try {
          const view = record(JSON.parse(part.text))
          // 只有受管工具返回的完整执行视图才可建立分组基准。
          if (typeof view.core_session_id !== 'string' || !Array.isArray(view.devices)
              || (view.hosts !== undefined && !Array.isArray(view.hosts)) || typeof view.confirmed !== 'boolean') continue
          for (const [key, group] of environmentGroups(view as Record<string, Json>)) this.accept(key, group)
        } catch { /* 工具失败、裁剪与非结构正文均不能替代完整状态。 */ }
      }
    }
    this.cursor = nodes.length
    this.last = nodes.at(-1)
  }

  project(agent: Agent, owner: Owner, recordStart: number, groups: ReadonlyMap<string, EnvironmentGroup>,
    deferred: ReadonlySet<string> = new Set()): UserMessage | undefined {
    this.sync(agent, owner, recordStart)
    const changed = [...groups].filter(([key, group]) => !deferred.has(key) && !isDeepStrictEqual(group, this.visible.get(key)))
    if (!changed.length) return
    return createUserMessage({
      source: { kind: SOURCE, owner, groups: changed.map(([key]) => key) },
      content: [{ type: 'text', text: PREFIX + JSON.stringify(changed.map(([, group]) => group)) }],
    })
  }
}
