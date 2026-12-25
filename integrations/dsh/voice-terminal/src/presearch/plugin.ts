/** Presearch module（预搜索独立模块）：随根启用，独立路由、存储和卸载。 */
import schema from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { resolve } from 'node:path'
import type { Context } from '../shared/services.js'
import { assertEnvelope, authorized, json, readBody, redactSensitive } from '../shared/protocol.js'
import type { Json } from '../shared/protocol.js'
import { PRESEARCH_SETTINGS_NAMESPACE } from '../shared/settings-contract.js'
import { ResearchStore } from './store.js'
import { RESEARCH_PROVIDER, ResearchAdapter } from './adapter.js'
import { PresearchService } from './service.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ResearchInput } from './adapter.js'
export const name = PRESEARCH_SETTINGS_NAMESPACE
export const inject = ['voiceSessionContexts', 'voiceProjections', 'agents', 'sessions', 'sessionPersistence', 'sessionQuery', 'sessionProjections', 'sessionTitle', 'workspaceRegistry', 'webServer', 'llm', 'credentials', 'deepseekAuth', 'tools', 'systemPrompt', 'settings', 'subagents', 'voiceAgentTasks']
export const Config = schema.object({
  baseUrl: schema.string().default('https://api.deepseek.com').description('baseUrl（官方接口根地址）：不含协议子路径。'),
  credentialRef: schema.string().default('DEEPSEEK_API_KEY').description('credentialRef（DSH 凭据引用）：逐请求解析，不保存密钥。'),
})
interface Config {
  baseUrl: string // baseUrl（接口根地址）。
  credentialRef: string // credentialRef（凭据引用）。
}
export async function apply(ctx: Context, config: Config): Promise<void> {
  const home = process.env.DSH_HOME
  if (!home) throw new Error('研究模块需要 DSH_HOME（宿主资料目录）。')
  const baseUrl = config.baseUrl.replace(/\/+$/u, ''), address = new URL(baseUrl)
  if (address.protocol !== 'https:' || address.username || address.password || address.search || address.hash || address.pathname !== '/') throw new Error('研究接口必须使用 HTTPS 根地址。')
  const ref = credentialRef(config.credentialRef)
  const key = async (endpoint: string) => {
    const files = endpoint === baseUrl + '/files'
    const auth = await ctx.deepseekAuth.authorize({
      consumer: files ? 'voice-research-files' : 'voice-research-messages',
      accepts: ['api-key'], billing: 'api-key', destination: { url: endpoint },
      connections: { 'api-key': { baseURL: baseUrl, reference: ref } },
      apiKeyHeaders: files ? ['authorization'] : ['x-api-key'],
    })
    const value = files ? auth?.headers.authorization?.replace(/^Bearer /u, '') : auth?.headers['x-api-key']
    if (!value) throw new Error('研究模块尚未取得目标端点的凭据授权。')
    return value
  }
  const store = new ResearchStore(resolve(home, 'storages', 'voice-terminal-presearch.sqlite'))
  const adapter = new ResearchAdapter(baseUrl, key, ctx.get?.('attachments'), session => {
    const agent = ctx.agents?.get(SessionId(session))
    return agent ? ctx.get?.('voiceAgentTasks')?.input(agent) as ResearchInput | undefined : undefined
  })
  const service = new PresearchService(ctx, store, adapter, baseUrl, key)
  const releaseAdapter = ctx.llm.registerAdapter([RESEARCH_PROVIDER], adapter)
  let active = true, unsubscribe: (() => void) | undefined
  ctx.effect(() => async () => {
    active = false
    unsubscribe?.()
    try { await service.close() } finally { releaseAdapter() }
  })
  try { unsubscribe = await ctx.voiceSessionContexts.subscribe(service) }
  catch (error) {
    active = false
    try { await service.close() } finally { releaseAdapter() }
    throw error
  }
  ctx.effect(() => ctx.webServer.register({ auth: 'anonymous', kind: 'prefix', path: '/api/voice-terminal-presearch/v1', async handler(req, res) {
    if (!authorized(req)) { json(res, 401, { protocol_version: '2.0', result: 'unauthorized' }); return }
    if (!active) { json(res, 503, { result: 'unavailable' }); return }
    if (req.method !== 'POST') { json(res, 405, { result: 'method_not_allowed' }); return }
    try {
      const body = await readBody(req, 262144); assertEnvelope(body)
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.split('/').at(-1)
      if (path === 'health') { json(res, 200, { protocol_version: '2.0', result: 'accepted', enabled: true }); return }
      const context = ctx.voiceSessionContexts.current().find(context => context.rootId === body.dsh_session_id
          && context.voiceSessionId === body.voice_session_id && context.epoch === body.epoch)
      if (!context) throw new Error('研究会话身份或代次无效。')
      context.updateExecutionSnapshot?.(body.execution_snapshot)
      let value: unknown
      if (path === 'catalog') value = await service.execute(body.dsh_session_id, body.epoch, body.request_id, { action: 'list' })
      else if (path === 'opportunity') value = await service.notify(body.dsh_session_id, body.epoch, body.request_id,
        String(body.reason ?? 'voice_settled'), body.silent === true)
      else if (path === 'operation') value = await service.execute(body.dsh_session_id, body.epoch, body.request_id, body.input)
      else { json(res, 404, { protocol_version: '2.0', result: 'not_found' }); return }
      json(res, 200, { protocol_version: '2.0', result: 'accepted', value } as Json)
    } catch (error) { json(res, 422, { protocol_version: '2.0', result: 'conflict', message: redactSensitive(String(error)).slice(0, 1000) }) }
  } }))
}
