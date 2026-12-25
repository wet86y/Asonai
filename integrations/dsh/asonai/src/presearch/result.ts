import { record } from '../shared/json-record.js'
import type { ResearchResult } from '../subagents/result-contracts.js'

// 只装配当前完整回答。目录摘要去掉引用地址，原文中的链接与段落原样保留。
export function naturalResearchResult(text: string): ResearchResult | undefined {
  const answer = text.trim()
  if (!answer || answer.length > 200_000) return
  const paragraphs = answer.split(/\r?\n[ \t]*\r?\n/u)
  for (const paragraph of paragraphs) {
    const summary = paragraph.replace(/^#{1,6}[ \t]+.*$/gmu, '')
      .replace(/\[\d+\]\(https?:\/\/[^\s)]*\)|【\d+(?:†[^】]*)?】/gu, '').trim()
    if (!summary || !/[\p{L}\p{N}]/u.test(summary)) continue
    return { summary, body: summary === answer ? '' : answer }
  }
  return undefined
}

export interface ResearchSubmission {
  unfinished?: string[] // unfinished（失败时的清单余项）
  kind?: 'result' | 'failure_note' // kind（正式成果或失败说明；旧记录可缺省）。
  summary: string // summary（成果结论或可发布的失败说明）。
  body: string // body（详细内容）。
  sources: unknown[] // sources（本次实际接收的证据）。
  error_code?: ResearchErrorCode // error_code（失败分类，说明不等于研究成功）。
}

/** 正常发布与崩溃恢复共用同一份冻结业务结果，避免恢复丢失超时限定。 */
export function researchSubmission(published: ResearchResult, timedOut: boolean, documents: unknown[], citations: unknown[], operations: unknown,
  failure?: ResearchErrorCode): ResearchSubmission {
  const notice = timedOut ? '本次调研已达到5分钟搜索上限，以下仅根据已获得材料整理，未确认事项仍待核实。\n\n' : ''
  return { kind: failure ? 'failure_note' : 'result', ...(failure ? { error_code: failure } : {}),
    summary: notice + published.summary, body: published.body ? notice + published.body : '', sources: [...documents,
    ...new Map(citations.map(value => [JSON.stringify(value), value])).values(),
    { type: 'hosted_operations', operations: operations ?? [] }] }
}

export type ResearchErrorCode = 'search_not_used' | 'search_no_sources' | 'request_failed' | 'invalid_result'
/** 已确定的修订冲突，不能按保存暂未确认反复补应用。 */
export class ResearchApplyConflict extends Error {}

export class ResearchError extends Error {
  constructor(readonly code: ResearchErrorCode, message: string) { super(message) }
}

/** 既有来源检查失败后，复用同一响应中的操作和计数说明失败阶段。 */
export function missingResearchSources(replay: Record<string, unknown>): ResearchError {
  const operations = Array.isArray(replay.operations) ? replay.operations : []
  const counters = record(record(replay.providerUsage).server_tool_use)
  const used = operations.some(value => {
    const operation = record(value)
    return ['server_tool_use', 'client_tool_use'].includes(String(operation.type)) && ['deepseek_web_search', 'deepseek_read_url', 'web_search', 'web_fetch'].includes(String(operation.name))
  }) || ['web_search_requests', 'web_fetch_requests', 'tool_search', 'tool_fetch', 'tool_image_search']
    .some(key => typeof counters[key] === 'number' && counters[key] > 0)
  return used
    ? new ResearchError('search_no_sources', '本轮已报告托管搜索或链接读取调用，但未获得可核验的网页来源，未发布卡片。')
    : new ResearchError('search_not_used', '本轮响应未报告实际执行已声明的托管搜索或链接读取，未取得可核验网页来源，未发布卡片。')
}

export function requireSummary(summary: string): string {
  if (typeof summary !== 'string' || !summary.trim()) throw new Error('卡片需要非空摘要。')
  return summary.trim()
}

/** 旧记录没有独立摘要时保留完整旧正文，不截断、不追加付费模型调用。 */
export function legacySummary(body: string): string {
  return body.trim() || '这条历史资料没有有效正文，尚无可用结论。'
}
