/** ContextReuse（单会话增量复用内核）：只读取就绪准备，首次全文不会迟到缩写。 */
import { Worker } from 'node:worker_threads'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { BlockDecision, BlockOwner, BlockSource, PreparedMaterial, PreparedSlot } from './types.js'
import { imageSlot } from './image-identity.js'
export type * from './types.js'

export class BlockPreparer {
  private worker: Worker | undefined
  private next = 0
  private pending = new Map<number, { owner: BlockOwner; done: () => void }>()
  private backlog = new Map<BlockOwner, string>()
  private idle = new Set<() => void>()
  private stopped = false
  prepare_block(owner: BlockOwner, locator: string): void {
    if (this.stopped) { owner.ready = { parts: [] }; return }
    if (owner.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0) > 4 * 1024 ** 2) {
      owner.ready = { parts: [] }; return // 过大新材料保留全文，不在主线程安排昂贵复制。
    }
    if (this.pending.size >= 64) { this.backlog.set(owner, locator); return }
    // 消息复制也放在生产事件之后的旁路，不在 freeze_request（请求冻结）中执行。
    const id = ++this.next
    this.pending.set(id, { owner, done: () => {} })
    setImmediate(() => {
      if (this.stopped || !this.pending.has(id)) return
      try {
        if (!this.worker) {
          const worker = this.worker = new Worker(new URL('./worker.js', import.meta.url))
          worker.unref()
          worker.on('message', (result: { id: number; ready: PreparedMaterial }) => {
            if (this.worker !== worker) return
            const task = this.pending.get(result.id)
            if (task) { task.owner.ready = result.ready; this.pending.delete(result.id); task.owner.onReady?.(); task.done() }
            const waiting = this.backlog.entries().next().value
            if (waiting) { this.backlog.delete(waiting[0]); this.prepare_block(waiting[0], waiting[1]) }
            if (!this.pending.size) this.worker?.unref()
            this.notifyIdle()
          })
          worker.on('error', () => { if (this.worker === worker) this.fail() })
          worker.on('exit', () => { if (this.worker === worker) this.fail() })
        }
        this.worker.ref()
        this.worker.postMessage({ id, content: owner.content, source: owner.source, locator })
      } catch { this.fail() }
    })
  }
  private fail(): void {
    const previous = this.worker
    this.worker = undefined
    void previous?.terminate()
    for (const task of this.pending.values()) { task.owner.ready = { parts: [] }; task.done() }
    this.pending.clear()
    for (const owner of this.backlog.keys()) owner.ready = { parts: [] }
    this.backlog.clear(); this.notifyIdle()
  }
  private notifyIdle(): void {
    if (!this.pending.size && !this.backlog.size) { for (const done of this.idle) done(); this.idle.clear() }
  }
  /** settled（测试/关闭时的旁路等待）：模型装配不调用。 */
  async settled(): Promise<void> {
    if (this.pending.size || this.backlog.size) await new Promise<void>(resolve => this.idle.add(resolve))
  }
  close(): void { this.stopped = true; const worker = this.worker; this.fail(); void worker?.terminate() }
}

export class ContextReuse {
  readonly stats = { checkedBlocks: 0, references: 0 } // stats（增量检查计数，不冒充供应商词元）。
  private owners = new Map<string, BlockOwner>()
  private anchors = new Map<string, Map<string, PreparedSlot>>()
  private indexed = new Set<string>()
  private decisions = new Map<string, BlockDecision>()
  constructor(readonly preparer: BlockPreparer) {}
  decision_of(id: string): BlockDecision | undefined { return this.decisions.get(id) }

  reset_view(): void {
    this.anchors.clear(); this.indexed.clear(); this.decisions.clear()
  }
  forget_decisions(ids: readonly string[]): void {
    for (const id of ids) {
      this.decisions.delete(id); this.indexed.delete(id)
      const owner = this.owners.get(id)
      for (const part of owner?.ready?.parts ?? []) for (const block of part.slots) this.anchors.get(block.key)?.delete(id)
    }
  }

  prepare_block(id: string, content: readonly ContentBlock[], source: BlockSource, locator: string): BlockOwner {
    const existing = this.owners.get(id)
    if (existing && existing.content === content) return existing
    const owner: BlockOwner = { id, content, source }
    owner.onReady = () => { if (this.owners.get(id) === owner) this.index(owner) }
    this.owners.set(id, owner)
    if (source.images && !source.text) {
      // 图片生产者已经完成字节校验；只组合有界版本元数据，无需重读或散列像素。
      owner.ready = { parts: content.flatMap((part, index) => {
        if (part.type !== 'image' || part.offloaded || !source.images?.[String(part.attachment.attachmentId)]) return []
        return [{ index, slots: [imageSlot(part, index, source, locator)] }]
      }) }
    } else this.preparer.prepare_block(owner, locator)
    return owner
  }

