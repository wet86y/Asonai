<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ImageAttachment } from '../types'
import UiDialog from './UiDialog.vue'
import { imageKey, imageLabel } from './capture-gallery'
import { acquireImageLease, onImageReconnect } from './image-channel'

const props = defineProps<{
  attachments: ImageAttachment[] // attachments（会话内按消息顺序排列的图片）。
  initialAttachment: ImageAttachment // initialAttachment（点击打开的图片）。
}>()
const emit = defineEmits<{ close: [] }>() // close（退出图片查看）。
const selectedKey = ref(imageKey(props.initialAttachment)) // selectedKey（当前图片的稳定身份）。
const gallery = computed(() => {
  const seen = new Set<string>() // seen（同一会话中已经收录的附件）。
  return props.attachments.filter(image => {
    const key = imageKey(image)
    if (image.conversation_id !== props.initialAttachment.conversation_id || seen.has(key)) return false
    seen.add(key)
    return true
  })
})
const selectedIndex = computed(() => gallery.value.findIndex(image => imageKey(image) === selectedKey.value)) // selectedIndex（当前图片序号）。
const active = computed(() => gallery.value[selectedIndex.value]) // active（当前查看的图片描述）。
const stage = ref<HTMLElement | null>(null) // stage（手势画布）。
const stageSize = ref({ width: 0, height: 0 }) // stageSize（画布宽高，逻辑像素）。
const url = ref(''), error = ref('') // url（当前图片地址）；error（取图错误）。
const zoom = ref(1), offset = ref({ x: 0, y: 0 }) // zoom（相对适配尺寸的倍率）；offset（相对画布中心的平移）。
const dragging = ref(false) // dragging（是否正在按住拖动）。
const fittedSize = computed(() => {
  const width = Math.max(1, active.value?.width || 1), height = Math.max(1, active.value?.height || 1)
  const ratio = Math.min(1, stageSize.value.width / width, stageSize.value.height / height) // ratio（完整显示图片且不放大原图的比例）。
  return { width: width * ratio, height: height * ratio }
})
const imageStyle = computed(() => ({
  width: `${fittedSize.value.width}px`, height: `${fittedSize.value.height}px`,
  transform: `translate(-50%, -50%) translate(${offset.value.x}px, ${offset.value.y}px) scale(${zoom.value})`,
}))
let releaseCurrent: (() => void) | undefined // releaseCurrent（查看器当前图片的释放凭据）。
let generation = 0 // generation（取图代次）：忽略切图后迟到的结果。
let observer: ResizeObserver | undefined // observer（画布尺寸观察器）。
let drag: { pointerId: number; x: number; y: number; ox: number; oy: number } | undefined // drag（拖动起点）：pointerId（指针标识）、x/y（指针坐标）、ox/oy（原平移）。

function endDrag(event?: PointerEvent) {
  if (!drag || event && event.pointerId !== drag.pointerId) return
  const pointerId = drag.pointerId
  drag = undefined
  dragging.value = false
  if (stage.value?.hasPointerCapture?.(pointerId)) stage.value.releasePointerCapture(pointerId)
}
function resetView() {
  endDrag()
  zoom.value = 1
  offset.value = { x: 0, y: 0 }
}
function measureStage() {
  const bounds = stage.value?.getBoundingClientRect()
  if (!bounds || bounds.width === stageSize.value.width && bounds.height === stageSize.value.height) return
  stageSize.value = { width: bounds.width, height: bounds.height }
  resetView()
}
async function load() {
  const current = ++generation
  releaseCurrent?.()
  url.value = ''; error.value = ''
  if (!active.value) return
  const lease = acquireImageLease(active.value) // lease（本次持有的缓存凭据）。
  releaseCurrent = lease.release
  try {
    const source = await lease.url
    if (current === generation) url.value = source
  } catch (cause) {
    lease.release()
    if (current === generation) error.value = cause instanceof Error ? cause.message : '图片加载失败'
  }
}
watch([() => active.value && imageKey(active.value), () => active.value?.preview_url], () => {
  resetView()
  if (!active.value) { emit('close'); return }
  void load()
}, { immediate: true })
function navigate(direction: number) {
  const next = gallery.value[selectedIndex.value + direction]
  if (!next) return
  selectedKey.value = imageKey(next)
  // 首尾箭头禁用时将焦点留在画布，方向键仍能连续切图。
  void nextTick(() => stage.value?.focus({ preventScroll: true }))
}
function key(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    navigate(event.key === 'ArrowLeft' ? -1 : 1)
  }
}
/** boundedOffset（平移边界）：至少留出一段可抓取的图片，避免完全拖出画布。 */
function boundedOffset(x: number, y: number) {
  const width = fittedSize.value.width * zoom.value, height = fittedSize.value.height * zoom.value
  const limitX = Math.max(0, (width + stageSize.value.width) / 2 - Math.min(64, width / 2))
  const limitY = Math.max(0, (height + stageSize.value.height) / 2 - Math.min(64, height / 2))
  return { x: Math.max(-limitX, Math.min(limitX, x)), y: Math.max(-limitY, Math.min(limitY, y)) }
}
function wheel(event: WheelEvent) {
  if (!url.value || !stage.value || !event.deltaY) return
  measureStage()
  endDrag()
  const bounds = stage.value.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return
  const x = event.clientX - bounds.left - bounds.width / 2, y = event.clientY - bounds.top - bounds.height / 2
  // 空白区域没有可锚定的图片像素，忽略滚轮，防止把远处的图片放大到画布之外。
  if (Math.abs(x - offset.value.x) > fittedSize.value.width * zoom.value / 2
    || Math.abs(y - offset.value.y) > fittedSize.value.height * zoom.value / 2) return
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1 // unit（滚轮单位换算为逻辑像素）。
  const delta = Math.max(-100, Math.min(100, event.deltaY * unit))
  const next = Math.max(1, Math.min(8, zoom.value * Math.exp(-delta * .002)))
  if (next === zoom.value) return
  const ratio = next / zoom.value
  // 缩放和平移同步更新，鼠标指向的图片像素保持在同一个画布点位。
  offset.value = { x: x - (x - offset.value.x) * ratio, y: y - (y - offset.value.y) * ratio }
  zoom.value = next
}
function beginDrag(event: PointerEvent) {
  if (event.button !== 0 || event.isPrimary === false || drag || !url.value) return
  measureStage()
  event.preventDefault()
  drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, ox: offset.value.x, oy: offset.value.y }
  dragging.value = true
  stage.value?.setPointerCapture(event.pointerId)
}
function moveDrag(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return
  if (event.pointerType === 'mouse' && !(event.buttons & 1)) { endDrag(event); return }
  offset.value = boundedOffset(drag.ox + event.clientX - drag.x, drag.oy + event.clientY - drag.y)
}
const stopReconnect = onImageReconnect(() => { if (error.value) void load() })
onMounted(async () => {
  await nextTick()
  if (!stage.value) return
  measureStage()
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measureStage)
    observer.observe(stage.value)
  }
})
onBeforeUnmount(() => {
  endDrag()
  observer?.disconnect()
  stopReconnect()
  generation++
  releaseCurrent?.()
})
</script>

