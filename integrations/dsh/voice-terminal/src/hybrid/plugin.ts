import { executionId } from '../shared/execution-identity.js'
/** 根预设的混合工具装配。只给已绑定根代理安装独立程序工具集。 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition, type ToolRunContext, type ToolDispatchExecution, type ToolExecution } from '@deepseek-ai/dsh-tools'
import ComputerRuntime from './runtime.js'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { Binding } from '../bridge/contracts.js'
import { registerProgramAuthority, clearProgramAuthority } from '../shared/program-authority.js'
import { record } from '../shared/json-record.js'
import { computerBootstrap } from './computer-bootstrap.js'
import { computerUnavailable } from '../shared/computer-unavailable.js'
import { traceVoice } from '../shared/voice-trace.js'
import { installRootGuidance } from '../shared/tool-guidance.js'

/** 观察者单独装配程序环境，只登记受托观察操作，不加载根电脑对象。 */
export async function installObserverComputer(ctx: Context, definitions: ToolDefinition[], registerEntry: (definition:ToolDefinition)=>void) {
  const owner = ctx.isolate('ptcRuntime')
  const fiber = owner.plugin(ComputerRuntime,{executionMode:'persistent-in-memory',scriptPersistence:false,replScoped:true,disableNodeApi:true})
  ctx.effect(()=>fiber.dispose)
  await fiber
  const runtime = owner.get('ptcRuntime')
  if (!runtime) throw new Error('观察程序运行服务尚未装配。')
  // 可信运行器会在每次程序前隐藏 tools（内部绑定）；公开的对象只捕获这里登记的三个只读方法。
  owner.effect(()=>runtime.registerEnvironmentInitializer(`{
    const bound=tools;
    Object.defineProperty(globalThis,'observation',{value:Object.freeze({
      snapshot:args=>bound.snapshot(args??{}),structure_query:args=>bound.structure_query(args??{}),
      structure_watch:args=>bound.structure_watch(args)
    }),writable:false,configurable:false});
  }`))
  const registry = new PtcToolRegistry(ctx,{name:'computer_run',runtime,
    description:'受托电脑查证程序，使用 TypeScript（类型脚本）和 await（等待）、inspect（展示）。仅 observation（受托观察对象）的 snapshot、structure_query、structure_watch 方法可用。'})
  for (const definition of definitions) registry.register(definition)
  const entry = registry.get('computer_run')!
  adaptComputerEntry(entry)
  registerEntry(entry)
  ctx.effect(()=>ctx.tools.include(registry))
  return (agent:Agent)=>registry.reset(agent)
}

// 锁定宿主为通用程序生成的扩权建议不适用于受管电脑程序。
const escalationAdvice = ' A sandbox escalation approves this complete program for one execution only. Nested tools retain their own policies and approvals. Request wider access only after evidence of a denial. Earlier effects may already have completed: inspect them before explicitly retrying. Programs are never replayed automatically.'

function withoutEscalationAdvice(text: string): string {
  const index = text.lastIndexOf(escalationAdvice)
  if (index < 0) return text
  const tail = text.slice(index + escalationAdvice.length)
  return tail === '' || tail === '\nOutput was truncated.' ? text.slice(0, index) + tail : text
}

function adaptComputerEntry(entry: ToolDefinition) {
  // 保留宿主的动态声明、定义身份、执行及沙箱策略。
  const parameters = Object.getOwnPropertyDescriptor(entry, 'parameters')!.get!
  const description = Object.getOwnPropertyDescriptor(entry, 'description')!.get!
  Object.defineProperties(entry, {
    parameters: { get() {
      const schema = parameters.call(entry)
      const { code, description, timeoutMs } = record(schema.properties)
      return { ...schema, properties: { code, description, timeoutMs: { ...record(timeoutMs),
        description: String(record(timeoutMs).description).replace('nested tool and approval waits', 'nested tool waits') } } }
    } },
    description: { get() { return withoutEscalationAdvice(description.call(entry)) } },
  })

  // 官方错误投影使用原诊断匹配执行时采集的图片。保留匹配依据，仅删除末尾的无效建议。
  const originalErrors = new WeakMap<ToolExecution, string>()
  const execute = entry.execute.bind(entry)
  const project = entry.projectContent?.bind(entry)
  const render = entry.output.render.bind(entry.output)
  const trimContent = (content: ReturnType<typeof render>) => content.map(part => part.type === 'text'
    ? { ...part, text: withoutEscalationAdvice(part.text) } : part)
  entry.execute = async (args, exec) => {
    try { return await execute(args, exec) }
    catch (error) {
      if (error instanceof Error && /File sandbox:.*; operation denied\./u.test(error.message)) {
        const message = withoutEscalationAdvice(error.message)
        if (message !== error.message) {
          originalErrors.set(exec, error.message)
          error.message = message
        }
      }
      throw error
    }
  }
  entry.output.render = (args, value) => {
    const content = render(args, value)
    return record(record(value).sandbox).denied === true ? trimContent(content) : content
  }
  entry.projectContent = (exec, result) => {
    const message = originalErrors.get(exec)
    originalErrors.delete(exec)
    const match = result.isError && message !== undefined && result.error.message === withoutEscalationAdvice(message)
    const content = project?.(exec, match
      ? { ...result, error: { ...result.error, message }, content: [{ type: 'text', text: `Error: ${message}` }] }
      : result)
    if (!content) return
    return match || !result.isError && record(record(result.value).sandbox).denied === true ? trimContent(content) : content
  }
}

