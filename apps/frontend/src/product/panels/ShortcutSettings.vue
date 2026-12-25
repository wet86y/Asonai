<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import SettingsPageHeader from '../../interface/SettingsPageHeader.vue'
import { desktopPort } from '../desktop-port'

const port = desktopPort()
const props = defineProps<{
  setRecording?: (active: boolean) => Promise<void> // setRecording（暂停或恢复真实热键绑定）。
  availability?: string // availability（当前框选是否可用及原因）。
  bindingPhase?: string // bindingPhase（原生注册的当前阶段）。
  retryBinding?: () => Promise<void> // retryBinding（重新尝试原生注册）。
}>()
const saved = ref('')
const draft = ref<string[] | null>(null)
const recorder = ref<HTMLElement>()
const editButton = ref<HTMLButtonElement>()
const focused = ref(false)
const busy = ref(true)
const error = ref('')
const status = ref('')
const bindingFailure = ref(false) // bindingFailure（本地错误是否来自恢复注册）。
watch(() => props.bindingPhase, phase => {
  if (phase === 'ready' && bindingFailure.value) {
    bindingFailure.value = false
    error.value = ''
    status.value = '快捷键已就绪。'
  }
})
const held = new Set<string>()
const modifierKeys = new Set(['Ctrl', 'Shift', 'Alt'])
let solo = ''
let mainDown = ''
let disposed = false
let suspended = false
let saving = false
const invalid = ref(false)
const pending = ref('')
const valid = computed(() => !invalid.value && draft.value?.length === 2 && draft.value[0] === draft.value[1])