<template>
  <Teleport to="body">
    <UiDialog v-if="active" open class="image-viewer-dialog" :title="imageLabel(active)"
      :kicker="`会话图片 · ${selectedIndex + 1} / ${gallery.length}`" @close="emit('close')" @keydown="key">
      <div class="image-viewer-body">
        <div ref="stage" class="image-stage" :class="{ 'is-dragging': dragging }" :aria-busy="!url && !error" tabindex="-1" role="group" aria-label="图片画布"
          @wheel.prevent="wheel" @dblclick.prevent="resetView" @pointerdown="beginDrag" @pointermove="moveDrag"
          @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag">
          <img v-if="url" :key="selectedKey" :src="url" :alt="imageLabel(active)" :style="imageStyle" draggable="false" />
          <div v-else class="image-state" role="status">
            <span>{{ error || '图片加载中…' }}</span>
            <button v-if="error" type="button" class="outline-button" @pointerdown.stop @dblclick.stop @click="load">重试</button>
          </div>
        </div>
        <template v-if="gallery.length > 1">
          <button type="button" class="image-navigation image-previous" aria-label="上一张图片" title="上一张图片（←）"
            :disabled="selectedIndex === 0" @click="navigate(-1)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
          </button>
          <button type="button" class="image-navigation image-next" aria-label="下一张图片" title="下一张图片（→）"
            :disabled="selectedIndex === gallery.length - 1" @click="navigate(1)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
          </button>
        </template>
      </div>
      <template #actions>
        <span class="image-viewer-hint">滚轮缩放 · 按住拖动 · 双击复位</span>
        <button class="outline-button" type="button" aria-label="关闭图片查看" @click="emit('close')">关闭</button>
      </template>
    </UiDialog>
  </Teleport>
</template>

<style scoped>
.image-viewer-dialog{--dialog-width:1500px}
.image-viewer-dialog :deep(.apply-dialog){height:100%}
.image-viewer-dialog :deep(.dialog-body){flex:1;display:flex;overflow:hidden}
.image-viewer-body{position:relative;display:flex;flex:1;min-width:0;min-height:0}
.image-stage{position:relative;flex:1;min-width:0;min-height:0;overflow:hidden;touch-action:none;overscroll-behavior:contain;cursor:grab;user-select:none}
.image-stage.is-dragging{cursor:grabbing}
.image-stage img{position:absolute;left:50%;top:50%;max-width:none;max-height:none;transform-origin:center;user-select:none;-webkit-user-drag:none}
.image-state{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:48px;cursor:default;text-align:center}
.image-navigation{position:absolute;top:50%;display:grid;place-items:center;width:44px;height:52px;padding:0;border:1px solid var(--line-strong);border-radius:12px;background:color-mix(in srgb,var(--panel) 88%,transparent);color:var(--text);box-shadow:0 4px 16px #0003;transform:translateY(-50%);cursor:pointer}
.image-previous{left:12px}
.image-next{right:12px}
.image-navigation svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.image-navigation:disabled{opacity:.3;cursor:default}
.image-navigation:not(:disabled):hover{color:var(--accent);border-color:var(--accent)}
.image-viewer-hint{margin-right:auto;align-self:center;color:var(--muted);font-size:var(--font-body)}
@media(max-width:480px){.image-previous{left:4px}.image-next{right:4px}.image-navigation{width:36px;height:44px}.image-viewer-hint{font-size:12px}}
</style>
