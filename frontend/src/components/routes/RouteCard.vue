<template>
  <!-- One route in the list. Collapsed it is a name and four numbers; selected it opens to
       the description, what it passes and the actions. The article is not a button (it holds
       buttons), so the header inside it is what takes focus and Enter. -->
  <article class="rp-card" :class="{ 'is-selected': selected }">
    <button type="button" class="rp-card-head" :aria-expanded="selected" @click="emit('select')">
      <!-- How hard it is, as a pill, and the bike type beside it. "AI route" said nothing (they
           all are), so only Garmin's own loops are named. -->
      <span class="rp-card-top">
        <span v-if="route.effort" class="rp-effort" :class="`is-${route.effort.level}`">{{ EFFORT_LABELS[route.effort.level] }}</span>
        <span class="rp-card-source">
          {{ routeTypeLabel(route.type) }}<template v-if="route.source === 'garmin'"> · {{ sourceLabel(route) }}</template>
        </span>
      </span>
      <span class="rp-card-name">{{ route.name }}</span>
      <span class="rp-card-stats">
        <span class="rp-stat">
          <span class="rp-stat-val">{{ formatKm(route.distanceKm) }}</span>
          <span class="rp-stat-label">km</span>
        </span>
        <span class="rp-stat">
          <span class="rp-stat-val">{{ route.elevationUp }}</span>
          <span class="rp-stat-label">m up</span>
        </span>
        <span class="rp-stat">
          <span class="rp-stat-val">{{ formatDuration(route.durationMin) }}</span>
          <span class="rp-stat-label">time</span>
        </span>
        <span class="rp-stat">
          <span class="rp-stat-val">{{ route.highlightCount }}</span>
          <span class="rp-stat-label">highlights</span>
        </span>
      </span>
    </button>

    <div v-if="selected" class="rp-card-body">
      <p v-if="route.description" class="rp-card-desc">{{ route.description }}</p>

      <dl class="rp-facts">
        <!-- First: what the athlete's plan asks of a ride, and whether this route is it. -->
        <div v-if="route.trainingFit" class="rp-fit-row">
          <dt>Training</dt>
          <dd>
            <span v-if="route.trainingFit.level" class="rp-fit" :class="`is-${route.trainingFit.level}`">{{ FIT_LABELS[route.trainingFit.level] }}</span>
            {{ route.trainingFit.text }}
          </dd>
        </div>
        <div>
          <dt>Highlights</dt>
          <dd>{{ route.highlightsPer10Km.toFixed(1) }} per 10 km</dd>
        </div>
        <div v-if="clustered != null">
          <dt>In clusters</dt>
          <dd>{{ clustered }}% of them lie with 2 or more others within 500 m</dd>
        </div>
        <div v-if="surface">
          <dt>Surface</dt>
          <dd>{{ surface }}</dd>
        </div>
        <div v-if="route.newShare != null">
          <dt>New to you</dt>
          <dd>{{ Math.round(route.newShare * 100) }}% of the roads</dd>
        </div>
        <div v-if="route.effort">
          <dt>Effort</dt>
          <dd>{{ EFFORT_LABELS[route.effort.level] }}: {{ effortText(route) }}</dd>
        </div>
        <div>
          <dt>Line</dt>
          <dd>{{ routerText(route) }}</dd>
        </div>
      </dl>

      <div v-if="route.highlights.length" class="rp-hl-list">
        <div class="rp-hl-head">
          <span>Along the way</span>
          <button v-if="route.highlights.length > COLLAPSED" type="button" class="rp-link" @click="showAll = !showAll">
            {{ showAll ? 'Show fewer' : `Show all ${route.highlights.length}` }}
          </button>
        </div>
        <ol>
          <li v-for="h in shownHighlights" :key="h.id" :class="{ 'is-chosen': h.chosen }">
            <span class="rp-hl-km">{{ h.atKm.toFixed(1) }}</span>
            <i class="fa-solid" :class="h.kind === 'segment' ? 'fa-route' : 'fa-location-dot'" :title="h.kind === 'segment' ? 'A stretch you ride' : 'A place you pass'"></i>
            <span class="rp-hl-name">{{ h.name }}</span>
          </li>
        </ol>
      </div>
      <p v-else class="rp-card-note">No Komoot highlights on this line.</p>

      <!-- The main action on its own row, filled: Save for a suggestion, Edit for a saved route
           (a saved route is edited by hand on the map; a suggestion is reworked by the planner). -->
      <div class="rp-card-main">
        <button
          v-if="route.status === 'suggested'"
          type="button" class="btn btn-primary btn-sm" :disabled="!!busy" @click="emit('save')"
        >
          <i v-if="busy === 'save'" class="fa-solid fa-spinner fa-spin"></i>
          Save
        </button>
        <button
          v-else
          type="button" class="btn btn-primary btn-sm" :class="{ 'is-active': editing }"
          :disabled="busy === 'delete' || busy === 'send' || generating" :aria-pressed="editing"
          @click="editing ? emit('stop-edit') : emit('edit')"
        >
          <i v-if="busy === 'edit'" class="fa-solid fa-spinner fa-spin"></i>
          {{ editing ? 'Done' : 'Edit' }}
        </button>
      </div>
      <div class="rp-card-actions">
        <button
          v-if="route.status === 'suggested'"
          type="button" class="btn btn-secondary btn-sm" :disabled="!!busy || generating" @click="adjusting = true"
        >
          <i v-if="busy === 'rework'" class="fa-solid fa-spinner fa-spin"></i>
          {{ busy === 'rework' ? 'Reworking' : 'Rework' }}
        </button>
        <button
          v-if="!route.garminCourseId"
          type="button" class="btn btn-secondary btn-sm" :disabled="!!busy" @click="emit('send')"
        >
          <i v-if="busy === 'send'" class="fa-solid fa-spinner fa-spin"></i>
          Send to Garmin
        </button>
        <a
          v-else
          class="btn btn-secondary btn-sm"
          :href="`https://connect.garmin.com/app/course/${route.garminCourseId}`" target="_blank" rel="noopener"
        >Open in Garmin</a>
        <a class="btn btn-secondary btn-sm" :href="routeGpxUrl(route.id)" download>GPX</a>
        <!-- Only a saved route can be deleted: suggestions are replaced by the next batch anyway,
             and a removed one no longer counts as "already used" for the next. -->
        <button
          v-if="route.status === 'saved'"
          type="button" class="btn-icon-sm rp-card-delete" :disabled="!!busy"
          aria-label="Delete route" @click="emit('remove')"
        >
          <i class="fa-solid" :class="busy === 'delete' ? 'fa-spinner fa-spin' : 'fa-trash'"></i>
        </button>
      </div>
      <ReworkDialog
        :open="adjusting" :route-name="route.name" :saved="route.status === 'saved'"
        @pick="pick" @close="adjusting = false"
      />
      <p v-if="route.garminSyncedAt" class="rp-card-note">
        <i class="fa-solid fa-check"></i> In Garmin Connect as a private course
      </p>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PlannedRoute, RouteAdjustment } from '@/types'
