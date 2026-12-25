// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { useApplicationHost, type ApplicationSnapshot } from './application-host'
import * as desktop from './desktop-port'
import { productApi } from './api'
import { DEFAULT_REGISTRY, DEFAULT_SETTINGS } from './normalization'
import { useProductAdapter } from './useProductAdapter'
import { refreshRemoteConnection } from './remote-client-runtime'

const actualComputeStatus = productApi.computeStatus; // actualComputeStatus（真实计算状态接口）。
const actualProductSnapshot = productApi.snapshot; // actualProductSnapshot（真实业务快照接口）。
class FakeEventSource {
  /** instances（事件流实例列表）：用于断言不会重复建立状态连接。 */
  static instances: FakeEventSource[] = []
  /** onopen（事件流已连接回调）。 */
  onopen: ((event: Event) => void) | null = null
  /** onmessage（事件流消息回调）。 */
  onmessage: ((event: MessageEvent) => void) | null = null
  /** onerror（事件流错误回调）。 */
  onerror: ((event: Event) => void) | null = null
  /** close（关闭事件流）：Vitest（前端测试框架）监视器。 */
  close = vi.fn()
  /** url（事件流地址）。 */
  readonly url: string

  constructor(url: string) { this.url = url; FakeEventSource.instances.push(this) }
  open() { this.onopen?.(new Event('open')) }
}

class FakeWebSocket {
  /** instances（套接字实例列表）：用于断言不会继续建立业务连接。 */
  static instances: FakeWebSocket[] = []
  /** readyState（套接字状态）。 */
  readyState = 0
  /** onopen（套接字连接成功回调）。 */
  onopen: ((event: Event) => void) | null = null
  /** onmessage（套接字消息回调）。 */
  onmessage: ((event: MessageEvent) => void) | null = null
  /** onerror（套接字错误回调）。 */
  onerror: ((event: Event) => void) | null = null
  /** onclose（套接字关闭回调）。 */
  onclose: ((event: CloseEvent) => void) | null = null
  /** send（发送消息）：Vitest（前端测试框架）监视器。 */
  sent: string[] = []
  send = vi.fn((data: string) => { this.sent.push(data) })
  /** close（关闭套接字）：Vitest（前端测试框架）监视器。 */
  close = vi.fn(() => { this.readyState = 3; this.onclose?.(new CloseEvent('close')) })
  /** url（业务 WebSocket（网页套接字）地址）。 */
  readonly url: string

  constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this) }
  open() { this.readyState = 1; this.onopen?.(new Event('open')) }
  push(type: string, seq: number, payload: Record<string, unknown> = {}, ids: Record<string, string> = {}) {
    this.onmessage?.({ data: JSON.stringify({ type, seq, timestamp: '2026-11-17T00:00:00.000Z', conversation_id: 'conversation_a', ...ids, payload }) } as MessageEvent)
  }
}

const readySnapshot: ApplicationSnapshot = {
  instance_id: 'session-test', revision: 1, state: 'ready', phase: '运行正常',
  started_at: 1, startup_complete: true, core_available: true, stopping: false,
  voice_api_url: 'http://127.0.0.1:43876', voice_ws_url: 'ws://127.0.0.1:43876/ws',
  capabilities: {}, sampled_at: 1, total_memory_rss_bytes: 1, completed_components: 1, total_components: 1,
  components: [{ id: 'voice', name: '语音服务', state: 'ready', phase: '运行正常', error: '', pid: 123,
    created_at: 1, uptime_seconds: 1, memory_rss_bytes: 1, memory_private_commit_bytes: 1,
    thread_count: 1, cpu_percent: 0, sampled_at: 1, shared_with: null,
    retry_allowed: false, retrying: false, external: false }],
}

const productSnapshot = {
  settings: structuredClone(DEFAULT_SETTINGS), models: structuredClone(DEFAULT_REGISTRY),
} as never