export interface HybridTools {
  installObserver(ctx:Context,definitions:ToolDefinition[],registerEntry:(definition:ToolDefinition)=>void):Promise<(agent:Agent)=>Promise<void>>
  /** register（按顶层入口名称登记专用程序工具集）。工厂负责独立运行时、说明和生命周期，注销后新会话不再装配。 */
  register(name: string, install: (ctx: Context, binding: Binding) => Promise<void>): () => void
  /** install（装配根程序工具），原生电脑定义由同一次设备安装收集。 */
  install(ctx: Context, binding: Binding, definitions: Map<string, ToolDefinition>): Promise<void>
}
declare module '@deepseek-ai/cordis' { interface Context { hybridTools: HybridTools } }

export const name = 'voice-hybrid-tools'
export const inject: string[] = []
export function apply(ctx: Context) {
  const sets = new Map<string,(ctx:Context,binding:Binding)=>Promise<void>>()
  ctx.provide('hybridTools', { installObserver:installObserverComputer, register(name,install) {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(name) || name === 'computer_run' || sets.has(name)) throw new Error('专用程序工具集名称无效或已登记。')
    sets.set(name,install)
    return () => { if (sets.get(name) === install) sets.delete(name) }
  }, install: async (scope, binding, definitions) => {
  try { await installHybridTools(scope, binding, definitions) }
  catch (error) {
    scope.logger.warn(`电脑程序初始化不可用 ${String(error)}`)
    scope.tools.register(computerUnavailable())
    installRootGuidance(scope)
  }
  for (const [name,install] of [...sets]) {
    try {
      await install(scope,binding)
      const programToolNames = binding.programToolNames ??= new Set<string>()
      programToolNames.add(name)
    }
    catch (error) { scope.logger.warn(`专用程序工具集 ${name}（登记名称）暂时不可用 ${String(error)}`) }
  }
} }) }


