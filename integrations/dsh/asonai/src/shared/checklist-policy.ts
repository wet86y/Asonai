/** 仅挂载在语音预设，屏蔽宿主继承的其他模型侧计划入口。 */
import type { Context } from './services.js'
import { presetTools } from './preset-tools.js'

// taskStatusGuidance（进度汇报规则）：详细调研和根代理在同一维护边界使用相同证据口径。
export const taskStatusGuidance =
  '首次开展实际业务且没有对应有效状态时，主动建立目标及进度，可与业务同批。纯交流检查不建空清单，只有已有对应状态才可确认无变化。只把已有成功回执并核实结果的工作计为完成。同批发起的操作标为进行中，不计入已完成数量，不预填结果。' +
  '独立操作可并行；依赖前一步返回的编号、引用、位置或结果时，等回执后再调用，禁止猜测。' +
  '目标、进展、阻塞原因和下一步都未变化时，只提交 {"unchanged":true}（无新进展），不要改写原清单。'

export const name = 'voice-checklist-policy'
export const inject = ['tools', 'agentPresets']
export function apply(ctx: Context): void {
  const alternatives = new Set(presetTools)
  // 可选宿主插件可能晚于预设注册工具。先记录名字，再登记限制，避免 tools/change（工具变化）重入。
  const masked = new Set<string>()
  const refresh = () => {
    const deny = ctx.tools.getAll().map(tool => tool.name).filter(name => alternatives.has(name) && !masked.has(name))
    if (!deny.length) return
    for (const name of deny) masked.add(name)
    ctx.tools.restrict({ deny })
  }
  ctx.on('tools/change', refresh)
  refresh()
  ctx.on('agent/created', ({ agent }) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'shadow-agent') return
    const deny = [...alternatives].filter(name => agent.ctx.tools.get(name, agent))
    if (deny.length) agent.ctx.tools.restrict({ deny })
  })
}
