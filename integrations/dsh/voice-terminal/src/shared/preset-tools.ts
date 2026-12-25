// 源码直跑从仓库规则读取。构建时写入静态数组，安装包不访问源码目录。
import { readFileSync } from 'node:fs'
const catalog = JSON.parse(readFileSync(new URL('../../../../../config/dsh/plugin-compatibility.json', import.meta.url), 'utf8')) as {
  rules: { strategy: string; tools?: string[] }[]
}
export const presetTools = catalog.rules.filter(rule => rule.strategy === 'local').flatMap(rule => rule.tools ?? [])
