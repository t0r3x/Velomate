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
          {{ routeTypeLabel(route.type) }}<template v-if="route.source === 'garmin' || route.source === 'import'"> · {{ sourceLabel(route) }}</template>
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
      <!-- A saved route can be given the athlete's own name: it is what the course is called in Garmin. -->
      <form v-if="renaming" class="rp-rename" @submit.prevent="submitName">
        <input
          ref="nameInput" v-model="nameDraft" class="input" type="text" :maxlength="MAX_NAME"
          aria-label="Route name" @keydown.esc.prevent="renaming = false"
        />
        <button type="submit" class="btn btn-primary btn-sm" :disabled="!nameDraft.trim()">Save</button>
        <button type="button" class="btn btn-secondary btn-sm" @click="renaming = false">Cancel</button>
      </form>
      <button
        v-else-if="route.status === 'saved'" type="button" class="rp-link rp-rename-link"
        :disabled="!!busy" @click="startRename"
      ><i class="fa-solid fa-pen"></i> Rename</button>
      <p v-if="route.description" class="rp-card-desc">{{ route.description }}</p>
      <AiFallbackNote :fallback="route.aiFallback" what="The choice of highlights for this route" class="rp-card-fallback-note" />
      <WarnNote :text="routeIssuesText(route)" class="rp-card-fallback-note" />

      <dl class="rp-facts">
        <!-- The session it was made for ("Match my training"). -->
        <div v-if="madeFor">
          <dt>Made for</dt>
          <dd>{{ madeFor }}</dd>
        </div>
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
          <dd><SurfaceLegend :route="route" /></dd>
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
        <!-- Rides that followed it (recognised by GPS): how it went, and the coach's score. -->
        <div v-if="route.rides?.length" class="rp-rides-row">
          <dt>Ridden</dt>
          <dd>
            <ul class="rp-rides">
              <li v-for="r in route.rides.slice(0, 3)" :key="r.activityId">
                <span class="rp-ride-main">
                  {{ rideDate(r.date) }} · {{ formatDuration(r.minutes) }}<template v-if="r.asSession"> as {{ r.asSession }}</template><template v-if="r.rpe != null"> · rpe {{ r.rpe }}</template><template v-if="r.feeling != null"> · felt {{ r.feeling }}/5</template>
                  <template v-if="r.score != null"> · <span class="rp-ride-score">coach {{ r.score }}</span></template>
                </span>
                <span v-if="r.note" class="rp-ride-note">{{ r.note }}</span>
              </li>
            </ul>
          </dd>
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
            <span
              v-if="ageOf(h.id)" class="rp-hl-age" :class="{ 'is-stale': ageOf(h.id)!.stale }"
              tabindex="0" :aria-label="ageOf(h.id)!.text"
              @pointerenter="showAge($event, h)" @pointerleave="dataTip.hide()"
              @focus="showAge($event, h)" @blur="dataTip.hide()"
            >
              <i v-if="ageOf(h.id)!.stale" class="fa-solid fa-triangle-exclamation"></i>
              {{ ageOf(h.id)!.short }}
            </span>
          </li>
        </ol>
      </div>
      <p v-else class="rp-card-note">No Komoot highlights on this line.</p>

      <!-- A route of a batch still being made: to look at, not yet to act on. -->
      <p v-if="provisional" class="rp-card-note">
        <i class="fa-solid fa-spinner fa-spin"></i> The other routes are still being drawn. Its name and place in the list follow when they are all ready.
      </p>
      <template v-else>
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
        <!-- Made for a session: the course and that day's workout go together, as one ride. -->
        <button
          v-if="!route.garminCourseId && route.forSession"
          type="button" class="btn btn-secondary btn-sm" :disabled="!!busy"
          title="The course and the session's workout, both to Garmin" @click="emit('send-with-workout')"
        >
          <i v-if="busy === 'send'" class="fa-solid fa-spinner fa-spin"></i>
          Send with workout
        </button>
        <button
          v-if="!route.garminCourseId"
          type="button" class="btn btn-secondary btn-sm" :disabled="!!busy" @click="emit('send')"
        >
          <i v-if="busy === 'send' && !route.forSession" class="fa-solid fa-spinner fa-spin"></i>
          {{ route.forSession ? 'Route only' : 'Send to Garmin' }}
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
      </template>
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
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import type { HighlightDates, PlannedRoute, RouteAdjustment } from '@/types'
import ReworkDialog from './ReworkDialog.vue'
import AiFallbackNote from '@/components/ui/AiFallbackNote.vue'
import WarnNote from '@/components/ui/WarnNote.vue'
import SurfaceLegend from './SurfaceLegend.vue'
import { routeGpxUrl } from '@/api/client'
import { useDataTip } from '@/composables/useDataTip'
import { EFFORT_LABELS, FIT_LABELS, effortText, formatDuration, formatKm, highlightAge, highlightTipRows, routeTypeLabel, routerText, routeIssuesText, sourceLabel, surfaceText } from '@/utils/routes'

const props = defineProps<{
  route: PlannedRoute
  selected: boolean
  busy?: 'save' | 'send' | 'delete' | 'rework' | 'edit'
  /** This saved route is being edited on the map. */
  editing?: boolean
  /** A generation or another rework is running: one at a time. */
  generating?: boolean
  /** When each highlight was created and last had a tip or photo, by id (loaded on demand). */
  dates?: Record<number, HighlightDates>
  /** Months without a new tip or photo after which a highlight counts as possibly outdated. */
  staleMonths?: number
}>()
const emit = defineEmits<{
  select: []; save: []; send: []; remove: []; rework: [adjust: RouteAdjustment, wish?: string]
  edit: []; 'stop-edit': []; rename: [name: string]; 'send-with-workout': []
}>()

const SESSION_LABELS: Record<string, string> = {
  LongRide: 'Long Ride', VO2Max: 'VO2 Max', Threshold: 'Threshold', Tempo: 'Tempo', Sprint: 'Sprint'
}
/** "Wednesday 3 December's Threshold", or "your suggested Tempo" in free mode. */
const madeFor = computed(() => {
  const s = props.route.forSession
  if (!s) return null
  const name = SESSION_LABELS[s] ?? s
  if (!props.route.forDate) return `Your suggested ${name}`
  const day = new Date(`${props.route.forDate}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
  return `${name} on ${day}`
})
const rideDate = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })

/** The backend's limit (MAX_ROUTE_NAME_CHARS). */
const MAX_NAME = 80
const renaming = ref(false)
const nameDraft = ref('')
const nameInput = ref<HTMLInputElement | null>(null)
async function startRename() {
  nameDraft.value = props.route.name
  renaming.value = true
  await nextTick()
  nameInput.value?.select()
}
function submitName() {
  const name = nameDraft.value.replace(/\s+/g, ' ').trim()
  renaming.value = false
  if (name && name !== props.route.name) emit('rename', name)
}

/** A route of a batch still being made (negative id, not stored yet). */
const provisional = computed(() => props.route.id < 0)
const ageOf = (id: number) => highlightAge(props.dates?.[id], props.staleMonths)
const dataTip = useDataTip()
onBeforeUnmount(() => dataTip.hide())
function showAge(e: Event, h: PlannedRoute['highlights'][number]) {
  dataTip.show(e.currentTarget as Element, { title: 'Highlight', rows: highlightTipRows(h, props.dates?.[h.id], props.staleMonths) })
}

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
