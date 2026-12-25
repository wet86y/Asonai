/** 设备合同测试投影：只操作内存响应引用，不读取真实配置或建立连接。 */
import { remoteConnectionSnapshot, type RemoteConnectionSnapshot } from '../product/remote-client-runtime'
import { deviceState, type DeviceState } from '../product/device-state'
import { toRaw, type ShallowRef } from 'vue'

export function projectDevices({ hostId = 'program-host', remote = false, ready = true,
  coreSessionId = 'core-fixture', connectionGeneration = 7, executorGeneration = 8,
  managementGeneration = 5, nativeInstanceId = 'native-fixture' } = {}) {
  const deviceId = remote ? 'program-client' : hostId
  ;(toRaw(remoteConnectionSnapshot) as ShallowRef<RemoteConnectionSnapshot | null>).value = {
    local: { runtime: { mode: remote ? 'remote' : 'local', device_id: deviceId },
      device_config: { mode: remote ? 'remote' : 'local', device_id: deviceId, server_name: '书房',
        paired_host: remote && hostId ? { host_id: hostId, display_name: '书房' } : null } },
    sshConnected: ready,
    management: ready ? { session_generation: managementGeneration, body: { native_instance_id: nativeInstanceId } } : null,
    task: ready ? { state: 'running', device_id: deviceId, core_session_id: coreSessionId,
      connection_generation: connectionGeneration, executor_generation: executorGeneration } : null,
  } as unknown as RemoteConnectionSnapshot
  deviceState.value = { core_session_id: coreSessionId, server_device_id: hostId,
    self_device_id: deviceId, interaction_device_id: null, voice_device_id: hostId, interaction_generation: 1,
    devices: [{ device_id: hostId, name: '书房', connected: true, connection_generation: 1, executor_generation: 1,
      capabilities: [], workspaces: [] }] } as unknown as DeviceState
  window.__ASONAI_APPLICATION__ = { managed: true, origin: 'http://127.0.0.1:42123',
    voice_api_url: 'http://127.0.0.1:43876', voice_ws_url: 'ws://127.0.0.1:43876/ws',
    ...window.__ASONAI_APPLICATION__, remote_mode: remote, host_id: hostId, business_ready: ready }
}
