import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { digest, type Json } from './protocol.js'

export interface DeviceOperation {
  outsideWorkspace?: boolean // 仅文件写入使用工作区边界。
  deviceId?: string
  toolName: string
  operation: Json
  reason: string
  voiceSummary?: string // 独立口语说明，不含执行参数
  voiceEligible?: boolean
  serialKey?: string
  requestId?: string
  execute(signal: AbortSignal, requestId: string, valid?: () => boolean): Promise<Record<string, Json>>
  render?(value: Record<string, Json>): ContentBlock[]
  /** 仅投影宿主完成通知中的 outcome（操作结果）；作业持有原始结构化值。 */
  projectNoticeOutcome?(value: Record<string, Json>): Record<string, unknown> | undefined
}

export type SubmitDeviceOperation = (exec: ToolRunContext, job: DeviceOperation) => Record<string, Json> | Promise<Record<string, Json>>

function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key]!)]))
}

export function operationFingerprint(value: Json): string { return digest(canonical(value)) }
