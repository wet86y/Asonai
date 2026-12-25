import type { Context } from './services.js'
import { SessionLogOffset, type Session, type SessionId } from '@deepseek-ai/dsh-session'

/** 读取指定游标以内的会话事件，不启动代理，使用结束即归还宿主观察租约。 */
export async function inspectSession<T>(ctx: Context, id: SessionId,
  inspect: (data: Pick<Session, 'id' | 'snapshotEvents'>) => T, signal?: AbortSignal): Promise<T> {
  using cut = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none', ...(signal ? { signal } : {}) })
  const events = await cut.data.readEvents(SessionLogOffset(0), SessionLogOffset(cut.cursor + 1))
  signal?.throwIfAborted()
  return inspect({ id, snapshotEvents: (from = SessionLogOffset(0), end = SessionLogOffset(events.length)) => events.slice(from, end) })
}
