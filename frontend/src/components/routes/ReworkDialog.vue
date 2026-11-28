<template>
  <!-- The rework choices as a small dialog, built like the app's other small dialogs (Move a
       day, Pause): a row of chips under the card read as clutter to the athlete. -->
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div v-if="open" class="confirm-overlay" @mousedown.self="emit('close')" @keydown.esc="emit('close')">
        <div ref="panel" class="confirm-dialog glass-panel rework-dialog" role="dialog" aria-modal="true" aria-labelledby="rework-title">
          <div id="rework-title" class="confirm-header">
            <i class="fa-solid fa-wand-magic-sparkles" style="color: rgba(var(--primary-rgb), 1);"></i>
            <span>Rework this route</span>
          </div>
          <p class="rework-intro">
            Keeps the shape of "{{ routeName }}" and draws it again with one thing changed.
            {{ saved ? 'Your saved route stays as it is; the new version joins the suggestions.' : 'The new version takes this one\'s place.' }}
          </p>

          <div class="rework-list">
            <button
              v-for="option in OPTIONS" :key="option.value"
              type="button" class="rework-row" @click="emit('pick', option.value)"
            >
              <i class="fa-solid rework-icon" :class="option.icon"></i>
              <span class="rework-text">
                <span class="rework-label">{{ option.label }}</span>
                <span class="rework-hint">{{ option.hint }}</span>
              </span>
            </button>
          </div>

          <!-- Custom: the rider's own words. The AI turns them into the same knobs as above, plus
               places to go through or leave out, and the result says what it made of them. -->
          <form class="rework-custom" @submit.prevent="submitWish">
            <label class="rework-custom-label" for="rework-wish">
              <i class="fa-solid fa-pen rework-icon"></i>
              <span class="rework-text">
                <span class="rework-label">Custom</span>
                <span class="rework-hint">In your own words, e.g. "via the Regte Heide", "around 40 km, more forest"</span>
              </span>
            </label>
            <div class="rework-custom-row">
              <input
                id="rework-wish" v-model="wish" type="text" class="rework-input"
                :maxlength="200" placeholder="What would you like different?" autocomplete="off"
              />
              <button type="submit" class="btn btn-primary btn-sm" :disabled="!wish.trim()">Rework</button>
            </div>
          </form>

          <div class="confirm-actions">
            <button type="button" class="btn btn-secondary btn-sm" @click="emit('close')">Cancel</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type { RouteAdjustment } from '@/types'

const props = defineProps<{ open: boolean; routeName: string; saved: boolean }>()
const emit = defineEmits<{ pick: [adjust: RouteAdjustment, wish?: string]; close: [] }>()

const wish = ref('')
function submitWish() {
  const text = wish.value.trim()
  if (!text) return
  emit('pick', 'custom', text)
  wish.value = ''
}

const OPTIONS: Array<{ value: RouteAdjustment; label: string; hint: string; icon: string }> = [
  // Hints kept to one line each: the rows are the same height (grid-auto-rows: 1fr), and a long
  // hint would make all five as tall as the tallest.
  { value: 'unpaved', label: 'More unpaved', hint: 'More sand, gravel and forest track', icon: 'fa-mountain' },
  { value: 'paved', label: 'More paved', hint: 'More asphalt, smoother going', icon: 'fa-road' },
  { value: 'highlights', label: 'More highlights', hint: 'More turn-offs, same distance', icon: 'fa-star' },
  { value: 'shorter', label: 'Shorter', hint: 'About a fifth shorter', icon: 'fa-compress' },
  { value: 'longer', label: 'Longer', hint: 'About a quarter longer', icon: 'fa-expand' }
]

const panel = ref<HTMLElement | null>(null)
// Focus moves into the dialog on open, so Escape and Tab work straight away.
watch(() => props.open, async open => {
  if (!open) return
  await nextTick()
  panel.value?.querySelector<HTMLButtonElement>('.rework-row')?.focus()
})
</script>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(4px);
  padding: 1rem;
}

.confirm-dialog {
  width: 100%;
  max-width: 400px;
  padding: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.confirm-header {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  font-size: 1.05rem;
  font-weight: 600;
  color: var(--text-primary);
}

.confirm-actions {
  display: flex;
  gap: 0.5rem;
  justify-content: flex-end;
}

.rework-intro {
  margin: -0.25rem 0 0;
  font-size: 0.8rem;
  line-height: 1.5;
  color: var(--text-muted);
}

/* Every choice the same height, whatever its text: a grid of equal rows. */
.rework-list {
  display: grid;
  grid-auto-rows: 1fr;
  gap: 6px;
}

.rework-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  background: var(--raise-subtle);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
  text-align: left;
  width: 100%;
  color: var(--text-primary);
  font-family: inherit;
}

.rework-row:hover,
.rework-row:focus-visible {
  background: var(--raise);
  border-color: rgba(var(--primary-rgb), 0.4);
  outline: none;
}

.rework-icon {
  width: 1.1rem;
  text-align: center;
  color: var(--text-muted);
  flex-shrink: 0;
}

.rework-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.rework-label {
  font-size: 0.875rem;
  font-weight: 600;
}

.rework-hint {
  font-size: 0.75rem;
  color: var(--text-muted);
  line-height: 1.4;
}

.rework-custom {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--raise-subtle);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-md);
}

.rework-custom-label {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text-primary);
}

.rework-custom-row {
  display: flex;
  gap: 8px;
}

.rework-input {
  flex: 1;
  min-width: 0;
  padding: 0.45rem 0.7rem;
  font: inherit;
  font-size: 0.82rem;
  color: var(--text-primary);
  background: var(--surface-2);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
}

.rework-input:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 1px;
}

.confirm-fade-enter-active,
.confirm-fade-leave-active { transition: opacity 0.15s ease; }
.confirm-fade-enter-from,
.confirm-fade-leave-to { opacity: 0; }
</style>
