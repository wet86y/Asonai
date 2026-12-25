/** Managed instructions（受管业务规则）：只核对有效工作面和待领消息，不把原始日志当作当前上下文。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { MANAGED_INSTRUCTIONS, CONTEXT_RESET_NOTICE, managed, current } from '../shared/managed-rules.js'
import { createBridgeUserMessage } from './messages.js'

export { MANAGED_INSTRUCTIONS, CONTEXT_RESET_NOTICE }

function instructions(previous?: UserMessage): UserMessage {
  const message = createBridgeUserMessage([{ type: 'text', text: MANAGED_INSTRUCTIONS
    + (previous?.source.kind === 'plugin:voice-terminal-shadow-bridge' && previous.source.voice_session_boundary ? CONTEXT_RESET_NOTICE : '') }])
  return previous ? { ...message, id: previous.id, source: previous.source } : message
}

/** ensureManagedInstructions（确保当前规则可见）：消费、冷恢复和多次激活后也不重复注入。 */
export function ensureManagedInstructions(agent: Agent): void {
  const pending = [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])]
  if ([...(agent.session.deriveMessages?.() ?? []), ...pending].some(current)) return
  const previous = pending.find(managed)
  const message = instructions(previous)
  if (previous && agent.inbox.replace(previous.id, message)) return
  agent.inject(message)
}

/** installManagedInstructions（根步骤规则准入）：包括已经认领、尚未提交的消息，防止在途重复。 */
export function installManagedInstructions(agent: Agent): void {
  agent.ctx.on('agent/pre-step', async (payload, next) => {
    if (payload.agent !== agent) return next()
    const decision = await next()
    // 无输入的结束检查不因补规则而增加一次模型调用。
    if (decision.kind === 'reject' || !decision.messages.length) return decision
    if (decision.messages.some(managed)) {
      const messages = decision.messages.map(message => managed(message) && !current(message) ? instructions(message) : message)
      return messages.some((message, index) => message !== decision.messages[index]) ? { ...decision, messages } : decision
    }
    if (agent.session.deriveMessages().some(current)) return decision
    const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].find(managed)
    const message = pending && agent.inbox.remove(pending.id) ? instructions(pending) : instructions()
    return { ...decision, messages: [message, ...decision.messages] }
  }, { prepend: true })
}
