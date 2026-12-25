/** 研究角色沿用共享的原生子会话发现协议。 */
import { publishChildAgent } from '../shared/child-agent.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '../shared/services.js'
export { childAgentOptions as researchAgentOptions } from '../shared/child-agent.js'
export const RESEARCH_AGENT_PROVIDER = 'voice-terminal-presearch'

export function publishResearchAgent(projections: Context['sessionProjections'], parent: Agent, child: Agent, label: string): void {
  publishChildAgent(projections, parent, child, label, RESEARCH_AGENT_PROVIDER)
}
