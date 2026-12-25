/** 结果契约：同一份 Zod（数据校验）定义生成模型参数、完整校验与错误路径。 */
import { z } from 'zod'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { record } from '../shared/json-record.js'
const findingText = z.string().trim().min(1).max(2000)
const observationFormal = z.object({
  finding: findingText.nullable().default(null).describe('finding（写入观察日记的新发现，供根代理和主语音读取。简述对象、变化和可核实证据，使其脱离原图也可读。最多2000字符，无变化可为空）。'),
  translations: z.array(z.object({
    at: z.iso.datetime({offset:true}).describe('at（该句原始采集时间）：带时区的完整 ISO 日期时间。'),
    text: z.string().min(1).max(2000).refine(value=>Boolean(value.trim())).describe('text（该句完整译文）：最多2000字符。'),
    source_id: z.string().min(1).max(128).optional().describe('source_id（来源材料编号）：复制实际可见的图片或字幕材料编号。'),
  }).strict()).optional().describe('translations（逐句译文）：实时字幕翻译时填写所有新译及补译，按来源时间排列。程序保存日记并更新最新字幕卡片。'),
  pending_translation_ids: z.array(z.string().min(1).max(128)).optional().describe('pending_translation_ids（待补译图片编号）：实际收到但尚未辨认或完成翻译的图片编号，程序保留原件供补译。'),
  status: z.enum(['running', 'completed', 'blocked']).describe('status（继续观察、完成或受阻）。'),
  interval_ticks: z.number().int().min(1).max(10).optional().describe('interval_ticks（下次观察间隔拍数，一拍400毫秒）。'),
}).strict().refine(value => value.status === 'running' || Boolean(value.finding), {
  path: ['finding'], message: 'finding（发现）在完成或受阻时必须给出原因。',
})
const observationFormalParameters = observationFormal.safeExtend({
  finding_ref: z.string().trim().min(1).max(80).optional().describe('finding_ref（本任务本步正文短标签，与直接正文二选一）。'),
})
export const observationActionNames = ['show_floating_display', 'clear_floating_display', 'wake_voice', 'wake_root', 'observation_capture', 'structure_query', 'structure_watch'] as const
export type ObservationAction = typeof observationActionNames[number]

/** 引用只来自本步已声明的正文参数。设备显示失败不改变合法的观察正文。 */
export function resolveObservationReferences(args: unknown, calls: readonly ToolCallBlock[], ids: string[], grouped: boolean,
  reuse: ReadonlySet<string> = new Set(), earlier: readonly ToolCallBlock[] = []): unknown {
  const unique = new Map([...earlier, ...calls].map(call => [call.id, call]))
  const sources = [...unique.values()].flatMap(call => {
    if (!['show_floating_display', 'wake_voice', 'wake_root'].includes(call.name)) return []
    try {
      const source = record(JSON.parse(call.arguments))
      const task = source.task_id ?? (ids.length === 1 ? ids[0] : undefined)
      return [{task, name: call.name, label: source.content_ref, content: source.content, duration: source.duration_seconds, current: calls.includes(call)}]
    } catch { return [] }
  })
  const resolve = (raw: unknown, id: string) => {
    const value = record(raw)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    if (!Object.hasOwn(value, 'finding_ref')) {
      if (!reuse.has(id) || Object.hasOwn(value, 'finding') || Object.hasOwn(value, 'translations')) return raw
      const clear = [...unique.values()].some(call => {
        if (call.name !== 'clear_floating_display') return false
        try { return (record(JSON.parse(call.arguments)).task_id ?? (ids.length === 1 ? ids[0] : undefined)) === id }
        catch { return false }
      })
      const candidates = sources.filter(source => source.task === id && source.name === 'show_floating_display')
      if (!clear && !candidates.length) return raw
      const content = candidates.length === 1 && !clear && Number.isInteger(candidates[0]!.duration)
        && Number(candidates[0]!.duration) >= 5 && Number(candidates[0]!.duration) <= 60 ? findingText.safeParse(candidates[0]!.content) : undefined
      if (content?.success) return {...value, finding: content.data}
      // 让现有校验产生此项的可修正失败，不猜选哪条卡片正文。
      return {...value, finding_ref: '请明确填写 finding（发现正文）或空值。'}
    }
    const {finding_ref,...rest} = value
    const label = z.string().trim().min(1).max(80).safeParse(finding_ref)
    const matches = label.success ? sources.filter(source => source.current && source.task === id && source.label === label.data) : []
    const content = matches.length === 1 ? findingText.safeParse(matches[0]?.content) : undefined
    if (value.finding != null || !content?.success) return raw // 正式契约会标出未解析的引用字段。
    return {...rest, finding: content.data}
  }
  return grouped ? Object.fromEntries(Object.entries(record(args)).map(([id,value]) => [id, resolve(value,id)])) : resolve(args,ids[0]!)
}
export const researchResultContract = z.object({
  summary: z.string().trim().min(1).describe('summary（非空、自包含的完整最新结论）。'),
  body: z.string().max(200_000).default('').describe('body（额外正文；没有额外资料可为空）。'),
}).strict()
export type ObservationFormalResult = z.infer<typeof observationFormal>
export type ResearchResult = z.infer<typeof researchResultContract>
const schemas = new WeakMap<z.ZodType, ObjectJsonSchema>() // schemas（不可变契约的模型结构缓存）。

