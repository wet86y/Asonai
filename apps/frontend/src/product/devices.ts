import { computed } from 'vue'
import { nativeDeviceApi } from './native-device-api'
import { deviceState } from './device-state'
import { remoteConnectionSnapshot, invalidateRemoteConnection, refreshRemoteConnection, ensureRemoteClientRuntime } from './remote-client-runtime'

/** ServiceTarget（固定服务目标）：不含设备名称、发现地址或语音交互代次。 */
export interface ServiceTarget {
  purpose: 'business' | 'management' // purpose（核心业务或独立管理）。
  remote: boolean // remote（是否使用已认证远程连接）。
  host_id: string // host_id（服务程序稳定编号）。
  core_session_id: string | null // core_session_id（业务核心运行编号）。
  connection_generation: number | null // connection_generation（任务连接代次）。
  executor_generation: number | null // executor_generation（任务执行器代次）。
  native_instance_id: string | null // native_instance_id（独立原生管理程序启动身份）。
  management_generation: number | null // management_generation（独立管理会话代次）。
  endpoint_revision: number | null // endpoint_revision（原生宿主地址代次）。
  endpoint_identity: string | null // endpoint_identity（业务端点完整启动身份）。
  origin: string // origin（提交时固定的本机应用宿主来源）。
  url: string // url（提交时固定的业务入口）。
}

export class DeviceTargetError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message) }
}
const localIdentities = new WeakMap<object, { endpoint: string; core: string | null; host: string }>() // localIdentities（固定宿主进程内已确认的本机身份）。

export function bindTtsAssetImport(target = bind()): import('../interface/tts-voice-types').RemoteTtsAssetImportPort {
  return (async (model, purpose) => {
    check(target)
    const result = purpose === 'source_and_asset' ? await nativeDeviceApi.remoteTtsAssetImport(model,purpose,target) : await nativeDeviceApi.remoteTtsAssetImport(model,purpose,target)
    check(target)
    return result
  }) as import('../interface/tts-voice-types').RemoteTtsAssetImportPort
}

function current(purpose: ServiceTarget['purpose'] = 'business'): ServiceTarget {
  const connection = remoteConnectionSnapshot.value
  const application = typeof window === 'undefined' ? undefined : window.__ASONAI_APPLICATION__
  const remote = connection ? connection.local.runtime.mode === 'remote' : application?.remote_mode === true
  const core = deviceState.value
  let host = connection ? remote ? connection.local.device_config?.paired_host?.host_id : connection.local.device_config?.device_id
    : application?.host_id ?? (!remote ? core?.server_device_id : undefined)
  let localCore = core?.core_session_id ?? null
  if (!remote && application?.voice_endpoint_identity) {
    const previous = localIdentities.get(application)
    const identity = previous?.endpoint === application.voice_endpoint_identity ? previous
      : { endpoint: application.voice_endpoint_identity, core: null, host: '' }
    if (localCore) identity.core = localCore
    if (host) identity.host = host
    localIdentities.set(application, identity)
    localCore = identity.core
    host ||= identity.host
  }
  return {
    purpose, remote, host_id: host ?? '',
    core_session_id: purpose === 'management' ? null : remote ? connection?.task?.core_session_id ?? null : localCore,
    connection_generation: purpose === 'management' ? null : remote ? connection?.task?.connection_generation ?? null : null,
    executor_generation: purpose === 'management' ? null : remote ? connection?.task?.executor_generation ?? null : null,
    native_instance_id: remote && purpose === 'management' && typeof connection?.management?.body.native_instance_id === 'string' ? connection.management.body.native_instance_id : null,
    management_generation: purpose === 'management' && remote ? connection?.management?.session_generation ?? null : null,
    endpoint_revision: purpose === 'management' || application?.voice_endpoint_identity ? null : application?.endpoint_revision ?? null,
    endpoint_identity: purpose === 'management' ? null : application?.voice_endpoint_identity ?? null,
    origin: purpose === 'management' ? '' : application?.origin ?? '',
    url: purpose === 'management' ? '' : application?.voice_api_url ?? '',
  }
}

