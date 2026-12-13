<template>
  <!-- A remark about a result that did not come about as planned: a fallback model, a service
       that did not answer. Spacing comes from where it is placed. -->
  <div v-if="text" class="warn-note" role="note">
    <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
    <span>{{ text }}</span>
  </div>
</template>

<script setup lang="ts">
defineProps<{ text?: string | null }>()
</script>

<style scoped>
/* A panel that means something: --surface-2 with a 2px left edge, amber like every other
   warning in the app (HR flags, header warnings). The text stays secondary: it is a remark about
   the result, not the result itself. */
.warn-note {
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
.warn-note > i { color: var(--warning); font-size: 0.72rem; flex-shrink: 0; }
</style>
