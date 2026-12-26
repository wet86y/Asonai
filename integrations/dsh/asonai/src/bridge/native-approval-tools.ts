import { conditionalTool, installVoiceRegistry } from '../shared/voice-tools.js'
import { bindJobs } from './job-controls/voice.js'
import { isSystemCommand, VoiceToolExecutor, VoiceToolJobs } from './tool-jobs.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '../shared/services.js'
import { record } from '../shared/json-record.js'
import { type Json } from '../shared/protocol.js'
import type { Binding } from './contracts.js'
import { DeviceExecution, ROUTED_TOOLS, hostCommand } from './device-execution.js'
import { readContextMetadata } from './read-context.js'
import { installDelegationReports } from '../subagents/delegation.js'

const STOCK_APPROVAL_TOOLS = ['bash', 'pwsh', 'write', 'edit', 'plugin_manager']
export class NativeApprovalTools {
  private readonly installed = new WeakMap<Agent, Set<string>>()
  private readonly bindings = new WeakMap<Agent, Binding>()
  private readonly originals = new WeakMap<ToolDefinition, ToolDefinition>()
  constructor(private readonly ctx: Context) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const binding = exec.agent && this.bindings.get(exec.agent)
      if (binding?.routedExecution && ROUTED_TOOLS.includes(exec.name)) {
        await binding.routedExecution.prepare(exec)
      }
      const verdict = await next()
      const agent = exec.agent
      if (!agent || !this.installed.get(agent)?.has(exec.name)) return verdict
      if (verdict.kind !== 'ask') return verdict
      return {kind:'deny',reason:'当前操作超出工作区权限，请开启「完全权限」后重试。'}
    }, { prepend: true })
  }

  install(agent: Agent, binding: Binding): void {
    if (this.installed.has(agent)) return
    installDelegationReports(agent)
    const tools = agent.ctx.tools
    this.bindings.set(agent, binding)
    const routed = binding.routedExecution ??= new DeviceExecution(binding, this.ctx)
    routed.install(agent)
    // agent/created 安装时 handle 尚未交回桥接，使用已冻结的根会话身份。
    if (agent.id === binding.dshSessionId) {
      bindJobs(agent, binding)
      tools.guard(exec => {
        if (exec.agent !== agent || exec.name !== 'ask_user_question'
            || binding.state !== 'active' || !binding.activationId || binding.activationOrigin === 'schedule' || binding.activationOrigin === 'host') return
        return '当前是语音根评估。ask_user_question（宿主界面提问）只等待后台界面回答，向主语音提问请用 user_clarification（用户澄清）的 ask（提问）操作。'
      })
    }
    // 确保复合 PTC 程序不会在产生部分副作用后被当成单个可恢复的工具。
    const executionJobs = binding.toolJobs ??= new VoiceToolJobs(this.ctx, binding)
    const executor = new VoiceToolExecutor(agent.ctx, binding, executionJobs)
    installVoiceRegistry(agent, () => true, false, input => executor.execute(input))
    const installed = new Set<string>()
    this.installed.set(agent, installed)
    const officeMarked = new WeakSet<Agent>()
    agent.ctx.on('tools/result', (exec, result) => {
      if (!result.isError && exec.agent && exec.name === 'skill' &&
          ['office', 'office-docx', 'office-xlsx', 'office-pptx'].includes(String(record(exec.arguments).name))) officeMarked.add(exec.agent)
    })
    agent.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'user/message' && event.data.source.kind === 'skill-invocation'
          && ['office', 'office-docx', 'office-xlsx', 'office-pptx'].includes(event.data.source.name)) officeMarked.add(agent)
    })
    for (const name of new Set([...STOCK_APPROVAL_TOOLS, ...ROUTED_TOOLS])) {
      const visible = name === 'host_command'
        ? routed.contexts.hostsEnabled && agent.id === binding.dshSessionId ? hostCommand : undefined
        : tools.get(name, agent)
      if (!visible) continue
      const implementation = this.originals.get(visible) ?? visible
      const originalOutput = implementation.output
      const nativeMedia = name === 'read_image' || name.startsWith('document_')
      const renderedReads = new WeakMap<object, ContentBlock[]>() // renderedReads（当前成功读取的原始渲染，供独立来源元数据核对）。
      const render: ToolDefinition['output']['render'] = (args, value) => {
        const content: ContentBlock[] = !nativeMedia && typeof record(value).execution_device === 'string'
          ? [{ type: 'text', text: JSON.stringify(value) }]
          : [...(typeof record(value).execution_device === 'string' ? [{ type: 'text' as const, text: `执行设备：${String(record(value).execution_device)}；工作区：${String(record(value).workspace_id)}` }] : []), ...originalOutput.render(args, value)]
        if (args && typeof args === 'object' && ['read', 'read_image'].includes(name)) renderedReads.set(args, content)
        return content
      }
      const approvalDescription = ' 使用当前会话的命令及文件沙箱。超出范围时请用户手动开启完全权限，不申请单次扩权。'
      const replacement: ToolDefinition = {
        ...implementation,
        ...(agent.id === binding.dshSessionId && isSystemCommand(name) && { isConcurrencySafe: () => true }),
        parameters: ROUTED_TOOLS.includes(name) ? { ...implementation.parameters,
          properties: { ...Object.fromEntries(Object.entries(record(implementation.parameters.properties)).filter(([k])=>!['sandbox_permissions','justification'].includes(k))),
            ...(routed.contexts.hostsEnabled && { host_id: { type: 'string' as const, description: '已就绪独立执行主机编号，与设备编号互斥。' } }),
            workspace_id: { type: 'string' as const, description: '目标已登记工作区编号。' },
            device_id: { type: 'string' as const, description: '仅本次调用的执行设备；省略使用已确认的任务环境，不改变默认绑定。' },
            ...(['read', 'read_image'].includes(name) ? {
              force_reload: { type: 'boolean' as const, description: 'force_reload（强制载入）：仍执行本次读取，并在当前模型请求完整附带正文或图片。' },
            } : {}),
          },
        } : implementation.parameters,
        description: implementation.description + approvalDescription,
        output: {
          schema: name==='host_command' ? originalOutput.schema : { oneOf: [originalOutput.schema, { type:'object',properties:{execution_device:{type:'string'}},required:['execution_device'],additionalProperties:true }] },
          render,
          presentationMeta: (args, value) => {
            const previous = !nativeMedia && typeof record(value).execution_device === 'string'
              ? null : originalOutput.presentationMeta?.(args, value) ?? null
            if (!args || typeof args !== 'object' || !['read', 'read_image'].includes(name)) return previous
            const content = renderedReads.get(args)
            renderedReads.delete(args)
            const metadata = content && readContextMetadata(name, args, content)
            return metadata ? { ...record(previous), voice_read_context: { ...metadata } } : previous
          },
        },
        projectContent: (exec, result) =>
          !result.isError && (!nativeMedia && typeof record(result.value).execution_device === 'string') ? undefined : implementation.projectContent?.(exec, result),
        finalizeContent: (exec, result) =>
          !result.isError && (!nativeMedia && typeof record(result.value).execution_device === 'string') ? undefined : implementation.finalizeContent?.(exec, result),
        execute: async (args, exec) => {
          if (exec.agent !== agent) throw new Error('执行工具只能由所属代理执行。')
          const target = ROUTED_TOOLS.includes(name) ? await routed.prepare(exec) : undefined
          const clean = Object.fromEntries(Object.entries(record(args)).filter(([key]) => !['device_id', 'host_id', 'workspace_id','sandbox_permissions','justification'].includes(key)
            && !(key === 'force_reload' && ['read', 'read_image'].includes(name)))) as Record<string, Json>
          if (target && !target.server && name === 'present') throw new Error('所选设备尚不支持直接呈交文件，请先通过设备文件通道交付材料。')
          const runNative = (approved = false) => {
            if (target && !target.server) return name === 'read_image' || name.startsWith('document_')
              ? routed.document(exec, clean, implementation)
              : routed.invoke(exec, clean, Object.hasOwn(record(implementation.parameters.properties), 'run_in_background'), approved)
            return target ? routed.contexts.invocation.run(target, () => implementation.execute(clean, exec))
              : implementation.execute(['read', 'read_image'].includes(name) ? clean : args, exec)
          }
          const full = this.ctx.get('sandboxPolicy')?.resolve({session:agent.session}).mode === 'danger-full-access'
          if (!full && (name==='plugin_manager' || record(args).sandbox_permissions==='danger-full-access'))
            throw Error('当前操作超出工作区权限，请开启「完全权限」后重试。')
          return runNative()
        },
      }
      tools.register(name.startsWith('document_') ? conditionalTool(replacement, () => officeMarked.has(agent)
        || agent.session.requestHeader()?.tools?.some(tool => tool.name.startsWith('document_')) === true) : replacement)
      this.originals.set(replacement, implementation)
      installed.add(name)
    }
  }
}
