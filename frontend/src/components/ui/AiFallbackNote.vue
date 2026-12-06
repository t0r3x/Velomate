<template>
  <!-- Says that an AI result came from a fallback model (or, in the planner, from no model at all).
       Spacing comes from where it is placed. -->
  <div v-if="fallback" class="ai-fallback" role="note">
    <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
    <span>{{ fallbackText(fallback, what) }}</span>
  </div>
</template>

<script setup lang="ts">
import type { AiFallback } from '@/types'
import { fallbackText } from '@/utils/aiModel'

withDefaults(defineProps<{
  fallback?: AiFallback | null
  /** The result, as the subject of the sentence: "This plan", "These highlights". */
  what?: string
}>(), { what: 'This' })
</script>

<style scoped>
/* A panel that means something: --surface-2 with a 2px left edge, amber like every other
   warning in the app (HR flags, header warnings). The text stays secondary: it is a remark about
   the result, not the result itself. */
.ai-fallback {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  padding: 0.45rem 0.7rem;
  font-size: 0.78rem;
  line-height: 1.45;
  color: var(--text-secondary);
  background: var(--surface-2);
  border-left: 2px solid var(--warning);
  border-radius: var(--radius-xs);
}
.ai-fallback > i { color: var(--warning); font-size: 0.72rem; flex-shrink: 0; }
</style>
