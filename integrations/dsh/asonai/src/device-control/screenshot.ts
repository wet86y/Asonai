import { executionId } from '../shared/execution-identity.js'
/** 一次性截图入口，共用执行层的窗口短引用及桥接附件通道。 */
import { randomUUID } from 'node:crypto'
import { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '../shared/services.js'
import type { Json } from '../shared/protocol.js'
import type { DeviceToolBinding } from './types.js'
import { prepareDirectScreenCapture } from '../shared/screen-images.js'
import type { DeviceAttachmentCallback } from './types.js'
import type { Row } from './computer-view.js'

/** 仅作为根代理单次观察的图片采集函数。原件由调用方投影，不再额外注册旧截图工具。 */
export function createScreenCapture(agentCtx: Context, binding: DeviceToolBinding,
  resolveWindow: (ref: string, exec: ToolRunContext) => { route: Row; win: Row },
  receive: DeviceAttachmentCallback,
  noteCheck?: (exec: ToolRunContext, route: Row, window?: Row, monitor?: Json) => void) {
  const ensure = (exec: ToolRunContext): string => {
    const activationId = executionId(binding)
    const rootId = binding.handle?.agent?.id
    if (binding.state !== 'active' || !activationId || !rootId || exec.agent?.id !== rootId) {
      throw new Error('屏幕捕获工具拒绝调用：调用者不是当前绑定的根代理')
    }
    return activationId
  }
  return async (args:Row,exec:ToolRunContext):Promise<Row> => {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['device_id', 'target','monitor_id','region'].includes(key))
      || (args.device_id !== undefined && (typeof args.device_id !== 'string' || !args.device_id
        || args.device_id.length > 128 || args.device_id.trim() !== args.device_id))) {
      throw new Error('屏幕捕获工具的设备编号无效')
    }
    const activationId = ensure(exec)
    if (args.target !== undefined && (typeof args.target !== 'string' || !args.target)) throw new Error('截图目标无效')
    const selected = args.target && args.target !== 'desktop' ? resolveWindow(args.target, exec) : undefined
    const referenceDevice = selected ? String(selected.route.device_id) : undefined
    const resolved = binding.resolveExecutionDevice?.(exec, args.device_id, referenceDevice)
    if (!resolved && referenceDevice && args.device_id !== undefined && args.device_id !== referenceDevice) throw new Error('窗口不属于所选设备')
    if (!resolved && !selected) throw new Error('截图请求缺少固定设备和代次。')
    const route = exec.agent?.options
    if (route?.provider && route.model) {
      const modelInfo = await agentCtx.llm.resolveModelInfo(route.provider, route.model, exec.signal)
      if (modelInfo.inputModalities !== undefined && !modelInfo.inputModalities.includes('image')) {
        throw new Error('当前 DSH 模型不支持图片，无法观察屏幕')
      }
    }
    if (ensure(exec) !== activationId) throw new Error('截图请求所属 DSH 激活已更换')
    const prepared = await receive('/api/internal/dsh-bridge/screen.capture', {
      request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
      dsh_session_id: binding.dshSessionId, epoch: binding.epoch,
      context_revision: binding.revision, activation_id: activationId,
      ...(args.monitor_id ? {monitor_id:args.monitor_id}:{}),
      ...(args.region ? {region:args.region}:{}),
      ...(selected ? { ...selected.route, window: { window_id: selected.win.window_id!, process_id: selected.win.process_id!,
        class_name: selected.win.class_name! } } : { device_id: resolved!.deviceId,
        connection_generation: resolved!.connectionGeneration, executor_generation: resolved!.executorGeneration }),
    }, (body, signal) => prepareDirectScreenCapture(binding, body, signal, args.monitor_id?'monitor':!!selected), exec.signal)
    if (ensure(exec) !== activationId) throw new Error('屏幕捕获结果所属 DSH 激活已失效')
    if (selected) noteCheck?.(exec, selected.route, selected.win)
    else if (resolved) noteCheck?.(exec, { device_id: resolved.deviceId, connection_generation: resolved.connectionGeneration,
      executor_generation: resolved.executorGeneration }, undefined, prepared.facts.monitor_id)
    return { result: 'captured' as const, capture: Object.fromEntries(Object.entries(prepared.facts).filter(([key])=>!['window_id','process_id','class_name'].includes(key))), visual_frames: [prepared.frame] }
  }
}
