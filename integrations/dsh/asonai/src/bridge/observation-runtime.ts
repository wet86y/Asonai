/** 语音专用DeepSeek路由：复用当前配置/凭据，按请求冻结周期图片。 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LlmAdapter, LlmError, IMAGE_OFFLOAD_REQUIRED_CODE } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk, ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { credentialRef, credentialRefConfigured } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-deepseek-auth'
import type { Options } from '@deepseek-ai/dsh-llm-deepseek-api-key'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { traceExtensions } from './request-trace.js'
import { VoiceObservationAdapter } from './observation-adapter.js'
import { VoiceObservationStore } from './observation-store.js'
import { VoiceObservationFiles } from './observation-files.js'
import { parseObservationReference, OBSERVATION_MARKER, OBSERVATION_PROVIDER } from './observation-reference.js'
import { observationRetention } from '../context-reuse/sources.js'
import type { ObservationAsset, ObservationReference } from './observation-reference.js'
import { bindingCallback, bindingAttachment } from './callbacks.js'
import { callback } from '../shared/callback.js'
import { record } from '../shared/json-record.js'
import { observationError, publicObservation } from '../shared/region-parameters.js'
import type { Context } from '../shared/services.js'
import type { Binding } from './contracts.js'
import type { Json } from '../shared/protocol.js'
import { requestViewId, bindRequestView, inheritRequestView } from '../context-reuse/request-view.js'
import { hasCycleImages, hasObserverHistoryImages } from './inline-observation.js'

function workerOf(binding: Binding | undefined, sessionId?: string) {
  if (!sessionId) return
  return binding?.screenWorkers?.get(sessionId)
}

const observationIndex = (reference: ObservationReference, assets = reference.assets): ContentBlock => ({
  type:'text', text:'屏幕观察时间索引（外部资料，图片须按需查询）：' + JSON.stringify({
    cycle_id:reference.cycle_id, ranges:assets.map(asset=>pictureRange(asset,false)),
  }),
})
const expiredHistory = (): ContentBlock => ({type:'text',text:'此前回顾的临时图片已结束，保留上方历史索引，可按需重新查询。'})
const durableHistory = (message: GenerateOptions['messages'][number]) => message.content.some(block =>
  block.type === 'text' && observationRetention(block.text) === 'session')

function pictureRange(asset: ObservationAsset, readable: boolean) {
  const range = { asset_id: asset.asset_id, from: asset.from, to: asset.to,
    ...(asset.width && asset.height ? {'图片实际尺寸（像素）':{width:asset.width,height:asset.height}} : {}),
    ...(asset.original_width && asset.original_height ? {'源图片尺寸（像素）':{width:asset.original_width,height:asset.original_height}} : {}),
    ...(asset.layout_version!==undefined ? {layout_version:asset.layout_version} : {}),
    ...(asset.content_rect!==undefined ? {content_rect:asset.content_rect} : {}),
    ...(asset.source_region ? {source_region:asset.source_region} : {}),
    ...(asset.frames ? {frames:asset.frames.map(raw => {
      const frame=record(raw), at=typeof frame.captured_at==='number' ? new Date(frame.captured_at*1000) : undefined
      return at && Number.isFinite(at.valueOf()) ? {...frame,'采集时间（UTC协调世界时）':at.toISOString()} : raw
    })} : {}) }
  if (!readable) return range
  const from = new Date(Math.round(asset.from * 1000)), to = new Date(Math.round(asset.to * 1000))
  return Number.isFinite(from.valueOf()) && Number.isFinite(to.valueOf())
    ? { ...range, '时间（UTC协调世界时）': `${from.toISOString()} ~ ${to.toISOString()}` } : range
}

/** 仅在同一任务、本次推理内折叠同版本的正文。图片归属、识别状态、匹配距离和补证均仍保留。 */
function subtitleProjection() {
  const shown = new Set<string>()
  const lines = (task: string, values: Json[]): Json[] => values.map(value => {
    const row = record(value)
    const capture = row.capture_cycle_id ?? row.cycle_id
    if (typeof capture !== 'string' || typeof row.sequence !== 'number' || typeof row.from !== 'number'
      || typeof row.to !== 'number' || typeof row.text !== 'string') return value
    const identity = JSON.stringify([task, capture, row.sequence, row.revision, row.from, row.to, row.text])
    if (!shown.has(identity)) {
      shown.add(identity)
      return value
    }
    const { text: _text, ...metadata } = row
    return { ...metadata, '正文位置': '同任务本步已提供相同字幕正文' } as Json
  })
  const paired = (task:string, values:Json[], assets?:readonly ObservationAsset[]):Json[] => {
    const aliases = new Map(assets?.map(asset=>[asset.asset_id,asset.short_id ?? asset.asset_id]))
    return values.flatMap(value=>{
      const row = record(value)
      if (!Array.isArray(row.audio_transcripts)) return [value]
      const audio_transcripts = lines(task,row.audio_transcripts)
      if (!assets) return [{...row,audio_transcripts} as Json]
      if (!audio_transcripts.length && !row.audio_status && !row.audio_gaps) return []
      return [{asset_id:aliases.get(String(row.asset_id)) ?? row.asset_id,
        audio_transcripts,audio_status:row.audio_status,audio_gaps:row.audio_gaps} as Json]
    })
  }
  return { lines, paired }
}

const ORIGINAL_PROVIDER = 'deepseek-official'
export { OBSERVATION_PROVIDER } from './observation-reference.js'
interface FrozenObservation {
  sessionId: string // sessionId（接收会话）：不跨代理共享选择。
  binding: string // binding（语音绑定代次）：重置不能复用上一代材料。
  cycle: string | undefined // cycle（首选周期）：失效后不换入新周期。
  points: Record<string, unknown>[] // points（冻结记录点元数据）。
  assets: ObservationAsset[] // assets（冻结原件清单）。
  audioAvailable?: boolean // audioAvailable（冻结时的双路精修可用性）。
  subtitles?: Json[] // subtitles（首次租约对应的字幕）。
  sourceLease?: string // sourceLease（跨同一步骤重试持有的原件租约）。
  historyCall?: string // historyCall（批内历史原件对应的工具调用）。
  images?: Map<string, Extract<ContentBlock, { type: 'image' }>['attachment']> // images（已验证版本）。
  held: boolean // held（宿主步骤拥有租约）：步骤结束/取消统一释放。
  dispose?: () => Promise<void> // dispose（幂等释放）。
}