let app: ReturnType<typeof createApp> | undefined
let host: ReturnType<typeof useApplicationHost>
let adapter: ReturnType<typeof useProductAdapter>

beforeEach(() => {
  vi.useFakeTimers()
  host = useApplicationHost()
  host.stop()
  host.snapshot.value = null
  host.error.value = ''
  host.sessionInvalid.value = false
  FakeEventSource.instances = []
  FakeWebSocket.instances = []
  window.__ASONAI_APPLICATION__ = {
    managed: true, origin: 'http://127.0.0.1:42123',
    voice_api_url: '', voice_ws_url: '', business_ready: false,
  }
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.spyOn(productApi, 'snapshot').mockResolvedValue(productSnapshot)
  vi.spyOn(productApi, 'speakerStatus').mockResolvedValue({})
  vi.spyOn(productApi, 'speakerProfile').mockResolvedValue({})
  vi.spyOn(productApi, 'computeStatus').mockResolvedValue({} as never)
  vi.spyOn(productApi, 'wakeTasks').mockResolvedValue({ tasks: [] } as never)

  app = createApp({
    setup() {
      host = useApplicationHost()
      adapter = useProductAdapter()
      return () => h('div')
    },
  })
  app.mount(document.createElement('div'))
})

afterEach(() => {
  host.stop()
  app?.unmount()
  app = undefined
  Reflect.deleteProperty(window, '__ASONAI_APPLICATION__')
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})


import { devices } from './devices';
import { deviceState } from './device-state';

// localDeviceState（独立本机设备夹具）：core_session_id（核心编号）、self_device_id（认证设备编号）、revision（快照版本）、
// server_device_id（服务端编号）、interaction_device_id（交互设备编号）、voice_device_id（媒体许可设备编号）、
// interaction_generation（交互租约代次）、pending_device_id（待选设备编号）、can_start（允许录制）、listening_requested（监听意图）、devices（设备列表）。
// 列表字段：device_id（设备编号）、connected（连接状态）、media_ready（媒体就绪）、recording_phase（录制阶段）。
const localDeviceState = {
  core_session_id:'core-a',self_device_id:'server-a',revision:1,server_device_id:'server-a',
  interaction_device_id:null,voice_device_id:'server-a',interaction_generation:1,
  pending_device_id:null,can_start:true,listening_requested:false,
  devices:[{device_id:'server-a',connected:true,media_ready:true,recording_phase:'idle'}],
};
const staleMessage = '服务端或连接代次已变化，原操作已取消；请在当前设备重新提交。';
const response = (value:unknown) => new Response(JSON.stringify(value),{status:200});
beforeEach(() => { deviceState.value = null; });

async function readyLocal(extra:Record<string,unknown> = {}) {
  const application = {...readySnapshot,host_id:'server-a',endpoint_revision:1,...extra};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(response(application)));
  await host.start(); await flushPromises();
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.open(); socket.push('devices.snapshot',1,localDeviceState);
  await flushPromises();
  expect(deviceState.value?.core_session_id).toBe('core-a');
  return {application,socket};
}

it.each([false,true])('会话轮次清理明确清空当前轮次=%s，检查是否误清设备身份及拒绝正常回执', async clearTurn => {
  const {socket} = await readyLocal();
  socket.push('runtime.snapshot',2,{state:'LISTENING',listening:true,current:{turn_id:'turn-a'}});
  expect(adapter.voice.currentTurnId.value).toBe('turn-a');
  const target = devices.bind();
  let complete!: (value:Response) => void;
  vi.mocked(productApi.computeStatus).mockImplementation(actualComputeStatus);
  vi.stubGlobal('fetch',vi.fn(() => new Promise<Response>(resolve => {complete=resolve;})));
  const pending = adapter.refreshComputeStatus(); await flushPromises();
  socket.push('runtime.snapshot',3,{state:'IDLE',listening:false,current:clearTurn?{turn_id:null}:{}});
  expect(adapter.voice.connection.value).toBe('connected');
  expect(host.businessReady.value).toBe(true);
  expect(deviceState.value?.core_session_id).toBe('core-a');
  expect(devices.valid(target)).toBe(true);
  complete(response({models:{}})); await pending; await flushPromises();
  expect(adapter.lastError.value).toBe('');
});

