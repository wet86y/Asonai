/** 有界本机追踪，不进入收件箱，不改变模型请求。 */
import { MAX_OBSERVER_RECORDS } from './identity.js'
import type { Json } from './protocol.js'

export interface TraceSink {
  traceRevision?: number // 追踪修订号
  records?: { trace_revision: number; type: string; data: Json }[] // 可选的本地追踪队列
}

export function traceVoice(sink: TraceSink, type: string, data: Record<string, Json>): void {
  if (!sink.records || sink.traceRevision === undefined) return
  sink.records.push({ trace_revision: ++sink.traceRevision, type, data: { ...data, at_ms: Date.now() } })
  if (sink.records.length > MAX_OBSERVER_RECORDS) sink.records.splice(0, sink.records.length - MAX_OBSERVER_RECORDS)
}