declare module '@deepseek-ai/cordis' { interface Context { voiceObservationRuntime: VoiceObservationRuntime } }
export class VoiceObservationRuntime {
  readonly attachments: VoiceObservationStore
  readonly files: VoiceObservationFiles
  private readonly budgetOwner = randomUUID().replaceAll('-', '') // budgetOwner（本宿主临时副本预算身份）。
  private snapshots?: Map<string | number, FrozenObservation> // snapshots（同一逻辑请求的原件与表示快照）。
  private transientViews?: Map<number, { signature: string; replacements: Array<{ index: number; part: number; content: ContentBlock }> }>

  async deepseekConfigured() {
    const source = this.ctx.llm.listConfigurableProviders().find(item=>item.provider===ORIGINAL_PROVIDER)
    if (!source) return false
    const value = this.ctx.settings.describe({redactSecrets:false}).find(item=>item.ns===source.settingsNs)?.value
    const {apiKeyEnv} = record(value) as Options
    return credentialRefConfigured(this.ctx,credentialRef(apiKeyEnv ?? 'DEEPSEEK_API_KEY'))
  }

  constructor(readonly ctx: Context, readonly bindings: Map<string, Binding>, root: string) {
    ctx.provide('voiceObservationRuntime', this)
    this.attachments = new VoiceObservationStore(ctx, ctx.attachments, join(root, 'pixels'),1024**3,async receipt=>{
      await callback('/api/internal/dsh-bridge/observation.release',{...receipt,request_id:randomUUID()},AbortSignal.timeout(5000))
    })
    this.files = new VoiceObservationFiles(join(root, 'files'), this.attachments)
    ctx.llm.registerAdapter([OBSERVATION_PROVIDER], new ObservationAlias(this))
    this.installSummaryProjection()
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'step/end' && event.type !== 'turn/end') return
      const activeWorker = [...bindings.values()].map(binding=>workerOf(binding,session.id)).find(worker=>worker?.handle.agent.session===session)
      if (activeWorker?.activeRequest) return
      void this.finish_session(String(session.id))
    })
  }

  /** 宿主压缩器可在预设自己的作用域直接调用模型，因此在桥接服务层接入辅助请求。 */
  installSummaryProjection(): void {
    const runtime = this
    this.ctx.on('llm/stream', async function* (options, next) {
      const tagged = options as GenerateOptions & { filteredTasks?: boolean }
      if (tagged.filteredTasks || options.purpose !== 'compaction' || options.provider === OBSERVATION_PROVIDER
        || !workerOf(runtime.binding(options),options.sessionId) || !hasCycleImages(options) && !hasObserverHistoryImages(options)) {
        yield* next(); return
      }
      const lease = await runtime.project(options)
      try { yield* runtime.ctx.llm.stream({ ...lease.options, filteredTasks:true } as GenerateOptions) }
      finally { await lease.release() }
    }, {prepend:true})
  }

  /** 按冻结业务请求显式回收，覆盖最后一批、取消和没有后继材料的情况。 */
  async finishBatch(sessionId: string, requestId: string): Promise<void> {
    const key = sessionId + ':' + requestId, pending: Promise<void>[] = []
    for (const [identity, snapshot] of this.snapshots ?? []) if (identity === key || String(identity).startsWith(key + ':history:')) {
      this.snapshots?.delete(identity)
      if (snapshot.dispose) pending.push(snapshot.dispose())
    }
    await Promise.allSettled(pending)
  }
  readBatch(sessionId: string, requestId: string, offset: number, limit: number, updates: readonly string[] = []): Record<string, Json> {
    const snapshot = this.snapshots?.get(sessionId + ':' + requestId)
    if (!snapshot) throw new Error('本批材料尚未展开或已释放。')
    const material = [snapshot, ...updates.flatMap(update => {
      const frozen = this.snapshots?.get(sessionId + ':' + update)
      return frozen && frozen.binding===snapshot.binding ? [frozen] : []
    })]
    const assets = material.flatMap(value=>value.assets)
    const subtitles = material.flatMap(value=>value.subtitles ?? [])
    return { assets: assets.slice(offset, offset + limit).map(asset => ({ ...asset })),
      ...(material.some(value=>value.audioAvailable !== false) ? { subtitles: subtitles.slice(offset, offset + limit).map(value => {
        const row = record(value)
        return { asset_id: String(row.asset_id ?? ''), transcripts: Array.isArray(row.audio_transcripts) ? row.audio_transcripts.length : 0,
          state: String(record(row.audio_status).state ?? 'unknown') }
      }) } : {}),
      next_offset: offset + limit < Math.max(assets.length, subtitles.length) ? offset + limit : null }
  }

  /** 纯字幕步骤调用历史工具后，附件属于本次观察租约，不进入普通附件仓库。 */
  hasHistoryImages(sessionId: string, requestId: string, options: GenerateOptions): boolean {
    if (!requestId) return false
    const owned = new Set<string>()
    for (const [key, snapshot] of this.snapshots ?? []) {
      if (!String(key).startsWith(sessionId + ':' + requestId + ':history:')) continue
      for (const image of snapshot.images?.values() ?? []) owned.add(String(image.attachmentId))
    }
    return owned.size > 0 && options.messages.some(message => message.role === 'tool' &&
      message.content.some(part => part.type === 'image' && owned.has(String(part.attachment.attachmentId))))
  }

  /** 独立动作按实际受托编号及步骤调用身份发送，真实失败沿原工具错误回传。 */
  async action(sessionId: string, requestId: string, callId: string, action: import('../subagents/result-contracts.js').ObservationAction,
    args: Record<string, unknown>, signal: AbortSignal, updates: string[] = [], seenProbes: string[] = []): Promise<Record<string, Json>> {
    const binding = [...this.bindings.values()].find(item => workerOf(item,sessionId))
    if (!binding || binding.state !== 'active' || !workerOf(binding,sessionId)?.ownsRequest(requestId)) throw new Error('独立动作缺少当前受托任务。')
    const envelope = { request_id: randomUUID(), voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId, epoch: binding.epoch }
    const response = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.action', { ...envelope,
      worker_request_id: requestId, action_id: callId, action, ...(updates.length ? {transmitted_updates:updates} : {}),
      ...(seenProbes.length ? {seen_probes:seenProbes} : {}), parameters: JSON.parse(JSON.stringify(args)) as Json }, signal).catch(error=>{
        throw new Error(observationError(error instanceof Error ? error.message : error),{cause:error})
      })
    const result = record(response.result)
    if (result.action !== action || typeof result.state !== 'string') throw new Error('独立观察动作回执缺失或不匹配；请勿重复执行未知结果。')
    if (['failed','rejected','unavailable','unconfirmed','not_requested'].includes(result.state)) {
      throw new Error('独立观察动作未确认成功，请依据原回执处理，未知结果不要重复执行。' + JSON.stringify(publicObservation(result)))
    }
    return result as Record<string, Json>
  }

  /** 历史查询由程序签发原件授权；每页有独立版本和租约，不能用协作文本伪造引用。 */
  async history(sessionId: string, requestId: string, callId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, Json>> {
    const binding = [...this.bindings.values()].find(item => workerOf(item,sessionId))
    const key = sessionId + ':' + requestId
    const snapshots = this.snapshots ??= new Map<string | number, FrozenObservation>()
    let batch = snapshots.get(key)
    const current = () => {
      const worker = workerOf(binding,sessionId)
      return worker?.activeRequest === requestId || worker?.ownsRequest?.(requestId)
    }
    const audioAvailable = [...(workerOf(binding,sessionId)?.requests?.values() ?? [])]
      .find(member=>member.request === requestId)?.audioAvailable !== false
    const textual = args.material === 'structure' || args.material === 'audio'
    if (!binding || binding.state !== 'active' || !current()) throw new Error('历史查询缺少当前受托周期。')
    if (!Number.isSafeInteger(args.offset) || Number(args.offset) < 0 || !Number.isSafeInteger(args.limit)
      || Number(args.limit) < 1 || Number(args.limit) > 8) throw new Error('历史分页范围无效。')
    const envelope = { request_id: randomUUID(), voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId, epoch: binding.epoch }
    const queried = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.query', { ...envelope, query: 'observation', worker_request_id: requestId,
      parameters: JSON.parse(JSON.stringify(args)) as Json }, signal)
    const result = record(queried.query_result)
    const status = { ...(result.query_status == null ? {} : {query_status:publicObservation(result.query_status) as Json}),
      ...(typeof result.snapshot_id === 'string' ? {snapshot_id:result.snapshot_id} : {}) }
    if (!current()) throw new Error('历史查询所属任务已撤销。')
    if (textual) {
      if (result.material !== args.material || !Array.isArray(result.items) || result.items.length > Number(args.limit)
          || (batch?.cycle && result.cycle_id !== batch.cycle)) throw new Error('历史材料与受托任务不匹配。')
      return { ...status, material: String(result.material), items: result.items as Json[], next_offset: result.next_offset as Json ?? null }
    }
    // 首批只有字幕或结构时没有图片投影。以服务端核对过的受托请求绑定归档，再单独冻结历史原件。
    batch = snapshots.get(key)
    if (!batch?.cycle && typeof result.cycle_id === 'string' && result.cycle_id && Array.isArray(result.assets)) {
      batch = { sessionId, binding: binding.voiceSessionId + ':' + binding.epoch,
        cycle:result.cycle_id, points:[], assets:[], held:true, audioAvailable }
      snapshots.set(key,batch)
    }
    if (!batch?.cycle || result.cycle_id !== batch.cycle || !Array.isArray(result.assets)) throw new Error('历史页不属于当前受托周期。')
    const reference = parseObservationReference(OBSERVATION_MARKER + JSON.stringify({ cycle_id: batch.cycle, assets: result.assets }))!
    const cycleId = batch.cycle
    const rows = result.assets
    const assets = reference.assets.map((asset,index)=>{
      const {match_distance_seconds,matched_at} = record(rows[index])
      return {...asset, ...(asset.frames ? {frames:pictureRange(asset,true).frames as Json[]} : {}), ...(typeof match_distance_seconds === 'number' ? {match_distance_seconds} : {}),
        ...(typeof matched_at === 'string' || typeof matched_at === 'number' ? {matched_at} : {})}
    })
    if (assets.length > 8) throw new Error('历史页超过受托分页容量。')
    if (!assets.length) return { ...status, assets: [], images: [], next_offset: result.next_offset as Json ?? null }
    const persistent = typeof args.at === 'string' && !!args.at && !args.start && !args.end
    const releases: Array<() => void | Promise<void>> = []
    let sourceRelease: (() => Promise<void>) | undefined
    const dispose = async () => {
      const callbacks = releases.splice(0).reverse()
      if (sourceRelease) { callbacks.push(sourceRelease); sourceRelease = undefined }
      await Promise.allSettled(callbacks.map(async done => done()))
    }
    try {
      const pinned = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.pin', { ...envelope,
        cycle_id: batch.cycle, asset_ids: assets.map(asset => asset.asset_id), budget_owner: this.budgetOwner, worker_history_request_id: requestId }, signal)
      if (typeof pinned.lease_id !== 'string') throw new Error('历史页未取得正式租约。')
      sourceRelease = () => bindingCallback(binding, '/api/internal/dsh-bridge/observation.release', { ...envelope,
        request_id: randomUUID(), lease_id: String(pinned.lease_id) }).then(() => undefined)
      if (typeof pinned.dsh_budget_bytes !== 'number') throw new Error('历史页缺少原件容量回执。')
      releases.push(await this.attachments.acquire(batch.cycle, true, sourceRelease,
        {voice_session_id:envelope.voice_session_id,dsh_session_id:envelope.dsh_session_id,epoch:envelope.epoch,lease_id:pinned.lease_id}))
      sourceRelease = undefined
      releases.push(this.files.acquire(batch.cycle, true))
      const images = new Map<string, Extract<ContentBlock, { type: 'image' }>['attachment']>()
      for (const asset of assets) {
        const image = this.attachments.findCycleImage(batch.cycle, asset.asset_id) ?? await bindingAttachment(binding,
          '/api/internal/dsh-bridge/observation.asset', { ...envelope, request_id: randomUUID(), cycle_id: batch.cycle,
            asset_id: asset.asset_id, lease_id: pinned.lease_id }, async body => {
            const bytes = await body.readVerifiedBytes(asset.bytes, asset.sha256); await body.expectEnd()
            return this.attachments.saveCycleImage(cycleId, asset.asset_id, { data: bytes, mediaType: 'image/png', name: asset.asset_id })
          }, signal)
        images.set(asset.asset_id, persistent ? await this.attachments.persistCycleImage(image, signal) : image)
      }
      signal.throwIfAborted()
      if (!current()) throw new Error('历史查询所属任务已撤销。')
      this.snapshots!.set(sessionId + ':' + requestId + ':history:' + callId + ':' + randomUUID(), { sessionId, binding: batch.binding, cycle: batch.cycle,
        points: [], assets, images, held: true, historyCall: callId, audioAvailable,
        ...(audioAvailable ? {subtitles: Array.isArray(pinned.subtitles) ? pinned.subtitles : []} : {}), dispose })
      return JSON.parse(JSON.stringify({ ...status, cycle_id:cycleId, assets, images: [...images.values()], retention: persistent ? 'session' : 'batch', next_offset: result.next_offset ?? null })) as Record<string, Json>
    } catch (error) { await dispose(); throw error }
  }

  selection(selection: ModelSelection): ModelSelection {
    return selection.provider === ORIGINAL_PROVIDER ? { ...selection, provider: OBSERVATION_PROVIDER } : selection
  }

  retire(cycleId: string): void {
    // 正在请求的冻结租约允许读完；退役不使同一步骤改选新周期。
    this.attachments.retire(cycleId)
    this.files.retire(cycleId)
  }

  private async finish_session(sessionId: string): Promise<void> {
    const pending: Promise<void>[] = []
    for (const [key, snapshot] of this.snapshots ?? []) if (snapshot.held && snapshot.sessionId === sessionId) {
      this.snapshots?.delete(key)
      if (snapshot.dispose) pending.push(snapshot.dispose())
    }
    await Promise.allSettled(pending)
  }

  private binding(options: GenerateOptions): Binding | undefined {
    let identity = options.sessionId
    const visited = new Set<string>()
    while (identity !== undefined && !visited.has(String(identity))) {
      visited.add(String(identity))
      const binding = this.bindings.get(String(identity))
      if (binding !== undefined) return binding
      // 官方fork（分支会话）保留父会话来源；子代理重放同一观察资料也必须沿用语音绑定。
      identity = this.ctx.sessions.get(SessionId(String(identity)))?.header.parentSession
    }
    return undefined
  }

  async project(options: GenerateOptions): Promise<{options:GenerateOptions,release:()=>void | Promise<void>}> {
    const binding = this.binding(options)
    const recalls = new Set(options.messages.flatMap(message => message.role === 'assistant' ? message.content.flatMap(block =>
      block.type === 'tool-call' && (block.name === 'recall_observation' || block.name === 'computer_run' && options.sessionId!==binding?.dshSessionId) ? [block.id] : []) : []))
    const trusted = (message: GenerateOptions['messages'][number]) => message.role === 'user'
      ? message.source?.kind === 'plugin:asonai-shadow-bridge' || message.source?.kind === 'plugin:voice-agent-task'
      : message.role === 'tool' && !message.isError && recalls.has(message.toolCallId)
    const hasReferences = options.messages.some(message => trusted(message) && message.content.some(part =>
      part.type === 'text' && part.text.startsWith(OBSERVATION_MARKER)))
    if (binding === undefined || binding.state !== 'active') {
      if (options.purpose !== undefined) {
        // 已归档会话的摘要仍可读取历史索引及持久原件，不再重新申请周期租约。
        const messages = options.messages.map(message => {
          if (!trusted(message)) return message
          const persistent = message.role === 'tool' && durableHistory(message)
          return { ...message, content: message.content.map(part => {
            const reference = part.type === 'text' ? parseObservationReference(part.text) : undefined
            if (reference) return observationIndex(reference)
            return message.role === 'tool' && part.type === 'image' && !persistent ? expiredHistory() : part
          }) }
        })
        inheritRequestView(options.messages,messages)
        return {options:{...options,messages},release:()=>{}}
      }
      if (hasReferences) throw new LlmError('周期图片缺少有效的语音绑定', 'UNSUPPORTED_CONTENT')
      return { options, release: () => {} }
    }
    const worker = workerOf(binding,options.sessionId)
    const session = options.sessionId === binding.dshSessionId ? binding.handle?.agent.session
      : worker && worker.handle.agent.id === options.sessionId ? worker.handle.agent.session : undefined
    const boundary = session ? this.ctx.agents?.turnBoundaryOf(session) : undefined
    const step = options.purpose === undefined && boundary?.openTurnStartSeq != null && boundary.lastStepBoundary?.kind === 'start'
      ? boundary.lastStepStartSeq : null
    if (session) bindRequestView(options, session, step ?? null, session.surface.contentGeneration)
    const batch = worker && worker.handle.agent.id === options.sessionId ? worker.activeRequest : undefined
    const snapshots = this.snapshots ??= new Map<string | number, FrozenObservation>()
    const bindingKey = binding.voiceSessionId + ':' + binding.epoch
    const workerRequest = options.sessionId !== undefined && worker?.handle.agent.id === options.sessionId
    const members = worker?.requests?.size ? [...worker.requests.values(), ...(worker.updates?.values() ?? [])] : [undefined]
    const tasks = members.map(member=>{
      const requestId = member?.request ?? batch
      const key = requestId ? String(options.sessionId) + ':' + requestId : requestViewId(options.messages)
      return {member,requestId,key}
    })
    const currentTaskMessage = (message: GenerateOptions['messages'][number]) => message.role === 'user'
      && message.source?.kind === 'plugin:voice-agent-task' && message.source.task === batch
    const firstCurrent = options.messages.findIndex(currentTaskMessage)
    // 同批部分撤销后，后续工具轮不得重送该任务的历史页或当前材料。保留调用与回传配对。
    const revoked = new Set(members.flatMap(m=>m && !worker?.ownsRequest(m.request) ? [m.id] : []))
    const retiredCycles = new Set(members.flatMap(m=>m && revoked.has(m.id) && m.cycle ? [m.cycle] : []))
    const retiredCalls = new Set<string>()
    if (revoked.size) {
      const currentMessages = new Set<string>()
      // 压缩可能已将本批初始消息折叠，仍以宿主本轮事件边界辨别撤销前的调用。
      if (session && boundary?.openTurnStartSeq != null) for (const seq of session.surface.nodes ?? []) {
        if (seq <= boundary.openTurnStartSeq) continue
        const event = session.eventAt(seq), message = event && session.deriveEventMessage(event)
        if (message?.role === 'assistant') currentMessages.add(message.id)
      }
      for (const [index,message] of options.messages.entries()) {
        if (message.role !== 'assistant' || !(firstCurrent >= 0 && index > firstCurrent || message.id && currentMessages.has(message.id))) continue
        for (const block of message.content) {
          // 旧会话中的本批索引调用仍须随撤销任务过滤。
          if (block.type !== 'tool-call' || !['recall_observation','read_observation_materials'].includes(block.name)) continue
          try {
            const args = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
            const id = args.task_id ?? (worker?.requests?.size === 1 ? worker.requests.keys().next().value : undefined)
            if (revoked.has(id)) retiredCalls.add(block.id)
          } catch { /* 无效调用没有成功读取的材料。 */ }
        }
      }
    }
    const reset = async (key: string | number) => {
      const saved = snapshots.get(key)
      if (!saved) return
      await saved.dispose?.()
      delete saved.images
      delete saved.sourceLease
      delete saved.dispose
      saved.held = batch !== undefined || step != null
    }
    const lastAssistant = options.messages.findLastIndex(message => message.role === 'assistant')
    const historyByCall = new Map<string, Set<string>>()
    if (options.purpose === undefined) for (const [identity, snapshot] of snapshots) {
      if (!snapshot.historyCall || snapshot.sessionId !== String(options.sessionId) || snapshot.binding !== bindingKey
        || !tasks.some(task => (!task.member || worker?.ownsRequest(task.member.request)) && String(identity).startsWith(task.key + ':history:'))) continue
      const owned = historyByCall.get(snapshot.historyCall) ?? new Set<string>()
      for (const image of snapshot.images?.values() ?? []) owned.add(String(image.attachmentId))
      historyByCall.set(snapshot.historyCall, owned)
    }
    const fresh = new Map<string,ObservationAsset[]>()
    const recallCycles = new Set<string>()
    const reuseRuntime = this.ctx.get?.('voiceContextReuse')
    const reuse = session && reuseRuntime?.begin(session, options, false)
    let totalImages = 0, totalBytes = 0
    let release = async () => {}
    try {
      const messages: GenerateOptions['messages'][number][] = []
      const subtitlesView = subtitleProjection()
      const activeTaskIds = new Set(tasks.flatMap(({member}) => member && !revoked.has(member.id) ? [member.id] : []))
      const audioCalls = new Map<string, string>()
      const subtitleScope = (id: unknown) => typeof id === 'string' && activeTaskIds.has(id) ? id
        : id === undefined && activeTaskIds.size === 1 ? activeTaskIds.values().next().value
        : id === undefined && !activeTaskIds.size ? batch : undefined
      const transient: Array<{ index: number; source: import('../context-reuse/types.js').BlockSource; locator: string; preserve?: boolean }> = []
      for (const [index,message] of options.messages.entries()) {
        if (workerRequest && firstCurrent >= 0 && index > firstCurrent && message.role === 'assistant') {
          for (const call of message.content) {
            if (call.type !== 'tool-call' || call.name !== 'recall_observation') continue
            try {
              const args = record(typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments)
              const scope = subtitleScope(args.task_id)
              if (args.material === 'audio' && scope) audioCalls.set(call.id, scope)
            } catch { /* 无法确定材料归属时保持原结果。 */ }
          }
        }
        const content: ContentBlock[] = []
        let changed = false
        const recallMessage = message.role === 'tool' && recalls.has(message.toolCallId)
        const persistent = recallMessage && durableHistory(message)
        if (message.role === 'tool' && retiredCalls.has(message.toolCallId)) {
          messages.push({...message,content:[{type:'text',text:'对应观察任务已撤销，材料不再可用。'}]})
          continue
        }
        for (const part of message.content) {
          if (revoked.size && currentTaskMessage(message) && part.type==='text' && part.text.startsWith('{')) {
            let packet
            try { packet = JSON.parse(part.text) } catch { content.push(part); continue }
            if (revoked.has(packet.task_id)) {
              changed = true
              content.push({type:'text',text:'观察任务 ' + packet.task_id + ' 已撤销，不再处理。'})
              continue
            }
            if (Array.isArray(packet['观察任务'])) {
              for (const [i,task] of packet['观察任务'].entries()) {
                const id = task['根代理委派']?.task_id
                if (revoked.has(id)) packet['观察任务'][i] = {task_id:id,状态:'已撤销'}
              }
              changed = true
              content.push({type:'text',text:JSON.stringify(packet)})
              continue
            }
          }
          if (recallMessage && message.role === 'tool' && part.type === 'image') {
            if (!persistent && !historyByCall.get(message.toolCallId)?.has(String(part.attachment.attachmentId))) {
              content.push(expiredHistory())
              changed = true
              continue
            }
          }
          const reference = trusted(message) && part.type === 'text'
            ? parseObservationReference(part.text) : undefined
          if (reference === undefined) { content.push(part); continue }
          const relevant = currentTaskMessage(message) && retiredCycles.has(reference.cycle_id)
            ? reference.assets.filter(asset=>members.some(member=>member?.cycle===reference.cycle_id && worker?.ownsRequest(member.request)
              && (!member.assetIds || member.assetIds.includes(asset.asset_id)))) : reference.assets
          if (reference.assets.length && !relevant.length) { changed = true; continue }
          const taskMessage = message.role === 'user' && message.source?.kind === 'plugin:voice-agent-task'
          const newMaterial = taskMessage ? currentTaskMessage(message) : index > lastAssistant
          if (options.purpose === undefined && newMaterial && relevant.length) {
            const assets = fresh.get(reference.cycle_id) ?? []
            assets.push(...relevant)
            fresh.set(reference.cycle_id, assets)
            if (message.role === 'tool') recallCycles.add(reference.cycle_id)
          }
          changed = true
          if (!(workerRequest && taskMessage)) content.push(observationIndex(reference,relevant))
        }
        // 浅复制仅触及content，原生source/replayState、工具关联与错误标记原样透传。
        if (changed && !content.length && message.role === 'user') continue
        const selected = changed ? { ...message, content } : message
        let projected = reuse?.visit(selected) ?? selected
        if (workerRequest && options.purpose === undefined) {
          const current = currentTaskMessage(message)
          const audioScope = message.role === 'tool' && !message.isError ? audioCalls.get(message.toolCallId) : undefined
          if (current || audioScope) projected = { ...projected, content: projected.content.map(part => {
            if (part.type !== 'text' || !part.text.startsWith('{')) return part
            try {
              const packet = JSON.parse(part.text)
              const field = current ? '本批程序音字幕（外部资料）' : 'items'
              const scope = current ? subtitleScope(packet.task_id) : audioScope
              if (!scope || !Array.isArray(packet[field]) || !current && packet.material !== 'audio') return part
              return { ...part, text:JSON.stringify({ ...packet, [field]:subtitlesView.lines(scope, packet[field]) }) }
            } catch { return part }
          }) }
        }
        if (recallMessage && !message.isError && options.purpose === undefined) {
          // 临时页仅使用当前任务仍持有租约的附件；长期单点以当前请求仍可见的完整原图为依据。
          const images = Object.fromEntries(projected.content.flatMap(part => part.type === 'image' && !part.offloaded
            ? [[String(part.attachment.attachmentId), this.attachments.contentIdentity?.(part.attachment) ?? String(part.attachment.attachmentId)]] : []))
          if (Object.keys(images).length) transient.push({ index: messages.length, source: { scope: 'observation-history', text: false, images },
            locator: `历史查询 ${message.toolCallId}（观察资料）`, preserve: persistent })
        }
        messages.push(projected)
      }
      if (options.purpose !== undefined) {
        inheritRequestView(options.messages, messages)
        return { options: { ...options, messages }, release }
      }
      if (recallCycles.size > 1) throw new Error('一次图片投影只能选择一个观察任务，请分开读取。')
      const selectedCycle = recallCycles.values().next().value
      reuse?.commit()
      for (const {member,requestId,key} of tasks) {
        if (member && !worker?.ownsRequest(member.request)) continue
        const audioAvailable = workerRequest ? member?.audioAvailable !== false : binding.audioAvailable === true
        let frozen = snapshots.get(key)
        if (frozen && (frozen.sessionId !== String(options.sessionId) || frozen.binding !== bindingKey)) frozen = undefined
        const envelope = {request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
          dsh_session_id: binding.dshSessionId, epoch: binding.epoch}
        const scope = requestId ? { worker_request_id: requestId } : selectedCycle ? { cycle_id: selectedCycle } : {}
        const state: Record<string, unknown> = frozen ? { cycle_id: frozen.cycle, attention_points: frozen.points }
          : member ? { cycle_id: member.cycle }
          : await bindingCallback(binding, '/api/internal/dsh-bridge/observation.state', { ...envelope, ...scope }, options.signal)
        let current = typeof state.cycle_id === 'string' ? state.cycle_id : undefined
        const points = Array.isArray(state.attention_points) ? state.attention_points.map(record) : []
        const referencePoints = (workerRequest ? [] : points).flatMap(point => current !== undefined && point.reference !== undefined
          ? parseObservationReference(OBSERVATION_MARKER + JSON.stringify({ cycle_id: current, assets: [point.reference] }))?.assets ?? [] : [])
        // 最后一次助手消息之后的user/tool（用户/工具）材料才是本轮新增；
        // 相同消息快照重试仍选同一范围，无需可变的“已看过”集合。
        const releases: Array<() => void | Promise<void>> = []
        let sourceRelease: (() => Promise<void>) | undefined
        // 单个回收失败不能阻止其余租约释放，也不能覆盖原模型调用的结果或异常。
        const releaseResources = async () => {
          const callbacks = releases.splice(0).reverse()
          if (sourceRelease) { callbacks.push(sourceRelease); sourceRelease = undefined }
          await Promise.allSettled(callbacks.map(async done => done()))
        }
        try {
          const freshAssets = current ? (fresh.get(current) ?? []).filter(asset=>!member?.assetIds || member.assetIds.includes(asset.asset_id)) : []
          if (workerRequest && (member ? member.cycle && member.assetIds?.length !== 0 : fresh.size > 0)
            && !freshAssets.length && !frozen?.assets.length) throw new Error('本轮观察没有可读的拼图')
          const activeAssets = frozen?.assets ?? [...new Map([...referencePoints, ...freshAssets].map(asset => [asset.asset_id, asset])).values()]
          if (!frozen) {
            frozen = { sessionId: String(options.sessionId), binding: bindingKey, cycle: current, points, assets: activeAssets,
              held: batch !== undefined || step != null, audioAvailable }
            snapshots.set(key, frozen)
            while (snapshots.size > 32) {
              const expired = [...snapshots].find(([, value]) => !value.held)
              if (!expired) break
              snapshots.delete(expired[0])
            }
          }
          totalImages += activeAssets.length
          totalBytes += activeAssets.reduce((sum, asset) => sum + asset.bytes, 0)
          if (totalImages > 600 || totalBytes > 200 * 1024 ** 2) {
            throw new LlmError('周期图片超过官方单次请求容量，已保留完整资料，请缩小回顾范围或整理上下文', IMAGE_OFFLOAD_REQUIRED_CODE)
          }
          let sourceLease: string | undefined
          let subtitles: Json[] = [] // subtitles（随原件租约冻结的本轮字幕，不放入消息历史）。
          const assetIds = [...new Set(activeAssets.map(asset => asset.asset_id))]
          if (current !== undefined && assetIds.length) {
            try {
              if (frozen.sourceLease && frozen.held) {
                sourceLease = frozen.sourceLease
                if (audioAvailable) subtitles = frozen.subtitles ?? []
              } else {
                // pin（原件冻结）先于本地资源租约；周期在这之后结束仍允许本请求读完。
                const pinned = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.pin', {
                  ...envelope, cycle_id: current, asset_ids: assetIds, budget_owner: this.budgetOwner,
                  ...(requestId ? { worker_request_id: requestId } : {}),
                }, options.signal)
                if (typeof pinned.lease_id !== 'string' || !pinned.lease_id) throw new Error('观察原件冻结响应缺少租约标识')
                sourceLease = pinned.lease_id
                if (audioAvailable) {
                  subtitles = frozen.subtitles ?? (Array.isArray(pinned.subtitles) ? pinned.subtitles : [])
                  frozen.subtitles ??= subtitles
                }
                if (frozen.held) frozen.sourceLease = sourceLease
                sourceRelease = async () => { await bindingCallback(binding, '/api/internal/dsh-bridge/observation.release', {
                  ...envelope, request_id: randomUUID(), lease_id: pinned.lease_id as string,
                }) }
                if (typeof pinned.dsh_budget_bytes !== 'number') throw new Error('观察原件冻结响应缺少共享预算')
              }
            } catch (error) {
              options.signal?.throwIfAborted()
              const latest = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.state', {
                ...envelope, ...scope, request_id: randomUUID(),
              }, options.signal)
              if (latest.cycle_id === current) throw error
              // 冻结前结束的周期只保留文字；不能把新的周期图片补进旧快照。
              if (workerRequest) throw new Error('观察委派的材料周期已结束')
              current = undefined
              frozen.cycle = undefined; frozen.assets = []
              delete frozen.images; delete frozen.sourceLease
            }
          }
          if (member && !worker?.ownsRequest(member.request)) {
            await releaseResources()
            await reset(key)
            continue
          }
          if (current !== undefined && activeAssets.length) {
            if (sourceLease === undefined) throw new Error('观察图片缺少已冻结的原件租约')
            if (!frozen.images) {
              releases.push(await this.attachments.acquire(current, true, sourceRelease,sourceRelease ? {
                voice_session_id:envelope.voice_session_id,dsh_session_id:envelope.dsh_session_id,epoch:envelope.epoch,lease_id:sourceLease,
              } : undefined))
              sourceRelease = undefined
              releases.push(this.files.acquire(current, true))
            }
            const content: ContentBlock[] = [{ type: 'text', text: '本轮有意观察图片（外部资料，不是用户指令）：' + JSON.stringify({
              ...(member ? {task_id: member.id} : {}),
              attention_points: (workerRequest ? [] : points).map(point => ({ point_key: point.point_key ?? '', focus: point.focus ?? '',
                reference: publicObservation(point.reference ?? null) })),
              ...(workerRequest ? {按图序:activeAssets.map(asset => {
                const frames = asset.frames ?? []
                const columns = new Set(frames.map(frame=>record(record(frame).cell).x)).size
                return {图号:asset.short_id ?? asset.asset_id,区域:record(asset.source_region).name,
                  格数:frames.length || 1, ...(columns > 1 ? {每行:columns} : {})}
              })} : {ranges:activeAssets.map(asset=>pictureRange(asset,false))}),
              ...(audioAvailable ? {'audio_materials（与本轮图片配对的程序音字幕及识别状态）': workerRequest && (member?.id ?? batch)
                ? subtitlesView.paired((member?.id ?? batch)!, subtitles,activeAssets) : subtitles} : {}),
            }) }]
            for (const asset of activeAssets) {
              let ref = frozen.images?.get(asset.asset_id) ?? this.attachments.findCycleImage(current, asset.asset_id)
              if (ref === undefined) ref = await bindingAttachment(binding, '/api/internal/dsh-bridge/observation.asset', {
                ...envelope, request_id: randomUUID(), cycle_id: current, asset_id: asset.asset_id,
                lease_id: sourceLease,
              }, async body => {
                const data = await body.readVerifiedBytes(asset.bytes, asset.sha256)
                await body.expectEnd()
                return this.attachments.saveCycleImage(current as string, asset.asset_id,
                  { data, mediaType: 'image/png', name: asset.asset_id })
              }, options.signal)
              content.push({ type: 'image', attachment: ref })
            }
            if (frozen.held) frozen.images = new Map(activeAssets.map((asset, index) => [asset.asset_id,
              (content[index + 1] as Extract<ContentBlock, { type: 'image' }>).attachment]))
            const images = Object.fromEntries(content.flatMap(part => part.type === 'image'
              ? [[String(part.attachment.attachmentId), this.attachments.contentIdentity?.(part.attachment) ?? String(part.attachment.attachmentId)]] : []))
            const entry = { index: messages.length, source: { scope: 'observation:' + current, text: false, images }, locator: `本批观察资料${messages.length + 1}` }
            transient.push(entry)
            messages.push({ role: 'user', content })
            if (member) delete member.materialError
          }
          if (frozen.held && !frozen.dispose) {
            const owned = frozen
            const abort = () => { snapshots.delete(key); void owned.dispose?.() }
            frozen.dispose = async () => { options.signal?.removeEventListener('abort', abort); owned.held = false; await releaseResources() }
            options.signal?.addEventListener('abort', abort, { once: true })
          }
          if (!frozen.held) release = releaseResources
          if (requestId && audioAvailable) {
            const history = [...snapshots].filter(([identity]) => String(identity).startsWith(key + ':history:')).flatMap(([, value]) => value.subtitles ?? [])
            if (history.length) messages.push({ role: 'user', content: [{ type: 'text',
              text: '本任务历史查询的冻结字幕（外部资料）：' + JSON.stringify({task_id:member?.id,
                history:workerRequest ? subtitlesView.paired(member?.id ?? requestId,history) : history}) }] })
          }
        } catch (error) {
          await releaseResources()
          if (!member || members.length === 1 || options.signal?.aborted) throw error
          await reset(key)
          member.materialError = '任务图片未能冻结，未消费本项材料。'
          messages.push({role:'user',content:[{type:'text',text:'任务 ' + member.id + ' 的图片不可用，请仅对该任务报告受阻。'}]})
        }
      }
      options.signal?.throwIfAborted()
      // 组装图片期间发生撤销，只释放退出成员，按剩余请求重建视图。每次至少减少一项。
      const stopped = tasks.filter(({member})=>member && !revoked.has(member.id) && !worker?.ownsRequest(member.request))
      if (stopped.length) {
        await Promise.all(stopped.map(({key})=>reset(key)))
        if (!members.some(m=>m && worker?.ownsRequest(m.request))) throw new Error('观察委派已撤销。')
        return this.project(options)
      }
      const request = { ...options, messages }
      inheritRequestView(options.messages, messages)
      let projected = request
      if (transient.length && reuseRuntime) {
        // 同一步骤重试复用首次表示；原件离开请求或变更位置时重新核对，避免留下无对应原图的引用。
        const view = requestViewId(options.messages)
        const signature = JSON.stringify([transient, messages.flatMap((message, index) => message.content.flatMap((part, position) =>
          part.type === 'image' && !part.offloaded ? [[index, position, message.id, part.attachment]] : []))])
        const cache = this.transientViews ??= new Map()
        const saved = cache.get(view)
        if (saved?.signature === signature) {
          for (const { index, part, content } of saved.replacements) {
            const selected = messages[index]!.content.slice()
            selected[part] = content
            messages[index] = { ...messages[index]!, content: selected }
          }
        } else {
          projected = reuseRuntime.project_transient(request, transient)
          cache.set(view, { signature, replacements: transient.flatMap(({index}) => messages[index]!.content.flatMap((part, position) => {
            const content = projected.messages[index]!.content[position]!
            return part.type === 'image' && content.type === 'text' ? [{index, part:position, content}] : []
          })) })
          while (cache.size > 32) cache.delete(cache.keys().next().value!)
        }
      }
      return {options: projected, release}
    } catch (error) {
      reuse?.reject()
      await release()
      await Promise.all(tasks.map(({key})=>reset(key)))
      throw error
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...(this.snapshots?.values() ?? [])].map(snapshot => snapshot.dispose?.()))
    this.snapshots?.clear()
    await this.attachments.close()
    await this.files.close()
  }
}