function clearHeld() {
  held.clear()
  solo = ''
  mainDown = ''
  pending.value = ''
}
function pause() {
  focused.value = false
  clearHeld()
}
function keyName(e: KeyboardEvent): string {
  const named: Record<string, string> = { Control: 'Ctrl', Shift: 'Shift', Alt: 'Alt', ' ': 'Space',
    ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down' }
  if (named[e.key]) return named[e.key]
  if (/^Numpad[0-9]$/.test(e.code) && /^[0-9]$/.test(e.key)) return e.code
  if (/^[a-z0-9]$/i.test(e.key)) return e.key.toUpperCase()
  if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5)
  if (/^(F([1-9]|10|11)|Enter|Home|End|PageUp|PageDown|Backspace|Delete|Insert|Tab)$/.test(e.key)) return e.key
  return ''
}
function append(stroke: string) {
  if (!draft.value || invalid.value) return
  if (draft.value.length >= 2 || (draft.value.length && draft.value[0] !== stroke)) { reject('请连续按两次相同的键。'); return }
  draft.value = [...draft.value, stroke]
  error.value = ''
}
function reject(message: string) {
  invalid.value = true
  error.value = message
  solo = ''
  pending.value = ''
}
async function resumeBinding() {
  if (!suspended) return
  suspended = false
  await props.setRecording?.(false)
}
async function begin() {
  if (busy.value) return
  clearHeld()
  error.value = ''
  bindingFailure.value = false
  status.value = ''
  invalid.value = false
  busy.value = true
  suspended = true
  try {
    await props.setRecording?.(true)
  } catch (e) {
    error.value = String(e)
    void resumeBinding().catch(() => undefined)
    return
  } finally { busy.value = false }
  if (disposed || !suspended) return
  draft.value = []
  void nextTick(() => recorder.value?.focus())
}
async function closeEditor(restoreFocus = true) {
  pause()
  draft.value = null
  error.value = ''
  try { await resumeBinding() }
  catch (e) {
    if (!disposed) { bindingFailure.value = true; error.value = `框选尚未启用，${String(e)}` }
    return false
  }
  if (restoreFocus) void nextTick(() => editButton.value?.focus())
  return true
}
function keyDown(e: KeyboardEvent) {
  if (draft.value === null || busy.value) return
  if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) { clearHeld(); return }
  e.preventDefault(); e.stopPropagation()
  if (e.key === 'Escape') { closeEditor(); return }
  const physical = e.code || e.key
  if (e.repeat || held.has(physical)) return
  held.add(physical)
  const key = keyName(e)
  if (!key || e.metaKey || e.isComposing) { reject('该按键不能用于框选，请重新录制。'); return }
  const mods = [e.ctrlKey && 'Ctrl', e.shiftKey && 'Shift', e.altKey && 'Alt'].filter(Boolean)
  if (modifierKeys.has(key)) {
    solo = physical
    pending.value = mods.join('+') || key
    return
  }
  if (mainDown) { reject('请先松开上一步的主键，再按下一步。'); return }
  mainDown = physical
  solo = ''; pending.value = ''
  append([...mods, key].join('+'))
}
function keyUp(e: KeyboardEvent) {
  const physical = e.code || e.key
  if (!held.delete(physical)) return
  if (mainDown === physical) mainDown = ''
  e.preventDefault(); e.stopPropagation()
  if (solo === physical) append([e.ctrlKey && 'Ctrl', e.shiftKey && 'Shift', e.altKey && 'Alt', keyName(e)].filter(Boolean).join('+'))
  solo = ''; pending.value = ''
}
async function save() {
  if (busy.value || !valid.value || !draft.value || !port.floatingWindow) return
  saving = true
  busy.value = true
  error.value = ''
  try {
    saved.value = await port.floatingWindow<string>({ kind: 'selection_hotkey', hotkey: draft.value.join(', ') })
    if (await closeEditor()) status.value = '快捷键已保存。'
    else error.value = `快捷键已保存，${error.value}`
  } catch (e) { error.value = String(e) }
  finally { busy.value = false; saving = false }
}
function windowBlur() {
  if (suspended && !saving) closeEditor(false)
  else pause()
}
onMounted(async () => {
  window.addEventListener('blur', windowBlur)
  try {
    if (!port.floatingWindow) throw new Error('桌面快捷键接口不可用。')
    saved.value = await port.floatingWindow<string>({kind:'selection_hotkey'})
  } catch (e) { error.value = String(e) }
  finally { busy.value = false }
})
async function retry() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await props.retryBinding?.() } catch (e) { error.value = String(e) }
  finally { busy.value = false }
}
onBeforeUnmount(() => { disposed = true; void resumeBinding().catch(() => undefined); window.removeEventListener('blur', windowBlur) })
</script>
<template>
  <section class="shortcut-settings" aria-labelledby="shortcut-settings-title">
    <SettingsPageHeader section="shortcuts" title-id="shortcut-settings-title" />
    <section class="shortcut-card" aria-labelledby="shortcut-action">
      <div class="shortcut-row">
        <div><h3 id="shortcut-action">主动输入</h3><p>开启监听后双击发送选区或输入框全文。第二次按住说话，拖选可改为截图。松键提交。</p></div>
        <div class="key-sequence" aria-label="当前快捷键">
          <template v-for="(step, index) in saved.split(',').map(s => s.trim()).filter(Boolean)" :key="index">
            <span v-if="index" aria-label="然后">→</span><kbd>{{ step }}</kbd>
          </template>
        </div>
        <button v-if="draft === null" ref="editButton" type="button" class="outline-button" :disabled="busy" @click="begin">录制快捷键</button>
      </div>
      <p v-if="availability" role="status">{{ availability }}</p>
      <button v-if="retryBinding && draft === null" type="button" class="outline-button" :disabled="busy" @click="retry">重新启用框选</button>
      <div v-if="draft !== null" class="shortcut-editor">
        <p id="shortcut-help">连续按两次同一个键，可同时按住修饰键。按 Esc（退出键）取消。</p>
        <div ref="recorder" tabindex="0" role="group" aria-label="快捷键录制区" aria-describedby="shortcut-help"
          class="recorder key-sequence" @keydown="keyDown" @keyup="keyUp" @blur="pause" @focus="focused = true">
          <span v-if="!draft.length && !pending">{{ focused ? '等待按键…' : '点击此处继续录制' }}</span>
          <template v-for="(step,index) in draft" :key="index"><span v-if="index">→</span><kbd>{{ step }}</kbd></template>
          <kbd v-if="pending">{{ pending }}</kbd>
        </div>
        <p v-if="draft.length === 1 && !valid && !invalid">再按一次相同的键。</p>
        <p v-if="draft.length > 1">使用时两次按键间隔不超过 350 毫秒，第二次按住 250 毫秒进入语音交互。按键也会传给前台应用。</p>
        <div class="shortcut-actions">
          <button type="button" class="outline-button" :disabled="busy" @click="begin">重新录制</button>
          <button type="button" class="outline-button" :disabled="busy" @click="closeEditor()">取消</button>
          <button type="button" class="save-button" :disabled="busy || !valid" @click="save">保存快捷键</button>
        </div>
      </div>
      <p v-if="error" role="alert" class="workspace-error">{{ error }}</p>
      <p v-else-if="status" role="status">{{ status }}</p>
    </section>
  </section>
</template>
<style scoped>
.shortcut-settings,.shortcut-card,.shortcut-editor{display:grid;gap:16px;min-width:0}
.shortcut-card{padding:20px;border:1px solid var(--line);border-radius:12px}
.shortcut-row,.shortcut-actions,.key-sequence{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.shortcut-row>div:first-child{flex:1;min-width:160px}
h3,p{margin:0} h3{font-size:var(--font-section)} p{color:var(--muted);font-size:var(--font-caption);line-height:1.6}
kbd{font:inherit;font-weight:600;padding:3px 8px;border:1px solid var(--line);border-radius:5px}
.shortcut-editor{border-top:1px solid var(--line);padding-top:16px;gap:10px}
.recorder{min-height:48px;padding:6px 12px;border:1px solid var(--line);border-radius:8px}
.recorder:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.shortcut-actions{justify-content:flex-end}
</style>
