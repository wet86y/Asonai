/** 模型可见语义投影；原始帧、身份、摘要及同步水位仍由桥接持有。 */
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Json } from './protocol.js'
import { compactModelRows, record } from './json-record.js'
import { managed, current, CONTEXT_RESET_NOTICE } from './managed-rules.js'
import { publicObservation } from './region-parameters.js'

const processColumns = ['pid', 'name', 'executablePath', 'mainWindowTitle'] as const
const originalColumns = ['sequence', 'item_id', 'role', 'at', 'start_offset', 'end_offset', 'text'] as const

/** 进程大页的模型视图。逐行保留原值；缺列或新增字段时由调用方呈现原页。 */
export function compactProcessPage(value: unknown) {
  const page = record(value)
  if (page.source !== 'device' || page.section !== 'processes' || page.status !== 'ready') return
  const items = compactModelRows(page.items, processColumns)
  return items && { ...page, items }
}

export function compactInteractionPage(value: unknown) {
  const page = record(value)
  const items = compactModelRows(page.items, originalColumns)
  return items && { ...page, items }
}

export function internalObservationFrame(frame: unknown): boolean {
  const kind = record(frame).kind
  return kind === 'observation_receipt' || kind === 'observation_receipt_delivery'
}

export const observationStart = '本次评估由观察代理通知触发。'

/** 首次交付仅合并同一批次、同一发言已确认完整的精修。保留原帧及其确认序号。 */
export function effectiveVoiceFrames(frames: Json[]): Json[] {
  const bodies = new Map<string, string>()
  const first = new Map<string, Json>()
  for (const frame of frames) {
    const row = record(frame), content = record(row.content), turn = content.turn_id
    if (typeof turn !== 'string' || !turn || content.同次主动输入 || content.原发言) continue
    if (row.kind === 'user_input' && typeof content.transcript === 'string') {
      first.set(turn, frame)
      if (Array.isArray(content.transcript_updates)) for (const item of content.transcript_updates) {
        const update = record(item)
        if (update.kind === 'refinement' && update.complete === true && typeof update.text === 'string' && update.text.trim()) {
          bodies.set(turn, update.text)
        }
      }
    } else if (row.kind === 'asr_refinement' && content.refinement_complete === true
        && typeof content.refined_text === 'string' && content.refined_text.trim()) {
      if (!first.has(turn)) first.set(turn, frame)
      bodies.set(turn, content.refined_text)
    }
  }
  if (!bodies.size) return frames
  return frames.flatMap<Json>(frame => {
    const row = record(frame), content = record(row.content), turn = content.turn_id
    if (typeof turn !== 'string' || !bodies.has(turn) || content.同次主动输入 || content.原发言) return [frame]
    if (first.get(turn) !== frame) {
      if (row.kind !== 'asr_refinement' || content.refinement_complete !== true) return [frame]
      const extra = extraFields(content, ['turn_id', 'refined_text', 'refinement_complete'])
      return extra.length ? [{ ...row, content: { ...content, refined_text: '' } } as Json] : []
    }
    if (row.kind === 'asr_refinement') return [{ ...row, content: { ...content, refined_text: bodies.get(turn) } } as Json]
    const updates = Array.isArray(content.transcript_updates) ? content.transcript_updates.flatMap(item => {
      const update = record(item)
      if (!['asr_final','refinement'].includes(String(update.kind))) return [item]
      const facts = Object.fromEntries(Object.entries(update).filter(([key]) =>
        !['kind','source','text','raw_text','revision','complete'].includes(key)))
      return Object.keys(facts).length ? [facts] : []
    }) : []
    return [{ ...row, content: { ...content, transcript: bodies.get(turn), transcript_updates: updates } } as Json]
  })
}

