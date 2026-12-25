/** 语音工具的作用域。普通控制台保留官方注册、策略、执行和结算。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { ToolsService, type ToolBatchInput, type ToolBatchResult, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { presetTools } from './preset-tools.js'
import { ensureRootPermission } from './root-permissions.js'

type BatchRunner = (input: ToolBatchInput) => Promise<ToolBatchResult>
const batches = new WeakMap<Agent, BatchRunner>()
// 受管子代理可以显式选择其他预设，仍按实际绑定处理宿主回调和提示。
const managed = new WeakMap<Agent, VoiceRegistry>()
const conditions = new WeakMap<ToolDefinition, () => boolean>()

/** 在选择注册表的最后一层过滤，避免隐藏的包装工具回落到外层同名原生工具。 */
class VoiceRegistry extends NativeToolRegistry {
  replaced: ReadonlySet<string> = new Set()
  constructor(private readonly allowed: (tool: ToolDefinition) => boolean) { super('语音代理工具') }
  private visible(tool: ToolDefinition): boolean {
    return !presetTools.includes(tool.name) && this.allowed(tool) && (conditions.get(tool)?.() ?? true)
  }
  original(name: string, scope?: ScopeKey) {
    const tool = super.get(name, scope)
    return tool && this.visible(tool) ? tool : undefined
  }
  override get(name: string, scope?: ScopeKey) {
    return this.replaced.has(name) ? undefined : this.original(name, scope)
  }
  override getAll(scope?: ScopeKey) {
    return super.getAll(scope).filter(tool => !this.replaced.has(tool.name) && this.visible(tool))
  }
}

/** 只替换受管根的模型目录。内部适配器仍按本作用域解析原定义、实时深度和能力条件。 */
export function routeRootTools(agent: Agent, names: ReadonlySet<string>) {
  const registry = managed.get(agent)
  if (!registry) return
  registry.replaced = names
  return (name: string) => names.has(name) ? registry.original(name, agent) : undefined
}

export function conditionalTool(tool: ToolDefinition, when: () => boolean): ToolDefinition {
  conditions.set(tool, when)
  return tool
}

export function installVoiceRegistry(agent: Agent, allowed: (tool: ToolDefinition) => boolean, _delegate: boolean, run?: BatchRunner) {
  const ctx = agent.ctx
  const registry = new VoiceRegistry(allowed)
  const dispose = ctx.tools.setRoot(registry)
  managed.set(agent, registry)
  if (run) batches.set(agent, run)
  ctx.effect(() => () => {
    if (batches.get(agent) === run) batches.delete(agent)
    if (managed.get(agent) === registry) managed.delete(agent)
    dispose()
  })
}

export default class VoiceToolsService extends ToolsService {
  isVoiceManaged(agent: Agent): boolean { return managed.has(agent) }

  override async execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    const agent = input.agent
    if (agent) ensureRootPermission(agent)
    const runner = agent && batches.get(agent)
    if (input.log && runner) return runner(input)
    return super.execute(input)
  }
}
