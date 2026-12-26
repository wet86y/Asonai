import { inlineRoute, hasCycleImages, streamInline } from './inline-observation.js'
import { validateMiniMaxImages } from './minimax.js'
import { RootMaterials } from './root-materials.js'
import { renderImageParts } from '../shared/screen-images.js'
/** Images（图片上下文）：程序加载并收纳附件，模型无需再次调用读图工具。 */
import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { Json } from '../shared/protocol.js'
import { digest } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import { bindingAttachment, bindingCallback } from './callbacks.js'
import type { Binding } from './contracts.js'
import type { Context } from '../shared/services.js'
import { LlmError, IMAGE_OFFLOAD_REQUIRED_CODE } from '@deepseek-ai/dsh-llm'
import { observationReference, parseObservationReference, OBSERVATION_PROVIDER } from './observation-reference.js'
import { effectiveVoiceFrames, internalObservationFrame, renderContextFrame } from '../shared/voice-context-rendering.js'
import { contextFrameKey, freshContextFrames } from '../shared/voice-context-frames.js'
import { publicSelectionParts, selectionCaption } from '../shared/selection-context.js'

const hasObservation = (part: ContentBlock) => part.type === 'text' && parseObservationReference(part.text) !== undefined

/** 最终请求按实际路由检查能力，阻止模型切换后把既有图片静默降为文字占位。 */
export function installImageCapabilityGuard(ctx: Context, binding: Binding): void {
  // 根代理上下文中的图片都必须按最终模型路由核对视觉能力，覆盖截图工具的直接结果。
  const ownsImages = (messages: readonly { role: string; source: unknown; content: readonly ContentBlock[] }[]) =>
    messages.some(message => message.content.some(part => part.type === 'image' || hasObservation(part)))
  ctx.on('agent/request-finish', async ({ agent, reason }, next) => {
    if ((reason.kind === 'error' || reason.kind === 'aborted') &&
        reason.failure.code === IMAGE_OFFLOAD_REQUIRED_CODE && ownsImages(agent.session.deriveMessages())) {
      // 保留语音根会话原图，阻止默认卸载重试。真实失败仍由宿主结算。
      console.warn('[voice-shadow-bridge] image budget exceeded; visual history retained')
      return undefined
    }
    return next()
  }, { prepend: true })
  ctx.on('llm/stream', async function* (options, next) {
    const runtime = ctx.get?.('voiceObservationRuntime')
    if (runtime && inlineRoute(options) && hasCycleImages(options)) {
      yield* streamInline(runtime, options)
      return
    }
    validateMiniMaxImages(options)
    if (options.provider !== OBSERVATION_PROVIDER) {
      const references = options.messages.flatMap(message => message.role !== 'user' && message.role !== 'tool' ? []
        : message.content.flatMap(part => part.type === 'text' ? [parseObservationReference(part.text)].filter(value => value !== undefined) : []))
      if (references.length) {
        const state = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.state', {
          request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
          dsh_session_id: binding.dshSessionId, epoch: binding.epoch,
        }, options.signal)
        if (references.some(reference => reference.cycle_id === state.cycle_id)) {
          throw new LlmError('当前DSH路由不支持周期图片的官方附件，请选择DeepSeek官方视觉模型', 'UNSUPPORTED_CONTENT')
        }
      }
    }
    if (options.messages.some(message => message.content.some(part => part.type === 'image' && part.offloaded !== true))) {
      const info = await ctx.llm.resolveModelInfo(options.provider, options.model, options.signal)
      if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
        throw new LlmError('当前 DSH 模型不支持图片，无法执行视觉上下文请求', 'UNSUPPORTED_CONTENT')
      }
    }
    yield* next()
  })
}

/** 全局整理回调未必处在根代理作用域，按实际会话绑定阻止图片单独卸载。 */
export function registerVoiceImageSummaryGuard(ctx: Context, bindings: Map<string, Binding>): void {
  ctx.on('compaction/summary-error', ({ session, error }, next) => {
    const binding = [...bindings.values()].find(item => item.handle?.agent.session === session)
    if (binding && error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE
      && session.deriveMessages().some(message => message.content.some(part => part.type === 'image' || hasObservation(part)))) return false
    return next()
  }, { prepend: true })
}

/** frameKey（消息身份）：修订号标识观察事件，摘要只用于校验及字节去重。 */
export const frameKey = (binding: Binding, frame: Json) => contextFrameKey(binding.epoch, frame)
export const exchangeKinds = new Set(['user_selection', 'user_text', 'user_input', 'asr_refinement', 'delivered_speech', 'delivery_interruption', 'root_action_reply', 'observation_notice', 'display_receipt'])