/** 多目标用槽位编号作字段名，模型一次提交。单项无效只交回该项的失败。 */
export function observationContract(ids: string[], grouped = ids.length > 1): z.ZodType<ObservationFormalResult | Record<string,ObservationFormalResult | null>> {
  const itemContract = observationFormal
  if (!grouped) return itemContract
  const contract = z.strictObject(Object.fromEntries(ids.map(id => [id, itemContract.nullable().catch(null)])))
    .refine(rows => Object.values(rows).some(Boolean), '没有有效的任务结果，请按各任务编号分别填写发现及状态。')
  const item = modelSchema(itemContract)
  schemas.set(contract, {type:'object', properties:Object.fromEntries(ids.map(id => [id, item])), required:ids, additionalProperties:false})
  return contract
}

/** 宿主的结构定义子集不支持长度和范围；保留完整运行校验，模型说明同步保留这些约束。 */
export function modelSchema(contract: z.ZodType): ObjectJsonSchema {
  const cached = schemas.get(contract)
  if (cached) return cached
  const full = z.toJSONSchema(contract === observationFormal ? observationFormalParameters : contract, { unrepresentable: 'any', io: 'input' })
  const convert = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(convert)
    if (!value || typeof value !== 'object') return value
    const source = value as Record<string, unknown>, result: Record<string, unknown> = {}
    const constraints = [
      source.minLength !== undefined ? `最少${source.minLength}字符` : '', source.maxLength !== undefined ? `最多${source.maxLength}字符` : '',
      source.minimum !== undefined ? `最小值${source.minimum}` : '', source.maximum !== undefined ? `最大值${source.maximum}` : '',
      source.minItems !== undefined ? `最少${source.minItems}项` : '', source.maxItems !== undefined ? `最多${source.maxItems}项` : '',
    ].filter(Boolean)
    for (const [key, item] of Object.entries(source)) {
      if (['$schema', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems'].includes(key)) continue
      result[key === 'anyOf' ? 'oneOf' : key] = key === 'properties'
        ? Object.fromEntries(Object.entries(item as Record<string, unknown>).map(([name, spec]) => [name, convert(spec)])) : convert(item)
    }
    if (constraints.length) result.description = [source.description, ...constraints].filter(Boolean).join('；')
    return result
  }
  const schema = convert(full) as ObjectJsonSchema
  schemas.set(contract, schema)
  return schema
}
