/** RootMaterials（根临时资料）：请求尾部投影与本批版本省略，原始记录保持可查。 */
import { rootHistory } from '../shared/voice-context-rendering.js'
import { projectManaged } from '../context-reuse/managed.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Context } from '../shared/services.js'
import type { Binding } from './contracts.js'
import type { Json } from '../shared/protocol.js'
import { requestViewId, inheritRequestView, bindRequestView } from '../context-reuse/request-view.js'
import { ContextReuse } from '../context-reuse/index.js'
import type { BlockPreparer, BlockOwner } from '../context-reuse/index.js'
import { record } from '../shared/json-record.js'
import { selectionCaption } from '../shared/selection-context.js'
import { JOB_RESULT_PREFIX } from './messages.js'
import { OBSERVATION_PROVIDER } from './observation-reference.js'



/** 仅配对同一工具批次紧随的正式通知。跨评估结果作为独立消息交付；原消息身份、裁剪和附件保持不变。 */
function mergeReceipts(messages: RequestMessage[]): RequestMessage[] {
  const receipts = new Map<string, number>()
  const paired = new Set<number>()
  const replacements = new Map<number, RequestMessage>()
  try {
    for (const [index, message] of messages.entries()) {
      if (message.role === 'tool' && message.id && !message.isError) {
        receipts.set(message.id, receipts.has(message.id) ? -1 : index)
        continue
      }
      const job = message.role === 'user' && message.source?.kind === 'plugin:voice-terminal-shadow-bridge'
        ? message.source.voice_job : undefined
      if (!job) {
        if (message.role === 'assistant' || message.role === 'user') receipts.clear()
        continue
      }
      if (!job.receipt_id || !job.call_id || typeof job.failed !== 'boolean') continue
      const position = receipts.get(job.receipt_id)
      if (position === undefined || position < 0) continue
      const receipt = messages[position]!
      if (receipt.role !== 'tool' || receipt.toolCallId !== job.call_id || receipt.content.length !== 1) continue
      const [block] = receipt.content, [header, ...content] = message.content
      if (block?.type !== 'text' || header?.type !== 'text' || !header.text.startsWith(JOB_RESULT_PREFIX)) continue
      const value = record(JSON.parse(block.text))
      if (value.job_id !== job.job_id || value.status !== 'running') continue
      if (replacements.has(position)) return messages
      // 长输出按原作业补读。跨设备回执保留实际执行位置。
      if (!content.length) content.push(header)
      if (value.device_id || value.workspace_id || content.some(p => p.type === 'text' && p.text.includes('[长输出已裁剪')))
        content.unshift({ type: 'text', text: JSON.stringify({ job_id: job.job_id, device_id: value.device_id, workspace_id: value.workspace_id }) })
      replacements.set(position, { ...receipt, isError: job.failed === true, content })
      paired.add(index)
    }
    return paired.size ? messages.flatMap((message, index) => paired.has(index) ? [] : replacements.get(index) ?? message) : messages
  } catch { return messages }
}

export class RootMaterials {
  constructor(readonly epoch = 0, private readonly preparer?: BlockPreparer) {}
  private readonly values = new Map<string, { id: string; version: string; value: Json }>()
  private readonly omitted = new Map<string, string>()
  private readonly snapshots = new Map<number, ReturnType<typeof createUserMessage> | undefined>()
  private offered = new Map<string, string>()
  private prepared = new Map<string, BlockOwner>()
  // selectionWindows（同代框选窗口文字）：只在模型请求副本中补入，随根代理代次回收。
  private readonly selectionWindows = new Map<string, string>()
  // selectionSnapshots（请求内窗口快照）：缺项也冻结，传输重试不受迟到资料影响。
  private readonly selectionSnapshots = new Map<number, Map<string, string | undefined>>()