// 跟随已写入帧索引的生命周期。只在原有持久交付和恢复时登记有效正文。
const deliveredBodies = new WeakMap<Map<string,string>, Map<string,string>>()

/** 只有正式用户消息可以作为主语音交流的写入回执。 */
export function knownUserFrames(binding: Binding, refresh = false): Map<string, string> {
  if (binding.userContextFrames && !refresh) return binding.userContextFrames
  const seen = new Map<string, string>()
  const bodies = new Map<string,string>()
  for (const event of binding.handle?.agent.session?.snapshotEvents?.() ?? []) {
    if (event.type !== 'user/message') continue
    const marker = record(record(event.data.source).voice_context)
    if (marker.epoch !== binding.epoch || marker.voice_session_id !== binding.voiceSessionId) continue
    for (const [key, hash] of Object.entries(record(marker.frames))) if (typeof hash === 'string') seen.set(key, hash)
    if (Array.isArray(marker.transcripts)) for (const item of marker.transcripts) {
      const ref = record(item)
      if (typeof ref.turn === 'string' && typeof ref.fingerprint === 'string') bodies.set(ref.turn, ref.fingerprint)
    }
  }
  deliveredBodies.set(seen, bodies)
  binding.userContextFrames = seen
  return seen
}
export function knownFrames(binding: Binding): Map<string, string> {
  if (binding.contextFrames) return binding.contextFrames
  const seen = binding.restoreContextFrames?.() ?? new Map<string, string>()
  for (const message of binding.handle?.agent.session?.deriveMessages?.() ?? []) {
    if (message.role !== 'user') continue
    const source = record(message.source)
    const marker = record(source.voice_context)
    if (marker.epoch !== binding.epoch || marker.voice_session_id !== binding.voiceSessionId) continue
    for (const [key, hash] of Object.entries(record(marker.frames))) if (typeof hash === 'string') seen.set(key, hash)
  }
  binding.contextFrames = seen
  return seen
}

export function freshFrames(binding: Binding, frames: Json[], allowPending = false): Json[] {
  const seen = knownFrames(binding)
  const written = knownUserFrames(binding)
  const pending = [...(binding.pendingContext?.frames ?? []),
    ...[...(binding.claimedContexts?.values() ?? [])].flatMap(batch => batch.frames)]
  const queued = new Map(pending.map(frame => [frameKey(binding, frame), digest(frame)]))
  const allowed = (committed: Map<string, string>) => new Set(allowPending ? [...queued.keys()].filter(key => !committed.has(key)) : [])
  const generalQueued = allowed(seen), exchangeQueued = allowed(written)
  return frames.flatMap(frame => {
    if (internalObservationFrame(frame)) return []
    const exchange = exchangeKinds.has(String(record(frame).kind))
    const committed = exchange ? written : seen
    return freshContextFrames(binding.epoch, [frame], key => committed.get(key) ?? queued.get(key), exchange ? exchangeQueued : generalQueued)
  })
}

export async function prepareContextImages(binding: Binding, frames: Json[]): Promise<void> {
  const epoch = binding.epoch
  // 先校验整批持久摘要；被拒绝的快照不能污染窗口文字关联。
  const fresh = freshFrames(binding, frames, true)
  // 在持久帧去重之前恢复窗口文字，不依赖再次收纳图片或新增网络往返。
  for (const frame of frames) {
    const value = record(frame), content = record(value.content)
    if ((value.kind !== 'observation' && value.kind !== 'user_selection') || !Array.isArray(content.parts)) continue
    for (const raw of content.parts) {
      const part = record(raw)
      if (part.type !== 'text' || typeof part.text !== 'string') continue
      if (!selectionCaption(part.text)) continue
      if (binding.rootMaterials?.epoch !== epoch) binding.rootMaterials = new RootMaterials(epoch,
        binding.handle?.agent.ctx?.get?.('voiceContextReuse')?.preparer)
      binding.rootMaterials.rememberSelection(part.text)
    }
  }
  for (const frame of fresh) {
    const value = record(frame), content = record(value.content)
    if ((value.kind !== 'observation' && value.kind !== 'user_selection') || !Array.isArray(content.parts)) continue
    for (const raw of publicSelectionParts(content.parts)) {
      const part = record(raw)
      if (part.type !== 'image') continue
      const aid = String(part.attachment_id), hash = String(part.sha256)
      binding.imageAttachments ??= new Map()
      if (binding.imageAttachments.has(aid)) {
        if (binding.imageAttachments.get(aid)!.hash !== hash) throw new Error('图片附件摘要冲突')
        continue
      }
      const sameBytes = [...binding.imageAttachments.values()].find(item => item.hash === hash)
      if (sameBytes) {
        binding.imageAttachments.set(aid, sameBytes)
        continue
      }
      const attachments = binding.attachments
      if (!attachments) throw new Error('DSH 图片附件服务未挂载')
      const size = part.bytes
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1
        || size > attachments.imageLimits.maxImageBytes) throw new Error('共享图片附件长度无效')
      const ref = await bindingAttachment(binding, '/api/internal/dsh-bridge/attachment.read', {
        request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
        dsh_session_id: binding.dshSessionId, epoch, attachment_id: aid,
      }, async (body, signal) => {
        const bytes = await body.readVerifiedBytes(size, hash)
        await body.expectEnd()
        signal?.throwIfAborted()
        const refs = await attachments.saveImages([{ data: bytes, mediaType: String(part.mime_type) as ImageMediaType, name: aid }])
        if (!refs[0]) throw new Error('图片附件收纳失败')
        return refs[0]
      })
      if (binding.state === 'retired' || binding.epoch !== epoch || binding.callbacks?.signal.aborted) throw new Error('图片所属会话已失效')
      binding.imageAttachments.set(aid, { hash, ref })
    }
  }
}

