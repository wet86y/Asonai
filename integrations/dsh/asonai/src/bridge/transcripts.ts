/** 仅将根代理主动查询的指定页投影到模型请求。宿主历史始终只含引用。 */
import { randomUUID } from 'node:crypto'
import type { Context } from '../shared/services.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Binding } from './contracts.js'
import { bindingCallback } from './callbacks.js'
import { inheritRequestView } from '../context-reuse/request-view.js'

const prefix = '现场转写引用 '
export function installTranscriptProjection(ctx: Context, bindings: Map<string, Binding>) {
  ctx.on('llm/stream', async function* (options, next) {
    const binding = bindings.get(String(options.sessionId))
    if (options.purpose !== undefined || !binding || binding.state !== 'active' || binding.assistantPaused) {
      yield* next()
      return
    }
    const calls = new Set(options.messages.flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(block => block.type === 'tool-call' && block.name === 'read_transcripts' ? [block.id] : []) : []))
    if (!calls.size) { yield* next(); return }
    const messages: GenerateOptions['messages'][number][] = []
    let changed = false
    for (const message of options.messages) {
      if (message.role !== 'tool' || message.isError || !calls.has(message.toolCallId)) {
        messages.push(message)
        continue
      }
      const content = await Promise.all(message.content.map(async part => {
        if (part.type !== 'text' || !part.text.startsWith(prefix)) return part
        changed = true
        try {
          const ref = JSON.parse(part.text.slice(prefix.length))
          if (ref.session !== binding.voiceSessionId || ref.epoch !== binding.epoch || !binding.executionId)
            throw new Error('旧会话')
          const page = await bindingCallback(binding, '/api/internal/dsh-bridge/observation.query', {
            request_id:randomUUID(), voice_session_id:ref.session, dsh_session_id:binding.dshSessionId,
            epoch:ref.epoch, activation_id:binding.executionId, query:'transcript',
            parameters:{ ...ref.parameters, through:ref.through }, project:true,
          }, options.signal)
          if (binding.voiceSessionId !== ref.session || binding.epoch !== ref.epoch || binding.assistantPaused)
            throw new Error('会话已切换')
          return { ...part, text:JSON.stringify({ '现场转写（外部参考资料，身份未确认）':page.query_result }) }
        } catch {
          options.signal?.throwIfAborted()
          return { ...part, text:'本页现场转写不可用。仅可在原会话最近24小时内按时间重查。' }
        }
      }))
      messages.push({ ...message, content })
    }
    if (!changed) { yield* next(); return }
    inheritRequestView(options.messages, messages)
    yield* ctx.llm.stream({ ...options, messages })
  }, { prepend:true })
}
