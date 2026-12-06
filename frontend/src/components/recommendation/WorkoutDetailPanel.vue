<template>
  <div class="wdp-panel">
    <!-- Header -->
    <div class="wdp-header">
      <div class="wdp-title-block">
        <span v-if="!dateless" class="wdp-day-label">{{ dayLabel }} {{ dayOfMonth }}</span>
        <span class="ai-workout-chip" :class="`wt-${entry.type.toLowerCase()}`">
          <i class="fa-solid" :class="typeIcon"></i>
          {{ typeLabel }}
        </span>
        <span v-if="durationText" class="wdp-duration">{{ durationText }}</span>
        <span v-if="priorityLabel && entry.status === 'planned'" class="ai-priority-badge" :class="`priority-${props.priority!.toLowerCase()}`">
          {{ priorityLabel }}
        </span>
      </div>
    </div>

    <!-- Zone bar -->
    <div v-if="steps.length" class="wdp-zone-bar">
      <div
        v-for="(step, i) in steps"
        :key="i"
        class="wdp-bar-seg"
        :class="step.zone"
        :style="{ flex: step.durationSec }"
        @pointerenter="showStep($event, step)" @pointerleave="dataTip.hide()"
      />
    </div>

    <!-- Step list -->
    <div v-if="steps.length" class="wdp-steps">
      <div v-for="(step, i) in steps" :key="i" class="wdp-step-row">
        <span class="wdp-step-dot" :class="step.zone" />
        <span class="wdp-step-zone-pill" :class="step.zone">{{ step.zone.toUpperCase() }}</span>
        <span class="wdp-step-label">{{ step.label }}</span>
        <span class="wdp-step-dur">{{ fmtDur(step.durationSec) }}</span>
      </div>
    </div>

    <!-- Reason -->
    <p v-if="isPastPlaceholder" class="wdp-reason wdp-placeholder-note">
      No plan data exists for this day. It's before the AI plan's history began, so there's nothing to refresh.
    </p>
    <p v-else-if="isPlaceholder" class="wdp-reason wdp-placeholder-note">
      This day isn't in the AI's current plan yet. Refresh the plan to extend its coverage.
    </p>
    <p v-else-if="entry.reason" class="wdp-reason">{{ entry.reason }}</p>

    <!-- Action buttons -->
    <div v-if="canSkip || canMove || canRoute" class="wdp-actions">
      <!-- Where to ride it: the route planner, built for this session. -->
      <button v-if="canRoute" class="btn btn-secondary btn-sm" @click="findRoute">
        <i class="fa-solid fa-route"></i>
        <span>Find a route</span>
      </button>
      <button v-if="canSkip" class="btn btn-secondary btn-sm" @click="emit('skip', entry.date)">
        <i class="fa-solid fa-forward-step"></i>
        <span>Skip</span>
      </button>
      <button v-if="canMove" class="btn btn-secondary btn-sm" @click="emit('reschedule', entry.date)">
        <i class="fa-solid fa-calendar-day"></i>
        <span>Move</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { useDataTip } from '@/composables/useDataTip'
import { useRouter } from 'vue-router'
import type { PlanEntry, WorkoutStep } from '@/types'
import { workoutTypeIcon as iconMap, workoutTypeLabel as labelMap, DAY_NAMES, isoDate } from '@/utils'

const props = defineProps<{
  entry: PlanEntry
  priority?: string
  /** Free training mode: the workout has no date yet, so drop the day label and the
   *  date-bound Skip/Move actions and render just the structure, duration and reason. */
  dateless?: boolean
}>()
const emit  = defineEmits<{
  skip: [date: string]
  reschedule: [date: string]
}>()

const PRIORITY_LABELS: Record<string, string> = {
  high: 'Essential', medium: 'Recommended', low: 'Optional'
}
const priorityLabel = computed(() =>
  props.priority ? (PRIORITY_LABELS[props.priority.toLowerCase()] ?? props.priority) : ''
)

// Guarded for the dateless case — a free suggestion carries no date until it is synced.
const d            = computed(() => props.entry.date ? new Date(props.entry.date + 'T12:00:00') : null)
const dayLabel     = computed(() => d.value ? DAY_NAMES[d.value.getDay()] : '')
const dayOfMonth   = computed(() => d.value ? d.value.getDate() : '')
const isPlaceholder     = computed(() => !!props.entry.isPlaceholder)
const isPastPlaceholder = computed(() => !!props.entry.isPastPlaceholder)
const typeIcon     = computed(() => isPastPlaceholder.value ? 'fa-minus' : isPlaceholder.value ? 'fa-hourglass-half' : (iconMap[props.entry.type]  ?? 'fa-dumbbell'))
const typeLabel    = computed(() => isPastPlaceholder.value ? 'No data' : isPlaceholder.value ? 'Not planned' : (labelMap[props.entry.type] ?? props.entry.type))
const steps        = computed(() => props.entry.structure?.steps ?? [])
const durationText = computed(() =>
  props.entry.structure?.totalMinutes ? `${props.entry.structure.totalMinutes} min` : ''
)

