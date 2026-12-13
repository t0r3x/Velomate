<template>
  <!-- The goal event and the phase the coach plans by (computed like the backend's, utils/goalEvent.ts).
       Typography only: a flag, the name, when, and the phase. Hover tells what the phase means. -->
  <div
    v-if="status" class="goal-line" tabindex="0"
    @mouseenter="showTip" @mouseleave="dataTip.hide()" @focus="showTip" @blur="dataTip.hide()"
  >
    <i class="fa-solid fa-flag-checkered goal-icon" aria-hidden="true"></i>
    <span class="goal-name">{{ status.name }}</span>
    <span class="goal-sep" aria-hidden="true">·</span>
    <span class="goal-when">{{ when }}</span>
    <span class="goal-sep" aria-hidden="true">·</span>
    <span class="goal-phase">{{ PHASE_LABELS[status.phase] }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useSettingsStore } from '@/stores/settings.store'
import { useClock } from '@/composables/useClock'
import { useDataTip } from '@/composables/useDataTip'
import { goalStatus, countdown, PHASE_LABELS, PHASE_HINTS } from '@/utils/goalEvent'

const settings = useSettingsStore()
const { today } = useClock()
const dataTip = useDataTip()

const status = computed(() => goalStatus(settings.goalEvent, today.value))

const when = computed(() => {
  const s = status.value
  if (!s) return ''
  const date = new Date(s.date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  return s.daysToGo === 0 ? 'today' : `${date}, ${countdown(s.daysToGo)}`
})

function showTip(e: Event) {
  const s = status.value
  if (!s) return
  dataTip.show(e.currentTarget as Element, {
    title: PHASE_LABELS[s.phase],
    rows: [{ text: PHASE_HINTS[s.phase] }],
    foot: 'Set or change your event in your training profile.',
  })
}
</script>

<style scoped>
.goal-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.4rem;
  font-size: 0.82rem;
  color: var(--text-secondary);
  outline: none;
  width: fit-content;
  max-width: 100%;
}
.goal-icon { color: var(--primary-color); font-size: 0.78rem; }
.goal-name { color: var(--text-primary); font-weight: 600; overflow-wrap: anywhere; }
.goal-sep { color: var(--text-muted); }
.goal-phase { color: var(--text-primary); }
</style>
