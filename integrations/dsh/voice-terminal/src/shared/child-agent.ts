/** Research agent discovery（子代理发现）：复用 DSH 原生目录、身份及层级投影。 */
import { resolveChildDepth, SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { Context } from './services.js'

/** 专用子代理由所属模块恢复；原生界面提供对话、轨迹和用量阅读，不另建通用输入入口。 */
export function publishChildAgent(projections: Context['sessionProjections'], parent: Agent, child: Agent, label: string, provider: string): void {
  const session = child.session
  if (session.header.parentSession !== parent.id) throw new Error('子代理的持久父会话与展示层级不一致。')
  const identity = projections.snapshot(session, ['subagent']).values.subagent
  if (!identity) session.append('subagent/descriptor', {
    version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider, label,
  })
  // 采用 one-shot 对应的原生只读展示；执行与冷恢复仍由所属模块持有。
  // 原生界面的父子关系与正式会话身份一致。
  const catalog = projections.snapshot(parent.session, ['subagentCatalog']).values.subagentCatalog
  if (!catalog) throw new Error('DSH 原生子代理目录投影尚未提供。')
  if (!catalog.some(entry => entry.id === child.id)) parent.session.append('subagent/catalog', {
    version: 1, childId: child.id, childCreatedAt: session.header.createdAt, mode: 'one-shot', label,
  })
}

/** 创建与恢复均从真实父代理计算深度，补齐旧研究会话缺失的运行时深度。 */
export function childAgentOptions(parent: Agent, options: AgentOptions): AgentOptions & { subagentDepth: number } {
  return { ...options, subagentDepth: resolveChildDepth(parent, undefined) }
}