/**
 * A session still to ride can get a route made for it: today or a later day of this week in the
 * plan, or free mode's suggestion (dateless). The planner opens with "Match my training" on.
 */
const ROUTABLE = ['Sprint', 'VO2Max', 'Threshold', 'Tempo', 'LongRide']
const canRoute = computed(() => {
  const e = props.entry
  if (isPlaceholder.value || !ROUTABLE.includes(e.type)) return false
  if (props.dateless) return true
  const today = isoDate(new Date())
  const weekEnd = new Date(); weekEnd.setDate(weekEnd.getDate() + 6)
  return e.status === 'planned' && e.date >= today && e.date <= isoDate(weekEnd)
})
const router = useRouter()
function findRoute() {
  void router.push({ path: '/routes', query: { session: props.dateless ? 'free' : props.entry.date } })
}

// A rest day has nothing to skip (the backend refuses it too).
const canSkip = computed(() =>
  !props.dateless && !isPlaceholder.value && props.entry.type !== 'Rest' && props.entry.status === 'planned'
)
const canMove = computed(() =>
  !props.dateless && !isPlaceholder.value && props.entry.date >= isoDate() && props.entry.status === 'planned'
)

/** A step of the zone bar, in the app's data tooltip. */
const dataTip = useDataTip()
function showStep(e: Event, step: WorkoutStep) {
  dataTip.show(e.currentTarget as Element, { title: step.label, rows: [{ text: `${step.zone.toUpperCase()} · ${fmtDur(step.durationSec)}` }] })
}
onBeforeUnmount(() => dataTip.hide())

function fmtDur(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s ? `${m}:${String(s).padStart(2, '0')}` : `${m} min`
}
</script>

<style scoped>
.wdp-panel {
  background: var(--surface-2);
  border-radius: var(--radius-md);
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.wdp-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.wdp-title-block {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  flex-wrap: wrap;
}

.wdp-day-label {
  font-size: 0.68rem;
  text-transform: uppercase;
  letter-spacing: 0.14em;
  color: var(--text-muted);
  font-weight: 600;
}

.wdp-duration {
  font-size: 0.8rem;
  color: var(--text-muted);
}

/* Interval profile: a thick bar, one segment per step in its zone colour. */
.wdp-zone-bar {
  display: flex;
  height: 12px;
  gap: 2px;
}

.wdp-bar-seg {
  height: 100%;
  border-radius: 2px;
  min-width: 4px;
}

.wdp-bar-seg.z1 { background: var(--z1-color); opacity: 0.6; }
.wdp-bar-seg.z2 { background: var(--z2-color); }
.wdp-bar-seg.z3 { background: var(--z3-color); }
.wdp-bar-seg.z4 { background: var(--z4-color); }
.wdp-bar-seg.z5 { background: var(--z5-color); }

/* Step list */
.wdp-steps {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.wdp-step-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 0.78rem;
}

.wdp-step-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.wdp-step-dot.z1 { background: var(--z1-color); }
.wdp-step-dot.z2 { background: var(--z2-color); }
.wdp-step-dot.z3 { background: var(--z3-color); }
.wdp-step-dot.z4 { background: var(--z4-color); }
.wdp-step-dot.z5 { background: var(--z5-color); }

/* Metadata is typography: the zone in its ramp colour, no filled pill (only .zone-badge has one). */
.wdp-step-zone-pill {
  font-size: 0.65rem;
  font-weight: 700;
  letter-spacing: 0.03em;
  white-space: nowrap;
}
.wdp-step-zone-pill.z1 { color: var(--z1-color); }
.wdp-step-zone-pill.z2 { color: var(--z2-color); }
.wdp-step-zone-pill.z3 { color: var(--z3-color); }
.wdp-step-zone-pill.z4 { color: var(--z4-color); }
.wdp-step-zone-pill.z5 { color: var(--z5-color); }

.wdp-step-label {
  flex: 1;
  color: var(--text-secondary);
}

.wdp-step-dur {
  color: var(--text-muted);
  font-size: 0.73rem;
  white-space: nowrap;
}

/* Reason */
.wdp-reason {
  font-size: 0.80rem;
  color: var(--text-secondary);
  line-height: 1.5;
  border-top: 1px solid var(--hairline);
  padding-top: 8px;
  margin: 0;
}

.wdp-placeholder-note {
  color: var(--text-muted);
  font-style: italic;
}

/* Action buttons */
.wdp-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
