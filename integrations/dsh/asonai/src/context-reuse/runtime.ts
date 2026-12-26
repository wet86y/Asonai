/** Runtime（会话接入）：增量登记有效原件，在已有检查点前固定首次表示。 */
import { z } from 'zod'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, RequestMessage, ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Context } from '../shared/services.js'
import { record } from '../shared/json-record.js'
import { BlockPreparer, ContextReuse } from './index.js'
import type { BlockDecision, BlockOwner, BlockSource } from './types.js'
import { readContextMetadata, isReadContextTool } from './sources.js'
import { requestViewId, inheritRequestView } from './request-view.js'

const RECORD = 'plugin:asonai/context-reuse' as const
interface DecisionNode { children: Record<string, DecisionNode>; value?: BlockDecision | undefined }
const decisionSchema = z.object({ version: z.literal(1), replacements: z.array(z.object({ part: z.number().int().nonnegative(),
  slot: z.number().int().nonnegative(), anchor: z.string(), anchorPart: z.number().int().nonnegative().optional(),
  anchorSlot: z.number().int().nonnegative().optional(), text: z.string() })),
  patches: z.array(z.object({ part: z.number().int().nonnegative(), text: z.string() })).optional() })
const nodeSchema: z.ZodType<DecisionNode> = z.lazy(() => z.object({ children: z.record(z.string(), nodeSchema), value: decisionSchema.optional() }))
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:asonai/context-reuse': { decisions: Array<{ id: string; decision: BlockDecision }> } }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { voiceContextReuse: DecisionNode }
}
declare module '@deepseek-ai/cordis' { interface Context { voiceContextReuse: ReuseRuntime } }
function put(node: DecisionNode, key: string, value: BlockDecision, at = 0): DecisionNode {
  if (at === key.length) return { ...node, value }
  const char = key[at]!
  return { ...node, children: { ...node.children, [char]: put(node.children[char] ?? { children: {} }, key, value, at + 1) } }
}
function get(node: DecisionNode, key: string): BlockDecision | undefined {
  for (const char of key) { const child = node.children[char]; if (!child) return; node = child }
  return node.value
}
export const contextReuseProjection = {
  key: 'voiceContextReuse' as const, stateVersion: 1, stateSchema: nodeSchema,
  init: (): DecisionNode => ({ children: {} }),
  apply(state: DecisionNode, event: SessionEvent): DecisionNode {
    const entry = pluginRecordOf(event)
    if (entry?.type !== RECORD) return state
    const parsed = z.object({ decisions: z.array(z.object({ id: z.string().max(240), decision: decisionSchema })) }).safeParse(entry.data)
    if (!parsed.success) return state
    for (const value of parsed.data.decisions) state = put(state, value.id, value.decision)
    return state
  },
}

