/** 会话级权限同步不依赖语音激活，空闲时同样交付。 */
import type { Context } from '../shared/services.js'
import type { Json } from '../shared/protocol.js'
import { ensureRootPermission, rootPermissionState } from '../shared/root-permissions.js'
import { durableBindingCallback } from './callbacks.js'
import type { Binding } from './contracts.js'

export function permissionSnapshot(ctx: Context, binding: Binding): Record<string, Json> | null {
  if (!binding.handle || binding.runtimePrepared || binding.state !== 'active') return null
  if (!ctx.get('permissionPresets') || !ctx.get('voiceProjections')) return null
  ensureRootPermission(binding.handle.agent)
  const state = rootPermissionState(ctx, binding.handle.agent.session)
  return state && { voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId, epoch: binding.epoch, ...state }
}
const queued = new WeakSet<Binding>()
export function notifyPermissions(ctx: Context, binding: Binding): void {
  if (queued.has(binding)) return
  queued.add(binding)
  queueMicrotask(() => {
    void Promise.resolve().then(() => {
      let permissions: ReturnType<typeof permissionSnapshot>
      try { permissions = permissionSnapshot(ctx, binding) }
      finally { queued.delete(binding) }
      if (!permissions || !binding.handle) return
      const payload = { request_id: `permissions:${binding.dshSessionId}:${binding.epoch}:${permissions.revision}`,
        voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId, epoch: binding.epoch, permissions }
      // 持久交付器先保存权限事实及待发记录，失败由其退避重试。
      return durableBindingCallback(ctx, binding, '/api/internal/dsh-bridge/session.permissions', payload)
    }).catch(error => ctx.logger.warn('根权限通知尚未确认：%s', String(error)))
  })
}
