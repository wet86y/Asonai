/** 周期图片在独立的宿主适配器作用域内读出，避免复制到常规持久附件。 */
import { Context } from '@deepseek-ai/cordis'
import Llm, { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { VoiceObservationRuntime } from './observation-runtime.js'
import { record } from '../shared/json-record.js'
import { parseObservationReference } from './observation-reference.js'
import { MINIMAX_MODEL, MINIMAX_ROUTE, validateMiniMaxImages } from './minimax.js'

const route = MINIMAX_ROUTE
export function inlineRoute(selection?: { provider: string, model: string } | null) {
  return selection?.provider === route && selection.model === MINIMAX_MODEL
}

export function hasCycleImages(options: GenerateOptions) {
  return options.messages.some(m => (m.role === 'user' || m.role === 'tool') && m.content.some(
    part => part.type === 'text' && parseObservationReference(part.text) !== undefined))
}

/** 旧周期召回的工具图片即使没有当前批标记，也必须经过观察投影。 */
export function hasObserverHistoryImages(options: GenerateOptions) {
  const calls = new Set(options.messages.flatMap(message => message.role === 'assistant'
    ? message.content.flatMap(block => block.type === 'tool-call' && ['recall_observation','computer_run'].includes(block.name) ? [block.id] : []) : []))
  return options.messages.some(message => message.role === 'tool' && calls.has(message.toolCallId)
    && message.content.some(block => block.type === 'image'))
}

/** 每次使用冻结的模型配置和同一凭据服务，只在已授权周期材料存在时调用。 */
export async function* streamInline(runtime: VoiceObservationRuntime, options: GenerateOptions) {
  const host = runtime.ctx
  const info = await host.llm.resolveModelInfo(options.provider,options.model,options.signal)
  if (!inlineRoute(options) || !info.inputModalities?.includes('image'))
    throw new LlmError('当前观察模型未声明图像输入。','UNSUPPORTED_CONTENT')
  const settings = host.settings.describe({redactSecrets:false}).find(item=>item.ns==='llm-pi-ai')
  const profile = record(record(record(settings?.value).providers)[route])
  if (profile.api !== 'anthropic-messages' || !profile.apiKeyEnv || !host.get('credentials'))
    throw new LlmError('观察模型缺少已配置的消息接口或凭据引用。','INVALID_CONFIG')
  const lease = await runtime.project(options)
  const scoped = new Context()
  try {
    validateMiniMaxImages(lease.options)
    scoped.provide('attachments',runtime.attachments)
    scoped.provide('credentials',host.credentials)
    await scoped.plugin(Llm)
    await scoped.plugin(PiAi,{providers:{[route]:structuredClone(profile)}})
    options.signal?.throwIfAborted()
    yield* scoped.llm.stream(lease.options)
  } finally {
    try { await scoped.fiber.dispose() } finally { await lease.release() }
  }
}
