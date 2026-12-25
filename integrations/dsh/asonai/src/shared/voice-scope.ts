/** Voice scope（语音来源作用域）：桥接与唤醒工具共用身份，不建立组件间反向依赖。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

export const ASONAI_CONTEXT_TOKENS = 300_000
export const SPECIALIST_CONTEXT_TOKENS = 128_000

interface VoiceScopeSource {
  compaction?: import('./compaction.js').SessionCompactionSettings // 压缩器的实际角色预算。
  voiceSessionId: string // voiceSessionId（当前语音身份）。
  assistantPaused?: boolean // 用户关闭总开关，待办可入箱但不可唤起运行
  pendingResults?: Set<string> // 待投递的普通委派和作业结果
  activationId?: string | undefined // activationId（当前根激活，独立任务不使用）
  executionId?: string | undefined // executionId（根会话与控制代次的稳定执行身份）。
  epoch: number // epoch（当前上下文代次）。
  state?: 'active' | 'resetting' | 'retired'
}
const scopes = new WeakMap<Agent, VoiceScopeSource>()
const toolWakes = new WeakMap<Agent, boolean>()

export function registerVoiceScope(agent: Agent, scope: VoiceScopeSource, wakeTools = true): void {
  scopes.set(agent, scope)
  toolWakes.set(agent, wakeTools)
}

/** 单纯归档、压缩恢复不启动推理；正常使用后才续接其持久工具结果。 */
export function toolResultWakeEnabled(agent: Agent): boolean {
  let scope = scopes.get(agent)
  if (!scope) {
    // 普通预设没有语音绑定。仅沿已有宿主父子关系继承语音树的手动暂停。
    try {
      const root = agent.ctx?.get?.('subagents')?.rootOf(agent)
      if (root) scope = scopes.get(root)
    } catch { /* 宿主已移除的所有者沿用原交付策略 */ }
  }
  return !scope?.assistantPaused && toolWakes.get(agent) !== false
    && (scope?.state === undefined || scope.state === 'active')
}

/** 宿主恢复时可为同一工具结果使用新队列编号，正式消息仍保留原业务编号。 */
export function jobNoticeId(message: UserMessage): string {
  return message.source.kind === 'plugin:asonai-shadow-bridge'
    ? message.source.voice_job?.original_message_id ?? String(message.id) : String(message.id)
}

export function retainDelivery(agent: Agent, activation: string, id: string): () => void {
  const binding = scopes.get(agent)
  if (!binding || voiceExecution(agent) !== activation) return () => {}
  const results = binding.pendingResults ??= new Set()
  results.add(id)
  return () => { results.delete(id) }
}

export function voiceExecution(agent: Agent) {
  const scope = scopes.get(agent)
  return scope?.executionId ?? scope?.activationId
}

export function stableVoiceExecution(agent: Agent): string | undefined { return scopes.get(agent)?.executionId }

/** 普通委派在结果可领取时通知根信箱；后台工具结果由宿主原消息直接续接。 */
export async function backgroundResult(agent: Agent, messageId: string, execution: string, consumed = false, hostDriven = false): Promise<void> {
  const scope = voiceScope(agent)
  if (!scope || stableVoiceExecution(agent) !== execution) return
  const deliveries = agent.ctx.get('voiceAgentTasks')?.deliveries
  if (!deliveries) return
  await deliveries.queueCallback(agent, '/api/internal/dsh-bridge/root.trigger', {
    ...scope, dsh_session_id: String(agent.id), execution_id: execution,
    source: 'background_result', request_id: messageId,
    event_id: `background-${hostDriven ? 'host-' : ''}${consumed ? 'consumed' : 'queued'}:${messageId}`,
    ...(consumed ? { consumed: true } : {}),
    ...(hostDriven ? { host_driven: true } : {}),
  })
}

export function voiceCompactionSettings(root: Agent): VoiceScopeSource['compaction'] { return scopes.get(root)?.compaction }

/** 工具开始时冻结身份；等待交接锁的迟到事件仍携带原代次。 */
export function voiceScope(agent: Agent): { voice_session_id: string; epoch: number } | undefined {
  const scope = scopes.get(agent)
  return scope ? { voice_session_id: scope.voiceSessionId, epoch: scope.epoch } : undefined
}
