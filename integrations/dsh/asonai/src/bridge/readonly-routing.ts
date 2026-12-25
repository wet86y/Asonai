/** 固定角色的只读路由：复用设备合同，不安装根执行器或审批执行入口。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Binding } from './contracts.js'
import { insideWorkspace } from './device-execution.js'
import { capabilityOf, declareCapability, installMaterialAuthority } from '../subagents/roles.js'
import { record } from '../shared/json-record.js'
import type { Json } from '../shared/protocol.js'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { installComputerTools } from '../device-control/computer-tools.js'
import type { DeviceToolBinding } from '../device-control/types.js'
import { bindingCallback, bindingAttachment } from './callbacks.js'
import { randomUUID } from 'node:crypto'

interface ReadonlyRoute { child:string; root:string; voice:string; epoch:number; scope:Record<string, Json> }
declare module '@deepseek-ai/dsh-session/types' { interface PluginRecordMap { 'plugin:asonai/readonly-route':ReadonlyRoute } }

export function installReadonlyRouting(agent: Agent, parent: Agent | undefined, binding: Binding): void {
  const routed = binding.routedExecution
  if (!routed) { installMaterialAuthority(agent, () => '受托执行路由暂不可用，请向根代理请求恢复；不会改读服务端同名路径。'); return }
  routed.install(agent)
  const activation = `readonly:${binding.voiceSessionId}:${binding.epoch}:${agent.id}`
  const voice = binding.voiceSessionId, epoch = binding.epoch
  let routeError: string | undefined
  try {
    const previous = agent.session.snapshotEvents().toReversed().map(event => {
      const entry = pluginRecordOf(event)
      return entry?.type === 'plugin:asonai/readonly-route' ? record(entry.data) : {}
    }).find(value => value.child === agent.id && value.root === binding.dshSessionId
      && value.voice === binding.voiceSessionId && value.epoch === binding.epoch)
    if (previous) routed.contexts.restoreInherited(agent, activation, previous.scope)
    else {
      if (!parent) throw new Error('直接父代理缺席且没有原受托执行记录，请由根代理恢复授权。')
      routed.contexts.captureReadonly(parent, agent, activation)
      appendPluginRecord(agent.session, 'plugin:asonai/readonly-route', { child:String(agent.id), root:binding.dshSessionId,
        voice:binding.voiceSessionId, epoch:binding.epoch, scope:routed.contexts.snapshot(agent, activation) })
    }
  } catch (error) { routeError = String(error) }
  const target = () => {
    if (routeError) throw new Error(routeError + ' 不会改读服务端同名路径。')
    if (binding.state !== 'active' || binding.voiceSessionId !== voice || binding.epoch !== epoch) throw new Error('原受托语音代次已失效。')
    return routed.contexts.resolve(agent, activation)
  }
  installMaterialAuthority(agent, args => {
    const values = record(args)
    if (!['file_path', 'path', 'input', 'device_id', 'host_id', 'workspace_id'].some(key => values[key] !== undefined)) return undefined
    try {
      const scope = target()
      if ((values.host_id !== undefined && values.host_id !== scope.host_id) || (values.workspace_id !== undefined && values.workspace_id !== scope.workspace_id) ||
          (values.device_id !== undefined && scope.host_id)) return '子代理不能改变独立主机或受托工作区。'
      if (values.device_id !== undefined && routed.contexts.identity(String(values.device_id)) !== scope.device_id) return '子代理只能读取受托设备；其他设备由根代理另行委派。'
      for (const key of ['file_path', 'path', 'input']) if (typeof values[key] === 'string' && !insideWorkspace(scope, values[key])) return `${key}（资料路径）超出受托工作区。`
      if (!scope.server) return null // 远端路径由原执行器在已冻结工作区解析，不按服务端文件系统解释。
    } catch (error) { return String(error) }
    return undefined
  })
  const queryBinding: DeviceToolBinding = { ...binding, handle:{agent},
    get state(){ return binding.state }, get activationId(){ return binding.activationId }, get executionId(){ return binding.executionId },
  }
  // 独立视图避免根的短引用及调用者校验泄漏到子代理；设备查询沿用真实根激活。
  installComputerTools(agent.ctx, queryBinding,
    (path,payload,signal) => bindingCallback(binding,path,payload,signal),
    (path,payload,consume,signal) => bindingAttachment(binding,path,payload,consume,signal),
    (exec,job) => {
      if (job.outsideWorkspace || job.toolName !== 'device_file' || !['list','read'].includes(String(record(job.operation).action))) throw new Error('此角色仅提供已授权查询，外部动作交给根代理。')
      return job.execute(exec.signal,randomUUID())
    }, original => {
    if (capabilityOf(original) !== 'device-query') return
    agent.ctx.tools.register(declareCapability({ ...original, execute: (args, exec) => {
      const frozen = target(), input = record(args)
      if (frozen.host_id) throw new Error('独立执行主机没有语音、媒体和设备查询通道。')
      if (input.device_id !== undefined && routed.contexts.identity(String(input.device_id)) !== frozen.device_id) throw new Error('查询设备不属于本任务委派。')
      if (original.name === 'device_file' && !['list', 'read'].includes(String(input.action))) throw new Error('子代理仅使用设备文件查询与读取。')
      return original.execute(args, exec)
    }, ...(original.name === 'device_file' ? { parameters: { ...original.parameters, properties: { ...record(original.parameters.properties),
      action: { type: 'string' as const, enum: ['list', 'read'], description: 'action（只读列举或读取）。' } } } } : {}) }, 'device-query'))
  }, false)
  for (const name of ['read', 'read_image', 'glob', 'grep', 'document_render']) {
    const implementation = agent.ctx.tools.get(name, agent)
    if (!implementation || capabilityOf(implementation) !== 'materials') continue
    const replacement: ToolDefinition = { ...implementation,
      description: implementation.description + ' 只读取本任务继承的设备工作区；不允许切换设备或扩大授权。',
      output: routed.contexts.hostsEnabled ? {...implementation.output,
        schema:{oneOf:[implementation.output.schema,{type:'object',properties:{host_id:{type:'string'}},required:['host_id'],additionalProperties:true}]},
        render:(args,value) => typeof record(value).host_id === 'string'
          ? [{type:'text',text:JSON.stringify(value)}] : implementation.output.render(args,value)} : implementation.output,
      execute: async (args, exec) => {
        if (exec.agent !== agent) throw new Error('只读工具归属不符。')
        const frozen = target()
        const values = Object.fromEntries(Object.entries(record(args)).filter(([key]) => !['device_id','workspace_id','host_id','force_reload'].includes(key))) as Record<string, Json>
        if (frozen.server) return routed.contexts.invocation.run(frozen, () => implementation.execute(values, exec))
        if (Buffer.byteLength(JSON.stringify(values), 'utf8') > 32 * 1024) throw new Error('只读调用参数超过内联预算，请缩小查询；不会写入远端参数文件。')
        return name === 'read_image' || name === 'document_render' ? routed.document(exec, values, implementation)
          : routed.invoke(exec, values, false)
      },
    }
    agent.ctx.tools.register(declareCapability(replacement, 'materials'))
  }
  const query = agent.ctx.tools.get('execution_context', agent)
  if (query) agent.ctx.tools.register(declareCapability({ ...query,
    description: '查询本任务继承的执行设备与工作区，仅查询；变更交给根代理。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async args => {
      if (Object.keys(record(args)).length) throw new Error('此角色不能切换执行环境。')
      const current = target()
      return { context:routed.contexts.snapshot(agent,activation), available:current.connected,
        fields:{context:'本任务冻结的只读设备与工作区；不能切换授权',available:'原目标当前是否可用'} }
    },
  }, 'reference'))
}