function bind(purpose: ServiceTarget['purpose'] = 'business'): Readonly<ServiceTarget> {
  const target = current(purpose)
  const application = typeof window === 'undefined' ? undefined : window.__ASONAI_APPLICATION__
  if (purpose === 'business' && application?.business_ready === false) throw new DeviceTargetError('当前服务端业务尚未就绪，请稍后重试。', 'REMOTE_BUSINESS_NOT_READY', 503)
  if (purpose === 'business' && target.remote && (!target.host_id || !target.core_session_id || !target.connection_generation || !target.executor_generation)) {
    throw new DeviceTargetError('当前服务端认证任务通道尚未就绪，无法提交业务请求。', 'REMOTE_TARGET_UNAVAILABLE', 503)
  }
  if (purpose === 'management' && target.remote && (!target.host_id || !target.management_generation || !target.native_instance_id)) throw new Error('服务端管理连接尚未就绪。')
  return Object.freeze(target)
}

const completedTargets = new WeakMap<Readonly<ServiceTarget>, Readonly<ServiceTarget>>() // completedTargets（原绑定首次补全的本机身份）。
function check(target: Readonly<ServiceTarget>): void {
  const latest = bind(target.purpose)
  const original = completedTargets.get(target) ?? target
  // 本机宿主已固定进程身份时，首个实时快照只补全未知身份；后续真实换核心仍会失效。
  const completed = !original.remote && original.endpoint_identity ? {
    ...original, host_id: original.host_id || latest.host_id,
    core_session_id: original.core_session_id ?? latest.core_session_id,
  } : original
  if (JSON.stringify(completed) !== JSON.stringify(latest)) {
    throw new DeviceTargetError('服务端或连接代次已变化，原操作已取消；请在当前设备重新提交。', 'STALE_SERVICE_TARGET', 409)
  }
  if (completed !== original) completedTargets.set(target, completed)
}

/** Devices（设备层）：唯一连接投影和设备操作入口；原生仍持有身份与真实连接。 */
const deviceLayer = {
  remote: computed(() => current().remote),
  managementReady: computed(() => { try { bind('management'); return true } catch { return false } }),
  ownerKey: computed(() => {
    const connection = remoteConnectionSnapshot.value
    return connection ? (connection.local.runtime.mode === 'remote' ? connection.local.device_config?.paired_host?.host_id
      : connection.local.device_config?.device_id) ?? '' : typeof window === 'undefined' ? '' : window.__ASONAI_APPLICATION__?.host_id ?? ''
  }),
  projection: computed(() => ({ connection: remoteConnectionSnapshot.value, core: deviceState.value })),
  bind, check,
  valid: (target: Readonly<ServiceTarget>) => { try { check(target); return true } catch { return false } },
  name: (id: string) => {
    const core = deviceState.value
    const identity = id === 'server' ? core?.server_device_id : id
    const row = core?.devices.find(device => device.device_id === identity)
    const config = remoteConnectionSnapshot.value?.local.device_config
    return row?.name || (identity && config?.device_id === identity ? config?.server_name : identity && config?.paired_host?.host_id === identity ? config?.paired_host?.display_name : '') || (id === 'server' ? '服务端' : id)
  },
  list: () => deviceState.value?.devices ?? [],
  refresh: refreshRemoteConnection,
  connect: ensureRemoteClientRuntime,
  invalidate: invalidateRemoteConnection,
  select: (deviceId: string) => {
    const state = deviceState.value
    if (!state) return Promise.reject(new Error('设备状态尚未就绪。'))
    const target = bind()
    if (state.core_session_id !== target.core_session_id) return Promise.reject(new Error('设备快照不属于当前核心。'))
    // 业务 API 动态导入，设备层不持有第二份核心连接状态。
    return import('./api').then(({ createProductApi }) => createProductApi(target).selectInteractionDevice(deviceId, state.interaction_generation))
  },
  resolve: (deviceId?: string) => {
    const state = deviceState.value
    const identity = deviceId === 'server' ? state?.server_device_id
      : deviceId ?? state?.interaction_device_id ?? state?.server_device_id
    const row = state?.devices.find(device => device.device_id === identity)
    if (!row?.connected) throw new Error('目标设备未连接；不能改投其他设备。')
    return row
  },
}

// 原生适配器只在这里解包；上层统一经过设备层，内部监督器继续持有真实原生连接。
export const devices = new Proxy(deviceLayer, {
  get(target, key, receiver) {
    return Reflect.has(target, key) ? Reflect.get(target, key, receiver) : Reflect.get(nativeDeviceApi, key)
  },
}) as typeof deviceLayer & typeof nativeDeviceApi
