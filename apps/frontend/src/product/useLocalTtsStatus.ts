import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { createProductApi } from './api'
import { devices } from './devices'
import { useApplicationHost } from './application-host'
import { applicationServiceScope } from './service-identity'
import type { ProductLocalTtsStatus } from './types'

/**
 * useLocalTtsStatus（读取本地 TTS 状态）：首次启动时服务接口可能先于模型完成，
 * 因此持续读取到模型就绪、加载失败或本轮启动结束。
 */
export function useLocalTtsStatus(localBackendEnabled: () => boolean) {
  const application = useApplicationHost()
  const status = ref<ProductLocalTtsStatus | null>(null)
  const loading = ref(false)
  const error = ref('')
  let request: Promise<void> | undefined
  let timer: number | undefined
  let disposed = false
  let mounted = false
  let generation = 0 // generation（状态读取代次），换端和重连废止旧结果。
  let pollCount = 0
  const scope = computed(() => {
    const service = applicationServiceScope(application.snapshot.value)
    if (application.recovery?.value?.suspended || application.businessReady.value === false) return `${service}:unavailable`
    try { return JSON.stringify(devices.bind()) }
    catch { return `${devices.ownerKey.value}:unavailable` }
  })

  function shouldPoll() {
    if (disposed || (!localBackendEnabled() && !status.value?.pending_selection) || (pollCount >= 120 && !status.value?.pending_selection)) return false
    if (status.value?.pending_selection) return true
    if (error.value || !status.value || status.value.load_state === 'loading') return true
    if (status.value.load_state === 'ready' && status.value.loaded_model !== status.value.local_model) return true
    return status.value.load_state === 'unloaded'
      && application.snapshot.value?.startup_complete !== true
  }

  function schedulePoll() {
    if (timer !== undefined || !shouldPoll()) return
    const current = generation
    const delay = error.value ? 2500 : status.value?.load_state === 'loading' ? 1000 : 2000
    timer = window.setTimeout(() => {
      timer = undefined
      if (current !== generation || disposed) return
      pollCount += 1
      void refresh()
    }, delay)
  }

  function refresh(afterPending = false): Promise<void> {
    const current = generation
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
    if (request) return afterPending ? request.then(() => current === generation && !disposed ? refresh() : undefined) : request
    if (disposed) return Promise.resolve()
    if (application.recovery?.value?.suspended || !application.businessReady.value) {
      error.value = ''
      if (!disposed) timer = window.setTimeout(() => { timer = undefined; void refresh() }, 1100)
      return Promise.resolve()
    }
    let port: ReturnType<typeof createProductApi>
    try { port = createProductApi(devices.bind()) }
    catch (failure) {
      status.value = null
      error.value = failure instanceof Error ? failure.message : '设备连接尚未就绪。'
      schedulePoll()
      return Promise.resolve()
    }
    loading.value = true
    const pending = port.ttsStatus().then(value => {
      if (disposed || current !== generation) return
      status.value = value
      error.value = ''
    }).catch(failure => {
      if (disposed || current !== generation) return
      error.value = failure instanceof Error ? failure.message : '无法读取本地 TTS（语音合成）状态。'
    }).finally(() => {
      if (disposed || current !== generation || request !== pending) return
      loading.value = false
      request = undefined
      schedulePoll()
    })
    request = pending
    return request
  }

  watch(scope, () => {
    generation++
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined; request = undefined
    status.value = null; error.value = ''; loading.value = false; pollCount = 0
    if (mounted && localBackendEnabled()) void refresh()
  }, { flush: 'sync' })
  onMounted(() => { mounted = true; if (localBackendEnabled()) void refresh() })
  watch(localBackendEnabled, enabled => { if (enabled && !disposed) { pollCount = 0; void refresh() } })
  onUnmounted(() => {
    disposed = true
    generation++
    if (timer !== undefined) window.clearTimeout(timer)
  })

  return { status, loading, error, refresh }
}
