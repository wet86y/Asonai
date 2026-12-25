/** 构建与源码测试共用同一预设、桥接规则和电脑指南。 */
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { buildComputerGuidance } from './computer-guidance.mjs'

const fromHost = createRequire(new URL('../../../.local/build/dsh/alpha1/source/node_modules/.pnpm/package.json', import.meta.url))
const read = path => readFile(new URL(path, import.meta.url), 'utf8')

export async function managedPrompts() {
  // 只读预设数据，保留 !!js（宿主条件表达式）为文本，不执行配置。
  const rows = fromHost('yaml').parse(await read('./preset/shadow-agent/agent.cordis.yml'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
  })
  const prefix = rows.find(row => row.id === 'persona').config.prefix
  const prompt = [await read('../../../config/shadow_agent/instructions.md'), await read('../../../config/dsh/shadow-agent.rules.md')].join('\n\n')
  return Object.entries({
    GENERATED_ROOT_PREFIX: prefix,
    GENERATED_SHADOW_PROMPT: prompt,
    GENERATED_COMPUTER_GUIDANCE: await buildComputerGuidance(),
  }).map(([key, value]) => `export const ${key} = ${JSON.stringify(value)}\n`).join('')
}
