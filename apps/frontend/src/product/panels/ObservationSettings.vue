<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { devices } from '../devices'
import { createProductApi } from '../api'
import { useProductContext } from '../product-context'
import type { ObservationPolicy, ObservationTask } from '../types'

const { settings } = useProductContext()
const target = computed(() => { try { return devices.bind() } catch { return undefined } })
const draft = ref<ObservationPolicy>({ max_targets: 4, model_strategy: 'inherit', model_candidates: [], reasoning_effort: 'auto' })
const tasks = ref<ObservationTask[]>([])
const notice = ref('')
const busy = ref(false)
const labels: Record<string, string> = { running: '采集中', paused: '已暂停', stopped: '已停止', starting: '启动中', blocked: '受阻', failed: '失败', error: '异常' }
function channels(task:ObservationTask) {
  const structure = task.structure?.subscribed ? task.structure.reliable ? '结构事件' : '结构订阅中' : '结构校准'
  return [task.capture_structure && structure, task.capture_images && '画面', task.capture_audio && '程序音'].filter(Boolean).join('、')
}
watch(target, () => { tasks.value = []; notice.value = '' })
watch(() => JSON.stringify(settings.screen_observation), () => {
  const saved = settings.screen_observation
  draft.value = { max_targets: saved?.max_targets ?? 4, model_strategy: saved?.model_strategy ?? 'inherit',
    model_candidates: [...(saved?.model_candidates ?? [])], reasoning_effort: saved?.reasoning_effort ?? 'auto' }
}, { immediate: true })
watch(() => draft.value.model_strategy, strategy => {
  if (strategy === 'inherit') draft.value.model_candidates = []
  if (strategy === 'dedicated') draft.value.model_candidates = draft.value.model_candidates.slice(0, 1)
})
async function run(operation: 'save' | 'status' | 'pause' | 'resume' | 'stop', id?: string) {
  const binding = target.value
  if (!binding || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const api = createProductApi(binding)
    if (operation === 'save') {
      const result = await api.saveObservationPolicy(draft.value)
      if (!devices.valid(binding)) return
      settings.screen_observation = result.settings.screen_observation
      notice.value = result.message
    } else {
      const result = await api.controlScreenObservation(operation, id)
      if (!devices.valid(binding)) return
      const state = result.screen_observation
      tasks.value = state ? [state, ...(state.tasks ?? [])].filter(task => task.task_id && task.requested) : []
      if (!tasks.value.length) notice.value = '当前没有观察任务'
    }
  } catch (error) {
    if (devices.valid(binding)) notice.value = error instanceof Error ? error.message : '操作未完成'
  } finally { busy.value = false }
}
</script>

<template>
  <section class="model-accordion-card wake-task-card observation-panel" aria-label="持续观察">
    <h3>持续观察</h3>
    <p class="instruction-hint">默认观察一个目标，根代理可按需增加。自动选择仅使用勾选的模型，按勾选顺序尝试。</p>
    <fieldset :disabled="busy || !target">
      <label class="form-field">并行目标上限<select v-model="draft.max_targets"><option v-for="n in 8" :key="n" :value="n">{{ n }}</option></select></label>
      <label class="form-field">观察模型<select v-model="draft.model_strategy"><option value="inherit">跟随根代理</option><option value="dedicated">独立指定</option><option value="auto">自动选择</option></select></label>
      <label class="form-field">推理强度<select v-model="draft.reasoning_effort"><option value="auto">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label>
      <template v-if="draft.model_strategy !== 'inherit'">
        <label v-for="item in (['minimax','deepseek'] as const)" :key="item">
          <input v-model="draft.model_candidates" type="checkbox" :value="item" :disabled="draft.model_strategy === 'dedicated' && draft.model_candidates.length === 1 && !draft.model_candidates.includes(item)" />
          {{ item === 'minimax' ? 'DeepSeek Flash（MiniMax 提供）' : 'DeepSeek Flash（官方）' }}
        </label>
      </template>
      <button class="outline-button" type="button" :disabled="draft.model_strategy !== 'inherit' && !draft.model_candidates.length" @click="run('save')">保存观察设置</button>
      <button class="outline-button" type="button" @click="run('status')">刷新观察任务</button>
    </fieldset>
    <div v-for="task in tasks" :key="task.task_id" class="wake-task-toolbar">
      <div class="observation-state">
        <span>目标 {{ task.task_id }} · {{ task.device_id || '等待设备' }} · {{ labels[task.state] || '等待更新' }}</span>
        <small v-if="channels(task)">{{ channels(task) }}</small>
        <small v-if="task.observer?.model_block">模型暂不可用，{{ task.observer.model_block }}</small>
        <small v-if="task.error || task.structure?.error || task.observer?.error">{{ task.error || task.structure?.error || task.observer?.error }}</small>
      </div>
      <button type="button" class="outline-button" :disabled="busy" @click="run(task.state === 'paused' ? 'resume' : 'pause', task.task_id)">{{ task.state === 'paused' ? '恢复' : '暂停' }}</button>
      <button type="button" class="outline-button" :disabled="busy" @click="run('stop', task.task_id)">停止</button>
    </div>
    <small role="status">{{ notice }}</small>
  </section>
</template>

<style scoped>
.observation-panel fieldset { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; border: 0; padding: 0; margin: 12px 0; min-width: 0; }
.observation-state { display: grid; gap: 4px; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.observation-panel select { min-width: 110px; }
</style>