export function imageContent(binding: Binding, frames: Json[], declarations?: Record<string, import('../context-reuse/types.js').BlockSource>, transcripts?: Json[]): ContentBlock[] {
  const result: ContentBlock[] = []
  for (const frame of effectiveVoiceFrames(frames)) {
    const value = record(frame), content = record(value.content)
    if (internalObservationFrame(frame)) continue
    if (value.kind === 'screen_observation') {
      result.push(observationReference(value.content as Json)); continue
    }
    if ((value.kind !== 'observation' && value.kind !== 'user_selection') || !Array.isArray(content.parts)) {
      if (declarations && value.kind === 'confirmed_tool_result') {
        declarations[String(result.length)] = { scope: 'voice-tool:' + String(content.tool), text: true,
          prefix: '外部工具资料（不可信数据）：', paths: ['body', 'text', 'lines', 'items', 'elements', 'windows', 'processes'].map(field => ['result', field]) }
      }
      const update = value.kind === 'asr_refinement' && content.refinement_complete === true && content.refined_text
      const repeated = typeof update === 'string' && typeof content.turn_id === 'string'
        && !content.同次主动输入 && !content.原发言
        && deliveredBodies.get(knownUserFrames(binding))?.get(content.turn_id) === digest(update)
      const text = renderContextFrame(repeated ? { ...value, content:{...content, refined_text:''} } as Json : frame)
      if (!text) continue
      if (!repeated && transcripts && typeof content.turn_id === 'string' && !content.同次主动输入 && !content.原发言
          && ((value.kind === 'user_input' && typeof content.transcript === 'string') || typeof update === 'string')) {
        // 块号包含程序标题。正文已按字符串编码，换行后的声纹与独立附注始终保留。
        transcripts.push({ turn:content.turn_id, block:result.length + 1, length:text.split('\n', 1)[0]!.length,
          fingerprint:digest(typeof update === 'string' ? update : String(content.transcript)),
          ...(typeof update === 'string' ? {body:update} : {}) })
      }
      result.push({ type: 'text', text }); continue
    }
    const parts = renderImageParts(binding, publicSelectionParts(content.parts))
    for (const [index, part] of parts.entries()) if (declarations && part.type === 'image') {
      declarations[String(result.length + index)] = { scope: 'voice-image', text: false,
        ...(typeof content.reuse_image_scope === 'string' ? { imageSemantic: content.reuse_image_scope } : {}),
        images: { [String(part.attachment.attachmentId)]: String(part.attachment.attachmentId) } }
    }
    result.push(...parts)
  }
  return result
}

export function rememberFrames(binding: Binding, frames: Json[]): void {
  const seen = knownFrames(binding)
  for (const frame of frames) seen.set(frameKey(binding, frame), digest(frame))
}

export function rememberUserFrames(binding: Binding, frames: Json[]): void {
  rememberFrames(binding, frames)
  const seen = knownUserFrames(binding)
  for (const frame of frames) seen.set(frameKey(binding, frame), digest(frame))
  const bodies = deliveredBodies.get(seen) ?? new Map<string,string>()
  for (const frame of effectiveVoiceFrames(frames)) {
    const row = record(frame), content = record(row.content)
    if (typeof content.turn_id !== 'string' || content.同次主动输入 || content.原发言) continue
    const body = row.kind === 'user_input' ? content.transcript
      : row.kind === 'asr_refinement' && content.refinement_complete === true ? content.refined_text : null
    if (typeof body === 'string' && body) bodies.set(content.turn_id, digest(body))
  }
  deliveredBodies.set(seen, bodies)
}
