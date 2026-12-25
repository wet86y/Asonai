/** Preparation（后台内容准备）：此模块只在工作线程和测试中计算正文摘要。 */
import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { BlockSource, PreparedMaterial, PreparedPart, PreparedSlot } from './types.js'
import { exactIdentity } from './exact.js'
import { imageSlot } from './image-identity.js'
const notice = (locator: string) => `【内容复用】本块与上文${locator}完全相同，请直接使用该完整原件。本次时间、来源及操作条件以本条元数据为准。`

export function prepareMaterial(content: readonly ContentBlock[], source: BlockSource, locator: string): PreparedMaterial {
  const parts: PreparedPart[] = []
  const slot = (kind: string, value: string, label: string, original: string): PreparedSlot => ({
    key: exactIdentity(source.scope, kind, value),
    bytes: Buffer.byteLength(value), notice: notice(locator + label), original, encodedBytes: Buffer.byteLength(original),
  })
  const metadata = content.flatMap(part => {
    if (part.type !== 'text') return []
    try { const value = JSON.parse(part.text); return value && typeof value === 'object' ? [value] : [] } catch { return [] }
  })
  for (const [index, part] of content.entries()) {
    if (part.type === 'image' && !part.offloaded) {
      const ref = part.attachment
      const picture = metadata.map(value => value.window_image).find(value => value?.attachment?.attachmentId === ref.attachmentId)
      parts.push({ index, slots: [imageSlot(part, index, source, locator, picture)] })
      continue
    }
    if (part.type !== 'text' || !source.text || part.text.includes('[... tool result middle pruned ...]') || part.text.includes('【内容复用】')) continue
    const prefix = source.prefix && part.text.startsWith(source.prefix) ? source.prefix : ''
    let value: unknown
    try { value = JSON.parse(part.text.slice(prefix.length)) } catch { /* 原样文本使用精确字节。 */ }
    const slots: PreparedSlot[] = []
    const markers: string[] = []
    for (const path of source.paths ?? []) {
      let item = value
      for (const key of path.slice(0, -1)) {
        item = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>)[key] : undefined
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const row = item as Record<string, unknown>, name = path.at(-1)!, body = row[name]
        if (typeof body === 'string' || body !== null && typeof body === 'object') {
          const encoded = JSON.stringify(body)
          const raw = typeof body === 'string' ? body : encoded
          if (raw.includes('[... tool result middle pruned ...]') || raw.includes('【内容复用】')) continue
          const marker = `\0context-reuse-${randomUUID()}\0`
          markers.push(JSON.stringify(marker))
          slots.push(slot(typeof body === 'string' ? 'text' : 'json', raw, `中的 ${name}（正文）字段`, encoded))
          row[name] = marker
        }
      }
    }
    if (slots.length) {
      const encoded = prefix + JSON.stringify(value), segments: string[] = []
      const ordered = markers.map((marker, at) => ({ marker, slot: slots[at]!, offset: encoded.indexOf(marker) }))
        .sort((left, right) => left.offset - right.offset)
      let start = 0
      for (const { marker, offset: at } of ordered) {
        segments.push(encoded.slice(start, at)); start = at + marker.length
      }
      segments.push(encoded.slice(start))
      parts.push({ index, slots: ordered.map(item => item.slot), segments, segmentBytes: segments.reduce((sum, item) => sum + Buffer.byteLength(item), 0) })
    } else if (value === undefined || typeof value === 'string') {
      parts.push({ index, slots: [slot('text', part.text, '中的正文', part.text)] })
    }
  }
  return { parts }
}
