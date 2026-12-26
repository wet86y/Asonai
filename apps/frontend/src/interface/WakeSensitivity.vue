<script setup lang="ts">
const level = defineModel<number>({ required: true })
defineProps<{ disabled?: boolean }>()
</script>

<template>
  <label class="form-field">
    <span>中文近音灵敏度 <b>{{ level }} / 100</b></span>
    <input v-model.number="level" type="range" min="0" max="100" step="1"
      aria-label="中文近音灵敏度" :disabled="disabled" />
    <span class="range-label"><small>减少误唤醒</small><small>更容易唤醒</small></span>
    <small>流式识别和离线精修共用此设置。文字完全匹配时始终可以唤醒。</small>
  </label>
</template>
