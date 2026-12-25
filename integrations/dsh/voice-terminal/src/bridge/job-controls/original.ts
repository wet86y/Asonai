/** 受管作业的模型可见原件。只对已通过后置策略的内容分页，不读宿主增量。 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JobView } from '@deepseek-ai/dsh-jobs'

const pageBytes = 65536
const encoder = new TextEncoder()

// 最多复制一页，避免每次续读都编码整份大文本。encodeInto（按容量编码）不切断字符。
function prefix(text: string, bytes: number) {
  const sample = text.slice(0, bytes + 1)
  if (Buffer.byteLength(sample) <= bytes) return sample
  const { read } = encoder.encodeInto(sample, new Uint8Array(bytes))
  return sample.slice(0, read)
}

function previewText(text: string, failed: boolean, limit: number) {
  if (text.length <= limit && Buffer.byteLength(text) <= limit) return text
  const marker = '\n[长输出已裁剪，保留首尾，按原作业编号用 mode=original（原件模式）补读]\n'
  const remaining = limit - Buffer.byteLength(marker)
  if (remaining <= 0) return prefix(text, limit)
  // 官方异常在前，附带日志在后。优先保留错误正文和末尾恢复提示。
  const boundary = failed ? text.slice(0, remaining).indexOf('\nCaptured output:\n') : -1
  const head = prefix(text, Math.max(Math.ceil(remaining * (failed ? 0.75 : 0.5)),
    boundary > 0 ? Math.min(remaining - 1, Buffer.byteLength(text.slice(0, boundary))) : 0))
  const tailBytes = remaining - Buffer.byteLength(head)
  const tail = Buffer.from(text.slice(-tailBytes - 1))
  let start = Math.max(0, tail.length - tailBytes)
  while ((tail[start]! & 192) === 128) start++
  return head + marker + tail.toString('utf8', start)
}

/** 直接领取与自动通知共用同一组图文，错误详情只在正文中出现一次。 */
export function previewBlocks(job: JobView, content: readonly ContentBlock[]): ContentBlock[] {
  const limit = Math.min(pageBytes, job.outputLimitBytes ?? Infinity)
  const failed = job.status === 'failed'
  const parts = content.map(part => part.type === 'text'
    ? { ...part, text: previewText(part.text, failed, limit) } : part)
  if (failed && job.detail && !content.some(p => p.type === 'text' && p.text)) {
    parts.unshift({ type: 'text', text: previewText(job.detail, true, limit) })
  }
  return parts
}

export function originalPage(job: JobView, content: readonly ContentBlock[], cursor?: string) {
  // cursor（续读位置）绑定原作业，记录内容块序号和块内字符位置。
  const key = job.id + ':'
  const position = cursor === undefined ? '0:0' : cursor.startsWith(key) ? cursor.slice(key.length) : ''
  if (!/^\d{1,10}:\d{1,10}$/u.test(position)) throw Error('原件续读位置无效，请使用本作业返回的续读位置。')
  const [block, char] = position.split(':')
  let index = Number(block), offset = Number(char)
  const first = content[index]
  if (cursor !== undefined && (!first || (offset && (first.type !== 'text' || offset >= first.text.length
    || /[\uDC00-\uDFFF]/u.test(first.text.charAt(offset)))))) throw Error('原件续读位置越界。')
  const parts: ContentBlock[] = []
  let bytes = Math.min(pageBytes, job.outputLimitBytes ?? Infinity)
  while (index < content.length && parts.length < 64) {
    const part = content[index]!
    if (part.type === 'text') {
      const text = prefix(part.text.slice(offset), bytes)
      if (!text && offset < part.text.length) {
        if (!parts.length) throw Error('作业输出额度不足以展示原件字符。')
        break
      }
      parts.push({ ...part, text })
      bytes -= Buffer.byteLength(text)
      offset += text.length
      if (offset < part.text.length) break
    } else parts.push(part)
    index++
    offset = 0
  }
  const next = index < content.length ? key + index + ':' + offset : null
  return { text: JSON.stringify({ job_id: job.id, status: job.status, next_cursor: next }), parts }
}
