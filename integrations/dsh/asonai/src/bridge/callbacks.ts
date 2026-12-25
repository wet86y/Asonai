/** Binding callback（绑定回调）：工具与后台通知共同遵守组件生命周期。 */
import { attachmentCallback, callback, type AttachmentConsumer } from '../shared/callback.js'
import type { Json } from '../shared/protocol.js'
import type { Binding } from './contracts.js'
import { internalObservationFrame } from '../shared/voice-context-rendering.js'
import { record } from '../shared/json-record.js'

export function withRunOrigin(binding: Binding, payload: Record<string, Json>): Record<string, Json> {
  if (binding.activationOrigin === 'host' && binding.executionId && binding.activationId && payload.activation_id === binding.activationId) {
    return { ...payload, run_origin: 'host', execution_id: binding.executionId,
      ...(binding.predecessor ? { previous_evaluation: binding.predecessor } : {}) }
  }
  return binding.activationOrigin === 'schedule' && payload.activation_id === binding.activationId
    ? { ...payload, run_origin: 'schedule' } : payload
}

export function bindingCallback(binding: Binding, path: string, payload: Record<string, Json>, signal?: AbortSignal): Promise<Record<string, Json>> {
  if (path !== '/api/internal/dsh-bridge/device.program.release') payload = withRunOrigin(binding, payload)
  return binding.callbacks ? binding.callbacks.send(path, payload, signal) : callback(path, payload, signal)
}

/** 正式提交在根会话保留待发；调用者取消不撤销已经提交的事实。 */
export function durableBindingCallback(ctx: import('../shared/services.js').Context, binding: Binding, path: string,
  payload: Record<string, Json>, signal?: AbortSignal): Promise<Record<string, Json>> {
  // unread_revision（已调度但尚未领取的水位）仅供下次调度，不阻止本次执行结算。
  const batches = [binding.pendingContext, ...(binding.claimedContexts?.values() ?? []), ...(binding.discardedContexts?.values() ?? [])]
  const unread = Math.max(0, ...batches.flatMap(batch => {
    if (!batch?.admittedThrough) return []
    return batch.frames.map(record).filter(frame => !internalObservationFrame(frame)
      && Number(frame.revision) <= batch.admittedThrough!).map(frame => Number(frame.revision))
  }))
  if (path.endsWith('/shadow.event') && unread > 0
      && binding.activationId && payload.activation_id === binding.activationId) {
    payload = { ...payload, unread_revision: unread }
  }
  const deliveries = ctx.get?.('voiceAgentTasks')?.deliveries
  return deliveries && binding.handle ? deliveries.callback(binding.handle.agent, path, withRunOrigin(binding, payload))
    : bindingCallback(binding, path, payload, signal)
}

/** 展示通知不参与正式业务回调的排空；取消仍绑定原生命周期。 */
export function bindingActivityCallback(binding: Binding, path: string, payload: Record<string, Json>, signal: AbortSignal): Promise<Record<string, Json>> {
  payload = withRunOrigin(binding, payload)
  return binding.callbacks ? binding.callbacks.send(path, payload, signal, true) : callback(path, payload, signal)
}

export function bindingAttachment<T>(binding: Binding, path: string, payload: Record<string, Json>,
  consume: AttachmentConsumer<T>, signal?: AbortSignal): Promise<T> {
  payload = withRunOrigin(binding, payload)
  return binding.callbacks ? binding.callbacks.receiveAttachment(path, payload, consume, signal)
    : attachmentCallback(path, payload, consume, signal)
}