it.each(['analysis','asr','speaker','dsh'])('只修改 %s（非语音主接口）端点保留健康实时连接和业务绑定', async component => {
  // endpoints（端点表）；url（地址）、generation（组件启动代次）、pid（进程编号）、created_at（启动时间）。
  const voiceEndpoint = {url:'http://127.0.0.1:43876',generation:'voice-a',pid:123,created_at:1};
  const {application,socket} = await readyLocal({endpoints:{voice:voiceEndpoint}});
  const target = devices.bind();
  const previousCount = FakeWebSocket.instances.length;
  FakeEventSource.instances.at(-1)!.onmessage?.({data:JSON.stringify({...application,
    revision:2,endpoint_revision:2,endpoints:{voice:voiceEndpoint,[component]:{url:component==='dsh'?'http://127.0.0.1:45001':'ws://127.0.0.1:45001/'+component,generation:'component-b',pid:456,created_at:2}},
  })} as MessageEvent);
  await flushPromises();
  expect(host.snapshot.value?.voice_api_url).toBe(application.voice_api_url);
  expect(host.snapshot.value?.voice_ws_url).toBe(application.voice_ws_url);
  expect(host.snapshot.value?.endpoints?.voice).toEqual(voiceEndpoint);
  expect(host.businessReady.value).toBe(true);
  expect(socket.close).not.toHaveBeenCalled();
  expect(FakeWebSocket.instances.length).toBe(previousCount);
  expect(devices.valid(target)).toBe(true);
});

it('请求发出前的异步边界发生目标变化时，保留取消错误分类', async () => {
  await readyLocal();
  vi.mocked(productApi.snapshot).mockImplementation(actualProductSnapshot);
  const fetcher = vi.fn(); vi.stubGlobal('fetch',fetcher);
  const pending = productApi.snapshot().catch(error=>error);
  window.__ASONAI_APPLICATION__!.voice_endpoint_identity = 'replacement';
  const error = await pending;
  expect(error.message).toBe(staleMessage);
  expect(error.code).toBe('STALE_SERVICE_TARGET');
  expect(error.status).toBe(409);
  expect(fetcher).not.toHaveBeenCalled();
});


it.each([false,true])('保存期间同一服务端发生连接交接=%s，核对忙状态是否被遗留', async reconnect => {
  const {application} = await readyLocal();
  adapter.wakeForm.keywords = ['夹具唤醒词'];
  let complete!: (value:Response) => void;
  const fetcher = vi.fn(() => new Promise<Response>(resolve => {complete=resolve;}));
  vi.stubGlobal('fetch',fetcher);
  const pending = adapter.saveWake(); await flushPromises();
  expect(adapter.saving.value).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
  if (reconnect) {
    FakeEventSource.instances.at(-1)!.onmessage?.({data:JSON.stringify({...application,revision:2,endpoint_revision:2})} as MessageEvent);
    await flushPromises();
    expect(host.snapshot.value?.host_id).toBe(application.host_id);
  }
  complete(response({message:'夹具保存成功'})); await pending; await flushPromises();
  expect(adapter.saving.value).toBe(false);
  expect(adapter.lastError.value).toBe('');
});


