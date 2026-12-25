import type { Context } from '../shared/services.js'
/** Bridge assembly（桥接装配）：组合组件，持有唯一绑定表与释放入口。 */
import { TOKEN } from '../shared/protocol.js'
import { CALLBACK_ORIGIN } from '../shared/environment.js'
import { BRIDGE_NAME } from '../shared/identity.js'
import { initializeVoiceTerminalSettings } from './settings.js'
import { executionId } from '../shared/execution-identity.js'
import { registerSessionEvents, stopRuntimeActivity } from './events.js'
import { createBridgeRoute } from './http.js'
import { stopRuntimeReminder } from './context.js'
import { ownedBinding, registerExtendedActivity } from './runtime-details.js'
import { NativeApprovalTools } from './native-approval-tools.js'
import { registerVoiceProjections } from './projections.js'
import { installTranscriptProjection } from './transcripts.js'
import { registerVoiceImageSummaryGuard } from './images.js'
import { VoiceObservationRuntime } from './observation-runtime.js'
import type { Binding, Config, RetiredBinding } from './contracts.js'
import { agentRole } from '../subagents/roles.js'
import { installReadonlyRouting } from './readonly-routing.js'
import { VoiceSessionContexts } from '../shared/voice-session-context.js'
import { installPowerShellRuntimeContext } from './powershell-context.js'
import { installContextReuse } from '../context-reuse/runtime.js'
import { ManagedPreviews } from './app-cast.js'
import { rejectRetiredMiniMaxSessions } from './minimax.js'
export type { Config } from './contracts.js'
export const name = BRIDGE_NAME
import { installExecutionHosts } from './execution-hosts.js'
export const inject = ['permissionPresets', 'execHosts', 'subprocess', 'webServer', 'agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'agentPresets', 'agentDefaultModel', 'llm', 'attachments', 'sessionTitle', 'settings', 'credentials', 'deepseekAuth', 'workspaceRegistry', 'loader', 'approval', 'jobs', 'tools', 'deviceControl', 'subagents', 'voiceAgentTasks']

export async function apply(ctx: Context, config: Config): Promise<void> {
  ctx.provide('voiceSessionContexts', new VoiceSessionContexts())
  if (!TOKEN) throw new Error('VOICE_DSH_BRIDGE_TOKEN is required')
  if (!CALLBACK_ORIGIN.startsWith('http://127.0.0.1:')) throw new Error('VOICE_DSH_CALLBACK_ORIGIN must be loopback HTTP')
  if (!config.routePrefix.startsWith('/') || config.routePrefix.endsWith('/')) throw new Error('invalid routePrefix')
  const bindings = new Map<string, Binding>()
  installExecutionHosts(ctx, () => {})
  rejectRetiredMiniMaxSessions(ctx)
  await installContextReuse(ctx)
  ctx.on('agent/created', ({agent}) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) === 'shadow-agent') ctx.get('voiceContextReuse')?.bind(agent)
  })
  installPowerShellRuntimeContext(ctx)
  const nativeTools = new NativeApprovalTools(ctx)
  const retiredBindings = new Map<string, RetiredBinding>() // retiredBindings（仅供旧回执去重的退役身份）。
  ctx.on('agent/pre-step', (payload, next) => {
    const binding = bindings.get(String(payload.agent.id))
    return binding && (binding.state !== 'active' || binding.runtimePrepared)
      ? Promise.resolve({ kind: 'reject' as const }) : next()
  })
  const observationRoot = process.env.VOICE_DSH_OBSERVATION_ROOT
  const observations = observationRoot ? new VoiceObservationRuntime(ctx, bindings, observationRoot) : undefined
  await registerVoiceProjections(ctx)
  registerVoiceImageSummaryGuard(ctx, bindings)
  installTranscriptProjection(ctx, bindings)
  let startupError: unknown
  const settingsReady = initializeVoiceTerminalSettings(ctx, config).catch((error) => {
    startupError = error
    console.error('[voice-shadow-bridge] plugin settings or default workspace initialization failed', error)
    throw error
  })
  // The same rejected promise is surfaced to each attempted voice open below;
  // observe it here as well so a failed first boot does not become an unhandled rejection.
  void settingsReady.catch(() => undefined)

  registerSessionEvents(ctx, bindings)
  registerExtendedActivity(ctx, bindings, nativeTools)
  const delegated = new Map<string, Binding>()
  ctx.on('subagent/start', info => {
    const agent = ctx.agents.get(info.id)
    const source = agent ?? ctx.agents.get(info.parentSessionId)
    const parent = ctx.agents.get(info.parentSessionId)
    const binding = source && ownedBinding(ctx, bindings, source) || parent && ownedBinding(ctx, bindings, parent)
    if (binding && executionId(binding) && binding.handle && !(agent && ctx.voiceAgentTasks.isBackground(agent))) {
      const root = binding.handle.agent
      delegated.set(info.runId, binding)
      const active = binding.nativeJobs ??= new Map()
      active.set(info.runId, () => ctx.subagents.interrupt(info.id, { kind: 'ancestor', agent: root }))
    }
    if (agent && binding && binding.handle?.agent !== agent) {
      ctx.get('voiceContextReuse')?.bind(agent)
      if (agentRole(agent)) {
        installReadonlyRouting(agent, parent, binding)
        return
      }
      nativeTools.install(agent, binding)
      const scope = executionId(binding)
      if (parent && scope) binding.execution?.inherit(parent, agent, scope)
    }
  })
  ctx.on('agent/inbox/inserted', ({agent, message}) => {
    if (message.source.kind !== 'plugin:voice-agent-delivery') return
    const id = message.source.id
    const binding = ownedBinding(ctx, bindings, agent)
    if (!binding?.pendingResults?.delete(id)) return
    // 子代理资源释放与通知提交可能错位，不能让已经收到结果的父级再等一次通知。
    for (const [runId, owner] of delegated) {
      if (owner === binding && id.endsWith(':' + runId)) binding.nativeJobs?.delete(runId)
    }
  })
  ctx.on('subagent/end', ({ runId }) => {
    delegated.get(runId)?.nativeJobs?.delete(runId)
    delegated.delete(runId)
  })

  const previews=new ManagedPreviews(bindings,ctx.logger)
  const previewWatch=setInterval(()=>previews.check(),1000)
  ctx.effect(()=>()=>{clearInterval(previewWatch);return previews.dispose()})
  const route = createBridgeRoute(ctx, config, bindings, settingsReady, () => startupError, retiredBindings, nativeTools, observations, previews)
  ctx.effect(() => {
    const dispose = ctx.webServer.register(route)
    return async () => {
      dispose()
      const closing = [...bindings.values()]
      for (const binding of closing) {
        binding.state = 'retired'
        stopRuntimeReminder(binding, true)
        stopRuntimeActivity(binding)
      }
      try {
        await Promise.all(closing.flatMap(binding => Array.from(binding.screenWorkers?.values() ?? [],worker=>worker.close())))
        const contexts = await Promise.allSettled(closing.map(binding => binding.contextPort?.closing('unload')))
        await Promise.all(closing.map(binding => binding.callbacks?.dispose()))
        const failure = contexts.find(outcome => outcome.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        await observations?.close()
        bindings.clear()
        retiredBindings.clear()
      }
    }
  }, `voice-terminal-shadow-bridge: ${config.routePrefix}`)
}
