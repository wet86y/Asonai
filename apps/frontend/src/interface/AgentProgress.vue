<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { WorkbenchModel } from './workbench'
import type { AgentChecklist } from '../types'

const props = defineProps<{ shadow: WorkbenchModel['shadow'] }>()
const panel = ref<HTMLElement>()
const root = computed(() => props.shadow.tasks?.find(task => task.role === 'root'))
const children = computed(() => props.shadow.tasks?.filter(task => task.role !== 'root') ?? [])
const groups = computed(() => [root.value, ...children.value])
const labels: Record<string, string> = {
  items_done: '分项已完成',
  completed: '已完成', paused: '已暂停', partial: '部分完成', blocked: '受阻', waiting: '等待',
  interrupted: '已中断', cancelled: '已取消', stopped: '已停止', failed: '失败',
  input_required: '等你答复', result: '已答复', information: '已提醒', pending: '待办', in_progress: '进行中',
}
const icons = { pending: '○', completed: '✓', in_progress: '●', waiting: 'Ⅱ', blocked: '!' }
function state(task?: AgentChecklist) {
  if ((!task || task.role === 'root') && props.shadow.reply) return props.shadow.reply.event_kind
  if (task && Object.hasOwn(labels, task.state)) return task.state
  if (task?.todos.length && task.todos.every(item => item.status === 'completed')) return 'items_done'
  if (task?.role === 'root' && props.shadow.running === false) return 'stopped'
  if (task?.todos.some(item => item.status === 'in_progress')) return 'in_progress'
  return task?.todos.find(item => ['blocked', 'waiting'].includes(item.status))?.status ?? 'in_progress'
}
function heading(task?: AgentChecklist) {
  if (!task || task.role === 'root') return '根代理'
  const role = task.role === 'screen' ? '观察' : '详细调研'
  return task.title.startsWith(role) ? task.title : role + ' · ' + task.title
}
watch(() => props.shadow.reply, (next, previous) => {
  if (next?.text !== previous?.text && panel.value) panel.value.scrollTop = 0
}, { flush: 'post' })
</script>

<template>
  <div ref="panel" class="shadow-event-content" tabindex="0" aria-label="最新进展正文">
    <template v-for="(task, index) in groups" :key="task ? JSON.stringify([task.id, task.run]) : 'root'">
      <article v-if="task || (!index && (shadow.reply || shadow.running))" class="agent">
        <header>
          <strong>{{ heading(task) }}</strong>
          <span v-if="task?.todos.length && (index || !shadow.reply)" aria-label="已完成分项">
            {{ task.todos.filter(item => item.status === 'completed').length }}/{{ task.todos.length }}
          </span>
          <span :data-state="state(task)">{{ labels[state(task)] }}</span>
        </header>
        <template v-if="!index && shadow.reply">
          <p>{{ shadow.reply.text }}</p>
          <p v-if="task?.state === 'partial' && task.summary && task.summary !== shadow.reply.text" class="summary">剩余工作 · {{ task.summary }}</p>
        </template>
        <template v-else-if="task">
          <p v-if="task.summary" class="summary">{{ task.summary }}</p>
          <ul v-if="task.todos.length">
            <li v-for="(item, i) in task.todos" :key="i" :data-state="item.status">
              <span :aria-label="labels[item.status]" :title="labels[item.status]" role="img">{{ icons[item.status] }}</span>
              <p>{{ item.content }}</p>
            </li>
          </ul>
        </template>
        <p v-else class="shadow-region-placeholder">等待本轮进展</p>
      </article>
    </template>
    <p v-if="!shadow.tasks?.length && !shadow.reply && !shadow.running">{{ shadow.event || '等待新的进展' }}</p>
  </div>
</template>

<style scoped>
.agent { font-size: var(--font-caption); padding-right: 4px; }
.agent + .agent { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 10px; }
header { display: flex; align-items: baseline; gap: 8px; margin-bottom: 6px; color: var(--subtle); }
strong { flex: 1; overflow-wrap: anywhere; color: var(--text, inherit); }
.summary { color: var(--muted); margin-bottom: 6px; }
ul { margin: 0; padding: 0; }
li { display: grid; grid-template-columns: 16px 1fr; gap: 6px; align-items: baseline; padding: 2px 0; }
li span { text-align: center; font-weight: 600; }
[data-state="completed"], [data-state="result"] { color: var(--mint); }
[data-state="completed"] p, [data-state="pending"] { color: var(--subtle); }
[data-state="in_progress"] > span, header [data-state="in_progress"] { color: #87baff; }
[data-state="waiting"], [data-state="partial"], [data-state="input_required"] { color: #eeb969; }
[data-state="blocked"], [data-state="failed"] { color: #ff9797; }
@media (prefers-reduced-motion: no-preference) {
  li[data-state="in_progress"] span { animation: pulse-task 1.8s ease-in-out infinite alternate; }
}
@keyframes pulse-task { to { opacity: .45; } }
</style>