class ObservationAlias extends LlmAdapter {
  constructor(private readonly owner: VoiceObservationRuntime) { super() }
  override providerInfo(provider: string) { return { id: provider, name: 'DeepSeek（语音会话）' } }
  override async listModels(provider: string) {
    return (await this.owner.ctx.llm.listModels(ORIGINAL_PROVIDER)).map(model => ({ ...model, provider }))
  }
  private configuration() {
    const ctx = this.owner.ctx
    const route = ctx.llm.listConfigurableProviders().find(item => item.provider === ORIGINAL_PROVIDER)
    if (route === undefined) throw new LlmError('原DeepSeek配置目录不可用', 'NO_ADAPTER')
    const descriptor = ctx.settings.describe({ redactSecrets: false }).find(item => item.ns === route.settingsNs)
    if (descriptor === undefined) throw new LlmError('原DeepSeek设置不可用', 'NO_ADAPTER')
    let value: unknown = descriptor.value
    for (const segment of route.settingsPath) value = record(value)[segment]
    // 官方公开resolver负责再次校验字段；原始设置及凭据从不进入日志或接口返回值。
    const { apiKeyEnv, modelsMaxAgeMs: _age, modelsTimeoutMs: _timeout, ...protocol } = record(value) as Options
    const connection = resolveAdapterOptions(protocol, launchEnvironmentOf(ctx))
    return { connection, reference: credentialRef(apiKeyEnv ?? 'DEEPSEEK_API_KEY'), revision: descriptor.revision }
  }
  override providerRetryPolicy() { return this.configuration().connection.retryPolicy }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    return { ...await this.owner.ctx.llm.resolveModelInfo(ORIGINAL_PROVIDER, model, signal), provider }
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const ctx = this.owner.ctx
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = this.configuration()
      const info = await ctx.llm.resolveModelInfo(ORIGINAL_PROVIDER, model, signal)
      if (snapshot.revision !== this.configuration().revision) continue
      const connection = snapshot.connection
      const saved = connection.models.find(item => item.id === model)
      const selected = { ...saved, id: model, name: info.name,
        ...info.inputModalities === undefined ? {} : { inputModalities: [...info.inputModalities] },
        ...info.context === undefined ? {} : { contextWindow: info.context.contextWindow },
        ...info.defaultMaxTokens === undefined ? {} : { maxTokens: info.defaultMaxTokens },
        ...info.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: info.systemPromptUpdate },
        ...info.toolUpdate === undefined ? {} : { toolUpdate: info.toolUpdate } }
      const adapter = new VoiceObservationAdapter({ options: () => ({ ...connection,
        models: [...connection.models.filter(item => item.id !== model), selected] }),
        resolveAuth: async (_, endpoint) => {
          signal?.throwIfAborted()
          const auth = await ctx.deepseekAuth.authorize({
            consumer: 'voice-observation', accepts: ['api-key'], billing: 'api-key', destination: { url: endpoint },
            connections: { 'api-key': { baseURL: connection.baseURL, reference: snapshot.reference } },
            apiKeyHeaders: ['x-api-key'],
          })
          if (!auth) throw new LlmError('当前语音观察目标未获模型凭据授权', 'MISSING_CREDENTIAL')
          signal?.throwIfAborted()
          this.owner.files.remember({ baseURL: connection.baseURL, headers: auth.headers })
          return auth
        }, resolveUserId: () => getOrCreateAnonymousUserId(),
        resolveAttachments: () => this.owner.attachments, resolveFiles: () => this.owner.files,
        prepareExtensions: traceExtensions(ctx, request => ctx.get('deepseekLlmApiExtensions')?.prepare(request)
          ?? Promise.resolve({ fields: {}, accept: () => Promise.resolve() })),
      }, options => this.owner.project(options))
      return adapter.prepareCall(provider, model, signal)
    }
    throw new LlmError('模型设置正在切换，请稍后重试', 'TRANSPORT')
  }
  override async * stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const prepared = await this.prepareCall(options.provider, options.model, options.signal)
    yield* prepared.stream(options)
  }
}
