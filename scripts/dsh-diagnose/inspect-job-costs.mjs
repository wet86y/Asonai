/** 离线读取一个压缩会话与可选的语音追踪记录。输出不含参数、正文和图片。 */
import { basename, dirname } from 'node:path'
import { readFile } from 'node:fs/promises'
import { readSessionRecords } from './lib/dsh-paths.mjs'
import { fields, jobAccounting } from './lib/job-accounting.mjs'

const [, , file, trace, owner] = process.argv
if (!file) throw Error('请传入单会话事件文件，可选第二项为该会话的语音追踪文件。')
const data = trace ? JSON.parse(await readFile(trace, 'utf8')) : []
const session = owner ?? (/^session\.v\d+\.jsonl(?:\.zstd)?$/u.test(basename(file)) ? basename(dirname(file)) : undefined)
const report = jobAccounting(await readSessionRecords(file), Array.isArray(data) ? data : data.records ?? [], session)
console.log(JSON.stringify({ fields, ...report }, null, 2))
