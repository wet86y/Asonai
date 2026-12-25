/** 主动框选的公开说明与模型专用窗口文字，均由可信捕获字段识别。 */
import type { Json } from './protocol.js'
import { record } from './json-record.js'

/** selectionCaption（可信框选说明）：prefix（说明前缀）、facts（捕获字段）、id（框选编号）。 */
export function selectionCaption(text: string): { prefix: string; facts: Record<string, Json>; id: string } | undefined {
  if (!text.startsWith('用户框选材料（')) return undefined
  const start = text.indexOf('{')
  if (start < 0) return undefined
  try {
    const facts = record(JSON.parse(text.slice(start)))
    if (facts.capture_scope !== 'selection' || typeof facts.capture_id !== 'string' || !facts.capture_id) return undefined
    return { prefix: text.slice(0, start), facts: facts as Record<string, Json>, id: facts.capture_id }
  } catch { return undefined }
}

/** publicSelectionParts（界面正文投影）：原始帧及其摘要不变，整窗图不进入新注入事件。 */
export function publicSelectionParts(parts: Json[]): Json[] {
  const selected = parts.some(raw => {
    const part = record(raw) as Record<string, Json>
    return part.type === 'text' && typeof part.text === 'string' && selectionCaption(part.text) !== undefined
  })
  if (!selected) return parts
  return parts.filter(raw => !(record(raw).type === 'image' && record(raw).role === 'window')).map(raw => {
    const part = record(raw) as Record<string, Json>
    const caption = part.type === 'text' && typeof part.text === 'string' ? selectionCaption(part.text) : undefined
    if (!caption) return raw
    const { windows: _windows, window_image: _image, window_error: _error, ...facts } = caption.facts
    return { ...part, text: caption.prefix.replace('，若有第三张则是主窗口原图', '') + JSON.stringify(facts) }
  })
}
