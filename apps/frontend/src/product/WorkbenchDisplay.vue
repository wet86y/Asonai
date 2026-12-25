<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import WindowPreview from './WindowPreview.vue'
import FloatingDisplayDocument from '../interface/floating/FloatingDisplayDocument.vue'
import type { ProjectedCard, WindowPreview as Preview } from '../interface/floating/floating-display'

const props = defineProps<{card: ProjectedCard | null; preview: Preview | null}>()
const emit = defineEmits<{state: [id:number, state:string]}>()
const body = ref<HTMLElement>()
watch(() => props.card?.id, id => {
  if (id) void nextTick(async () => {
    try {
      const image = body.value?.querySelector('img')
      if (image) await image.decode()
      if (body.value && props.card?.id === id) {
        emit('state', id,'visible')
        if (body.value.matches(':hover')) emit('state', id,'enter')
      }
    } catch { if (props.card?.id === id) emit('state', id,'failed') }
  })
}, {immediate:true})
</script>

<template>
        <section v-if="card || preview" class="work-display" :class="{'with-both':card && preview}" aria-label="动态展示">
          <WindowPreview v-if="preview" :preview="preview" />
          <div v-if="card" ref="body" class="work-document" @pointerenter="emit('state',card.id,'enter')" @pointerleave="emit('state',card.id,'leave')">
            <FloatingDisplayDocument :document="card.document" />
          </div>
        </section>
</template>
<style>
.work-display { min-height:0;flex:1 1 0;display:grid;grid-template-rows:minmax(0,1fr);border-bottom:1px solid var(--line);margin-top:var(--panel-gap);overflow:hidden }
.work-display.with-both {grid-template-rows:minmax(0,3fr) minmax(0,2fr)}
.work-document {overflow:auto;overscroll-behavior:contain;display:grid;align-content:safe center;padding:6px 0}
.work-document .floating-display-picture img {height:auto;max-height:150px}
</style>
