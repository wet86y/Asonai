// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, h, onMounted, reactive } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import TtsSettings from './panels/TtsSettings.vue'
import { useApplicationHost } from './application-host'
import { provideProductContext } from './product-context'
import { useLocalTtsStatus } from './useLocalTtsStatus'
import { projectDevices } from '../testing/device-fixtures'
import { deviceState } from './device-state'
import { invalidateRemoteConnection } from './remote-client-runtime'
import type { TtsVoicePort } from '../interface/tts-voice-types'

const model = 'tangyuge-v2pp-d78cf598'
const host = useApplicationHost()
let wrapper: VueWrapper | undefined
function publish(port: number) {
  const url = `http://127.0.0.1:${port}`
  Object.assign(window.__ASONAI_APPLICATION__!, { business_ready: true, voice_api_url: url,
    voice_ws_url: url.replace('http:', 'ws:') + '/ws', voice_endpoint_identity: `voice-${port}` })
  host.snapshot.value = { instance_id: 'tts-host', revision: port, startup_complete: true, stopping: false,
    voice_api_url: url, voice_ws_url: url.replace('http:', 'ws:') + '/ws',
    endpoints: { voice: { url, generation: `voice-${port}`, pid: port, created_at: port } },
    components: [{ id: 'voice', pid: port, state: 'ready' }] } as never
}
function response(name: string) {
  return new Response(JSON.stringify({ backend: 'aniflive', local_model: model, loaded_model: model, load_state: 'ready',
    models: [{ id: model, name, available: true, loaded: true, native_sample_rate: 48000 }], error: null }), { status: 200 })
}
beforeEach(() => {
  vi.useFakeTimers()
  host.stop(); host.snapshot.value = null; host.sessionInvalid.value = false
  projectDevices({ remote: false }); deviceState.value = null
  publish(43876)
})
afterEach(() => {
  wrapper?.unmount(); wrapper = undefined; host.stop(); invalidateRemoteConnection()
  delete window.__ASONAI_APPLICATION__; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})

it('设备投影不变时，宿主暂停与新端点仍会更新音色固定接口和模型状态', async () => {
  const ports: TtsVoicePort[] = []
  const library = defineComponent({ props: ['port'], setup(props) {
    onMounted(() => ports.push(props.port as TtsVoicePort))
    return () => h('div', { 'data-library': 'ready' })
  } })
  const fetcher = vi.fn(async (url: string) => url.endsWith('/api/v1/tts/status')
    ? response(url.includes('43876') ? '旧端模型' : '当前模型')
    : new Response('{"voices":[]}', { status: 200 }))
  vi.stubGlobal('fetch', fetcher)
  wrapper = mount(defineComponent({ setup() {
    provideProductContext({ settings: reactive({ tts: { backend: 'aniflive', local_model: model } }), setNotice: vi.fn() } as never)
    return () => h(TtsSettings)
  } }), { global: { stubs: { TtsVoiceLibrary: library } } })
  await flushPromises()
  expect(ports).toHaveLength(1)
  expect(wrapper.text()).toContain('旧端模型')
  const old = ports[0]!
  host.recovery.value = { revision: 1, suspended: true, operation: null }
  await flushPromises()
  expect(wrapper.find('[data-library]').exists()).toBe(false)
  publish(43877); host.recovery.value = null
  await flushPromises()
  expect(ports).toHaveLength(2)
  expect(ports[1]).not.toBe(old)
  expect(wrapper.text()).toContain('当前模型')
  expect(deviceState.value).toBeNull()
  await expect(old.ttsVoices(model)).rejects.toMatchObject({ code: 'STALE_SERVICE_TARGET' })
  await ports[1]!.ttsVoices(model)
  expect(fetcher.mock.calls.at(-1)?.[0]).toContain('43877/api/v1/tts/voices/')
})

it('旧端点的模型状态迟到时不覆盖新端点状态', async () => {
  let release!: (value: Response) => void
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('43876')
    ? new Promise<Response>(resolve => { release = resolve }) : response('当前模型')))
  wrapper = mount(defineComponent({ setup() {
    const value = useLocalTtsStatus(() => true)
    return () => h('div', value.status.value?.models[0]?.name ?? '')
  } }))
  await flushPromises()
  publish(43877); await flushPromises()
  expect(wrapper.text()).toBe('当前模型')
  release(response('旧端模型')); await flushPromises()
  expect(wrapper.text()).toBe('当前模型')
})
