/** 请求尝试追踪。仅保存身份和时刻，禁止记录请求、扩展内容及凭据。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DeepSeekAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '../shared/services.js'
import { traceVoice } from '../shared/voice-trace.js'
import type { Binding } from './contracts.js'

interface Attempt {
  binding: Binding
  identity: { owner: string; activation_id: string | null; epoch: number; attempt_id: string; turn: number; step: number }
  preparations: number
}
const attempts = new WeakMap<Agent, Attempt>()

function trace(attempt: Attempt, phase: string, serial?: number) {
  const { binding, identity } = attempt
  if (binding.state !== 'active' || binding.epoch !== identity.epoch) return
  traceVoice(binding, 'voice/request', { ...identity, phase, ...(serial === undefined ? {} : { transport_index: serial }) })
}

/** 区分宿主启动、传输前准备及供应商确认。重试保留同一轮、步骤和独立尝试号。 */
export function registerRequestTrace(ctx: Context, owner: (agent: Agent) => Binding | undefined) {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'start') {
      const binding = owner(agent)
      if (!binding) return
      const attempt = { binding, preparations: 0, identity: {
        owner: String(agent.id), activation_id: ctx.get('voiceAgentTasks')?.isBackground(agent) ? null : binding.activationId ?? null, epoch: binding.epoch,
        attempt_id: String(frame.attemptId), turn: frame.turn, step: frame.step,
      } }
      attempts.set(agent, attempt)
      trace(attempt, 'host_started')
    } else if (frame.type === 'end') {
      const attempt = attempts.get(agent)
      if (!attempt || attempt.identity.attempt_id !== frame.attemptId) return
      attempts.delete(agent)
      trace(attempt, frame.outcome.kind === 'abandoned' ? 'abandoned' : frame.outcome.eventType === 'assistant/attempt' ? 'failed' : 'recorded')
    }
  })
}

/** 复用供应商适配器的请求准备及成功响应钩子。只有发送端账本可直接证明发出时间。 */
export function traceExtensions(ctx: Context, prepare: DeepSeekAdapterOptions['prepareExtensions']): DeepSeekAdapterOptions['prepareExtensions'] {
  return async request => {
    const agent = request.sessionId && request.purpose !== 'compaction' ? ctx.get('agents')?.get(SessionId(request.sessionId)) : undefined
    const attempt = agent && attempts.get(agent)
    const extensions = await prepare(request)
    if (!attempt || !agent || attempts.get(agent) !== attempt || request.signal.aborted) return extensions
    const serial = ++attempt.preparations
    trace(attempt, 'prepared', serial)
    return { fields: extensions.fields, accept: async () => {
      trace(attempt, 'http_accepted', serial)
      await extensions.accept()
    } }
  }
}
