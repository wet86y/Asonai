// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { type ShallowRef } from 'vue'
import { devices } from './devices'
import { createProductApi } from './api'
import { nativeDeviceApi } from './native-device-api'
import { deviceState } from './device-state'
import { remoteConnectionSnapshot, type RemoteConnectionSnapshot } from './remote-client-runtime'

vi.mock('./remote-client-runtime', async () => {
  const { shallowRef } = await import('vue')
  return { remoteConnectionSnapshot:shallowRef(null), invalidateRemoteConnection:vi.fn(),
    refreshRemoteConnection:vi.fn(), ensureRemoteClientRuntime:vi.fn() }
})
const connection = remoteConnectionSnapshot as ShallowRef<RemoteConnectionSnapshot | null>
function host(id = 'host-a', core = 'core-a', generation = 3) {
  connection.value = { local:{runtime:{mode:'remote',device_id:'client-a'},device_config:{device_id:'client-a',mode:'remote',
    paired_host:{host_id:id,display_name:'书房'}}},sshConnected:true,
    management:{session_generation:5,body:{native_instance_id:'native-a'}},
    task:{state:'running',device_id:'client-a',core_session_id:core,connection_generation:generation,executor_generation:generation},
  } as unknown as RemoteConnectionSnapshot
  window.__ASONAI_APPLICATION__ = {managed:true,origin:'http://127.0.0.1:42123',remote_mode:true,business_ready:true,host_id:id,
    voice_api_url:'http://127.0.0.1:42123',voice_ws_url:'ws://127.0.0.1:42123/ws'}
}
beforeEach(() => { connection.value=null; deviceState.value=null; vi.restoreAllMocks() })
afterEach(() => { vi.unstubAllGlobals(); delete window.__ASONAI_APPLICATION__ })

it('真实编号解析服务端和实际监听引用，待用设备不会成为默认', () => {
  deviceState.value = {server_device_id:'program-host',interaction_device_id:null,voice_device_id:'client-a',devices:[
    {device_id:'program-host',name:'书房',connected:true},{device_id:'client-a',name:'客厅',connected:true},
  ]} as unknown as import('./device-state').DeviceState
  expect(devices.resolve().device_id).toBe('program-host')
  expect(devices.resolve('server')).toBe(devices.list()[0])
  deviceState.value = {...deviceState.value!,interaction_device_id:'client-a'}
  expect(devices.resolve().name).toBe('客厅')
  expect(() => devices.resolve('local')).toThrow('未连接')
})

it('更名保留绑定，同数字代次的另一核心使绑定失效', () => {
  host(); const target=devices.bind()
  connection.value={...connection.value!,local:{...connection.value!.local,device_config:{...connection.value!.local.device_config!,server_name:'新名称'}}}
  expect(() => devices.check(target)).not.toThrow()
  host('host-a','core-b')
  expect(() => devices.check(target)).toThrow('代次')
})

it('冻结的业务工厂在换主机后拒绝发送，参数不会进入新主机', async () => {
  host(); const api=createProductApi(devices.bind())
  const call=vi.spyOn(nativeDeviceApi,'remoteManagementRequest')
  host('host-b','core-b')
  await expect(api.savePersona({user:'甲主机草稿'})).rejects.toMatchObject({code:'STALE_SERVICE_TARGET'})
  expect(call).not.toHaveBeenCalled()
})

it('独立管理不依赖语音核心，原生程序重启后旧管理绑定失效', () => {
  host(); connection.value={...connection.value!,task:null}
  window.__ASONAI_APPLICATION__!.business_ready=false
  const target=devices.bind('management')
  expect(target.core_session_id).toBeNull()
  expect(() => devices.bind()).toThrow('未就绪')
  connection.value={...connection.value!,management:{...connection.value!.management!,body:{native_instance_id:'native-b'}}}
  expect(() => devices.check(target)).toThrow('代次')
})

it('未配对投影不能借旧窗口主机和实时核心继续写入', () => {
  host(); connection.value={...connection.value!,local:{...connection.value!.local,
    device_config:{...connection.value!.local.device_config!,paired_host:null}},task:null}
  deviceState.value={core_session_id:'old-core'} as never
  expect(() => devices.bind()).toThrow('尚未就绪')
})

it('本机宿主动作与普通业务固定各自入口', async () => {
  window.__ASONAI_APPLICATION__={managed:true,origin:'http://127.0.0.1:42123',voice_api_url:'http://127.0.0.1:43876',
    voice_ws_url:'ws://127.0.0.1:43876/ws',business_ready:true}
  const fetcher=vi.fn().mockImplementation(async () => new Response('{}',{status:200}))
  vi.stubGlobal('fetch',fetcher)
  const api=createProductApi(devices.bind())
  await api.createWakeTask({text:'提醒',every_seconds:60})
  await api.decideDshApproval({approval_id:'request',decision:'rejected',run_seq:1})
  await api.snapshot()
  expect(fetcher.mock.calls.map(call=>call[0])).toEqual([
    'http://127.0.0.1:42123/api/v1/application/wake-tasks',
    'http://127.0.0.1:42123/api/v1/application/approval',
    'http://127.0.0.1:43876/api/v1/product/snapshot',
  ])
})
