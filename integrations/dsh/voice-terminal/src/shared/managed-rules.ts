/** 桥接注入与历史投影共用受管指令的来源、版本及重置标记。 */
import { GENERATED_SHADOW_PROMPT } from './generated-prompt.js'

export const MANAGED_INSTRUCTIONS = `MANAGED VOICE SHADOW INSTRUCTIONS\nSource: config/shadow_agent/instructions.md\n\n${GENERATED_SHADOW_PROMPT}`
export const CONTEXT_RESET_NOTICE = '\n\n上下文已重置。仅根据本代次后续同步的语音上下文处理请求；旧完整记录作为历史证据保留。'

export function managed(message: { role: string; source?: { kind: string }; content: readonly { type: string; text?: string }[] }): boolean {
  return message.role === 'user' && message.source?.kind === 'plugin:voice-terminal-shadow-bridge'
    && message.content.length === 1 && message.content[0]?.type === 'text'
    && message.content[0].text?.startsWith('MANAGED VOICE SHADOW INSTRUCTIONS\nSource: config/shadow_agent/instructions.md\n\n') === true
}

export function current(message: Parameters<typeof managed>[0]): boolean {
  return managed(message) && message.content[0]?.type === 'text'
    && [MANAGED_INSTRUCTIONS, MANAGED_INSTRUCTIONS + CONTEXT_RESET_NOTICE].includes(message.content[0].text ?? '')
}