class SessionView {
  readonly engine: ContextReuse
  readonly owners = new Map<string, BlockOwner>()
  private calls = new Map<string, { name: string; args: unknown }>()
  private cursor = 0
  private tail: number | undefined
  private generation = -1
  private versions = new Map<string, string>()
  private rawParts = new Map<string, Set<number>>()
  private projected = new Map<string, { raw: readonly ContentBlock[]; content: readonly ContentBlock[] }>()
  private fragments = new Map<string, Array<{ id: string; position: number }>>()
  private fresh = new Set<string>()
  constructor(readonly session: Session, preparer: BlockPreparer) { this.engine = new ContextReuse(preparer) }
  accept(event: SessionEvent, live: boolean): void {
    const data = record(event.data)
    const actual = this.session.deriveEventMessage(event)
    if (actual?.role === 'user' && actual.source.kind === 'plugin:asonai-shadow-bridge') {
      const declared = record(actual.source.voice_reuse)
      const fragments: Array<{ id: string; position: number }> = []
      for (const [position, raw] of Object.entries(declared)) {
        const source = record(raw), index = Number(position), part = actual.content[index]
        if (!Number.isSafeInteger(index) || !part || typeof source.scope !== 'string' || typeof source.text !== 'boolean') continue
        const parsed = z.object({ scope: z.string(), text: z.boolean(), force: z.boolean().optional(),
          imageSemantic: z.string().max(8192).optional(),
          prefix: z.string().optional(), paths: z.array(z.array(z.string())).optional(), images: z.record(z.string(), z.string()).optional() }).safeParse(source)
        if (!parsed.success) continue
        const id = actual.id + '/part-' + index, old = this.owners.get(id)
        if (!old || old.content[0] !== part) {
          if (old) this.engine.publish_delta([id])
          const content = [part]
          this.owners.set(id, this.engine.prepare_block(id, content, parsed.data as BlockSource, `资料消息 ${actual.id} 的第${index + 1}块`))
          this.projected.delete(id)
        }
        this.versions.set(id, id + '/event-' + event.seq)
        const rawContent = Array.isArray(data.content) ? data.content : record(data.message).content
        this.rawParts.set(id, new Set(Array.isArray(rawContent) && rawContent[index] === part
          && (part.type !== 'image' || !part.offloaded) ? [0] : []))
        if (live) this.fresh.add(id)
        fragments.push({ id, position: index })
      }
      this.fragments.set(actual.id, fragments)
      return
    }
    if (actual?.role === 'assistant') {
      for (const part of actual.content) {
        if (part.type !== 'tool-call' || part.name !== 'approval_job_result' && !isReadContextTool(part.name)) continue
        try { this.calls.set(part.id, { name: part.name, args: JSON.parse(part.arguments) }) } catch { /* 不推测非法参数。 */ }
      }
    }
    if (event.type !== 'tool/result' || actual?.role !== 'tool' || actual.isError) return
    const saved = record(record(data.meta).voice_read_context)
    const call = this.calls.get(actual.toolCallId)
    const origin = saved.version === 2 ? saved : call ? readContextMetadata(call.name, call.args, actual.content) : undefined
    if (!origin || typeof origin.resource !== 'string' || typeof origin.tool !== 'string') return
    const source: BlockSource = { scope: origin.tool + ':' + origin.resource, text: origin.text === true,
      force: origin.force === true || record(call?.args).force_reload === true,
      paths: ['body', 'text', 'lines', 'items', 'elements', 'windows', 'processes'].map(name => [name]),
      ...(origin.tool === 'recall_observation' ? { images: Object.fromEntries(actual.content.flatMap(part=>part.type==='image'
        ? [[String(part.attachment.attachmentId),String(part.attachment.attachmentId)]] : [])) } : {}) }
    const previous = this.owners.get(actual.id)
    if (previous && previous.content !== actual.content) {
      this.engine.publish_delta([actual.id]); this.projected.delete(actual.id)
    }
    const owner = this.engine.prepare_block(actual.id, actual.content, source, `工具结果 ${actual.toolCallId}`)
    const original = record(data.message)
    const raw = Array.isArray(original.content) ? original.content : []
    this.rawParts.set(actual.id, new Set(actual.content.flatMap((part, index) => part === raw[index]
      && (part.type !== 'image' || !part.offloaded)
      && (part.type !== 'text' || !part.text.includes('[... tool result middle pruned ...]')) ? [index] : [])))
    this.versions.set(actual.id, actual.id + '/event-' + event.seq)
    this.owners.set(actual.id, owner)
    if (live) this.fresh.add(actual.id)
  }
  sync(): void {
    const surface = this.session.surface, nodes = surface.nodes
    const changed = surface.contentGeneration !== this.generation || nodes.length < this.cursor
      || this.cursor > 0 && nodes[this.cursor - 1] !== this.tail
    if (changed) {
      const retained = new Set<string>()
      for (const seq of nodes) {
        const event = this.session.eventAt(seq)
        const message = event && this.session.deriveEventMessage(event)
        if (message) {
          retained.add(message.id)
          for (const fragment of this.fragments.get(message.id) ?? []) retained.add(fragment.id)
        }
      }
      const removed = [...this.owners.keys()].filter(id => !retained.has(id))
      this.engine.publish_delta(removed)
      for (const id of removed) { this.owners.delete(id); this.fresh.delete(id); this.projected.delete(id); this.rawParts.delete(id); this.versions.delete(id) }
      this.generation = surface.contentGeneration
    }
    for (let index = changed ? 0 : this.cursor; index < nodes.length; index++) {
      const event = this.session.eventAt(nodes[index]!)
      if (event) this.accept(event, false)
    }
    this.cursor = nodes.length; this.tail = nodes.at(-1)
  }
  begin(saved: DecisionNode, durable: boolean) {
    this.sync()
    const visible = new Set<string>()
    const decisions: Array<{ id: string; decision: BlockDecision }> = []
    const staged = new Map<string, { raw: readonly ContentBlock[]; content: readonly ContentBlock[] }>()
    const exposed: string[] = []
    const fullImages: BlockOwner[] = []
    const validReference = (value: BlockDecision['replacements'][number]) => {
      if (!visible.has(value.anchor) || value.anchorPart === undefined || value.anchorSlot === undefined
        || !this.rawParts.get(value.anchor)?.has(value.anchorPart)) return false
      return !this.engine.decision_of(value.anchor)?.replacements.some(part => part.part === value.anchorPart && part.slot === value.anchorSlot)
    }
    const rememberImages = (owner: BlockOwner, selected: readonly ContentBlock[]) => {
      for (const part of owner.ready?.parts ?? []) {
        const image = selected[part.index]
        if (image?.type === 'image' && !image.offloaded) fullImages.push({ id: owner.id + '/image-' + part.index,
          content: [image], source: owner.source, ready: { parts: [{ ...part, index: 0 }] } })
      }
    }
    const select = (owner: BlockOwner): readonly ContentBlock[] => {
      const old = this.projected.get(owner.id)
      if (old?.raw === owner.content) {
        if (this.engine.decision_of(owner.id)?.replacements.every(validReference) !== false) {
          visible.add(owner.id); rememberImages(owner, old.content); return old.content
        }
        this.engine.forget_decisions([owner.id]); this.projected.delete(owner.id)
      }
      const key = this.versions.get(owner.id) ?? owner.id
      const persisted = get(saved, key), allowed = this.rawParts.get(owner.id)
      const invalidParts = new Set(persisted?.replacements.filter(value => !allowed?.has(value.part) || !validReference(value)).map(value => value.part))
      const prior = persisted ? { ...persisted, replacements: persisted.replacements.filter(value => !invalidParts.has(value.part)),
        patches: persisted.patches?.filter(value => !invalidParts.has(value.part)) }
        : !durable || !this.fresh.has(owner.id) ? { version: 1 as const, replacements: [] } : undefined
      const result = this.engine.freeze_request(owner, visible, prior)
      if (durable && result.fresh && (result.decision.replacements.length || persisted?.replacements.length)) decisions.push({ id: key, decision: result.decision })
      exposed.push(owner.id)
      staged.set(owner.id, { raw: owner.content, content: result.content })
      visible.add(owner.id)
      rememberImages(owner, result.content)
      return result.content
    }
    const visit = (message: RequestMessage): RequestMessage => {
      if (!message.id) return message
      const owner = this.owners.get(message.id)
      const cached = owner && this.projected.get(owner.id)
      if (owner && cached && cached.content.length === message.content.length
        && cached.content.every((part, index) => part === message.content[index])) {
        if (this.engine.decision_of(owner.id)?.replacements.every(validReference) !== false) {
          visible.add(owner.id); rememberImages(owner, message.content); return message
        }
        return { ...message, content: [...select(owner)] }
      }
      if (owner && owner.content === message.content) {
        const content = select(owner)
        return content === message.content ? message : { ...message, content: [...content] }
      }
      let changed: ContentBlock[] | undefined
      for (const fragment of this.fragments.get(message.id) ?? []) {
        const owner = this.owners.get(fragment.id)
        if (!owner) continue
        const content = changed ?? message.content
        const cached = this.projected.get(owner.id)?.content[0]
        const position = content[fragment.position] === owner.content[0] || cached && content[fragment.position] === cached
          ? fragment.position : content.indexOf(owner.content[0]!)
        if (position < 0) continue
        const selected = select(owner)
        if (selected[0] !== content[position]) { changed ??= message.content.slice(); changed[position] = selected[0]! }
      }
      return changed ? { ...message, content: changed } : message
    }
    return { visit, decisions, fullImages, commit: () => {
      for (const [id, value] of staged) this.projected.set(id, value)
      for (const id of exposed) this.fresh.delete(id)
    }, reject: () => this.engine.forget_decisions(exposed) }
  }
}
import { finishStep, projectManaged } from './managed.js'
export class ReuseRuntime {
  readonly preparer = new BlockPreparer()
  private views = new WeakMap<Session, SessionView>()
  private readonly projections = new WeakMap<Session,(options:GenerateOptions)=>GenerateOptions>()
  private requestImages = new Map<number, { sessionId: string; owners: BlockOwner[] }>()
  constructor(private readonly projection: ProjectionHandle<DecisionNode>) {}
  bind(agent: Agent, integrated = false, prepare?: (options:GenerateOptions)=>GenerateOptions): void {
    const session = agent.session
    if (prepare) this.projections.set(session,prepare)
    if (this.views.has(session)) return
    const view = new SessionView(session, this.preparer)
    this.views.set(session, view); view.sync()
    agent.ctx.on('session/event', (actual, event) => { if (actual === session) view.accept(event, true) })
    agent.ctx.on('session/event', (actual,event) => {
      if (actual !== session) return
      if (event.type === 'step/end' || event.type === 'turn/end') finishStep(agent)
    })
    if (!integrated) {
      const runtime = this
      agent.ctx.on('llm/stream', async function* (options, next) {
        const tagged = options as GenerateOptions & { contextReuseProjection?: boolean }
        if (tagged.contextReuseProjection || options.purpose !== undefined || options.sessionId !== session.id) {
          yield* next(); return
        }
        // 子代理没有根资料装配循环；在原有正式流边界保存决定，再走既有发前检查点。
        const request = projectManaged(agent, runtime.project(session, runtime.projections.get(session)?.(options) ?? options, true))
        yield* agent.ctx.llm.stream({ ...request, contextReuseProjection: true } as GenerateOptions)
      })
    }
  }
  project(session: Session, options: GenerateOptions, durable: boolean): GenerateOptions {
    const batch = this.begin(session, options, durable)
    if (!batch) return options
    try {
      let changed = false
      const messages = options.messages.map(message => { const selected = batch.visit(message); changed ||= selected !== message; return selected })
      batch.commit()
      if (!changed) return options
      inheritRequestView(options.messages, messages)
      return { ...options, messages }
    } catch (error) { batch.reject(); throw error }
  }
  begin(session: Session, options: GenerateOptions, durable: boolean) {
    if (options.purpose !== undefined || options.sessionId !== session.id) return
    const view = this.views.get(session)
    if (!view) return
    const batch = view.begin(this.projection.stateOf(session), durable)
    let committed = false
    return { visit: batch.visit, reject: () => { if (!committed) batch.reject() }, commit: () => {
      try {
        if (batch.decisions.length) appendPluginRecord(session, RECORD, { decisions: batch.decisions })
        batch.commit()
        committed = true
        this.requestImages.set(requestViewId(options.messages), { sessionId: String(session.id), owners: batch.fullImages })
        while (this.requestImages.size > 16) this.requestImages.delete(this.requestImages.keys().next().value!)
      } catch (error) { batch.reject(); throw error }
    } }
  }
  project_transient(options: GenerateOptions, entries: Array<{ index: number; source: BlockSource; locator: string; preserve?: boolean }>): GenerateOptions {
    // 临时材料仅在本次已冻结租约内存在，绝不登记为后续稳定历史原件。
    const engine = new ContextReuse(this.preparer)
    const snapshot = this.requestImages.get(requestViewId(options.messages))
    const visible = new Set<string>()
    const anchorOrder = new Map<string, number>()
    const actualImages = new Map<ContentBlock, number>()
    for (const [index, message] of options.messages.entries()) for (const part of message.content) {
      if (part.type === 'image' && !part.offloaded && !actualImages.has(part)) actualImages.set(part, index)
    }
    for (const owner of snapshot?.sessionId === String(options.sessionId) ? snapshot.owners : []) {
      const at = actualImages.get(owner.content[0]!)
      if (at === undefined) continue
      engine.freeze_request(owner, visible, { version: 1, replacements: [] }); visible.add(owner.id)
      anchorOrder.set(owner.id, at)
    }
    const owners = entries.flatMap(entry => {
      const message = options.messages[entry.index]
      return message ? message.content.flatMap((part, position) => part.type === 'image' ? [{ index: entry.index, position,
        preserve: entry.preserve, owner: engine.prepare_block(entry.index + '/' + position, [part], entry.source, `${entry.locator}第${position}张图片`) }] : []) : []
    }).sort((left, right) => left.index - right.index || left.position - right.position)
    const messages = options.messages.slice()
    for (const { index, owner, preserve } of owners) if (preserve) {
      engine.freeze_request(owner, visible, { version: 1, replacements: [] }); visible.add(owner.id)
      anchorOrder.set(owner.id, index)
    }
    for (const { index, position, owner, preserve } of owners) {
      if (preserve) continue
      const result = engine.freeze_request(owner, visible)
      visible.add(owner.id)
      anchorOrder.set(owner.id, index)
      if (result.content !== owner.content) {
        const content = messages[index]!.content.slice()
        const selected = result.content[0]!
        const anchor = result.decision.replacements[0]?.anchor
        // 临时区间可能早于本次仍可见的长期原件；后者始终保持原图，引用须准确定位。
        content[position] = selected.type === 'text' && anchor && (anchorOrder.get(anchor) ?? index) > index
          ? { ...selected, text: selected.text.replace('与上文', '与本次请求中') } : selected
        messages[index] = { ...messages[index]!, content }
      }
    }
    inheritRequestView(options.messages, messages)
    return { ...options, messages }
  }
  close(): void { this.preparer.close() }
}
export async function installContextReuse(ctx: Context): Promise<void> {
  const projection = await ctx.sessionProjections.register(contextReuseProjection)
  const runtime = new ReuseRuntime(projection)
  ctx.provide('voiceContextReuse', runtime); ctx.effect(() => () => runtime.close())
}
export function projectSessionContext(ctx: Context, session: Session, options: GenerateOptions, durable = false): GenerateOptions {
  return ctx.get?.('voiceContextReuse')?.project(session, options, durable) ?? options
}