it.each([false,true])('首次设备身份先于成功业务回执=%s，不把身份补全当成服务切换', async packetFirst => {
  let complete!: (value:Response) => void;
  vi.mocked(productApi.computeStatus).mockImplementation(actualComputeStatus);
  const application={...readySnapshot,host_id:'server-a',endpoint_revision:1};
  vi.stubGlobal('fetch',vi.fn(async (url:string)=>url==='/api/v1/application/snapshot'?response(application):new Promise<Response>(resolve=>{complete=resolve;})));
  await host.start(); await flushPromises();
  const socket=FakeWebSocket.instances.at(-1)!;
  const pending=adapter.refreshComputeStatus(); await flushPromises();
  if(packetFirst) socket.push('devices.snapshot',1,localDeviceState);
  complete(response({models:{}})); await pending; await flushPromises();
  expect(adapter.lastError.value).toBe('');
  expect(adapter.computeStatus.value).toEqual({models:{}});
});


it('短暂实时投影清空保留已确认的本机身份，真正新核心仍撤销旧绑定', async () => {
  await readyLocal();
  const target=devices.bind();
  deviceState.value=null;
  expect(devices.valid(target)).toBe(true);
  deviceState.value={...localDeviceState,core_session_id:'replacement-core'} as never;
  expect(devices.valid(target)).toBe(false);
});

it('后台状态恢复只清除自身错误，不覆盖用户保存错误', async () => {
  await readyLocal();
  vi.mocked(productApi.computeStatus).mockRejectedValueOnce(new Error('后台状态暂不可用'));
  await adapter.refreshComputeStatus();
  expect(adapter.lastError.value).toBe('后台状态暂不可用');
  await adapter.refreshComputeStatus();
  expect(adapter.lastError.value).toBe('');
  vi.mocked(productApi.computeStatus).mockRejectedValueOnce(new Error('后台状态暂不可用'));
  await adapter.refreshComputeStatus();
  adapter.setError(new Error('用户保存失败'));
  await adapter.refreshComputeStatus();
  expect(adapter.lastError.value).toBe('用户保存失败');
});

it('同端重连的新保存不等待旧请求，旧队列与旧收尾不能影响新操作', async () => {
  const {application}=await readyLocal();
  adapter.wakeForm.keywords=['原范围唤醒词'];
  const complete:Array<(value:Response)=>void>=[];
  const fetcher=vi.fn(()=>new Promise<Response>(resolve=>complete.push(resolve)));
  vi.stubGlobal('fetch',fetcher);
  const first=adapter.saveWake(); await flushPromises();
  const queued=adapter.saveWake();
  FakeEventSource.instances.at(-1)!.onmessage?.({data:JSON.stringify({...application,revision:2,endpoint_revision:2})} as MessageEvent);
  await flushPromises();
  adapter.wakeForm.keywords=['新范围唤醒词'];
  const current=adapter.saveWake(); await flushPromises();
  expect(fetcher).toHaveBeenCalledTimes(2);
  complete[0]!(response({message:'旧保存'})); await first; await queued; await flushPromises();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(adapter.saving.value).toBe(true);
  expect(adapter.notice.value).not.toBe('旧保存');
  complete[1]!(response({message:'新保存'})); await current; await flushPromises();
  expect(adapter.saving.value).toBe(false);
  expect(adapter.notice.value).toBe('新保存');
});

it('声纹保存后的旧状态刷新不能清除当前范围错误', async () => {
  const {application}=await readyLocal();
  let complete!:(value:Record<string,unknown>)=>void;
  vi.stubGlobal('fetch',vi.fn(async (url:string)=>url.endsWith('/api/v1/speaker/status')
    ? new Promise<Response>(resolve=>{complete=value=>resolve(response(value));})
    : response(url.endsWith('/api/v1/speaker/profile')?{}:{message:'旧声纹保存成功'})));
  const pending=adapter.saveSpeakerControls(); await flushPromises();
  FakeEventSource.instances.at(-1)!.onmessage?.({data:JSON.stringify({...application,revision:2,endpoint_revision:2})} as MessageEvent);
  await flushPromises();
  adapter.setError(new Error('当前范围真实错误'));
  complete({registered:true}); await pending; await flushPromises();
  expect(adapter.lastError.value).toBe('当前范围真实错误');
  expect(adapter.notice.value).not.toBe('旧声纹保存成功');
});
