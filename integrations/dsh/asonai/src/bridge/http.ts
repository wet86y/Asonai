import { randomUUID } from 'node:crypto'
import { directDeviceDispatch } from './direct-device-dispatch.js'
import { isComputerBinding } from '../shared/program-authority.js'
import { computerUnavailable } from '../shared/computer-unavailable.js'
import { installRootGuidance } from '../shared/tool-guidance.js'
import { manageExecutionHosts } from './execution-hosts.js'
import { ObservationModelUnavailable, ScreenWorker } from './screen-worker.js'
import { VoiceChecklists } from './checklists.js'
import { installRootMaterials, RootMaterials } from './root-materials.js'
import { record } from '../shared/json-record.js'
import { syncMiniMax, MINIMAX_BOOTSTRAP_VERSION, RetiredMiniMaxSessionError } from './minimax.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { restoreVoiceContextFrames } from './image-history.js'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Context } from '../shared/services.js'
import { bindingAttachment, bindingCallback } from './callbacks.js'
/** HTTP component（本机接口组件）：现有 Bridge 2.0 路由与会话操作。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BRIDGE_PROTOCOL_VERSION, json, result, authorized, readBody, readContextChunks, digest, assertEnvelope, redactSensitive } from '../shared/protocol.js'
import type { Json } from '../shared/protocol.js'
import { BUNDLE_VERSION } from '../shared/version.js'
import { CallbackScope } from '../shared/callback.js'
import { BRIDGE_NAME as name, MAX_OBSERVER_RECORDS } from '../shared/identity.js'
import { createAttachedVoiceSession, mainDirectory, sessionOwner } from './settings.js'
import { installRootTools } from './tools.js'
import { installDispatch } from '../subagents/dispatch-tools.js'
import { installMaterialReader } from './material-reader.js'
import { createUserMessage, createBridgeUserMessage } from './messages.js'
import { enqueueAuthoritativeContext, armRuntimeReminder, stopRuntimeReminder, discardResumedAuthoritativeContext, installVoiceTimeContext, installStepExchange, preserveUnwrittenContext, promoteAuthoritativeContext, restoreUnwrittenContext } from './context.js'
import { exportSessionPage, readSessionTelemetry } from './observer.js'
import type { Binding, Config, RetiredBinding } from './contracts.js'
import { rootExecutionId } from '../shared/execution-identity.js'
import { resetProgram, stopRuntimeActivity } from './events.js'
import { prepareContextImages, installImageCapabilityGuard, knownUserFrames } from './images.js'
import { observationStart } from '../shared/voice-context-rendering.js'
import { ensureManagedInstructions, installManagedInstructions } from './managed-instructions.js'
import { closeObservationWorkers, sessionUnavailable, releaseVoiceBinding, resetSessionContext, sessionBoundary, reopenVoiceRuntime } from './session-lifecycle.js'
import { registerVoiceScope } from '../shared/voice-scope.js'
import VoiceCompaction, { compactBoundSessions } from '../shared/compaction.js'
import { hasRunningOwnedWork } from './runtime-details.js'
import type { NativeApprovalTools } from './native-approval-tools.js'
import type { VoiceObservationRuntime } from './observation-runtime.js'
import { permissionSnapshot } from './permissions.js'
import { isRootPermission } from '../shared/root-permissions.js'

export function createBridgeRoute(ctx: Context, config: Config, bindings: Map<string, Binding>, settingsReady: ReturnType<typeof import('./settings.js').initializeAsonaiSettings>, startupError: () => unknown, retiredBindings = new Map<string, RetiredBinding>(), nativeTools?: NativeApprovalTools, observations?: VoiceObservationRuntime, previews?: import('./app-cast.js').ManagedPreviews) {
  // 只读结果随查询重新读取；导出分页仍由 export_id（导出编号）冻结的单份快照保证。
  const reads = new Set(['session.state', 'session.context', 'session.export', 'observer.snapshot', 'observer.update', 'checklist.read'])
  const inFlight = new Map<string, { digest: string; done: Promise<Json | undefined> }>() // inFlight（执行中写请求）：成功和失败均合并，避免未知结果被并发重做。
  return {
    kind: 'prefix' as const,
    // 仅桥接前缀使用项目自身的回环地址和恒时令牌校验，控制台仍需官方登录。
    auth: 'anonymous' as const,
    path: config.routePrefix,
    async handler(req: IncomingMessage, res: ServerResponse) {
      if (!authorized(req)) { json(res, 401, result('unauthorized')); return }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.slice(config.routePrefix.length).replace(/^\//, '')
      if (req.method === 'GET' && path === 'health') {
        json(res, 200, { protocol_version: BRIDGE_PROTOCOL_VERSION, status: 'ok', bundle_version: BUNDLE_VERSION,
          capabilities: ['persistent_session_context'] }); return
      }
      if (req.method !== 'POST') { json(res, 404, result('not_found')); return }
      let releaseContext: (() => void) | undefined
      let releaseRequest: ((failure: Json | undefined) => void) | undefined
      let requestFailure: Json | undefined
      try {
        const segmented = (path === 'context.snapshot' || path === 'context.update')
          && req.headers['content-type'] === 'application/x-voice-context-chunks'
        const body = await (segmented ? readContextChunks : readBody)(req, config.maxBodyBytes)
        if(path==='host.preview.exchange'){
          if(!previews)throw new Error('官方投屏状态机未装配。')
          json(res,200,result('accepted',await previews.exchange(body)));return
        }
        if (path === 'host.execution.manage') {
          const directory = await manageExecutionHosts(ctx, body)
          json(res,200,result('accepted',{directory}))
          return
        }
        if (path === 'host.minimax.sync') {
          if (Object.keys(body).some(key => !['api_key', 'initialize'].includes(key))
            || typeof body.api_key !== 'string' || !body.api_key.trim() || body.api_key.length > 4096
            || typeof body.initialize !== 'boolean') { json(res, 422, result('conflict')); return }
          try {
            await syncMiniMax(ctx, body.api_key, body.initialize)
            json(res, 200, result('accepted', { bootstrap_version: MINIMAX_BOOTSTRAP_VERSION }))
          } catch {
            // 凭据或供应方配置错误可能携带秘密，不返回原始异常。
            json(res, 503, result('conflict', { message: 'MiniMax 同步待重试' }))
          }
          return
        }
        if (path === 'host.observation.retire') {
          if (Object.keys(body).some(key => !['cycle_id'].includes(key)) || typeof body.cycle_id !== 'string'
            || !body.cycle_id || body.cycle_id.length > 128) { json(res, 422, result('conflict')); return }
          observations?.retire(body.cycle_id)
          json(res, 200, result('accepted')); return
        }
        assertEnvelope(body)
        const controls = path.startsWith('context.') || ['wake', 'session.pause', 'session.continue', 'session.cancel', 'session.retire', 'session.open', 'session.resume'].includes(path)
        if (controls && (!Number.isSafeInteger(body.control_generation) || Number(body.control_generation) < 0)) {
          json(res, 422, result('conflict')); return
        }
        const readOnly = reads.has(path)
        const bodyDigest = digest({ path, body })
        if (!readOnly) {
          const key = JSON.stringify(path === 'session.open' || path === 'session.resume'
            ? ['open', body.dsh_session_id] : path === 'session.retire'
              ? ['retire', body.dsh_session_id] : ['request', body.dsh_session_id, body.request_id])
          for (;;) {
            const pending = inFlight.get(key)
            if (pending) {
              if (pending.digest !== bodyDigest) { json(res, 409, result('conflict')); return }
              const failure = await pending.done
              if (failure !== undefined) { json(res, 400, failure); return }
              continue
            }
            let complete!: (failure: Json | undefined) => void
            inFlight.set(key, { digest: bodyDigest, done: new Promise<Json | undefined>(resolve => { complete = resolve }) })
            releaseRequest = failure => { inFlight.delete(key); complete(failure) }
            break
          }
        }
        const retired = retiredBindings.get(body.dsh_session_id)
        if (retired) {
          if (retired.voiceSessionId !== body.voice_session_id) { json(res, 404, result('not_found')); return }
          if (path === 'session.open' || path === 'session.resume') { json(res, 409, result('conflict')); return }
          if (path === 'session.retire' && retired.epoch === body.epoch) {
            const conflict = retired.requestId === body.request_id && retired.digest !== bodyDigest
            json(res, 200, result(conflict ? 'conflict' : 'duplicate')); return
          }
          json(res, 409, result('stale')); return
        }
        const existing = bindings.get(body.dsh_session_id)
        const pauseRevision = existing?.pauseRevision
        if (!existing && path === 'session.retire' && body.archive_only === true) {
          // 版本切换冷退役：只读宿主持久身份，直接归档，禁止恢复旧代理及其待投递结果。
          if (!/^voice-shadow-[0-9a-f-]{36}$/i.test(body.dsh_session_id)
              || !/^conversation[-_][A-Za-z0-9-]+$/.test(body.voice_session_id)) {
            json(res, 409, result('conflict')); return
          }
          const unavailable = await sessionUnavailable(ctx, body.dsh_session_id)
          if (unavailable) { json(res, 404, result('not_found', { reason: unavailable })); return }
          const rootId = SessionId(body.dsh_session_id)
          const persistence = ctx.get('sessionPersistence')
          if (!persistence) throw new Error('旧根持久记录暂不可用')
          const preset = await ctx.agentPresets.resolve('shadow-agent')
          const stored = await persistence.stat(rootId)
          if (!stored) { json(res, 404, result('not_found', { reason: 'session_missing' })); return }
          if (stored.header.parentSession || stored.header.agentPreset !== preset.id) {
            json(res, 409, result('conflict')); return
          }
          const descendants = await ctx.get('subagents')?.listDescendants(rootId) ?? []
          for (const child of descendants) {
            if (!await sessionUnavailable(ctx, String(child.id))) {
              await ctx.workspaceRegistry.archiveSession(child.id, { stopActivity: true })
            }
          }
          await ctx.workspaceRegistry.archiveSession(rootId, { stopActivity: true })
          retiredBindings.set(body.dsh_session_id, {
            voiceSessionId: body.voice_session_id, dshSessionId: body.dsh_session_id,
            epoch: body.epoch, requestId: body.request_id, digest: bodyDigest,
          })
          json(res, 200, result('accepted')); return
        }
        const archiveRead = body.archive_only === true && ['session.state', 'session.resume'].includes(path)
        if (path !== 'session.open' && !['session.export', 'session.pause', 'session.cancel', 'session.retire'].includes(path)) {
          const unavailable = await sessionUnavailable(ctx, body.dsh_session_id)
          if (unavailable && (!archiveRead || unavailable === 'session_missing')) {
            if (existing) {
              await releaseVoiceBinding(existing)
              bindings.delete(body.dsh_session_id)
            }
            json(res, 404, result('not_found', { reason: unavailable })); return
          }
        }
        if (path === 'session.reset' && existing) {
          // 重置回执从完整历史投影恢复，跨进程重试仍用原请求和旧身份确认同一边界。
          const previous = existing.contextOperation ?? Promise.resolve()
          existing.contextOperation = new Promise<void>(resolve => { releaseContext = resolve })
          await previous
          let reset: Record<string, Json>
          try {
            reset = await resetSessionContext(ctx, existing, body, bodyDigest)
          } catch (error) {
            const unavailable = await sessionUnavailable(ctx, body.dsh_session_id)
            if (!unavailable) throw error
            reset = { result: 'not_found', reason: unavailable }
          }
          if (reset.result === 'not_found') {
            await releaseVoiceBinding(existing)
            bindings.delete(body.dsh_session_id)
            json(res, 404, result('not_found', reset)); return
          }
          json(res, 200, result(reset.result === 'duplicate' ? 'duplicate' : 'accepted', reset)); return
        }
        const prior = existing?.requests.get(body.request_id)
        if (prior) {
          if (prior.digest !== bodyDigest) { json(res, 200, result('conflict')); return }
          if (prior.flushPending) {
            if (!await ctx.sessions.flush(existing!.handle!.agent.session)) throw new Error('DSH session persistence did not confirm task delivery')
            prior.flushPending = false
          }
          json(res, 200, result('duplicate', { original: prior.response })); return
        }
        if (path === 'session.open' || path === 'session.resume') {
          if (existing) { json(res, 409, result('conflict')); return }
          const requestedReminderMs = Number(body.runtime_reminder_interval_ms)
          // Runtime reminder interval（运行提醒间隔）: 0 or less = disabled (no periodic advisory; the
          // managed one-time system prompt carries the only time-budget guidance), > 0 = advisory
          // every N ms. A missing or non-integral value keeps the disabled default.
          const reminderIntervalMs = Number.isSafeInteger(requestedReminderMs) && requestedReminderMs > 0
            ? requestedReminderMs : 0
          const binding: Binding = { wakeScope: randomUUID(), get executionId() { return rootExecutionId(this) }, voiceSessionId: body.voice_session_id, dshSessionId: body.dsh_session_id, epoch: body.epoch, controlGeneration: Number(body.control_generation), revision: 0, state: 'active', protocolRecoveryAttempted: false, protocolRecoveryPending: false, handle: undefined, requests: new Map(), records: [], traceRevision: 0, agentState: 'idle', committedSteps: 0, pendingTools: new Map(), pendingToolActivations: new Map(), actionSeq: 0, actionQueue: Promise.resolve(), assistantStreamRevision: 0, pendingThinkingDelta: '', queuedMessages: new Map(), reminderIntervalMs, nextReminderMs: reminderIntervalMs, claimedRevision: 0 }
          binding.assistantPaused = body.assistant_paused === true
          binding.audioAvailable = body.audio_available === true
          // 连接阶段准备的快照随既有上下文交付，不进入语音关键路径做探测。
          const preset = await ctx.agentPresets.resolve('shadow-agent')
          const modelSelection = ctx.agentDefaultModel.currentSelection()
          const setup = async (agentCtx: Context) => {
            await ctx.agentPresets.mount(agentCtx, preset.id)
            const compaction = ctx.agentPresets.serviceFor({ ctx: agentCtx }, 'compaction')
            if (compaction instanceof VoiceCompaction) binding.compaction = compaction.settings
            else delete binding.compaction
            installRootTools(agentCtx, binding)
            installRootMaterials(agentCtx, binding)
            const computerDefinitions = new Map<string, import("@deepseek-ai/dsh-tools").ToolDefinition>()
            const readMaterials = ctx.deviceControl.installAgentTools(agentCtx, binding,
              (callbackPath, payload, signal) => bindingCallback(binding, callbackPath, payload, signal),
              (callbackPath, payload, consume, signal) => bindingAttachment(binding, callbackPath, payload, consume, signal),
              directDeviceDispatch(binding), tool => {
                if (isComputerBinding(tool.name)) computerDefinitions.set(tool.name, tool)
                else agentCtx.tools.register(tool)
              })
            const hybrid = ctx.agentPresets.serviceFor({ctx:agentCtx}, 'hybridTools')
            if (hybrid) await hybrid.install(agentCtx, binding, computerDefinitions)
            else {
              agentCtx.logger.warn('根代理缺少混合工具组件，电脑程序入口暂时不可用。')
              agentCtx.tools.register(computerUnavailable())
              installRootGuidance(agentCtx)
            }
            installMaterialReader(agentCtx, binding, readMaterials)
            installImageCapabilityGuard(agentCtx, binding)
            agentCtx.on('agent/created', ({ agent }) => {
              if (agent.id === binding.dshSessionId) {
                const lists = binding.checklists = new VoiceChecklists(ctx, binding, agent)
                lists.writer(agent, { role: 'root', run: String(agent.id), title: '根代理' }, () => binding.handle?.agent === agent)
                agentCtx.effect(() => () => lists.close())
                installVoiceTimeContext(agent)
                installStepExchange(agent, binding)
                installManagedInstructions(agent)
                agentCtx.get('voiceContextReuse')?.bind(agent, true)
                nativeTools?.install(agent, binding)
                installDispatch(agent, binding)
              }
              return undefined
            })
          }
          let handle: AgentHandle
          if (path === 'session.resume') {
            // A resumed voice session keeps its persisted Session settings; plugin defaults
            // are resolved only for a newly opened session.
            try {
              handle = await ctx.agents.resume({ resumeSessionId: SessionId(body.dsh_session_id), agentOptions: observations?.selection(modelSelection) ?? modelSelection, setup })
            } catch (error) {
              if (error instanceof RetiredMiniMaxSessionError) {
                json(res, 409, result('conflict', { reason: 'model_retired', message: error.message })); return
              }
              // 首次检查后发生手动删除时仍只依据权威盘点分类；损坏、权限及占用错误继续上报。
              const unavailable = await sessionUnavailable(ctx, body.dsh_session_id)
              if (unavailable) { json(res, 404, result('not_found', { reason: unavailable })); return }
              throw error
            }
          } else {
            try {
              const initialized = await settingsReady
              const opened = await createAttachedVoiceSession({
                ctx,
                settings: initialized.settings,
                sessionId: body.dsh_session_id,
                presetId: preset.id,
                globalSelection: modelSelection,
                ...observations === undefined ? {} : { mapModelSelection: selection => observations.selection(selection) },
                setup,
              })
              handle = opened.handle
            } catch (error) {
              const message = String(error instanceof Error ? error.message : error).slice(0, 240)
              console.error('[voice-shadow-bridge] voice session startup failed', {
                session_id: body.dsh_session_id,
                startup_error: startupError() === undefined ? undefined : String(startupError()),
                error: message,
              })
              json(res, 503, result('conflict', { message: `voice session startup failed: ${message}` }))
              return
            }
          }
          binding.handle = handle
          binding.execution?.update(body.execution_snapshot)
          binding.reopenHandle = () => ctx.agents.resume({ resumeSessionId: SessionId(binding.dshSessionId),
            agentOptions: binding.handle!.agent.options, setup })
          binding.restoreContextFrames = () => restoreVoiceContextFrames(ctx, binding)
          binding.attachments = ctx.get('attachments')
          binding.callbacks = new CallbackScope()
          binding.runtimePrepared = body.archive_only === true
          const boundary = sessionBoundary(ctx, binding)
          if (boundary) {
            if (body.archive_only !== true && (boundary.voice_session_id !== body.voice_session_id || boundary.epoch !== body.epoch)) {
              await handle.dispose()
              json(res, 409, result('stale')); return
            }
            binding.archiveStart = boundary.record_start
          }
          // archive_only（仅恢复归档）：不注入提示或启动推理，保留原始持久记录。
          if (path === 'session.resume' && body.archive_only !== true) discardResumedAuthoritativeContext(binding)
          bindings.set(binding.dshSessionId, binding)
          binding.continuous = body.continuous === true
          registerVoiceScope(handle.agent, binding, false)
          void ctx.get?.('voiceAgentTasks')?.deliveries.resume(handle.agent).catch(error => console.warn('原结果交付等待恢复：', String(error)))
          const contexts = ctx.voiceSessionContexts
          if (contexts) {
            binding.contextPort = {
              async opened(strict = false) {
                // 使用根会话持久工作目录；设置变更不能把旧根的研究资料改挂到另一个工作区。
                const cwd = binding.handle!.agent.session.header.cwd
                const ownerWorkspace = sessionOwner(ctx.workspaceRegistry, binding.handle!.agent.session.id)
                const workspace = ownerWorkspace === undefined && cwd ? await ctx.workspaceRegistry.resolveByPath(cwd) : ownerWorkspace
                if (!workspace) {
                  if (strict) throw new Error('根会话工作区不可用，无法确认所有代理上下文重置。')
                  console.error('[voice-session-context] 根会话缺少已登记工作区，研究分支未开启。'); return
                }
                const workspaceId = String(workspace.id)
                const owner = { voiceSessionId: binding.voiceSessionId, epoch: binding.epoch }
                if (binding.rootMaterials?.epoch !== binding.epoch) binding.rootMaterials = new RootMaterials(binding.epoch, ctx.get('voiceContextReuse')?.preparer)
                await contexts.open({
                  requestEvaluation: async (source, id, report) => {
                    if (binding.voiceSessionId !== owner.voiceSessionId || binding.epoch !== owner.epoch) throw new Error('旧代次研究通知已失效。')
                    const root = binding.handle!.agent
                    const parked = root.status === 'idle'
                    const delivered = await ctx.voiceAgentTasks.deliveries.agent(root, String(root.id), [{ type: 'text',
                      text: source === 'research_stage'
                        ? '优先问题已有阶段成果，整项委派尚未结算。按当前资料槽读取最新卡片：' + JSON.stringify(report)
                        : source === 'research_failed'
                        ? `研究任务失败，原任务编号：${id}。失败说明与实际变更：${JSON.stringify(report)}。旧结论和暂存合并按报告保留，由根代理决定下一步。`
                        : `研究资料已更新：${source}（研究完成或恢复），原任务编号：${id}。按资料库中的真实任务状态读取已完成卡片。` }],
                      `research-notice:${owner.voiceSessionId}:${owner.epoch}:${id}`, parked)
                    if (!['accepted', 'duplicate'].includes(String(delivered.result))) throw new Error('研究通知尚未进入根收件箱。')
                    if (delivered.parked !== true) return
                    const receipt = await ctx.voiceAgentTasks.deliveries.callback(root, '/api/internal/dsh-bridge/root.trigger', {
                      request_id: `research-trigger:${owner.voiceSessionId}:${owner.epoch}:${id}`, voice_session_id: owner.voiceSessionId, dsh_session_id: binding.dshSessionId,
                      epoch: owner.epoch, source,
                    })
                    if (receipt.result !== 'accepted' && receipt.result !== 'duplicate') throw new Error('根代理事件未受理。')
                  },
                  publishMaterial: (id, version, value) => binding.rootMaterials!.publish(id, version, value),
                  unfinishedResearch: (session, run) => binding.epoch === owner.epoch
                    ? binding.checklists?.unfinishedResearch(session, run) ?? [] : [],
                  settleChecklist: (session, run, state) => {
                    if (binding.epoch === owner.epoch) binding.checklists?.finish(session, run, state)
                  },
                  bindChecklist: (agent, run, title, current) => {
                    const lists = binding.checklists!
                    if (agent.session.header.parentSession !== binding.dshSessionId) throw new Error('研究代理不属于此根会话')
                    const valid = () => binding.epoch === owner.epoch && binding.voiceSessionId === owner.voiceSessionId && current()
                    const dispose = lists.writer(agent, { role: 'research', run, title }, valid)
                    return state => { dispose(); if (binding.epoch === owner.epoch) lists.finish(String(agent.id), run, state, agent) }
                  },
                  root: binding.handle!.agent, rootId: binding.dshSessionId,
                  registerResearchCards: tool => {
                    binding.researchCards = tool
                    return () => { if (binding.researchCards === tool) delete binding.researchCards }
                  },
                  voiceSessionId: binding.voiceSessionId, epoch: binding.epoch, workspaceId, cwd: cwd ?? mainDirectory(ctx.workspaceRegistry, workspace),
                  captureResearchFiles: async (paths, exec) => binding.routedExecution?.captureResearchFiles(paths, exec),
                  updateExecutionSnapshot: snapshot => {
                    if (binding.state === 'active' && binding.voiceSessionId === body.voice_session_id && binding.epoch === body.epoch) binding.execution?.update(snapshot)
                  },
                  ...(binding.compaction ? { compaction: binding.compaction } : {}) }, strict)
              },
              closing: reason => contexts.close(binding.dshSessionId, reason),
            }
          }
          const voiceLabel = binding.voiceSessionId.replace(/^conversation[-_]/, '').slice(0, 8)
          ctx.sessionTitle.rename(handle.agent.session, `Voice Shadow · ${voiceLabel} · epoch ${binding.epoch}`)
          if (body.archive_only !== true) {
            const activate = async () => {
              binding.checklists?.replay()
              await binding.contextPort?.opened()
              ensureManagedInstructions(handle.agent)
              registerVoiceScope(handle.agent, binding)
              void ctx.get?.('voiceAgentTasks')?.deliveries.resume(handle.agent).catch(error => console.warn('原结果交付等待恢复：', String(error)))
            }
            if (binding.assistantPaused || path === 'session.resume' && body.compact_only === true) {
              // 压缩可恢复持久根记录。监控及输入只在下一次正式业务使用时启用。
              let starting: Promise<void> | undefined
              binding.resumeForInput = () => starting ??= activate().then(() => { delete binding.resumeForInput },
                error => { starting = undefined; throw error })
            } else await activate()
          }
          const response = result('accepted', { dsh_session_id: binding.dshSessionId, wake_scope: binding.wakeScope!, permissions: permissionSnapshot(ctx, binding) })
          binding.requests.set(body.request_id, { digest: bodyDigest, response })
          json(res, 200, response); return
        }
        if (!existing || existing.voiceSessionId !== body.voice_session_id) { json(res, 404, result('not_found')); return }
        // 没有退役回执的 retired（已停止准入）绑定仍可能正在或等待重试收尾，不能提前确认完成。
        if (existing.epoch !== body.epoch || existing.state !== 'active' && path !== 'session.retire'
          && !(path === 'session.cancel' && body.release_runtime === true)
          && !(path === 'session.state' && body.archive_only === true)) { json(res, 409, result('stale')); return }
        if (controls) {
          if (Number(body.control_generation) < (existing.controlGeneration ?? 0)) { json(res, 409, result('stale')); return }
          existing.controlGeneration = Number(body.control_generation)
        }
        existing.execution?.update(body.execution_snapshot)
        if (path.startsWith('context.') || path === 'wake') {
          const previous = existing.contextOperation ?? Promise.resolve()
          existing.contextOperation = new Promise<void>(resolve => { releaseContext = resolve })
          await previous
          const replay = existing.requests.get(body.request_id)
          if (replay) { json(res, 200, replay.digest === bodyDigest ? result('duplicate', { original: replay.response }) : result('conflict')); return }
          if (record(existing).state === 'retired' || existing.epoch !== body.epoch || Number(body.control_generation) !== existing.controlGeneration) { json(res, 409, result('stale')); return }
        }
        const business = ['wake','task.deliver','observation.open','observation.step','session.compact'].includes(path)
        const interrupted = () => existing.assistantPaused || existing.pauseRevision !== pauseRevision
          || existing.epoch !== body.epoch || existing.state !== 'active'
        if ((business && interrupted()) || (path === 'session.continue' && existing.pauseRevision !== pauseRevision)) {
          json(res, 409, result('stale', { message:'助手已暂停。' })); return
        }
        if (!existing.assistantPaused && existing.resumeForInput && ['wake', 'task.deliver', 'context.snapshot', 'context.update', 'context.promote'].includes(path)) {
          await existing.resumeForInput()
          // 恢复时允许关机先行。保持原任务编号，留给原调度器补送。
          if (business && interrupted()) { json(res, 409, result('stale')); return }
        }
        let response: Json
        if (path === 'session.permissions.set') {
          const before = permissionSnapshot(ctx, existing)
          if (!isRootPermission(body.preset) || !Number.isSafeInteger(body.expected_revision) || !before)
            response = result('conflict', { permissions: before })
          else if (body.expected_revision !== before.revision) response = result('conflict', { permissions: before })
          else {
            ctx.permissionPresets.set(existing.handle!.agent.session, body.preset)
            response = result('accepted', { permissions: permissionSnapshot(ctx, existing) })
            const stored = { digest: bodyDigest, response, flushPending: true }
            existing.requests.set(body.request_id, stored)
            if (!await ctx.sessions.flush(existing.handle!.agent.session)) throw new Error('根权限落盘未确认，请按原请求对账。')
            stored.flushPending = false
          }
        } else if (path === 'checklist.read') {
          response = result('accepted', existing.checklists!.read(body.id))
        } else if (path === 'observation.open') {
          // 重发旧重置请求可能先恢复活动状态，此时父实例仍在替换。
          if (existing.runtimeReopening) throw new Error('根会话执行环境正在重建，暂不能创建观察代理。')
          const workers = existing.screenWorkers ??= new Map()
          const opening = existing.openingWorkers ??= new Set()
          if (typeof body.worker_id !== 'string' || !body.worker_id || workers.has(body.worker_id)
            || opening.has(body.worker_id) || workers.size + opening.size >= 8) throw new Error('观察代理身份重复或已达上限。')
          opening.add(body.worker_id)
          const controlGeneration = existing.controlGeneration
          const parent = existing.handle!.agent
          try {
            let worker: ScreenWorker
            try { worker = await ScreenWorker.open(ctx, parent, body.worker_id, body.model_policy) }
            catch (error) {
              // 只有权威宿主确认未创建且原父身份未变，才允许有限恢复。
              if (ctx.agents.list().some(agent => String(agent.id) === body.worker_id) || existing.state !== 'active'
                || existing.handle?.agent !== parent || existing.controlGeneration !== controlGeneration) throw error
              json(res, 200, result('not_started', { message: redactSensitive(String(error)).slice(0, 240) }))
              return
            }
            if (interrupted()
                || !Object.is(controlGeneration, existing.controlGeneration) || existing.handle!.agent !== parent) {
              await worker.close()
              throw new Error('观察委派所属根会话已结束。')
            }
            workers.set(body.worker_id,worker)
          } finally {
            opening.delete(body.worker_id)
          }
          response = result('accepted')
        } else if (['observation.update', 'observation.step', 'observation.close', 'observation.revise', 'observation.receipt'].includes(path)) {
          const worker = existing.screenWorkers?.get(String(body.worker_id))
          if (path === 'observation.receipt' && (!worker || worker.handle.agent.id !== body.worker_id)) {
            await ScreenWorker.queueRootReceipt(ctx, existing.handle!.agent, body.application_receipt as Json)
            response = result('accepted', { receipt_owner: 'root_history' })
          } else if (!worker || worker.handle.agent.id !== body.worker_id) response = result('stale')
          else if (path === 'observation.update') response = result(worker.offer(body) ? 'accepted' : 'stale')
          else if (path === 'observation.revise') {
            await worker.revise(Number(body.assignment_revision), String(body.task_id), Number(body.step_number))
            existing.checklists?.observationProgress(body.progress, true)
            response = result('accepted')
          } else if (path === 'observation.receipt') {
            await worker.acceptReceipt(body.application_receipt as Json, existing.handle!.agent)
            existing.checklists?.observationProgress(body.progress)
            response = result('accepted')
          } else if (path === 'observation.close') {
            existing.checklists?.observationProgress(body.progress)
            try {
              if (body.application_receipt) await worker.acceptReceipt(body.application_receipt as Json, existing.handle!.agent)
            } finally {
              if (body.keep_worker === true) await worker.revise(Number(body.assignment_revision), String(body.task_id))
              else {
                await worker.close()
                existing.screenWorkers?.delete(String(body.worker_id))
                const previous = existing.observationReceipts?.get(String(body.worker_id))
                if (previous) existing.requests.delete(previous)
                existing.observationReceipts?.delete(String(body.worker_id))
              }
            }
            response = result('accepted')
          } else {
            try {
              response = result('accepted', { decision: await worker.step(body, existing.handle!.agent), ...worker.captureRequest() })
            } catch (error) {
              if (!(error instanceof ObservationModelUnavailable)) throw error
              response = result('not_started', { code: 'OBSERVATION_MODEL_UNAVAILABLE', message: error.message })
            }
          }
        } else if (path === 'context.promote') {
          if (!Number.isSafeInteger(body.context_revision) || body.frames !== undefined) response = result('conflict')
          else if (Number(body.context_revision) !== existing.revision) response = result('resync_required')
          else if (body.resume_activation_id != null && body.resume_activation_id !== existing.activationId) response = result('stale')
          else {
            if (typeof body.audio_available === 'boolean') existing.audioAvailable = body.audio_available
            promoteAuthoritativeContext(existing, body)
            response = result('accepted', { context_revision: existing.revision })
          }
        } else if (path === 'context.snapshot' || path === 'context.update') {
          const revision = Number(body.context_revision)
          const isSnapshot = path.endsWith('snapshot')
          const contextDigest = digest({ revision, from_revision: body.from_revision, frames: body.frames,
            resume_activation_id: body.resume_activation_id ?? null })
          if (!Number.isSafeInteger(revision) || revision < 0) response = result('conflict')
          else if (!isSnapshot && Number(body.from_revision) !== existing.revision) response = result('resync_required')
          else if (!isSnapshot && revision <= Number(body.from_revision)) response = result('conflict')
          else if (revision < existing.revision) response = result('stale')
          else if (revision === existing.revision && existing.contextDigest === contextDigest) {
              if (typeof body.audio_available === 'boolean') existing.audioAvailable = body.audio_available
              console.info('[voice-shadow-bridge] context merge', {
                action: 'duplicate', context_revision: revision,
                frame_count: Array.isArray(body.frames) ? body.frames.length : 0,
              })
              response = result('duplicate')
          }
          else if (!isSnapshot && revision === existing.revision) response = result('conflict')
          else {
            await prepareContextImages(existing, (Array.isArray(body.frames) ? body.frames : []) as Json[])
            if (record(existing).state === 'retired' || existing.epoch !== body.epoch || Number(body.control_generation) !== existing.controlGeneration) { json(res, 409, result('stale')); return }
            enqueueAuthoritativeContext(existing, body, isSnapshot ? 'snapshot' : 'delta')
            if (typeof body.audio_available === 'boolean') existing.audioAvailable = body.audio_available
            existing.revision = revision
            existing.contextDigest = contextDigest
            existing.traceRevision += 1
            existing.records.push({
              trace_revision: existing.traceRevision,
              type: 'voice/context',
              data: { source: 'Asonai', epoch: existing.epoch, revision, update: isSnapshot ? 'snapshot' : 'delta' },
            })
            response = result('accepted', { context_revision: revision })
          }
        } else if (path === 'wake') {
          const revision = Number(body.context_revision)
          if (revision !== existing.revision) response = revision < existing.revision ? result('stale') : result('resync_required')
          else {
            if (typeof body.audio_available === 'boolean') existing.audioAvailable = body.audio_available
            existing.runtimePrepared = false
            existing.continuous = body.continuous === true
            restoreUnwrittenContext(existing, body)
            existing.activationId = String(body.activation_id ?? '')
            promoteAuthoritativeContext(existing, { ...body, resume_activation_id: existing.activationId })
            existing.closingEvaluation = existing.predecessor = undefined
            existing.activationOrigin = 'voice'
            existing.actionSeq = 0
            existing.terminalActivationId = undefined
            existing.protocolRecoveryAttempted = false
            existing.protocolRecoveryPending = false
            existing.traceRevision += 1
            existing.records.push({ trace_revision: existing.traceRevision, type: 'voice/activation', data: { activation_id: existing.activationId } })
            if (existing.records.length > MAX_OBSERVER_RECORDS) existing.records.splice(0, existing.records.length - MAX_OBSERVER_RECORDS)
            const observation = existing.pendingContext?.frames.some(frame => record(frame).kind === 'observation_notice')
            const wake = createBridgeUserMessage([{ type: 'text', text: observation
              ? observationStart
              : `VOICE SHADOW ACTIVATION\nActivation: ${existing.activationId}\nRevision: ${existing.revision}`
              + (existing.continuous ? '\n评估本批最新对话与事件，自主执行有价值的工作、研究或引导。没有工作即可自然结束，不重复已完成的操作。' : '\nJudge and execute the current task. End only with a Voice Bridge terminal tool.') }], undefined, existing)
            if (existing.handle!.agent.status === 'idle') existing.handle!.agent.followup(wake)
            else if (!observation) existing.handle!.agent.steer(wake)
            armRuntimeReminder(existing)
            response = result('accepted')
          }
        } else if (path === 'task.deliver') {
          const taskId = String(body.task_id ?? '')
          const occurrenceId = String(body.occurrence_id ?? '')
          const text = String(body.text ?? '').trim()
          const target = String(body.target ?? 'shadow_agent')
          if (!taskId || !occurrenceId || !text) response = result('conflict')
          else {
            const message = createUserMessage({
              content: [{
                type: 'text',
                text: `定时任务 ${taskId} 已到期。请在当前主线会话中按普通消息处理。需要创建时的背景可调用 read_wake_reference(task_id) 按需读取。目标：${target}。若需向 Voice 汇报，请调用 publish_voice_event；目标为 voice_llm 或 both 时应主动投递语音事件。\n\n任务内容：${text}`,
              }],
              source: { kind: 'schedule' },
            }, occurrenceId)
            const deliveries = ctx.voiceProjections.deliveries.stateOf(existing.handle!.agent.session)
            const committed = deliveries && Object.hasOwn(deliveries, occurrenceId) ? deliveries[occurrenceId] : undefined
            if (committed !== undefined && committed !== digest(message.content)) {
              json(res, 200, result('conflict')); return
            }
            if (committed === undefined) {
              existing.runtimePrepared = false
              existing.handle!.agent.followup(message)
            }
            response = result(committed === undefined ? 'accepted' : 'duplicate', { dsh_session_id: existing.dshSessionId, message_id: occurrenceId })
            // 加入官方收件箱后即记录提交身份；磁盘确认失败时只补落盘，不再次执行副作用。
            const delivery = { digest: bodyDigest, response, flushPending: true }
            existing.requests.set(body.request_id, delivery)
            const flushed = await ctx.sessions.flush(existing.handle!.agent.session)
            if (!flushed) throw new Error('DSH session persistence did not confirm task delivery')
            delivery.flushPending = false
          }
        } else if (path === 'session.pause') {
          existing.pauseRevision = (existing.pauseRevision ?? 0) + 1
          existing.assistantPaused = true
          const root = existing.handle!.agent
          const unfinished = root.status !== 'idle' || hasRunningOwnedWork(ctx, bindings, existing)
            || root.inbox.nextTurn.length > 0
          const activation_id = existing.activationId ?? ''
          stopRuntimeActivity(existing)
          stopRuntimeReminder(existing, true)
          preserveUnwrittenContext(existing)
          const owned = new Set([root])
          for (const agent of ctx.agents.list?.() ?? []) {
            if (agent === root) continue
            try { if (ctx.subagents.rootOf(agent) === root) owned.add(agent) }
            catch { /* 不属于语音根的独立会话 */ }
          }
          const jobs = ctx.get('jobs')
          for (const agent of owned) {
            agent.cancel({ kind: 'hook', reason: 'asonai-pause' }, { keepInbox: true })
            for (const job of jobs?.list(agent.id) ?? []) {
              if (job.owner === agent.id && job.status === 'running') jobs!.kill(job.id, agent.id, '用户已关闭助手')
            }
          }
          await Promise.all([...owned].map(agent => agent.whenIdle()))
          if (!await ctx.sessions.flush(root.session)) throw new Error('暂停记录未保存')
          response = result('accepted', { unfinished, activation_id, program_cleanup: existing.programCleanup?.state ?? 'released' })
        } else if (path === 'session.continue') {
          existing.assistantPaused = false
          const root = existing.handle!.agent
          if (existing.resumeForInput) await existing.resumeForInput()
          else await ctx.get?.('voiceAgentTasks')?.deliveries.resume(root)
          if (interrupted()) { json(res, 409, result('stale')); return }
          const continued = root.session.snapshotEvents().some(event =>
            event.type === 'user/message' && event.data.id === body.request_id
            || event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === body.request_id))
          if (body.activation_id && !continued && !existing.assistantPaused) {
            existing.activationId = String(body.activation_id)
            existing.activationOrigin = 'voice'
            existing.terminalActivationId = undefined
            existing.runtimePrepared = false
            promoteAuthoritativeContext(existing, { ...body, resume_activation_id: existing.activationId })
            const continuation = createBridgeUserMessage([{ type: 'text',
              text: '总开关重新开启。沿用原会话继续被中断的任务。核对原任务编号、子任务和工具回执，仅续办未完成步骤。状态未知时先查回执或实际结果，避免重复执行已经生效的操作。' }], body.request_id, existing)
            root.followup(continuation)
            armRuntimeReminder(existing)
          }
          response = result('accepted')
          const ticket = { digest: bodyDigest, response, flushPending: true }
          existing.requests.set(body.request_id, ticket)
          if (!await ctx.sessions.flush(root.session)) throw new Error('续办记录未保存')
          ticket.flushPending = false
        } else if (path === 'session.computer_stop') {
          if(body.control_generation!==(existing.controlGeneration??0)){json(res,409,result('stale'));return}
          if (existing.programCleanup?.state !== 'pending') resetProgram(existing)
          response=result('accepted', {program_cleanup: existing.programCleanup?.state ?? 'released'})
        } else if (path === 'session.cancel') {
          if (body.release_runtime === true) existing.state = 'resetting'
          stopRuntimeActivity(existing)
          stopRuntimeReminder(existing, true); preserveUnwrittenContext(existing); existing.handle!.agent.cancel({ kind: 'hook', reason: 'asonai-cancel' }, { keepInbox: false }); existing.pendingReminder = undefined; delete existing.activationId
          // whenIdle（结算至空闲）包括工具取消与最终记录，不能只确认取消信号。
          await existing.handle!.agent.whenIdle()
          if (!existing.runtimeReopening && !await ctx.sessions.flush(existing.handle!.agent.session)) throw new Error('session cancel persistence failed')
          if (body.release_runtime === true) {
            await existing.callbacks?.dispose()
            try {
              await reopenVoiceRuntime(ctx, existing)
            } catch (error) {
              const unavailable = await sessionUnavailable(ctx, body.dsh_session_id)
              if (!unavailable) throw error
              await releaseVoiceBinding(existing)
              bindings.delete(body.dsh_session_id)
              json(res, 404, result('not_found', { reason: unavailable })); return
            }
            existing.callbacks = new CallbackScope()
            existing.state = 'active'
          }
          response = result('accepted')
        } else if (path === 'session.retire') {
          await closeObservationWorkers(existing)
          await existing.contextPort?.closing('retire')
          // 先关闭准入再等待空闲和落盘；失败仍保留绑定，允许退役重试完成收尾。
          existing.state = 'retired'
          stopRuntimeActivity(existing)
          stopRuntimeReminder(existing, true); existing.handle!.agent.cancel({ kind: 'hook', reason: 'asonai-retire' }, { keepInbox: false }); existing.pendingContext = undefined; existing.queuedMessages?.clear(); existing.pendingReminder = undefined; delete existing.activationId
          await existing.handle!.agent.whenIdle()
          if (!await ctx.sessions.flush(existing.handle!.agent.session)) throw new Error('session retire persistence failed')
          // Retire（解绑归档）后的后台回执不再属于活跃会话，取消并等待释放。
          await existing.callbacks?.dispose()
          existing.exportSnapshot = undefined
          const voiceLabel = existing.voiceSessionId.replace(/^conversation[-_]/, '').slice(0, 8)
          ctx.sessionTitle.rename(existing.handle!.agent.session, `Voice Shadow · ${voiceLabel} · epoch ${existing.epoch} · retired`)
          // 旧事务的独立会话退役后同步退出普通列表，完整持久记录由原生归档保留。
          await ctx.workspaceRegistry.archiveSession(SessionId(existing.dshSessionId), { stopActivity: true })
          retiredBindings.set(existing.dshSessionId, {
            voiceSessionId: existing.voiceSessionId, dshSessionId: existing.dshSessionId,
            epoch: existing.epoch, requestId: body.request_id, digest: bodyDigest,
          })
          bindings.delete(existing.dshSessionId)
          // 官方 Agent（执行代理）及持久历史继续由 DSH（后台执行宿主）管理；仅释放桥接自有副本。
          existing.requests.clear()
          existing.records.length = 0
          existing.pendingTools.clear()
          existing.pendingToolActivations.clear()
          existing.toolArguments?.clear()
          response = result('accepted')
        } else if (path === 'session.compact') {
          if (body.mode !== 'manual' && body.mode !== 'idle') { json(res, 422, result('conflict')); return }
          const controller = new AbortController()
          const disconnect = () => controller.abort()
          res.once('close', disconnect)
          try {
            const { outcomes, errors } = await compactBoundSessions(ctx, existing.handle!.agent, body.mode, controller.signal)
            response = errors.length ? result('conflict', { outcomes, message: errors.join('；') }) : result('accepted', { outcomes })
          } finally { res.off('close', disconnect) }
        } else if (path === 'session.state') {
          if (body.include_checklists === true) existing.checklists?.replay()
          const revisions = body.exchange_revisions ?? []
          const settlements = body.settlement_ids ?? []
          if (!Array.isArray(revisions) || revisions.some(v => !Number.isSafeInteger(v) || v <= 0)
              || !Array.isArray(settlements) || settlements.some(id => typeof id !== 'string' || !id)) {
            json(res, 200, result('conflict')); return
          }
          const receipts: Record<string, Json> = {}
          if (revisions.length || settlements.length) {
            if (!await ctx.sessions.flush(existing.handle!.agent.session)) throw new Error('根交流消息落盘未确认')
            const written = knownUserFrames(existing, true)
            if (revisions.length) receipts.written_revisions = [...new Set<number>(revisions)].filter(v => written.has(`${existing.epoch}:${v}`))
            if (settlements.length) receipts.written_settlements = [...new Set<string>(settlements)].filter(id => written.has(`${existing.epoch}:settled:${id}`))
          }
          // 只有同一实例的去重记录能证明请求缺失。换代后的空表不构成重发依据。
          const probe = body.wake_request_id
          if (typeof probe === 'string' && probe) {
            const prior = existing.requests.get(probe)
            const key = JSON.stringify(['request', existing.dshSessionId, probe])
            receipts.wake_status = prior ? record(prior.response).result === 'accepted' ? 'accepted' : 'rejected'
              : inFlight.has(key) ? 'pending'
                : existing.wakeScope && body.wake_scope === existing.wakeScope ? 'missing' : 'unknown'
          }
          response = result('accepted', {
            ...receipts, ...(existing.wakeScope ? { wake_scope: existing.wakeScope } : {}),
            permissions: permissionSnapshot(ctx, existing),
            state: existing.state, assistant_paused: Boolean(existing.assistantPaused),
            program_cleanup: existing.programCleanup?.state ?? 'released',
            control_generation: existing.controlGeneration ?? 0,
            context_revision: existing.revision,
              audio_available: existing.audioAvailable === true,
            activation_id: existing.activationId ?? '',
            activation_origin: existing.activationOrigin ?? 'voice',
            terminal: !existing.activationId,
            agent_state: existing.handle!.agent.status,
            waiting_for_result: existing.paused === true,
            ready_for_handoff: existing.state === 'active' && !existing.activationId && existing.handle!.agent.status === 'idle'
              && !hasRunningOwnedWork(ctx, bindings, existing),
            record_count: existing.handle!.agent.session.snapshotEvents().length - (existing.archiveStart ?? 0), // record_count（本轮归档记录数）。
            record_start: existing.archiveStart ?? 0, // record_start（本轮起始水位）。
          })
        } else if (path === 'session.export') {
          if (!await ctx.sessions.flush(existing.handle!.agent.session)) throw new Error('session export persistence failed')
          response = result('accepted', exportSessionPage(existing, body))
        } else if (path === 'session.context') {
          const budget = { chars: 100_000 }
          const rows: Array<{ role: string; text: string }> = []
          for (const item of existing.handle!.agent.session.snapshotEvents().filter(item => Number(item.seq) >= (existing.archiveStart ?? 0)).slice(-240).reverse()) {
            if (!['user/message', 'assistant/message', 'tool/result'].includes(String(item?.type))) continue
            const data = record(item.data)
            const message = item.type === 'user/message' ? data : record(data.message)
            if (item.type === 'user/message' && record(message.source).kind === 'plugin:' + name) continue
            const raw = message.content ?? data.content ?? data.message ?? data
            const rendered = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')
            const text = rendered.slice(0, budget.chars).trim()
            budget.chars -= text.length
            if (text) rows.unshift({ role: String(item.type), text })
            if (budget.chars <= 0) break
          }
          response = result('accepted', { rows: rows })
        } else if (path === 'observer.snapshot' || path === 'observer.update') {
          const since = Number(body.trace_revision ?? 0)
          const first = existing.records[0]?.trace_revision ?? existing.traceRevision
          if (!Number.isSafeInteger(since) || since < 0 || since > existing.traceRevision) response = result('resync_required')
          else if (since > 0 && since < first - 1) response = result('resync_required')
          else {
            const records = existing.records.filter(item => item.trace_revision > since)
            response = result('accepted', {
              mode: since === 0 ? 'snapshot' : (records.length ? 'update' : 'unchanged'),
              trace_revision: existing.traceRevision,
              agent_state: existing.agentState,
              committed_model_steps: existing.committedSteps,
              telemetry: readSessionTelemetry(existing, ctx.get('sessionProjections')),
              pending_tools: [...existing.pendingTools.entries()].map(([call_id, name]) => ({ call_id, name })),
              pending_subagents: [...existing.pendingTools.entries()]
                .filter(([, name]) => name === 'agent_create' || name.includes('subagent'))
                .map(([call_id, tool]) => ({ call_id, tool })),
              records: records.map(item => ({ ...item })),
            })
          }
        } else response = result('not_found')
        // 高频清单由观察会话自己的修订和步骤号去重，根不累计其逐次请求回执。
        if (!readOnly && !['observation.receipt', 'observation.update'].includes(path) && existing.state === 'active' && record(response).result !== 'not_found') {
          if (path === 'observation.step') {
            const receipts = existing.observationReceipts ??= new Map<string,string>()
            const previous = receipts.get(String(body.worker_id))
            if (previous) existing.requests.delete(previous)
            receipts.set(String(body.worker_id),body.request_id)
          }
          existing.requests.set(body.request_id, { digest: bodyDigest, response })
        }
        json(res, response && record(response).result === 'not_found' ? 404 : 200, response)
      } catch (error) {
        requestFailure = result('conflict', { message: redactSensitive(String(error instanceof Error ? error.message : error)).slice(0, 2000),
          ...(typeof record(error).code === 'string' ? { code: String(record(error).code) } : {}) })
        json(res, 400, requestFailure)
      } finally {
        releaseContext?.()
        releaseRequest?.(requestFailure)
      }
    },
  }
}
