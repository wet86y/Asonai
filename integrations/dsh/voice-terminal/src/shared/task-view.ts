/** 网页只接收任务展示字段，不包含信箱、激活标识或内部计数。 */
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

export interface TaskView {
  id: string // 来源会话
  role: 'root' | 'research' | 'screen' // 根、调研或观察代理
  title: string // 任务名称
  state: string // 结算状态
  summary?: string | undefined // 当前摘要
  todos: { content: string; status: 'pending' | 'in_progress' | 'completed' | 'waiting' | 'blocked' }[] // 分项正文与状态
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    voiceChecklists: SessionProjectionSummaryExcluded<TaskView[]> | null
  }
}
