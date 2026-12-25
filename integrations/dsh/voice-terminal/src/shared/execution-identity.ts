import { digest } from './protocol.js'

/** 根执行作用域，随绑定换代和显式控制撤销变化。编号只作归属，授权由桥接及设备分别验证。 */
export function rootExecutionId(binding: { voiceSessionId: string; dshSessionId: string; epoch: number; controlGeneration?: number | undefined }): string {
  return digest(['root-execution', binding.voiceSessionId, binding.dshSessionId, binding.epoch, binding.controlGeneration ?? 0]).slice(0, 32)
}

/** 旧版独立调用者尚未提供 executionId（执行作用域编号）时保持原有隔离。 */
export function executionId(binding: { executionId?: string | undefined; activationId?: string | undefined }): string | undefined {
  return binding.executionId ?? binding.activationId
}