/** 仅压缩副本使用块索引，普通请求不改写已送达消息。 */
function compactVoiceTurns(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  type Position = { message: number, block: number, length: number, body?: string }
  const turns = new Map<string, Position[]>()
  messages.forEach((message, index) => {
    if (message.role !== 'user' || message.source?.kind !== 'plugin:asonai-shadow-bridge') return
    const source = record(message.source.voice_context)
    if (!Array.isArray(source.transcripts)) return
    for (const raw of source.transcripts) {
      const ref = record(raw)
      if (typeof ref.turn !== 'string' || typeof ref.block !== 'number' || typeof ref.length !== 'number') continue
      const key = JSON.stringify([source.voice_session_id, source.epoch, ref.turn])
      const positions = turns.get(key) ?? []
      positions.push({message: index, block: ref.block, length: ref.length,
        ...(typeof ref.body === 'string' ? {body:ref.body} : {})})
      turns.set(key, positions)
    }
  })
  const replacements = new Map<number, Map<number, string>>()
  for (const [key, positions] of turns) {
    const latest = positions.at(-1)?.body
    if (positions.length < 2 || !latest) continue
    const turn = JSON.parse(key)[2]
    for (const [i, pos] of positions.entries()) {
      const message = messages[pos.message]
      if (message?.role !== 'user') continue
      const part = message.content[pos.block]
      if (part?.type !== 'text') continue
      const edits = replacements.get(pos.message) ?? new Map<number,string>()
      const heading = pos.body ? '识别精修' : '用户'
      const body = i === 0 ? heading + '[' + turn + ']：' + JSON.stringify(latest) : ''
      edits.set(pos.block, body + part.text.slice(pos.length))
      replacements.set(pos.message, edits)
    }
  }
  return messages.flatMap<RequestMessage>((message, i) => {
    const edits = replacements.get(i)
    if (message.role !== 'user' || !edits) return [message]
    const content = message.content.map((part, j) => part.type === 'text' && edits.has(j)
      ? {...part, text: edits.get(j)!} : part).filter(part => part.type !== 'text' || part.text.trim())
    return content.length > 1 ? [{ ...message, content }] : []
  })
}

/** 仅在根请求副本清理旧版程序帧。保留原始日志、用户原文和完整工具配对。 */
export function rootHistory(messages: readonly RequestMessage[], rootId: string, compact = false): RequestMessage[] {
  if (compact) messages = compactVoiceTurns(messages)
  const reads = new Set<string>()
  const findings = new Set<string>()
  // 已消费的旧指令仍在原始日志中。优先保留当前版本，单独压缩历史片段时保留其中最后一份。
  const rule = messages.findLastIndex(current)
  const keep = rule < 0 ? messages.findLastIndex(managed) : rule
  const reset = keep >= 0 && messages.some(m => m.role === 'user' && m.source?.kind === 'plugin:asonai-shadow-bridge'
    && m.source.voice_session_boundary && managed(m))
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
  return messages.flatMap<RequestMessage>((message, i) => {
    if (message.role === 'assistant') {
      for (const part of message.content) if (part.type === 'tool-call' && part.name === 'get_latest_context') reads.add(part.id)
      return [message]
    }
    if (message.role === 'user') {
      const source = message.source
      if (source?.kind === 'plugin:voice-checklist' && source.id !== rootId) return []
      if (source?.kind !== 'plugin:asonai-shadow-bridge') return [message]
      const first = message.content[0]
      if (first?.type === 'text' && managed(message)) {
        if (i !== keep) return []
        if (reset && !first.text.endsWith(CONTEXT_RESET_NOTICE)) {
          return [{ ...message, content: [{ ...first, text: first.text + CONTEXT_RESET_NOTICE }] }]
        }
      }
      if (first?.type === 'text' && first.text === observationStart && (compact || i < lastAssistant)) return []
      if (!source.voice_context) return [message]
    } else if (message.role !== 'tool' || !reads.has(message.toolCallId)) return [message]
    let changed = false
    const content = message.content.filter(part => {
      if (part.type !== 'text') return true
      if (part.text.startsWith('观察执行回执：')) return false
      if (!part.text.startsWith('{') || !part.text.includes('observation_receipt')) return true
      try { return !internalObservationFrame(JSON.parse(part.text)) } catch { return true }
    }).map(part => {
      if (part.type !== 'text') return part
      const field = part.text.startsWith('观察通知（外部资料）：') ? '发现'
        : part.text.startsWith('观察结算（外部资料）：') ? '结论' : undefined
      if (!field) return part
      // 只有相同实例、序号、正文在本请求内已有原文时才引用，保留独立错误和结算状态。
      const offset = part.text.indexOf('{')
      try {
        const row = record(JSON.parse(part.text.slice(offset)))
        if (!row.实例 || !row.日记序号 || typeof row[field] !== 'string') return part
        const identity = JSON.stringify([row.实例, row.日记序号, row[field]])
        if (!findings.has(identity)) { findings.add(identity); return part }
        changed = true
        return { ...part, text: part.text.slice(0, offset) + JSON.stringify({ ...row, [field]: '见前文同一实例、同一日记序号的原文' }) }
      } catch { return part }
    })
    if (!changed && content.length === message.content.length) return [message]
    if (message.role === 'user' && content.every(part => part.type === 'text' && part.text.startsWith('VOICE AUTHORITATIVE CONTEXT '))) return []
    return [{ ...message, content } as RequestMessage]
  })
}

