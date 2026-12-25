/** Exact identity（后台精确身份）：摘要只作分组，逐字相等后才共用身份。 */
import { createHash } from 'node:crypto'
const groups = new Map<string, Array<{ value: string; key: string; bytes: number }>>()
let sequence = 0, held = 0
const LIMIT = 32 * 1024 ** 2 // LIMIT（旁路正文核验缓存上限）：淘汰只导致少复用。
export function exactIdentity(scope: string, kind: string, value: string): string {
  const digest = createHash('sha256').update(scope + '\0' + kind + '\0' + value).digest('hex')
  const group = groups.get(digest)
  const previous = group?.find(item => item.value === value)
  if (previous) { groups.delete(digest); groups.set(digest, group!); return previous.key }
  const bytes = Buffer.byteLength(value), key = digest + ':' + ++sequence
  if (bytes > LIMIT) return key
  while (groups.size && (held + bytes > LIMIT || groups.size >= 8192)) {
    const [old, items] = groups.entries().next().value!
    held -= items.reduce((sum, item) => sum + item.bytes, 0); groups.delete(old)
  }
  const current = groups.get(digest) ?? []
  current.push({ value, key, bytes }); groups.set(digest, current); held += bytes
  return key
}