import ReworkDialog from './ReworkDialog.vue'
import { routeGpxUrl } from '@/api/client'
import { EFFORT_LABELS, FIT_LABELS, effortText, formatDuration, formatKm, routeTypeLabel, routerText, sourceLabel, surfaceText } from '@/utils/routes'

const props = defineProps<{
  route: PlannedRoute
  selected: boolean
  busy?: 'save' | 'send' | 'delete' | 'rework' | 'edit'
  /** This saved route is being edited on the map. */
  editing?: boolean
  /** A generation or another rework is running: one at a time. */
  generating?: boolean
}>()
const emit = defineEmits<{
  select: []; save: []; send: []; remove: []; rework: [adjust: RouteAdjustment, wish?: string]
  edit: []; 'stop-edit': []
}>()

const adjusting = ref(false)
function pick(adjust: RouteAdjustment, wish?: string) {
  adjusting.value = false
  emit('rework', adjust, wish)
}

/** Highlights listed before "Show all". The AI's own picks always make the cut. */
const COLLAPSED = 8
const showAll = ref(false)

const shownHighlights = computed(() => {
  const all = props.route.highlights
  if (showAll.value || all.length <= COLLAPSED) return all
  const chosen = all.filter(h => h.chosen)
  const rest = all.filter(h => !h.chosen).slice(0, Math.max(0, COLLAPSED - chosen.length))
  return [...chosen, ...rest].sort((a, b) => a.atKm - b.atKm)
})

const surface = computed(() => surfaceText(props.route))
/** Share of the passed highlights that sit among others: the athlete's own reading of Komoot. */
const clustered = computed(() => {
  const measured = props.route.highlights.filter(h => h.close != null)
  if (measured.length === 0) return null
  return Math.round((measured.filter(h => (h.close ?? 0) >= 2).length / measured.length) * 100)
})
</script>
