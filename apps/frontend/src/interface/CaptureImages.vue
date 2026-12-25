<script setup lang="ts">
import { inject, onBeforeUnmount, ref, watch } from 'vue'
import CaptureImageViewer from './CaptureImageViewer.vue'
import { captureGalleryKey, imageLabel as label } from './capture-gallery'
import type { ImageAttachment } from '../types'
import { acquireImageLease, onImageReconnect } from './image-channel'
const props = defineProps<{ attachments: ImageAttachment[] }>()
const urls = ref<Record<string, string>>({})
const errors = ref<Record<string, string>>({})
const selected = ref<ImageAttachment | null>(null) // selected（独立预览时打开的图片）。
const openGallery = inject(captureGalleryKey, undefined) // openGallery（工作台统一会话图库入口）。
const retained = new Set<() => void>() // retained（仅保留尚待收尾的图片释放凭据）。
let generation = 0 // generation（取图代次）。
async function load(a: ImageAttachment) {
  const current = generation
  errors.value[a.attachment_id] = ''
  const lease = acquireImageLease(a) // lease（仅能释放本次缓存的图片凭据）。
  retained.add(lease.release)
  try { const url = await lease.url; if (current === generation) urls.value[a.attachment_id] = url }
  catch (e) { lease.release(); retained.delete(lease.release); if (current === generation) errors.value[a.attachment_id] = e instanceof Error ? e.message : '图片加载失败' }
}
watch(() => props.attachments.map(a => `${a.conversation_id}:${a.attachment_id}`).join('|'), () => {
  generation++; retained.forEach(release => release()); retained.clear(); urls.value = {}; errors.value = {}
  props.attachments.forEach(load)
}, { immediate: true })
function open(index: number) {
  const image = props.attachments[index]
  if (openGallery) openGallery(image)
  else selected.value = image
}
const stopReconnect = onImageReconnect(() => { props.attachments.filter(a => errors.value[a.attachment_id]).forEach(load) })
onBeforeUnmount(() => { stopReconnect(); generation++; retained.forEach(release => release()) })
</script>
<template>
  <div class="capture-grid">
    <figure v-for="(a, index) in attachments" :key="a.attachment_id">
      <button v-if="urls[a.attachment_id]" type="button" class="capture-thumbnail" :aria-label="`放大${label(a)}`" @click="open(index)">
        <img :src="urls[a.attachment_id]" :alt="label(a)" :width="a.width" :height="a.height" />
      </button>
      <div v-else class="capture-placeholder" role="status"><span>{{ errors[a.attachment_id] || '图片加载中…' }}</span><button v-if="errors[a.attachment_id]" type="button" @click="load(a)">重试</button></div>
      <figcaption>{{ label(a) }} · {{ a.width }} × {{ a.height }}</figcaption>
    </figure>
  </div>
  <CaptureImageViewer v-if="selected" :attachments="attachments" :initial-attachment="selected" @close="selected = null" />
</template>
<style scoped>
.capture-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:10px}
.capture-grid figure{margin:0;min-width:0}
.capture-thumbnail{display:block;width:100%;padding:0;border:1px solid var(--line-strong);border-radius:10px;overflow:hidden;background:var(--bg);cursor:zoom-in}
.capture-thumbnail img{display:block;width:100%;height:auto;max-height:220px;object-fit:contain}
.capture-grid figcaption{font-size:var(--font-body);color:var(--muted);margin-top:7px}
.capture-placeholder{min-height:110px;display:grid;place-items:center;font-size:var(--font-body)}
@media(max-width:650px){.capture-grid{grid-template-columns:1fr}}
</style>