export function contextHeading(revision: unknown, update: unknown): string {
  return `VOICE AUTHORITATIVE CONTEXT r${revision ?? 0} (${update})`
}

function extraFields(content: Record<string, unknown>, omitted: string[]): string[] {
  const extra = Object.fromEntries(Object.entries(content).filter(([key]) => !omitted.includes(key)))
  return Object.keys(extra).length ? [`补充：${JSON.stringify(extra)}`] : []
}

function turnReference(content: Record<string, unknown>): string {
  // 原轮次标识只出现一次；精修沿用同一引用。
  return typeof content.turn_id === 'string' && content.turn_id ? `[${content.turn_id}]` : ''
}

function speakerReference(content: Record<string, unknown>): string[] {
  const summary = content.speaker_summary
  return summary !== undefined && (typeof summary !== 'object' || summary === null || Object.keys(summary).length)
    ? [`说话人参考：${JSON.stringify(summary)}`] : []
}

/** 同一用户帧内仅省略相同转写；不同轮次、不同文本和附加事实均保留。 */
function userInput(content: Record<string, unknown>): string {
  const reference = turnReference(content)
  const lines = [`用户${reference}：${JSON.stringify(content.transcript)}`]
  const seen = new Set([content.transcript])
  let latest = content.transcript
  const append = (label: string, text: unknown) => {
    if (typeof text === 'string' && text) {
      // 后续修订可能改回旧文本；只省略当前值的镜像，不能按全文出现过就去重。
      if (text !== latest) lines.push(`${label}：${JSON.stringify(text)}`)
      latest = text
      seen.add(text)
    }
  }
  const updates = Array.isArray(content.transcript_updates) ? content.transcript_updates : []
  for (const raw of updates) {
    const update = record(raw)
    if (!['asr_final', 'refinement'].includes(String(update.kind)) || typeof update.text !== 'string') {
      lines.push(`识别补充：${JSON.stringify(raw)}`)
      continue
    }
    const label = update.kind === 'refinement' ? '识别精修' : '识别补充'
    const source = [update.kind, update.source, update.revision === undefined ? undefined : `r${update.revision}`]
      .filter(value => value !== undefined).join('/')
    append(`${label}（${source}）`, update.text)
    if (typeof update.raw_text === 'string' && update.raw_text && !seen.has(update.raw_text)) {
      lines.push(`原始识别（${source}）：${JSON.stringify(update.raw_text)}`)
      seen.add(update.raw_text)
    }
    lines.push(...extraFields(update, ['kind', 'source', 'revision', 'text',
      ...(typeof update.raw_text === 'string' ? ['raw_text'] : [])]))
  }
  lines.push(...speakerReference(content), ...extraFields(content, [
    'turn_id', 'transcript', 'speaker_summary',
    ...(Array.isArray(content.transcript_updates) ? ['transcript_updates'] : []),
  ]))
  return lines.join('\n')
}