export async function installHybridTools(ctx: Context, binding: Binding, definitions: Map<string, ToolDefinition>) {
  const runtimeCtx = ctx.isolate('ptcRuntime')
  const runtimeFiber = runtimeCtx.plugin(ComputerRuntime, {
    executionMode: 'persistent-in-memory', scriptPersistence: false, replScoped: true, disableNodeApi: true,
  })
  ctx.effect(() => runtimeFiber.dispose)
  await runtimeFiber
  const owner = runtimeCtx
  {
    if (!computerBootstrap) throw new Error('电脑程序初始化资源未构建。')
    owner.effect(() => owner.get('ptcRuntime')!.registerEnvironmentInitializer(computerBootstrap))
    const registry = new PtcToolRegistry(ctx, {
      name: 'computer_run', runtime: owner.get('ptcRuntime')!,
      description: '在独立常驻环境执行 TypeScript（类型脚本）电脑程序。cua（电脑对象）已初始化。await（等待）取得实际操作结果。inspect（展示）选定结果。变量在同一根执行会话内保留，取消和重置释放程序，设备换代使原窗口对象失效。连续动作按顺序执行，必须计时时用 cua.project.delay（固定延时）。其他业务工具直接调用。',
    })
    let activation: string | undefined
    let tail = Promise.resolve()
    let resetting: Promise<void> = Promise.resolve()
    const parents = new Map<ToolRunContext['token'], ToolDispatchExecution>()
    const admitted = new Set<ToolExecution>()
    let programRevision=0
    const reset = (agent: Agent, confirm = false) => {
      parents.clear()
      // 先同步摘下旧设备句柄，释放回执只属于本次清理，正常程序不排队等待旧设备。
      const release = binding.releaseProgramInputs?.()
      release?.catch(error => ctx.logger.warn(String(error)))
      resetting = resetting.catch(() => undefined).then(() => registry.reset(agent))
      return confirm ? Promise.all([release, resetting]).then(() => {}) : resetting
    }
    for (const [key, definition] of definitions) {
      if (!['cua','device_permission','device_task_query'].includes(key)) continue
      registry.register(definition)
      // 批次保留结构化结果，避免官方单截图入口折叠整份回执。
      if(key==='cua') registry.register({...definition,name:'computer_batch'})
    }
    // 仅复用当前根代理的清单写入，不派发设备操作或额外顶层作业。
    registry.register(defineTool({
      name: 'computer_progress', description: '维护当前根任务进度。',
      parameters: { update: { type: 'object', additionalProperties: true, required: true, description: '任务进度更新' } },
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
      async execute(args, exec) {
        const lists = binding.checklists
        if (!lists) throw new Error('任务清单不可用')
        return lists.updateFromProgram(exec.agent, args.update)
      },
    }))
    registry.register(defineTool({ name: 'computer_device', description: '选择本次电脑程序设备。',
      parameters: { device_id: { type: 'string', required: true, description: '设备编号。' } },
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        await binding.selectProgramDevice?.(args.device_id)
        return args.device_id
      },
    }))
    const entry = registry.get('computer_run')!
    adaptComputerEntry(entry)
    ctx.effect(() => ctx.tools.include(registry))
    installRootGuidance(ctx, step => registry.declaredBy(step))
    ctx.tools.guard(exec => {
      if (exec.name === 'computer_run' && (record(exec.arguments).sandbox_permissions || record(exec.arguments).justification)) return '电脑程序不能扩大执行沙箱权限。'
      if (!exec.parent) return
      const parent = parents.get(exec.parent.token)
      if (!parent || parent.agent !== exec.agent || parent.toolStep !== exec.toolStep) return
      // 官方注册表已核对当步声明和当前绑定。此处仅跟踪根调用及其执行范围。
      const valid = () => binding.state === 'active' && binding.handle?.agent === exec.agent
        && executionId(binding) === activation && !parent.signal.aborted && parents.get(exec.parent!.token) === parent
        && ctx.tools.get('computer_run', exec.agent) === entry
      if (!valid()) return '电脑程序的私有工具准入已失效。'
      registerProgramAuthority(exec, valid)
      admitted.add(exec)
    })
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.definition !== entry) return next()
      const agent = exec.agent
      if (!agent || binding.handle?.agent !== agent || binding.state !== 'active' || !executionId(binding)) throw new Error('电脑程序仅供当前绑定的根代理使用。')
      const requested = executionId(binding)
      const revision=programRevision
      const previous = tail
      const slot = Promise.withResolvers<void>()
      tail = previous.then(()=>slot.promise)
      let started = false
      try {
        await previous
        exec.signal.throwIfAborted()
        if (revision!==programRevision || executionId(binding)!==requested || binding.handle?.agent!==agent || binding.state!=='active') throw Error('排队期间原任务已结束。')
        started = true
        if (activation !== executionId(binding)) { await reset(agent); activation = executionId(binding) }
        await resetting
        if(revision!==programRevision)throw Error('原电脑任务已取消。')
        parents.set(exec.token, exec)
        return await next()
      } finally {
        parents.delete(exec.token)
        for (const child of admitted) clearProgramAuthority(child)
        admitted.clear()
        // 普通异常由官方常驻运行时判断状态能否保留。独立取消仍清理原设备输入。
        if (started && exec.signal.aborted) {
          activation = undefined
          try { await reset(agent) } catch (error) { ctx.logger.warn(`电脑程序取消清理尚未确认 ${String(error)}`) }
        }
        slot.resolve()
      }
    }, { prepend: true })
    const releaseHeldInputs = binding.releaseHeldInputs
    if (releaseHeldInputs) binding.releaseHeldInputs = () => tail.then(releaseHeldInputs)
    binding.resetComputerProgram = () => {
      programRevision++
      binding.cooperation?.close()
      activation = undefined
      const agent = binding.handle?.agent
      if (agent) {
        const cleanup = reset(agent, true)
        cleanup.catch(error => ctx.logger.warn(String(error)))
        return cleanup
      }
    }
    ctx.on('session/event', (session, event) => {
      const agent = binding.handle?.agent
      if (!agent || agent.session !== session) return
      if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
        traceVoice(binding,event.type,{activation_id:binding.activationId ?? null,root_call_id:event.data.rootCallId,
          parent_call_id:event.data.parentCallId,sub_call_id:event.data.subCallId,tool:event.data.name,
          ...(event.type === 'tool/ptc-dispatch' ? {is_error:event.data.isError} : {})})
      }
    })
    ctx.effect(() => () => {
      delete binding.resetComputerProgram
      if (releaseHeldInputs) binding.releaseHeldInputs = releaseHeldInputs
    })
  }
}