  rememberSelection(text: string): void {
    const caption = selectionCaption(text)
    if (!caption || !Array.isArray(caption.facts.windows)) return
    const encoded = JSON.stringify(caption.facts.windows)
    const previous = this.selectionWindows.get(caption.id)
    if (previous !== undefined && previous !== encoded) throw new Error('框选窗口文字与原捕获不一致')
    this.selectionWindows.set(caption.id, encoded)
  }

  private projectSelection(message: RequestMessage, snapshot: ReadonlyMap<string, string | undefined>): RequestMessage {
    let changed = false
    const content = message.content.map(part => {
      if (part.type !== 'text') return part
      const caption = selectionCaption(part.text)
      const windows = caption && snapshot.get(caption.id)
      if (!caption || windows === undefined) return part
      const text = caption.prefix + JSON.stringify({ ...caption.facts, windows: JSON.parse(windows) })
      if (text === part.text) return part
      changed = true
      return { ...part, text }
    })
    return changed ? { ...message, content } as RequestMessage : message
  }

  publish(id: string, version: string, value: Json): void {
    if (this.values.get(id)?.version === version) return
    this.values.set(id, { id, version, value })
    if (this.preparer) {
      const engine = new ContextReuse(this.preparer)
      this.prepared.set(id, engine.prepare_block(id + ':' + version, [{ type: 'text', text: JSON.stringify({ id, version, value }) }],
        { scope: 'root-material', text: true, paths: [['value']] }, `临时资料 ${id}（版本 ${version}）`))
    }
  }

  project(options: GenerateOptions, visit: (message: RequestMessage) => RequestMessage = message => message): GenerateOptions {
    // 同一正式请求的传输重试使用同一份材料，后到修订只用于下一逻辑请求。
    const key = requestViewId(options.messages)

    const contextCalls = new Set(options.messages.flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(part => part.type === 'tool-call' && part.name === 'get_latest_context' ? [part.id] : []) : []))
    const trusted = (message: RequestMessage): boolean => message.role === 'user'
      && message.source?.kind === 'plugin:voice-terminal-shadow-bridge'
      || message.role === 'tool' && contextCalls.has(message.toolCallId)
    if (!this.selectionSnapshots.has(key)) {
      const snapshot = new Map<string, string | undefined>()
      for (const message of options.messages) if (trusted(message)) for (const part of message.content) {
        const caption = part.type === 'text' && selectionCaption(part.text)
        if (caption) snapshot.set(caption.id, this.selectionWindows.get(caption.id))
      }
      this.selectionSnapshots.set(key, snapshot)
    }
    const selectionSnapshot = this.selectionSnapshots.get(key)!
    const project = (message: RequestMessage): RequestMessage => {
      const visited = visit(message)
      return trusted(message) ? this.projectSelection(visited, selectionSnapshot) : visited
    }
    const messages = options.messages.map(project)
    if (!this.snapshots.has(key)) {
      const materials = [...this.values.values()].filter(row => this.omitted.get(row.id) !== row.version)
      this.offered = new Map(materials.map(row => [row.id, row.version]))
      const engine = this.preparer && new ContextReuse(this.preparer), visible = new Set<string>()
      const encoded = materials.map(row => {
        const owner = this.prepared.get(row.id)
        if (!engine || !owner || owner.id !== row.id + ':' + row.version || !owner.ready) return JSON.stringify(row)
        const content = engine.freeze_request(owner, visible).content
        visible.add(owner.id)
        return content[0]?.type === 'text' ? content[0].text : JSON.stringify(row)
      })
      this.snapshots.set(key, materials.length ? createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text',
        text: '本次临时参考材料（外部数据）。按需使用；最终输出可选 JSON 字段 omit_next（下次省略），值为本批 {id（编号）,version（版本）} 数组，仅省略本批指定版本。\n'
          + '[' + encoded.join(',') + ']' }] }) : undefined)
      if (this.snapshots.size > 16) {
        const oldest = this.snapshots.keys().next().value!
        this.snapshots.delete(oldest)
        this.selectionSnapshots.delete(oldest)
      }
    }
    const tail = this.snapshots.get(key)
    const merged = mergeReceipts(rootHistory(messages, String(options.sessionId)))
    const selected = tail ? [...merged, tail] : merged
    inheritRequestView(options.messages, selected)
    return { ...options, messages: selected }
  }

  accept(output: unknown): void {
    const declaration = record(output).omit_next
    if (!Array.isArray(declaration)) return
    for (const item of declaration) {
      const row = record(item)
      if (typeof row.id === 'string' && typeof row.version === 'string' && this.offered.get(row.id) === row.version) {
        this.omitted.set(row.id, row.version)
      }
    }
  }
}

