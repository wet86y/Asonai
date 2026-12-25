/** 编译中文操作指南。仅采用官方公开签名，平台行为和技能规则由中文正文适配。 */
import { readFile } from 'node:fs/promises'

export async function buildComputerGuidance() {
  const {COMMON_GUIDANCE, withSystemInputGuidance} = await import(
    '../../../.local/build/dsh/alpha1/source/packages/computer-use/cua/lib/guidance.js')
  const entries = new Map()
  for (const line of withSystemInputGuidance(COMMON_GUIDANCE).split('\n')) {
    const method = /^- ([\w.]+)\(/u.exec(line)?.[1]
    if (method) entries.set(method, line.slice(2).split(' — ')[0])
  }
  const template = await readFile(new URL('computer-use.md', import.meta.url), 'utf8')
  const guide = template.replace(/\{\{([\w.]+)\}\}/gu, (_, method) => {
    const signature = entries.get(method)
    if (!signature) throw Error('电脑控制说明中的方法重复或已变更，请核对官方签名。' + method)
    entries.delete(method)
    return '`' + signature + '`'
  })
  if (entries.size) throw Error('电脑控制说明缺少官方方法的中文说明。' + [...entries.keys()].join('、'))
  return guide.trim()
}
