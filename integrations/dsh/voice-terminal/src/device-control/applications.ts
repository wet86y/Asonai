import { executionId } from '../shared/execution-identity.js'
import { nativeCapability } from '../shared/desktop-contract.js'
/** 已安装应用的短期发现结果。原生标识仅由当前根代理的工具闭包持有。 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { SubmitDeviceOperation } from '../shared/device-operation.js'
import type { DeviceTarget, DeviceToolBinding, DeviceToolCallback } from './types.js'
import { row, rows, type Row } from './computer-view.js'
import { sanitizePath, sanitizeVisible } from './sanitize.js'

interface Application {
  id: string // 原生目录中已经核对的应用编号，不能接受用户指定路径。
  generation: string // 原生组件实例。
  name: string // 名称，仅用于展示。
  identity: string // 可执行文件或系统登记标识，仅用于区分同名应用。
  activation: string // 工具调用所属的根执行范围。
  route: DeviceTarget // 真实执行设备和连接、执行器代次。
  expires: number // 应用引用有效期，毫秒。
}

export const applicationParameters = {
  action: { type: 'string', required: true, enum: ['find', 'launch'], description: 'find（发现或查询已安装应用），launch（按发现引用启动）。' },
  query: { type: 'string', description: '发现时按名称或应用标识筛选，省略时列出全部匹配范围。' },
  limit: { type: 'integer', description: '发现结果上限，1 至 100，默认 30。' },
  app_ref: { type: 'string', description: '启动时须用本次发现返回的应用引用，最长有效五分钟。' },
  new_instance: { type: 'boolean', description: '明确要求启动新实例；默认复用正在运行的实例。' },
} as const

export class DeviceApplications {
  private readonly found = new Map<string, Application>()
  constructor(private readonly binding: DeviceToolBinding, private readonly callback: DeviceToolCallback,
    private readonly approve: SubmitDeviceOperation) {}

  resolve(ref: unknown): Application {
    if (ref === undefined) throw new Error('启动应用需要 app_ref（应用引用），请先在该设备发现应用。')
    const item = typeof ref === 'string' && this.found.get(ref)
    if (!item || item.activation !== executionId(this.binding) || item.expires <= Date.now()) {
      throw new Error('应用引用已失效，请在该设备重新发现应用。')
    }
    return item
  }

  async execute(args: Row, exec: ToolRunContext, selected?: DeviceTarget): Promise<Row> {
    const binding = this.binding, activation = executionId(binding)
    if (!activation || typeof args.device_id !== 'string') throw new Error('请选择已连接的应用执行设备。')
    const device = args.device_id
    const check = (signal: AbortSignal) => {
      signal.throwIfAborted()
      if (executionId(binding) !== activation || binding.state !== 'active' || binding.handle?.agent?.id !== exec.agent?.id) {
        throw new Error('原应用操作所属执行范围已失效。')
      }
    }
    const post = async (path: string, payload: Row, signal: AbortSignal, requestId: string = randomUUID()) => {
      check(signal)
      const value = await this.callback('/api/internal/dsh-bridge/' + path, {
        request_id: requestId, voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
        epoch: binding.epoch, context_revision: binding.revision, activation_id: activation, ...payload,
      }, signal)
      check(signal)
      return value
    }
    const current = async (signal: AbortSignal, fixed?: DeviceTarget): Promise<DeviceTarget> => {
      const list = await post('device.list', {}, signal)
      const found = rows(list.devices).find(item => item.connected === true && item.device_id === device)
      if (!found || !Number.isSafeInteger(found.connection_generation) || !Number.isSafeInteger(found.executor_generation)
        || Number(found.connection_generation) < 1 || Number(found.executor_generation) < 1
        || [fixed, selected].some(route => route && (route.deviceId !== device
          || route.connectionGeneration !== found.connection_generation || route.executorGeneration !== found.executor_generation))) {
        throw new Error('应用所属设备或执行器已变化，请重新发现。')
      }
      if (device !== list.server_device_id && !binding.isServer?.(device)
        && (!Array.isArray(found.capabilities) || !found.capabilities.includes(nativeCapability))) {
        throw new Error('目标设备未登记原生电脑操控能力。')
      }
      return { deviceId: device, connectionGeneration: Number(found.connection_generation), executorGeneration: Number(found.executor_generation) }
    }
    const dispatch = async (route: DeviceTarget, operation: string, parameters: Row, signal: AbortSignal, requestId: string) => {
      const value = await post('device.action', { device_id: route.deviceId, connection_generation: route.connectionGeneration,
        executor_generation: route.executorGeneration, operation, arguments: parameters, timeout_ms: 30_000 }, signal, requestId)
      const task = row(value.task)
      if (task.request_id !== requestId || task.device_id !== route.deviceId || task.operation !== operation
        || !['succeeded', 'completed', 'failed'].includes(String(task.status))) throw new Error('应用操作未取得可靠回执。')
      return task
    }
    if (args.action === 'find') {
      const query = args.query === undefined ? '' : args.query
      const limit = args.limit === undefined ? 30 : args.limit
      if (args.app_ref !== undefined || args.new_instance !== undefined || typeof query !== 'string'
        || query.length > 256 || query.includes('\0') || typeof limit !== 'number' || !Number.isSafeInteger(limit)
        || limit < 1 || limit > 100) throw new Error('发现仅支持查询文本和结果数量上限。')
      const route = await current(exec.signal)
      const task = await dispatch(route, 'cua.apps', { query, limit }, exec.signal, randomUUID())
      if (task.status === 'failed') throw new Error('目标设备没有取得应用清单。')
      const data = row(task.result), generation = data.generation, items = rows(data.items)
      if (typeof generation !== 'string' || !generation || generation.length > 128 || items.length > limit) {
        throw new Error('应用发现回执无效。')
      }
      const expires = Date.now() + 300_000
      const apps = items.map(item => {
        if (typeof item.id !== 'string' || !/^[a-f0-9]{32}$/.test(item.id) || typeof item.name !== 'string'
          || typeof item.identity !== 'string' || !item.identity || typeof item.running !== 'boolean'
          || item.source !== 'shell' && item.source !== 'executable') throw new Error('目标设备返回无效应用记录。')
        const app_ref = randomBytes(16).toString('base64url')
        const name = sanitizeVisible(item.name, 160), identity = sanitizePath(item.identity, 320)
        this.found.set(app_ref, { id: item.id, name, identity, generation, activation, route, expires })
        if (this.found.size > 384) this.found.delete(this.found.keys().next().value!)
        return { app_ref, name, identity, source: item.source, running: item.running }
      })
      return { device_id: device, apps, fields: { app_ref: '短期启动引用', name: '应用名', identity: '同名应用的身份提示',
        source: '系统登记或可执行文件', running: '发现时是否正在运行' } }
    }
    if (args.action !== 'launch' || typeof args.app_ref !== 'string' || args.query !== undefined || args.limit !== undefined
      || args.new_instance !== undefined && typeof args.new_instance !== 'boolean') throw new Error('启动仅接受应用引用和新实例选项。')
    const ref = args.app_ref, item = this.resolve(ref), newInstance = args.new_instance === true
    if (item.route.deviceId !== device) throw new Error('应用引用不属于指定设备。')
    await current(exec.signal, item.route)
    const requestId = randomUUID()
    return this.approve(exec, {
      deviceId: device, toolName: 'device_application', requestId, serialKey: 'desktop:' + device,
      operation: { device_id: device, connection_generation: item.route.connectionGeneration, executor_generation: item.route.executorGeneration,
        action: 'launch', app_ref: ref, name: item.name, identity: item.identity, new_instance: newInstance },
      voiceSummary: (newInstance?'启动新实例':'启动或复用')+'「'+item.name+'」。',
      reason: '请求在设备 ' + device + (newInstance ? ' 启动新实例' : ' 启动或复用') + '「' + item.name + '」' + '（' + item.identity + '）。',
      execute: async signal => {
        const route = await current(signal, item.route)
        if (this.resolve(ref) !== item) throw new Error('原应用引用已失效。')
        const common = { device_id: device, task_id: requestId, app: item.name }
        const unknown = { ...common, status: '待确认', detail: '请用 device_task_query（原任务查询）核实启动结果，禁止重复启动。' }
        try {
          const task = await dispatch(route, 'cua.launch', { id: item.id, generation: item.generation, newInstance }, signal, requestId)
          if (task.status === 'failed') {
            const detail = typeof task.result === 'string' ? task.result : row(task.result).message ?? '应用未能启动。'
            return { ...common, status: 'failed', detail: sanitizeVisible(String(detail), 256) }
          }
          const result = row(task.result)
          if (result.generation !== item.generation || typeof result.name !== 'string'
            || sanitizeVisible(result.name, 160) !== item.name || typeof result.running !== 'boolean') return unknown
          const state = result.state
          if (state === 'reused' && result.dispatched === false && !newInstance && result.running) {
            return { ...common, status: '复用现有实例', state }
          }
          if (result.dispatched === true && (state === 'new_window' || state === 'no_window')) {
            return { ...common, state, status: state === 'new_window' ? '已出现新窗口' : '已发送启动请求，尚未出现新窗口' }
          }
          return unknown
        } catch { return unknown }
      },
    })
  }
}