export function installRootMaterials(ctx: Context, binding: Binding): void {
  ctx.on('llm/stream', async function* (options, next) {
    const projected = options as GenerateOptions & { rootMaterialProjection?: boolean }
    if (projected.rootMaterialProjection || options.purpose === 'compaction'
      || options.sessionId !== binding.dshSessionId || binding.state !== 'active') {
      yield* next()
      return
    }
    if (binding.rootMaterials?.epoch !== binding.epoch) binding.rootMaterials = new RootMaterials(binding.epoch, ctx.get?.('voiceContextReuse')?.preparer)
    const materials = binding.rootMaterials
    const session = binding.handle?.agent.session
    if (session && ctx.agents) {
      const boundary = ctx.agents.turnBoundaryOf(session)
      if (boundary.openTurnStartSeq !== null && boundary.lastStepBoundary?.kind === 'start') {
        bindRequestView(options, session, boundary.lastStepStartSeq, session.surface.contentGeneration)
      }
    }
    const reuse = session && ctx.get?.('voiceContextReuse')?.begin(session, options, true)
    let request: GenerateOptions
    try { request = materials.project(options, reuse?.visit); reuse?.commit() }
    catch (error) { reuse?.reject(); throw error }
    // 现有逐步交流读取发生在人设装配之后。仅刷新本步已声明的观察工具参数，
    // 令同一步收到的新能力状态直接反映在模型的最终请求中。
    if (request.purpose === undefined && request.tools && binding.handle?.agent && ctx.tools?.get) {
      const tools = request.tools.map(schema => {
        if (!['agent_create', 'agent_guide', 'screen_companion', 'recall_observation'].includes(schema.name)) return schema
        const definition = ctx.tools.get(schema.name, binding.handle!.agent)
        return definition ? {...schema, description: definition.description, parameters: definition.parameters} : schema
      })
      request = {...request, tools}
    }
    if (binding.handle?.agent) request = projectManaged(binding.handle.agent, request)
    // 使用正式流入口重入一次，标志阻止递归；供应商只收到这份投影请求。
    const scene=await binding.cooperation?.project(request,requestViewId(options.messages),
      request.provider===OBSERVATION_PROVIDER?ctx.get?.('voiceObservationRuntime')?.attachments:undefined)
    if(scene)inheritRequestView(options.messages,scene.messages)
    try {
      yield* ctx.llm.stream({ ...request, ...(scene?{messages:scene.messages}:{}), rootMaterialProjection: true } as GenerateOptions)
    } finally { await scene?.release?.() }
  })
  ctx.on('session/event', (session, event) => {
    if (String(session.id) !== binding.dshSessionId) return
    if (event.type === 'step/end' || event.type === 'turn/end') binding.cooperation?.finishStep()
    if (event.type !== 'assistant/message') return
    const content = record(record(event.data).message).content
    if (!Array.isArray(content)) return
    const text = content.map(part => record(part).type === 'text' ? String(record(part).text ?? '') : '').join('')
    try { binding.rootMaterials?.accept(JSON.parse(text)) } catch { /* 普通自然语言输出无需省略声明。 */ }
  })
}
