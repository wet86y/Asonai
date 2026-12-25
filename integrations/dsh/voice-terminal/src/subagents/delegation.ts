/** 语音树的委派工具扩展：沿用官方参数/模型/预设校验，冻结可选结果结构及当次授权资料。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { assertObjectJsonSchema, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { agentRole, declareCapability } from './roles.js'
import { record } from '../shared/json-record.js'
import { conditionalTool } from '../shared/voice-tools.js'
import { freezeDelegationMaterials, receiveDelegationMaterials, type DelegationSnapshot } from './material-handoff.js'
const delegations = new AsyncLocalStorage<{ parent: Agent; schema?: ObjectJsonSchema; snapshot: DelegationSnapshot }>()
const installed = new WeakSet<Agent>()
// 交互管理只借用管理器发布的当前实例句柄，不拥有代理的运行循环。
const liveDelegations = new WeakMap<Agent, Map<string, { run: string; activation: SubagentActivation }>>()
export function publishDelegateActivation(root: Agent, run: string, activation: SubagentActivation): void {
  const entries = liveDelegations.get(root) ?? new Map()
  entries.set(String(activation.childId), { run, activation })
  liveDelegations.set(root, entries)
}
export function releaseDelegateActivation(root: Agent, child: string, run: string): void {
  const entries = liveDelegations.get(root)
  if (entries?.get(child)?.run === run) entries.delete(child)
}
export function delegateActivation(root: Agent, child: string) {
  return liveDelegations.get(root)?.get(child)
}
export function delegationSchema(agent: Agent): ObjectJsonSchema | undefined {
  const value = delegations.getStore()
  return value?.parent === agent ? value.schema : undefined
}
export function handoffDelegationMaterials(parent: Agent, child: Agent): void {
  const value = delegations.getStore()
  if (value?.parent !== parent) return
  try { receiveDelegationMaterials(parent, child, value.snapshot.materials, value.snapshot.notices) }
  catch { child.ctx.logger?.warn('委派资料无法附带，原委派继续。') }
}
export function installDelegationReports(agent: Agent): void {
  if (installed.has(agent)) return
  installed.add(agent)
  // 语音预设的普通委派、继承委派都沿用宿主的实时深度设置。每个步骤重新求值，恢复的会话也取持久深度下限。
  const canDelegate = () => {
    const limit = agent.ctx.get('subagents')?.resolveMaxDepth()
    return limit === undefined || delegationDepthOf(agent) < limit
  }
  agent.ctx.systemPrompt?.context({
    name: 'voice-delegation-depth', order: agent.ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    text: context => context.agent !== agent || canDelegate() ? '' : agentRole(agent)
      ? '已达到当前委派深度。可自行分步核查、与已有代理通信，需要其他代理时向根代理说明。'
      : '当前设置未开放普通委派。请自行处理可用工具范围内的工作。',
  })
  for (const name of ['subagent', 'subagent_fork']) {
    const original = agent.ctx.tools.get(name, agent)
    if (!original) continue
    agent.ctx.tools.register(conditionalTool(declareCapability({ ...original,
      description: original.description + ' 普通核查仅有授权资料、网页、文件和单次桌面观察能力，不能操作设备、执行命令、使用根设备资料入口或接管持续观察。持续观察和独立研究由根通过专用入口建立。结果自动交付。关联观察任务时填写 task_id（任务实例编号），本步最新获准日记随委派交接一次；可用 material_ids（补充日记编号）指定本次可见的已读日记，按实际接收原件去重。后续方向更新仍用 send_message（代理间消息）。需要机器结果时可指定 output_schema（结果结构），无需约定最终正文格式。',
      parameters: { ...original.parameters, properties: { ...record(original.parameters.properties),
        output_schema: { type: 'object', additionalProperties: true, description: 'output_schema（可选结果对象结构）：采用宿主支持的 JSON Schema（结构定义）子集。' },
        task_id: { type: 'string', description: '可选关联观察任务实例编号，使用日记所示实例编号；不是可复用的任务槽位。' },
        material_ids: { type: 'array', items: { type: 'string' }, description: '可选补充日记资料编号数组，使用已经实际看到的记录序号字符串。' } } },
      execute: (args, exec) => {
        const values = record(args), { output_schema: schema, task_id: task, material_ids: requested, ...clean } = values
        if (schema !== undefined) {
          assertObjectJsonSchema(schema)
          if (exec.agent !== agent) throw new Error('结果结构仅适用于当前委派调用。')
        }
        if (exec.agent !== agent) return original.execute(clean, exec)
        const snapshot = freezeDelegationMaterials(agent, task, requested)
        if (!snapshot.materials.length && !snapshot.notices.length && schema === undefined) return original.execute(clean, exec)
        return delegations.run({ parent: agent, ...(schema === undefined ? {} : { schema }), snapshot }, () => original.execute(clean, exec))
      },
    }, 'delegate'), canDelegate))
  }
}
