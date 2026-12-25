/** VoiceSessionBoundary（持久语音边界）：宿主与浏览器共用同一投影类型。 */
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

export const ASONAI_BOUNDARY_RECORD = 'plugin:asonai/session-boundary'

/** 边界与说明在同一持久收件箱事件中提交；继续兼容用户型消息和旧独立记录。 */
export function voiceBoundaryData(event: { type: string; data: unknown }): unknown {
  if (event.type === ASONAI_BOUNDARY_RECORD) return event.data
  if (event.type === 'agent/inbox/spliced' && typeof event.data === 'object' && event.data !== null) {
    const inserted = (event.data as { inserted?: unknown }).inserted
    if (!Array.isArray(inserted)) return undefined
    for (let index = inserted.length - 1; index >= 0; index--) {
      const boundary = voiceBoundaryData({ type: 'user/message', data: inserted[index] })
      if (boundary !== undefined) return boundary
    }
    return undefined
  }
  if (event.type !== 'user/message' || typeof event.data !== 'object' || event.data === null) return undefined
  const source = (event.data as { source?: unknown }).source
  return typeof source === 'object' && source !== null
    ? (source as { voice_session_boundary?: unknown }).voice_session_boundary : undefined
}

export interface VoiceSessionBoundary {
  voice_session_id: string
  epoch: number
  previous_voice_session_id: string
  previous_epoch: number
  request_id: string
  request_digest: string
  record_start: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:asonai/session-boundary': VoiceSessionBoundary }
}

/** 受管角色及运行软预算，仅用于显示。 */
export interface VoiceBudget {
  session: string
  role: 'root' | 'delegate' | 'observer' | 'research'
  tokens: number
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    voiceBudget: SessionProjectionSummaryExcluded<VoiceBudget> | null
    voiceSessionBoundary: SessionProjectionSummaryExcluded<Pick<VoiceSessionBoundary,
      'voice_session_id' | 'epoch' | 'record_start'>> | null
  }
  interface SessionProjectionStateMap {
    voiceBudget: VoiceBudget | null
    /** 从完整事件恢复的当前语音轮次；用于模型上下文和聊天显示边界。 */
    voiceSessionBoundary: VoiceSessionBoundary | null
  }
}
