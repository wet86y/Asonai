/** 在原生会话页挂接显示边界，复用其数据、分组、样式锚点和全部渲染器。 */
import { useEffect, useRef } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '../shared/voice-session-boundary.js'
import type {} from '@deepseek-ai/dsh-token-meter/client'
import { voiceSessionBoundarySource, voiceSessionVisibility } from './voice-session-view.js'

interface BoundaryInjected {
  hooks: { outline: { getSnapshot(): unknown; subscribe(listener: () => void): () => void }
    voiceBoundary: ReturnType<typeof voiceSessionBoundarySource> }
}
type Props = PropsRuntime<'conversation.session.header.actions'> & InjectFace<BoundaryInjected>

export function VoiceSessionHistoryBoundary({ sessionId, useSession, useProjection, useVoiceBoundary, useChat, useConversation, useOutline }: Props) {
  const boundary = useVoiceBoundary(value => value)
  const opened = useSession(snapshot => snapshot.openState === 'open')
  const previous = useRef<{ sessionId: string; epoch: number | null } | undefined>(undefined)
  useEffect(() => {
    if (!opened) return
    const before = previous.current
    const epoch = boundary?.epoch ?? null
    previous.current = { sessionId, epoch }
    // 根执行作用域重建会让原生页面保留失效的旧客户端对象。只在本页观察到后继边界时
    // 刷新一次；重新打开时的首个基线直接采用，不循环刷新、不请求主语音等待。
    if (before?.sessionId === sessionId && before.epoch !== epoch) window.location.reload()
  }, [sessionId, boundary, opened])
  const chat = useChat(snapshot => snapshot)
  const conversation = useConversation(snapshot => snapshot)
  const outline = useOutline(value => value)
  const rules = voiceSessionVisibility(sessionId, boundary?.record_start, chat, conversation, outline)
  const budget = useProjection('voiceBudget')
  const pressure = useProjection('contextPressure')
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  const limit = budget?.session === sessionId ? Math.min(budget.tokens, pressure?.contextWindow ?? budget.tokens) : 0
  const name = budget && ({ root: '根代理', observer: '观察代理', research: '调研代理', delegate: '子代理' })[budget.role]
  return <>
    {rules && <style data-voice-session-boundary={sessionId}>{rules}</style>}
    {limit > 0 && <small title="角色输入软预算，原生用量表显示模型物理窗口" style={{ whiteSpace: 'nowrap' }}>
      {name}上下文 {used === undefined ? '' : Math.round(used / 100) / 10 + 'K / '}{limit / 1000}K
    </small>}
  </>
}

export function registerVoiceSessionHistoryBoundary(ctx: Context): () => void {
  return ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'asonai-history-boundary',
    inject: (sessionId): BoundaryInjected => {
      const binding = ctx.sessions.binding(sessionId)
      if (!binding) throw new Error('Asonai history boundary requires a live Client Session')
      return { hooks: { outline: binding.session.projections.faceOf('turnOutline'), voiceBoundary: voiceSessionBoundarySource(binding) } }
    },
  }, VoiceSessionHistoryBoundary))
}
