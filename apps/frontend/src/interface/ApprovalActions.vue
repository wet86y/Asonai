<script setup lang="ts">
import type { ApprovalDecision } from './approval'

defineProps<{ busy: boolean; continuous: boolean; proposal?: boolean; category?: string | undefined; deviceId?: string | undefined }>()
const emit = defineEmits<{ decide: [decision: ApprovalDecision] }>()
</script>

<template>
  <div v-if="proposal" class="trace-permission-actions" role="group" aria-label="动作询问" :aria-busy="busy">
    <button class="save-button" type="button" :disabled="busy" @click="emit('decide', 'allowed-once')">{{ busy ? '提交中…' : '同意' }}</button>
    <button class="outline-button" type="button" :disabled="busy" @click="emit('decide', 'rejected')">算了</button>
  </div>
</template>
