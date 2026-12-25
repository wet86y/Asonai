/** Read context（读取语义）：登记可信来源，正文摘要交给统一异步模块。 */
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Binding } from './contracts.js'
import { projectSessionContext } from '../context-reuse/runtime.js'
export { readContextMetadata } from '../context-reuse/sources.js'
export type { ReadContextMetadata } from '../context-reuse/sources.js'
/** projectReadContext（兼容装配入口）：只消费已登记就绪资料，不摘要历史正文。 */
export function projectReadContext(options: GenerateOptions, binding: Pick<Binding, 'state' | 'dshSessionId' | 'handle'>): GenerateOptions {
  if (binding.state !== 'active' || options.sessionId !== binding.dshSessionId || options.purpose !== undefined) return options
  const agent = binding.handle?.agent
  return agent ? projectSessionContext(agent.ctx, agent.session, options, true) : options
}
