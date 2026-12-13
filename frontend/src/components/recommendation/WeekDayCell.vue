<template>
  <div
    class="week-day-cell"
    :class="[
      isPastPlaceholder ? 'past-placeholder' : isPlaceholder ? 'placeholder' : isRest ? 'rest' : `has-workout wt-${entry.type.toLowerCase()}`,
      {
        'is-today':     isToday,
        'is-completed': isCompleted,
        'is-skipped':   isSkipped,
        'is-selected':  isSelected,
        'is-clickable': true,
      }
    ]"
    @click="emit('select', entry.date)"
  >
    <div class="wdc-day">
      <span class="wdc-day-label">{{ dayLabel }}</span>
      <span class="wdc-date">{{ dayOfMonth }}</span>
    </div>

    <!-- Before today, with no history — refreshing can never fill this in, so it's a
         quiet "no data" note, not an actionable warning -->
    <template v-if="isPastPlaceholder">
      <div class="wdc-placeholder wdc-past-placeholder">
        <i class="fa-solid fa-minus"></i> No data
      </div>
    </template>

    <!-- Not covered by the backend's plan yet, but still ahead of today — refreshing
         can genuinely close this gap -->
    <template v-else-if="isPlaceholder">
      <div class="wdc-placeholder">
        <i class="fa-solid fa-hourglass-half"></i> Not planned yet
      </div>
    </template>

    <!-- The goal event: a Rest entry in the plan (nothing is synced), the ride itself -->
    <template v-else-if="isEvent">
      <div class="wdc-rest wdc-event">
        <i class="fa-solid fa-flag-checkered"></i> Event
      </div>
    </template>

    <!-- Rest day -->
    <template v-else-if="isRest">
      <div class="wdc-rest">
        <i class="fa-solid fa-bed"></i> Rest
      </div>
    </template>

    <!-- Workout day -->
    <template v-else>
      <div class="wdc-workout-chip">
        <i class="fa-solid" :class="typeIcon"></i>
        <span class="wdc-workout-label">{{ typeLabel }}</span>
      </div>
      <div class="wdc-duration">{{ durationText }}</div>

      <!-- Status badge -->
      <div
        v-if="isCompleted" class="wdc-scheduled-badge" :class="scoreBadgeClass"
        @pointerenter="showNote" @pointerleave="dataTip.hide()"
      >
        <i class="fa-solid fa-circle-check"></i>
        {{ entry.executionScore != null ? entry.executionScore : 'Done' }}
      </div>
      <div v-else-if="isSkipped" class="wdc-scheduled-badge wdc-badge-skipped">
        <i class="fa-solid fa-forward-step"></i> Skipped
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { useDataTip } from '@/composables/useDataTip'
import { useSettingsStore } from '@/stores/settings.store'
import type { PlanEntry } from '@/types'
import { workoutTypeIcon, workoutTypeLabel, DAY_NAMES } from '@/utils'

const props = defineProps<{ entry: PlanEntry; isToday: boolean; isSelected?: boolean }>()
const emit  = defineEmits<{ select: [date: string] }>()

const d          = computed(() => new Date(props.entry.date + 'T12:00:00'))
const dayLabel   = computed(() => DAY_NAMES[d.value.getDay()])
const dayOfMonth = computed(() => d.value.getDate())

const isPlaceholder     = computed(() => !!props.entry.isPlaceholder)
const isPastPlaceholder = computed(() => !!props.entry.isPastPlaceholder)
const isRest      = computed(() => props.entry.type === 'Rest')
const settings    = useSettingsStore()
/** The goal event's day: the plan holds it as Rest, the cell names it. */
const isEvent     = computed(() => isRest.value && settings.goalEvent?.date === props.entry.date)
const isCompleted = computed(() => props.entry.status === 'completed' || props.entry.status === 'completed-partial' || props.entry.status === 'completed-mismatch')
const isSkipped   = computed(() => props.entry.status === 'skipped' || props.entry.status === 'auto-skipped')

const typeIcon  = computed(() => workoutTypeIcon[props.entry.type]  ?? 'fa-dumbbell')
const typeLabel = computed(() => workoutTypeLabel[props.entry.type] ?? props.entry.type)

const durationText = computed(() =>
  props.entry.structure?.totalMinutes ? `${props.entry.structure.totalMinutes} min` : ''
)

/** The coach's note on the score, in the app's data tooltip. */
const dataTip = useDataTip()
function showNote(e: Event) {
  if (!props.entry.executionNote) return
  dataTip.show(e.currentTarget as Element, {
    title: props.entry.executionScore != null ? `Coach score ${props.entry.executionScore}` : 'Done',
    rows: [{ icon: 'fa-brain', text: props.entry.executionNote }],
  })
}
onBeforeUnmount(() => dataTip.hide())

const scoreBadgeClass = computed(() => {
  const score = props.entry.executionScore
  if (score == null) return 'wdc-badge-done'
  return `wdc-badge-score ${score >= 80 ? 'wdc-badge-score-great' : score >= 60 ? 'wdc-badge-score-ok' : 'wdc-badge-score-poor'}`
})
</script>

<style scoped>
.week-day-cell.is-clickable {
  cursor: pointer;
}

/* The event is the one thing on that day worth the accent (it is what the plan works towards).
   It sits in a Rest entry, so the rest day's dimming (.wdc-rest i at 0.4) is undone here. */
.wdc-event { color: var(--text-primary); }
.wdc-event > i { color: var(--primary-color); opacity: 1; }

/* A frame, not a fill: a fill would wipe out the workout-type tint sport.css paints on
   the cell. */
.week-day-cell.is-selected {
  outline: 2px solid var(--primary-color);
  outline-offset: -2px;
}
</style>
