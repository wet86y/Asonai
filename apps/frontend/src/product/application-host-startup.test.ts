// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { useApplicationHost, type ApplicationSnapshot } from './application-host'

vi.mock('./desktop-port', () => ({ desktopPort: () => ({ available: false }) }))
vi.mock('./remote-client-runtime', async () => {
  const { shallowRef } = await import('vue')
  return { remoteConnectionSnapshot: shallowRef(null), refreshRemoteConnection: vi.fn(),
    stopRemoteVoiceForwarder: vi.fn(async () => {}), remoteTaskReady: vi.fn(),
    RemoteConnectionCancelled: class extends Error {} }
})

const host = useApplicationHost()
afterEach(() => {
  host.stop()
  host.snapshot.value = null
  host.sessionInvalid.value = false
  delete window.__ASONAI_APPLICATION__
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('启动状态推送已连接但静默时，兜底读取真实就绪状态并在完成后停止额外轮询', async () => {
  vi.useFakeTimers()
  window.__ASONAI_APPLICATION__ = { managed: true, origin: 'http://127.0.0.1:10001',
    voice_api_url: '', voice_ws_url: '' }
  let stream!: { onopen: (() => void) | null }
  vi.stubGlobal('EventSource', class {
    onopen = null
    onmessage = null
    onerror = null
    close() {}
    constructor() { stream = this }
  })
  let value = { instance_id: 'startup-fixture', revision: 1, state: 'starting',
    startup_complete: false, core_available: false, stopping: false,
    voice_api_url: 'http://127.0.0.1:10002', voice_ws_url: 'ws://127.0.0.1:10002/ws',
    components: [{ id: 'voice', pid: 123, state: 'starting' }] } as ApplicationSnapshot
  const fetcher = vi.fn(async () => new Response(JSON.stringify(value), { status: 200 }))
  vi.stubGlobal('fetch', fetcher)
  await host.start()
  stream.onopen?.()
  expect(host.connected.value).toBe(true)
  value = { ...value, revision: 2, state: 'ready', startup_complete: true, core_available: true,
    components: [{ ...value.components[0], state: 'ready' }] }
  await vi.advanceTimersByTimeAsync(2000)
  expect(host.snapshot.value?.startup_complete).toBe(true)
  expect(host.businessReady.value).toBe(true)
  expect(fetcher).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(10000)
  expect(fetcher).toHaveBeenCalledTimes(2)
})
