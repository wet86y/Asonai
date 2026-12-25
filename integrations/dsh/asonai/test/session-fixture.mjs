/** 真实内存会话数据服务。每次创建独立事件日志，恢复时保留持久化边界。 */
import { createRequire } from 'node:module'
import { dependencyManifest } from './bundle-paths.mjs'
const require = createRequire(dependencyManifest)
const { Context } = require('@deepseek-ai/cordis')
const { MemorySessionDataService } = createRequire(new URL('../../../../.local/build/dsh/alpha1/source/apps/cli/package.json', import.meta.url))('@deepseek-ai/dsh-agent-loop-testkit')
const { Session } = require('@deepseek-ai/dsh-session-store')
const { buildSessionHeader, SessionLogOffset } = require('@deepseek-ai/dsh-session')
const ctx = new Context()
await ctx.plugin(MemorySessionDataService)

export function fixtureSession(id, events = [], header = buildSessionHeader(id)) {
  if (header.id !== id) throw new Error('会话编号不匹配')
  const data = ctx.sessionData.replayDecodedLog({ header, events, inheritedEventCount: SessionLogOffset(0), eventState: 'snapshot' })
  return Session.fromData(data, { mode: events.length ? 'restore' : 'create' })
}