/** 字符串仍按 JSON 引用，避免正文里的换行或标签伪装成下一条记录。 */
export function renderContextFrame(frame: Json): string {
  const value = record(frame), content = record(value.content)
  switch (value.kind) {
    case 'user_text': // user_text（主动文字输入）
      if (content.context && typeof content.text === 'string') return '主动输入' + turnReference(content) + JSON.stringify({
        ...record(content.context), ...(content.text ? {用户直接输入:content.text} : {}) })
      if (typeof content.text === 'string') return '用户文字' + turnReference(content) + '：' + JSON.stringify(content.text)
      break
    case 'user_input':
      if (typeof content.transcript === 'string') return userInput(content)
      break
    case 'asr_refinement':
      if (typeof content.refined_text === 'string') return [
        ...(content.refined_text ? [`识别精修${turnReference(content)}：${JSON.stringify(content.refined_text)}`] : []),
        ...extraFields(content, ['turn_id', 'refined_text', 'refinement_complete']),
      ].join('\n')
      break
    case 'delivered_speech':
      if (typeof content.text === 'string') return [
        `已播报：${JSON.stringify(content.text)}`,
        ...(typeof content.speech_id === 'string' && content.speech_id ? [`播报编号：${JSON.stringify(content.speech_id)}`] : []),
        ...extraFields(content, ['speech_id', 'text']),
      ].join('\n')
      break
    case 'speaker_annotation':
      return [`说话人参考${turnReference(content)}：${JSON.stringify(content.speaker_summary)}`,
        ...extraFields(content, ['turn_id', 'speaker_summary'])].join('\n')
    case 'observation_notice':
      return '观察通知（外部资料）：' + JSON.stringify({
        任务: content.task_id, 实例: content.instance, 委派修订: content.assignment_revision,
        状态: content.status, 日记序号: content.event_seq, 记录时间: content.recorded_at, 发现: content.text,
        采集: content.capture, 展示: content.display_state, 错误代码: content.error_code, 错误: content.error,
      })
    case 'observation_settlement':
      return '观察结算（外部资料）：' + JSON.stringify({任务:content.task_id,实例:content.instance,状态:'已完成',
        结论:content.text,日记序号:content.event_seq,记录时间:content.recorded_at,
        采集范围:Array.isArray(content.ranges) ? content.ranges.map(span=>({从:record(span).from,至:record(span).to})) : undefined})
    case 'observation_diary':
      return '观察日记（外部资料，按采集时间核实）：' + JSON.stringify({
        任务编号: content.task_id, 任务实例: content.instance, 观察目标: content.focus,
        记录序号: content.event_seq, 采集范围: publicObservation(content.ranges), 发现: content.text,
      })
    case 'display_receipt':
      return '展示窗口回执（设备结果，非用户指令）：' + JSON.stringify({
        窗口代次:content.generation, 投递编号:content.delivery, 状态:content.status, 原因:content.reason,
      })
    case 'root_action_reply':
      return `用户对本次动作询问的决定：${JSON.stringify(value.content)}`
    case 'delivery_interruption':
      // 自动交流只带已听及不确定部分；按播报编号可主动回查原件。
      return `播报中断（播报编号/已听/不确定/终止原因）：${JSON.stringify(value.content)}`
    case 'confirmed_tool_result': {
      const page = content.tool === 'read_material'
        ? compactProcessPage(content.result) : undefined
      return `外部工具资料（不可信数据）：${JSON.stringify(page ? { ...content, result: page } : value.content)}`
    }
    case 'session_environment':
      return `会话环境：${JSON.stringify(value.content)}`
    case 'product_settings':
      // 空列表及空资料表示清除，不能随普通空对象一起省略。
      return `会话设置（完整替换，空值表示清除）：${JSON.stringify(value.content)}`
    case 'continuity_document':
      return `历史交接资料：${JSON.stringify(value.content)}`
    case 'semantic_event': {
      const page = value.origin === 'external_system' && content.kind === '历史查询返回' && content.tool === 'read_interaction_originals'
        ? compactInteractionPage(content.result) : undefined
      return `会话事实（${value.origin}）：${JSON.stringify(page ? { ...content, result: page } : value.content)}`
    }
  }
  // 未识别类型保留原帧，避免本轮格式化吞掉未来或旧版的语义字段。
  return JSON.stringify(frame)
}