  publish_delta(removed: readonly string[] = []): void {
    for (const id of removed) {
      const owner = this.owners.get(id)
      this.owners.delete(id); this.indexed.delete(id); this.decisions.delete(id)
      // 删除只访问原件自身的摘要组；索引不保存全局“曾读过”状态。
      for (const part of owner?.ready?.parts ?? []) for (const block of part.slots) {
        const group = this.anchors.get(block.key)
        group?.delete(id); if (!group?.size) this.anchors.delete(block.key)
      }
    }
  }

  private index(owner: BlockOwner): void {
    if (!owner.ready || this.indexed.has(owner.id)) return
    const decision = this.decisions.get(owner.id)
    if (!decision) return
    for (const part of owner.ready.parts) for (const [slot, block] of part.slots.entries()) {
      if (decision.replacements.some(value => value.part === part.index && value.slot === slot)) continue
      let group = this.anchors.get(block.key)
      if (!group) this.anchors.set(block.key, group = new Map())
      group.set(owner.id, block)
    }
    this.indexed.add(owner.id)
  }

  freeze_request(owner: BlockOwner, visible: ReadonlySet<string>, saved?: BlockDecision): { content: readonly ContentBlock[]; decision: BlockDecision; fresh: boolean } {
    if (!this.owners.has(owner.id)) this.owners.set(owner.id, owner)
    let decision = this.decisions.get(owner.id)
    const fresh = decision === undefined
    if (!decision) {
      decision = saved ?? { version: 1, replacements: [] }
      if (!saved && owner.ready && !owner.source.force) {
        for (const part of owner.ready.parts) for (const [slot, block] of part.slots.entries()) {
          this.stats.checkedBlocks++
          let anchor: [string, PreparedSlot] | undefined
          for (const entry of this.anchors.get(block.key)?.entries() ?? []) {
            if (entry[0] !== owner.id && visible.has(entry[0])) { anchor = entry; break }
          }
          if (!anchor) continue
          const [id, original] = anchor
          if (Buffer.byteLength(original.notice) >= block.bytes) continue
          const originalPart = this.owners.get(id)?.ready?.parts.find(value => value.slots.includes(original))
          if (!originalPart) continue
          decision.replacements.push({ part: part.index, slot, anchor: id, anchorPart: originalPart.index,
            anchorSlot: originalPart.slots.indexOf(original), text: original.notice })
          this.stats.references++
        }
      }
      this.decisions.set(owner.id, decision)
    }
    if (!decision.replacements.length) { this.index(owner); return { content: owner.content, decision, fresh } }
    const content = owner.content.slice()
    if (decision.patches) {
      for (const patch of decision.patches) {
        content[patch.part] = { type: 'text', text: patch.text }
      }
      this.index(owner)
      return { content, decision, fresh }
    }
    if (!owner.ready) return { content: owner.content, decision, fresh }
    let patchBytes = 0
    for (const part of owner.ready.parts) {
      const replacements = decision.replacements.filter(value => value.part === part.index)
      if (!replacements.length) continue
      patchBytes += part.segments ? (part.segmentBytes ?? 0) + part.slots.reduce((sum, block, slot) => {
        const reference = replacements.find(value => value.slot === slot)
        return sum + (reference ? Buffer.byteLength(JSON.stringify(reference.text)) : block.encodedBytes)
      }, 0) : Buffer.byteLength(replacements[0]!.text)
    }
    if (patchBytes > 16 * 1024) {
      this.stats.references -= decision.replacements.length
      decision.replacements = []; this.index(owner)
      return { content: owner.content, decision, fresh }
    }
    for (const part of owner.ready.parts) {
      const replacements = decision.replacements.filter(value => value.part === part.index)
      if (!replacements.length) continue
      let text: string
      if (part.segments) {
        const pieces: string[] = []
        for (const [slot, block] of part.slots.entries()) {
          const reference = replacements.find(value => value.slot === slot)
          pieces.push(part.segments[slot]!, reference ? JSON.stringify(reference.text) : block.original)
        }
        pieces.push(part.segments.at(-1)!)
        text = pieces.join('')
      } else text = replacements[0]!.text
      content[part.index] = { type: 'text', text }
    }
    const patches = decision.replacements.flatMap(value => {
      const part = content[value.part]
      return part?.type === 'text' ? [{ part: value.part, text: part.text }] : []
    }).filter((patch, index, values) => values.findIndex(value => value.part === patch.part) === index)
    decision.patches = patches
    this.index(owner)
    return { content, decision, fresh }
  }
}
