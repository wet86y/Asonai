/** Image identity（图片版本身份）：使用已验证附件，不读取或重算像素。 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { BlockSource, PreparedSlot } from './types.js'
export function imageSlot(part: Extract<ContentBlock, { type: 'image' }>, index: number,
  source: BlockSource, locator: string, representation?: { image_variant?: unknown; content_rect?: unknown; coordinate_space?: unknown }): PreparedSlot {
  const ref = part.attachment
  // 同一接收会话内跨来源共用规范附件身份；不同裁剪/标注/清晰度仍分别匹配。
  const key = JSON.stringify(['verified-image', source.images?.[String(ref.attachmentId)] ?? String(ref.attachmentId),
    ref.mediaType, ref.width, ref.height, ref.bytes, source.imageSemantic, representation?.image_variant, representation?.content_rect, representation?.coordinate_space])
  return { key, bytes: ref.bytes, original: '', encodedBytes: 0,
    notice: `【内容复用】本块与上文${locator}中的图片（${index + 1}）完全相同，请直接使用该完整原件。本次时间、来源及操作条件以本条元数据为准。` }
}
