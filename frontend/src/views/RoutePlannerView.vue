<template>
  <!-- The route planner: its own view, next to the dashboard rather than inside it. The
       left panel asks (start, bike type, distance) and lists what came back; the map shows it. -->
  <div class="dashboard-shell">
    <AppHeader
      @open-settings="toDashboard('settings')"
      @open-profile="toDashboard('profile')"
      @open-preferences="toDashboard('preferences')"
    />

    <div class="app-container dashboard-layout rp-layout">
      <section class="dashboard-card glass-panel rp-panel">
        <div class="card-header">
          <i class="fa-solid fa-route header-icon"></i>
          <h2>Route Planner</h2>
          <HelpPopover title="How routes are made">
            <dl class="help-list">
              <dt>Two kinds of route</dt>
              <dd>
                An <strong>AI route</strong> starts with the AI choosing a handful of Komoot highlights
                that make a loop of your distance, preferring places with many other highlights around
                them. Velomate puts them in the shortest order, routes the loop through them and adds or
                drops a highlight until the distance fits, within about 10% where the area allows it. A
                <strong>Garmin popular loop</strong> is one of Garmin's own round trips from your start,
                with no AI involved. Velomate asks for them in all four directions and shows the two
                that pass the most highlights.
              </dd>

              <dt>Popular or worth riding</dt>
              <dd>
                Garmin's popularity routing follows the roads riders of your bike type use most, which
                between two points is usually the efficient one. So every stretch of an AI route, from
                one highlight to the next, is drawn twice: by Garmin's popularity routing and by
                Komoot's routing. The one that passes more highlights is kept, and popularity only
                decides when they pass the same. Each route says how much of its line came from which.
                The <strong>Popularity</strong> button on the map shows Garmin's data as a heatmap.
                Without a Garmin connection the loops are drawn by Komoot's routing alone.
              </dd>

              <dt>Turn-offs</dt>
              <dd>
                Once the distance fits, Velomate looks for highlights up to 1.5 km to either side of the
                line and bends the route through the best of them, most of all where several lie
                together. A place with only one road in, which would mean riding out and back over the
                same road, is left out.
              </dd>

              <dt>Highlights</dt>
              <dd>
                A highlight is a place or a stretch that riders on Komoot recommended to each other.
                Once a route is drawn, Velomate counts every highlight its line really passes (within
                about 60 m), not only the ones the AI built it around. That count is the quality
                signal: a road that many riders recommended pieces of is a road worth riding. Each
                highlight is weighed by how many others lie around it, within 500 m above all:
                where several lie together, riders were enthusiastic about the area, and a lone one
                counts only a quarter. Routes are listed by that weighed count per kilometre, and
                "In clusters" says how many of a route's highlights lie with two or more others. On the map the filled dots are
                the highlights a route was built around, the open ones are passed along the way.
              </dd>

              <dt>How old a highlight is</dt>
              <dd>
                Komoot keeps when a highlight was added and when riders added tips or photos to it.
                For the highlights on the selected route Velomate looks that up (and keeps it for a
                month) and shows the newest of those dates in the list, on the map and above the
                elevation profile while editing. A highlight nobody touched for longer than you set
                under the planner's gear (18 months unless you change it) gets a warning: the path may have
                changed, been closed or ploughed over, the kind of dead end riders call a "Komootje".
                It is a hint, not a verdict: a quiet highlight can be fine, so check it on Komoot.
              </dd>

              <dt>Editing a saved route</dt>
              <dd>
                <strong>Edit</strong> lets you drag the line or its white points to other roads. Under
                the map the elevation profile then shows each highlight as a badge at its kilometre
                and the surface as a coloured strip with a legend. On the map the selected route is
                a solid line on paved road and a dashed one where it is unpaved. Routes made before this was kept
                get their surface from Garmin, which only tells paved from unpaved.
                <strong>Rename</strong> gives a saved route your own name, which is what the course
                is called when you send it to Garmin.
              </dd>

              <dt>Adventure mode</dt>
              <dd>
                Switched on under the gear. For when you know the roads around your start. Velomate reads where your recorded
                outdoor rides went (from Garmin, once per ride, and kept on this computer) and adds
                your saved routes. With the mode on, the AI builds around highlights you have never
                ridden past, each stretch prefers the line you have not ridden, and the turn-offs
                go to places that are new to you. Every route then says how much of it is new. The
                first time takes longer, because the tracks of your rides are fetched then.
              </dd>

              <dt>Riding time and effort</dt>
              <dd>
                The time comes from your own pace on rides of that bike type (three or more stored),
                slowed down for the surface and the climbing: on unpaved you ride about a sixth slower,
                which is what your own gravel and road rides show, and every 15 m of climbing adds a
                minute. Effort compares that time with your rides of the last 90 days: easy is well
                under your typical ride, moderate about the same, hard longer than usual but within
                your longest lately, very hard beyond it. Effort and the training fit are worked out
                again every time you look, so they follow your fitness and your plan as they change;
                they are never stored with the route.
              </dd>

              <dt>Start</dt>
              <dd>
                Search for a place, right-click the map, or drag the start marker. Set a start as
                home and the planner opens there.
              </dd>

              <dt>Keeping a route</dt>
              <dd>
                A new batch replaces the suggestions you did not save. <strong>Save</strong> keeps one.
                <strong>Send to Garmin</strong> stores it as a private course in Garmin Connect, where it
                syncs to your device like any other course, and saves it here too.
                <strong>GPX</strong> downloads the line with its highlights as waypoints.
              </dd>
            </dl>
            <template #foot>
              Highlights and place search come from Komoot, routing and popularity from Garmin, read
              the way their own sites read them. Neither is an official connection, so either can
              change or stop working. Routes are suggestions: check a line before you ride it.
            </template>
          </HelpPopover>
          <div class="card-header-actions">
            <button
              type="button" class="btn-icon-sm" aria-label="Route planner settings" title="Route planner settings"
              @click="settingsOpen = true"
            ><i class="fa-solid fa-gear"></i></button>
            <button type="button" class="btn btn-secondary btn-sm" @click="router.push('/')">Dashboard</button>
          </div>
          <RouteSettingsDialog :open="settingsOpen" @close="settingsOpen = false" />
        </div>

        <div class="rp-panel-scroll">
          <form class="rp-form" @submit.prevent="generate">
            <!-- What is asked, in one line, in a box like the fields: the one toggle for the form.
                 Generate folds it, so the routes coming in get the height; a click opens or folds it. -->
            <button
              type="button" class="rp-summary" :class="{ 'is-open': formOpen }"
              :aria-expanded="formOpen" aria-controls="rp-form-body" :aria-label="formOpen ? 'Hide the form' : 'Show the form'"
              @click="formOpen = !formOpen"
            >
              <span class="rp-summary-text">
                <span class="rp-summary-main"><i class="fa-solid" :class="typeIcon"></i>{{ summaryMain }}</span>
                <span class="rp-summary-sub">{{ summarySub }}</span>
              </span>
              <i class="fa-solid rp-summary-open" :class="formOpen ? 'fa-chevron-up' : 'fa-chevron-down'" aria-hidden="true"></i>
            </button>
            <template v-if="formOpen">
            <div id="rp-form-body" class="rp-field">
              <label class="rp-label" for="rp-start">Start</label>
              <div class="rp-start">
                <input
                  id="rp-start" v-model="query" type="text" class="rp-input" autocomplete="off"
                  placeholder="Search a place or address"
                  role="combobox" aria-autocomplete="list" :aria-expanded="places.length > 0" aria-controls="rp-places"
                  @input="onQueryInput" @focus="queryFocused = true" @blur="onQueryBlur"
                  @keydown.down.prevent="movePlace(1)" @keydown.up.prevent="movePlace(-1)"
                  @keydown.enter="onQueryEnter" @keydown.esc="places = []"
                />
                <ul v-if="places.length && queryFocused" id="rp-places" class="rp-places" role="listbox">
                  <li
                    v-for="(p, i) in places" :key="p.label"
                    role="option" :aria-selected="i === placeIndex" :class="{ 'is-active': i === placeIndex }"
                    @mousedown.prevent="choosePlace(p)"
                  >{{ p.label }}</li>
                </ul>
              </div>
              <div class="rp-start-actions">
                <button type="button" class="rp-link" :class="{ 'is-active': picking }" :aria-pressed="picking" @click="picking = !picking">
                  {{ picking ? 'Cancel picking' : 'Pick on map' }}
                </button>
                <button v-if="store.prefs.home && !isHome" type="button" class="rp-link" @click="useHome">Use home</button>
                <button v-if="store.start && !isHome" type="button" class="rp-link" @click="setHome">Set as home</button>
                <span v-if="isHome" class="rp-home-note"><i class="fa-solid fa-house"></i> Home</span>
              </div>
            </div>

            <div class="rp-field">
              <span class="rp-label" id="rp-type-label">Bike type</span>
              <div class="rp-seg" role="radiogroup" aria-labelledby="rp-type-label">
                <button
                  v-for="t in ROUTE_TYPES" :key="t.id"
                  type="button" role="radio" :aria-checked="store.type === t.id" :title="t.hint"
                  class="rp-seg-btn" :class="{ 'is-active': store.type === t.id }"
                  @click="store.type = t.id"
                >
                  <i class="fa-solid" :class="t.icon"></i>{{ t.label }}
                </button>
              </div>
            </div>

            <!-- Build for the coach's next session: its length at the athlete's pace sets the
                 distance, the AI hears what the session needs, and routes that fit come first. -->
            <label class="rp-check rp-training" :class="{ 'is-off': !store.training }">
              <input
                type="checkbox" :checked="store.matchTraining && !!store.training" :disabled="!store.training"
                @change="store.matchTraining = ($event.target as HTMLInputElement).checked"
              />
              <span class="rp-check-text">
                <span class="rp-check-title">Match my training</span>
                <span v-if="store.training" class="rp-check-hint">
                  For {{ store.training.label }}, {{ formatDuration(store.training.minutes) }}<template v-if="store.trainingKm != null">: about {{ store.trainingKm }} km at your pace</template>.
                  <template v-if="store.training.restToday"> Today is a rest day.</template>
                </span>
                <span v-else class="rp-check-hint">{{ noTrainingText }}</span>
              </span>
            </label>

            <div class="rp-field" :class="{ 'is-set-by-training': store.trainingKm != null }">
              <div class="rp-field rp-field-grow">
                <label class="rp-label" for="rp-distance">Distance<template v-if="store.trainingKm != null"> <span class="rp-optional">from your training</span></template></label>
                <div class="rp-distance">
                  <input
                    v-model.number="store.distanceKm" type="range" class="rp-range" aria-label="Distance in kilometres"
                    :min="store.limits.minKm" :max="Math.min(200, store.limits.maxKm)" step="5"
                    :disabled="store.trainingKm != null"
                  />
                  <span class="rp-distance-num">
                    <input
                      id="rp-distance" v-model.number="store.distanceKm" type="number" class="rp-input rp-input-num"
                      :min="store.limits.minKm" :max="store.limits.maxKm" step="1" :disabled="store.trainingKm != null"
                    />
                    <span>km</span>
                  </span>
                </div>
              </div>
            </div>

            <!-- Effort is riding time against the athlete's own rides, so a level is a distance at
                 their pace: picking one sets the distance (and keeps it right for another bike
                 type). Any leaves it to the distance. -->
            <!-- While the training sets the distance, Effort shows how hard that session is for
                 the athlete (the level its distance falls in) and cannot be changed, like Distance. -->
            <div v-if="effortLevels" class="rp-field" :class="{ 'is-set-by-training': store.trainingKm != null }">
              <span class="rp-label" id="rp-effort-label">Effort<template v-if="store.trainingKm != null"> <span class="rp-optional">from your training</span></template></span>
              <div class="rp-seg rp-effort-seg" role="radiogroup" aria-labelledby="rp-effort-label">
                <button
                  type="button" role="radio" :aria-checked="shownEffort === null" :disabled="store.trainingKm != null"
                  class="rp-seg-btn" :class="{ 'is-active': shownEffort === null }"
                  title="No preference: the distance decides"
                  @click="store.chooseEffort(null)"
                >Any</button>
                <button
                  v-for="e in effortLevels" :key="e.level"
                  type="button" role="radio" :aria-checked="shownEffort === e.level" :disabled="store.trainingKm != null"
                  class="rp-seg-btn" :class="[`is-${e.level}`, { 'is-active': shownEffort === e.level }]"
                  @pointerenter="showEffortTip($event, e)" @pointerleave="dataTip.hide()"
                  @focus="showEffortTip($event, e)" @blur="dataTip.hide()"
                  @click="store.chooseEffort(e.level)"
                >{{ EFFORT_LABELS[e.level] }}</button>
              </div>
              <p v-if="ridingTime" class="rp-field-hint">
                About {{ ridingTime }} at your pace<template v-if="effortNow">, {{ EFFORT_LABELS[effortNow].toLowerCase() }} for you</template>
              </p>
            </div>

            <div class="rp-field">
              <label class="rp-label" for="rp-wishes">Wishes <span class="rp-optional">optional</span></label>
              <input
                id="rp-wishes" v-model="store.wishes" type="text" class="rp-input"
                :maxlength="store.limits.maxWishes" placeholder="e.g. along the river, towards the hills"
              />
            </div>

            <!-- The settings behind the gear, said in one line so nothing is hidden. -->
            <p class="rp-field-hint rp-settings-line">
              {{ store.count === 1 ? '1 AI route' : `Up to ${store.count} AI routes` }}<template v-if="store.spread"> · spread over directions</template><template v-if="store.adventure"> · <i class="fa-solid fa-compass"></i> adventure mode</template>
              <button type="button" class="rp-link" @click="settingsOpen = true">Change</button>
            </p>

            <button type="submit" class="btn btn-primary rp-generate" :disabled="!canGenerate">
              <i v-if="store.generating" class="fa-solid fa-spinner fa-spin"></i>
              {{ store.generating ? 'Generating' : (store.suggestions.length ? 'Generate new routes' : 'Generate routes') }}
            </button>
            </template>
            <p v-if="store.generating" class="rp-status rp-status-run" role="status">
              <span>{{ store.cancelling ? 'Stopping' : progressText(store.progress) }}…</span>
              <!-- New routes only: a rework of one route cannot be stopped. -->
              <button v-if="store.batchRunning" type="button" class="rp-link" :disabled="store.cancelling" @click="stopGenerating">Stop</button>
            </p>
            <p v-else-if="store.error" class="rp-error" role="alert">
              <i class="fa-solid fa-triangle-exclamation"></i> {{ store.error }}
            </p>
            <p v-else-if="formProblem" class="rp-status">{{ formProblem }}</p>
            <p v-else-if="store.notice" class="rp-error" role="status">
              <i class="fa-solid fa-triangle-exclamation"></i> {{ store.notice }}
            </p>
          </form>

          <div class="rp-tabs" role="tablist">
            <button
              type="button" role="tab" :aria-selected="store.tab === 'suggestions'"
              class="rp-tab" :class="{ 'is-active': store.tab === 'suggestions' }" @click="store.setTab('suggestions')"
            >Suggestions <span class="rp-tab-count">{{ store.batchRunning ? store.partial.length : store.suggestions.length }}</span></button>
            <button
              type="button" role="tab" :aria-selected="store.tab === 'saved'"
              class="rp-tab" :class="{ 'is-active': store.tab === 'saved' }" @click="store.setTab('saved')"
            >Saved <span class="rp-tab-count">{{ store.saved.length }}</span></button>
            <button
              v-if="store.tab === 'saved'" type="button" class="rp-link rp-import-btn"
              :disabled="store.generating" @click="importOpen = true"
            ><i class="fa-solid fa-file-import"></i> Import</button>
          </div>
          <ImportDialog :open="importOpen" @close="importOpen = false" @imported="onImported" />

          <!-- A long Saved list: find a route by its name, a highlight on it or its start, and order it. -->
          <div v-if="store.tab === 'saved' && store.saved.length >= SAVED_TOOLS_FROM" class="rp-saved-tools">
            <span class="rp-search">
              <i class="fa-solid fa-magnifying-glass"></i>
              <input
                v-model="store.savedQuery" type="search" class="rp-input" placeholder="Name, highlight or start"
                aria-label="Search saved routes" @keydown.esc="store.savedQuery = ''"
              />
            </span>
            <select v-model="store.savedSort" class="rp-input rp-sort" aria-label="Sort saved routes">
              <option v-for="s in SAVED_SORTS" :key="s.id" :value="s.id">{{ s.label }}</option>
            </select>
          </div>

          <div class="rp-list" :class="{ 'is-updating': store.generating && !store.batchRunning && store.tab === 'suggestions' }">
            <RouteCard
              v-for="route in listedRoutes" :key="route.id"
              :route="route" :selected="route.id === store.selectedId" :busy="store.busy[route.id]"
              :generating="store.generating"
              :editing="store.editingId === route.id" :dates="store.highlightDates" :stale-months="store.staleMonths" :hide-stale="store.hideStale"
              @rename="name => rename(route, name)"
              @edit="store.startEdit(route.id)" @stop-edit="store.stopEdit()" @cancel-edit="cancelEditing"
              @select="selectCard(route.id)"
              @save="save(route)" @send="send(route)" @send-with-workout="sendWithWorkout(route)" @remove="remove(route)" @rework="(adjust, wish) => rework(route, adjust, wish)"
            />
            <p v-if="store.loaded && store.visible.length > 0 && listedRoutes.length === 0" class="rp-empty">
              No saved route matches "{{ store.savedQuery.trim() }}".
              <button type="button" class="rp-link" @click="store.savedQuery = ''">Show all</button>
            </p>
            <p v-if="store.loaded && store.visible.length === 0" class="rp-empty">
              <template v-if="store.tab === 'saved'">
                Nothing saved yet. Save a suggestion, or send one to Garmin, and it stays here.
              </template>
              <!-- New routes on their way: the list fills as each one is drawn. -->
              <template v-else-if="store.batchRunning">
                <i class="fa-solid fa-spinner fa-spin"></i> Your new routes appear here one by one as they are drawn.
              </template>
              <template v-else>
                Choose a start, a bike type and a distance. The AI builds loops around what other
                riders recommend nearby, and Garmin adds its most popular round trips.
              </template>
            </p>
          </div>
        </div>
      </section>

      <section class="glass-panel rp-map-card">
        <RouteMap
          :routes="mapRoutes" :selected-id="store.selectedId" :start="store.start"
          :picking="picking" :type="store.type" :hover="hoverPoint"
          :editing="store.editingId !== null && store.editingId === store.selectedId"
          :nearby="store.nearby" :busy="store.editingId !== null && !!store.busy[store.editingId]"
          :rerouting="store.editingId !== null && store.busy[store.editingId] === 'edit'"
          :nearby-failed="store.nearbyFailed"
          :dates="store.highlightDates" :stale-months="store.staleMonths" :hide-stale="store.hideStale"
          :can-undo="store.editingId !== null && !store.generating && store.canUndo(store.editingId)"
          :can-redo="store.editingId !== null && !store.generating && store.canRedo(store.editingId)"
          :locked="store.generating"
          @select="selectOnMap" @pick="pickOnMap" @reshape="reshape" @step-edit="stepEditing" @stop-edit="store.stopEdit()" @cancel-edit="cancelEditing" @reverse="reverseEditing" @view="store.loadNearbyInView"
        />
        <div v-if="store.selected" class="rp-profile-bar">
          <div class="rp-profile-head">
            <span class="rp-profile-title">{{ store.selected.name }}</span>
            <span class="rp-profile-meta">
              {{ formatKm(store.selected.distanceKm) }} km · {{ store.selected.elevationUp }} m up
            </span>
          </div>
          <ElevationProfile
            :route="store.selected" :editing="store.editingId === store.selected.id"
            :dates="store.highlightDates" :stale-months="store.staleMonths" :hide-stale="store.hideStale" :surface-loading="store.surfaceLoading"
            @hover="hoverPoint = $event"
          />
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppHeader        from '@/components/layout/AppHeader.vue'
import HelpPopover      from '@/components/ui/HelpPopover.vue'
import RouteMap         from '@/components/routes/RouteMap.vue'
import RouteCard        from '@/components/routes/RouteCard.vue'
import ElevationProfile from '@/components/routes/ElevationProfile.vue'
import RouteSettingsDialog from '@/components/routes/RouteSettingsDialog.vue'
import ImportDialog from '@/components/routes/ImportDialog.vue'
import { useRoutesStore } from '@/stores/routes.store'
import { useAuthStore }       from '@/stores/auth.store'
import { useActivitiesStore } from '@/stores/activities.store'
import { useSettingsStore }   from '@/stores/settings.store'
import { useToast }       from '@/composables/useToast'
import { useConfirm }     from '@/composables/useConfirm'
import { useDataTip }     from '@/composables/useDataTip'
import { getRoutePlaces, getRoutePlaceName } from '@/api/client'
import { EFFORT_LABELS, ROUTE_TYPES, formatDuration, formatKm, progressText, routeTypeLabel, sortSavedRoutes, searchRoutes, SAVED_SORTS } from '@/utils/routes'
import type { EffortChoice, PlannedRoute, RoutePlace, RouteAdjustment } from '@/types'
import type { RouteEditChange } from '@/api/client'
import '@/assets/routes.css'

const router = useRouter()
const routeQuery = useRoute()
const store  = useRoutesStore()
const { show: toast } = useToast()
const { confirm }     = useConfirm()

/** The header's dialogs live in the dashboard view: go there and let it open the one asked for. */
const toDashboard = (dialog: 'settings' | 'profile' | 'preferences') =>
  router.push({ name: 'dashboard', query: { dialog } })

// ── Start: search, map pick, home ────────────────────────────────────────────

const query        = ref('')
const queryFocused = ref(false)
const places       = ref<Array<{ lat: number; lng: number; label: string }>>([])
const placeIndex   = ref(0)
const picking      = ref(false)
let searchTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const coordText = (p: { lat: number; lng: number }) => `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`
const startText = (p: RoutePlace | null) => (p ? p.label ?? coordText(p) : '')

/** The field shows the start's name unless the athlete is typing a new search in it. */
watch(() => store.start, s => { if (!queryFocused.value) query.value = startText(s) }, { immediate: true, deep: true })

function onQueryInput() {
  if (searchTimer) clearTimeout(searchTimer)
  const text = query.value.trim()
  if (text.length < 2) { places.value = []; return }
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq
    try {
      const { places: found } = await getRoutePlaces(text, store.start ?? store.prefs.home ?? undefined)
      // A slower earlier search must not overwrite the answer to what is typed now.
      if (seq === searchSeq) { places.value = found; placeIndex.value = 0 }
    } catch {
      if (seq === searchSeq) places.value = []
    }
  }, 300)
}

function choosePlace(p: { lat: number; lng: number; label: string }) {
  store.start = { lat: p.lat, lng: p.lng, label: p.label }
  query.value = p.label
  places.value = []
  picking.value = false
}

function movePlace(step: number) {
  if (places.value.length === 0) return
  placeIndex.value = (placeIndex.value + step + places.value.length) % places.value.length
}

function onQueryEnter(e: KeyboardEvent) {
  // With the list open, Enter chooses a place; it must not also submit the form. Nor may it
  // while a search is typed and its results are still on their way: that would generate
  // routes from the previous start.
  if (places.value.length === 0) {
    if (query.value.trim() !== startText(store.start).trim()) e.preventDefault()
    return
  }
  e.preventDefault()
  choosePlace(places.value[placeIndex.value])
}

function onQueryBlur() {
  queryFocused.value = false
  places.value = []
  query.value = startText(store.start)
}

/** A point chosen on the map: usable at once, named a moment later. */
async function pickOnMap(point: { lat: number; lng: number }) {
  picking.value = false
  const start: RoutePlace = { lat: point.lat, lng: point.lng, label: null }
  store.start = start
  try {
    const { label } = await getRoutePlaceName(point.lat, point.lng)
    // Only when the athlete has not moved the start again in the meantime. Compared raw: the
    // store hands back a reactive proxy, which is never identical to the object put into it.
    if (label && toRaw(store.start) === start) store.start = { ...start, label }
  } catch { /* the coordinates stay as its name */ }
}

const isHome = computed(() => {
  const home = store.prefs.home
  const s = store.start
  return !!home && !!s && Math.abs(home.lat - s.lat) < 1e-5 && Math.abs(home.lng - s.lng) < 1e-5
})

function useHome() {
  if (store.prefs.home) store.start = { ...store.prefs.home }
}

async function setHome() {
  if (!store.start) return
  if (await store.setHome(store.start)) toast('success', 'Home set', 'The planner opens here from now on.')
  else toast('error', 'Home not saved', 'Try again in a moment.')
}

// ── Generate ─────────────────────────────────────────────────────────────────

const formProblem = computed(() => {
  if (!store.start) return 'Choose where the routes start: search above, or right-click the map.'
  const km = store.distanceKm
  if (!Number.isFinite(km) || km < store.limits.minKm || km > store.limits.maxKm) {
    return `Distance must be between ${store.limits.minKm} and ${store.limits.maxKm} km.`
  }
  return null
})
const canGenerate = computed(() => !store.generating && !formProblem.value)

async function generate() {
  if (!canGenerate.value) return
  // The routes fill the list as they are drawn: the form folds to give them the height.
  formOpen.value = false
  const result = await store.generate()
  if (result.cancelled) toast('info', 'Generation stopped', 'The routes from before are still listed.')
  if (result.ok) {
    const n = store.suggestions.length
    toast('success', `${n} route${n === 1 ? '' : 's'} ready`, 'Listed with the most highlights per kilometre first.')
  }
}

// ── Route actions ────────────────────────────────────────────────────────────

async function save(route: PlannedRoute) {
  const result = await store.save(route.id)
  if (result.ok) toast('success', 'Route saved', route.name)
  else if (result.error) toast('error', 'Not saved', result.error)
}

/** A route made for a session: the course and that day's workout together. */
async function sendWithWorkout(route: PlannedRoute) {
  const result = await store.sendWithWorkout(route.id)
  if (!result.ok) {
    if (result.error) toast('error', 'Not sent to Garmin', result.error, 8000)
    return
  }
  const day = result.day ? new Date(`${result.day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) : 'the day'
  if (result.workoutError) {
    toast('info', 'Route sent, workout not', `The course is in Garmin Connect, but the workout could not be synced: ${result.workoutError}. Sync it from the training card.`, 10000)
  } else if (result.workoutWarnings?.length) {
    toast('warn', 'Sent to Garmin, not quite as planned', `The course and the workout for ${day} are in Garmin Connect. ${result.workoutWarnings.join(' ')}`, 12000)
  } else {
    toast('success', 'Sent to Garmin', `The course and the workout for ${day} are in Garmin Connect. They reach your device on its next sync.`, 7000)
  }
}

async function send(route: PlannedRoute) {
  const result = await store.sendToGarmin(route.id)
  if (result.ok) {
    toast('success', result.alreadySent ? 'Already in Garmin' : 'Sent to Garmin',
      result.alreadySent ? 'This route is in Garmin Connect already.' : 'Saved as a private course. It reaches your device on its next sync.', 6000)
  } else if (result.error) {
    toast('error', 'Not sent to Garmin', result.error, 8000)
  }
}

const REWORK_DONE: Record<RouteAdjustment, string> = {
  unpaved: 'Drawn again with more unpaved.',
  paved: 'Drawn again with more paved.',
  highlights: 'Drawn again with more turn-offs to highlights.',
  shorter: 'Drawn again, shorter.',
  longer: 'Drawn again, longer.',
  custom: 'Drawn again as you asked.'
}

async function rework(route: PlannedRoute, adjust: RouteAdjustment, wish?: string) {
  const result = await store.rework(route.id, adjust, wish)
  // For a custom wish the AI's own sentence says what was done, and what could not be.
  if (result.ok && store.reworkUnchanged) toast('info', 'Route unchanged', store.reworkSummary ?? 'The planner could not act on that wish.', 8000)
  else if (result.ok && store.reworkNotice) toast('warn', 'Route reworked, not quite as planned', [store.reworkSummary, store.reworkNotice].filter(Boolean).join(' '), 12000)
  else if (result.ok) toast('success', 'Route reworked', store.reworkSummary ?? REWORK_DONE[adjust], store.reworkSummary ? 8000 : undefined)
  else if (result.error) toast('error', 'Not reworked', result.error)
}

// ── Editing a saved route ──────────────────────────────────────────────────────

/** Another route chosen ends the edit of this one. */
function selectCard(id: number) {
  if (store.editingId !== null && store.editingId !== id) store.stopEdit()
  store.selectedId = id
}
function selectOnMap(id: number) {
  selectCard(id)
}

async function reshape(change: RouteEditChange) {
  const id = store.editingId
  if (id === null) return
  const result = await store.reshape(id, change)
  if (result.ok && result.wasInGarmin) {
    toast('info', 'Route changed', 'The course in Garmin Connect is still the old version. Send it again to replace it there.', 8000)
  } else if (!result.ok && result.error) {
    toast('error', 'Not changed', result.error)
  }
}

/** A saved route given the athlete's own name. */
async function rename(route: PlannedRoute, name: string) {
  const result = await store.rename(route.id, name)
  if (!result.ok) {
    if (result.error) toast('error', 'Not renamed', result.error)
    return
  }
  if (result.wasInGarmin) toast('info', 'Route renamed', 'The course in Garmin Connect keeps its old name: rename it there too.', 8000)
}

/** The route being edited, the other way round. Says how much had to take another road. */
async function reverseEditing() {
  const id = store.editingId
  if (id === null) return
  const ok = await confirm({
    title: 'Reverse this route?',
    message: 'The route is recalculated the other way round, so one-way streets and turns are respected. '
      + 'Where the way out cannot be ridden in reverse, it takes another road. You can undo this afterwards.',
    confirmLabel: 'Reverse'
  })
  if (!ok) return
  const result = await store.reverse(id)
  if (!result.ok) {
    if (result.error) toast('error', 'Not reversed', result.error)
    return
  }
  const roads = result.changedKm >= 0.1
    ? `${result.changedKm.toFixed(1)} km takes other roads than the way out did.`
    : 'The same roads, the other way round.'
  toast('success', 'Direction reversed', result.wasInGarmin
    ? `${roads} The course in Garmin Connect is still the old direction: send it again to replace it.`
    : roads, result.wasInGarmin ? 8000 : undefined)
}

async function stepEdit(route: PlannedRoute, direction: 'undo' | 'redo') {
  const result = await store.stepEdit(route.id, direction)
  if (!result.ok && result.error) toast('error', direction === 'undo' ? 'Not undone' : 'Not redone', result.error)
}

/** Cancel the edit of the route being edited: back as it was before Edit. */
async function cancelEditing() {
  const id = store.editingId
  if (id === null) return
  const result = await store.cancelEdit(id)
  if (!result.ok && result.error) toast('error', 'Not cancelled', result.error)
  else if (result.notPutBack) toast('info', 'Nothing to put back', 'These changes were already confirmed (sending to Garmin does that), so the route stays as it is.', 6000)
}

/** Undo or redo on the route being edited (the map's buttons, and the keys). */
function stepEditing(direction: 'undo' | 'redo') {
  const route = store.saved.find(r => r.id === store.editingId)
  if (route) void stepEdit(route, direction)
}

/**
 * Ctrl+Z / Ctrl+Y (and Ctrl+Shift+Z, Cmd on a Mac) while a route is being edited, as in any
 * editor. Not while typing in a field: there they belong to the field.
 */
function onEditKey(e: KeyboardEvent) {
  const id = store.editingId
  // Only the route being edited on screen: after a generation another one is shown.
  if (id === null || id !== store.selectedId || !(e.ctrlKey || e.metaKey) || e.altKey) return
  const target = e.target as HTMLElement | null
  if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
  // Not under an open dialog: the change would happen out of sight.
  if (document.querySelector('[aria-modal="true"]')) return
  const key = e.key.toLowerCase()
  const direction = key === 'z' ? (e.shiftKey ? 'redo' : 'undo') : key === 'y' ? 'redo' : null
  if (!direction) return
  e.preventDefault()
  if (store.busy[id] || store.generating) return
  if (direction === 'undo' ? !store.canUndo(id) : !store.canRedo(id)) return
  const route = store.saved.find(r => r.id === id)
  if (route) void stepEdit(route, direction)
}

async function remove(route: PlannedRoute) {
  if (route.status === 'saved') {
    const ok = await confirm({
      title: 'Delete this route?',
      message: route.garminCourseId
        ? `"${route.name}" is removed from Velomate. The course in Garmin Connect stays; delete it there if you want it gone.`
        : `"${route.name}" is removed from Velomate.`,
      confirmLabel: 'Delete',
      danger: true
    })
    if (!ok) return
  }
  const result = await store.remove(route.id)
  if (!result.ok && result.error) toast('error', 'Not deleted', result.error)
}

// ── Map ──────────────────────────────────────────────────────────────────────

const hoverPoint = ref<{ lat: number; lng: number } | null>(null)
/** The planner's settings dialog (AI routes, adventure mode). */
const settingsOpen = ref(false)
/** The import dialog (a Garmin course or a GPX file). */
const importOpen = ref(false)
function onImported(name: string) {
  toast('success', 'Route imported', `"${name}" is among your saved routes, with its highlights, effort and training fit.`)
}

/**
 * Suggestions are all drawn, so they can be compared. Saved routes are from different days
 * and places: drawn together they are a tangle, so only the selected one is shown.
 */
// ── The request form, folded ──
/**
 * Open to fill in; folded to one line (what was asked, and Generate) by Generate, so the routes
 * coming in get the height. The chevron above it opens and closes it by hand.
 */
const formOpen = computed({
  get: () => !store.formFolded,
  set: (open: boolean) => { store.formFolded = !open }
})

async function stopGenerating() {
  if (!(await store.cancelGenerate())) toast('info', 'Nothing to stop', 'The routes were already finished.')
}
const typeIcon = computed(() => ROUTE_TYPES.find(t => t.id === store.type)?.icon ?? 'fa-route')
const summaryMain = computed(() => {
  const parts = [routeTypeLabel(store.type), `${store.distanceKm} km`]
  // The effort as the form shows it: the chosen level (the training's while it sets the distance), else Any.
  parts.push(shownEffort.value ? EFFORT_LABELS[shownEffort.value] : 'Any effort')
  if (store.matchTraining && store.training) parts.push(`for ${store.training.label}`)
  return parts.join(' · ')
})
const summarySub = computed(() => {
  const from = store.start?.label ? `From ${store.start.label}` : 'No start chosen yet'
  return store.wishes.trim() ? `${from} · "${store.wishes.trim()}"` : from
})

// ── The Saved list: search and order ──
/** Search and sort show from this many saved routes. */
const SAVED_TOOLS_FROM = 4
const listedRoutes = computed(() => {
  if (store.tab !== 'saved') return store.visible
  const list = store.saved.length >= SAVED_TOOLS_FROM ? searchRoutes(store.saved, store.savedQuery) : store.saved
  return sortSavedRoutes(list, store.savedSort)
})

const mapRoutes = computed(() =>
  store.tab === 'saved' ? (store.selected ? [store.selected] : []) : store.visible
)

// ── Effort as a choice ──
const effortLevels = computed(() => store.effortScale?.[store.type]?.levels ?? null)
/** The level the distance on the form falls in. */
const effortNow = computed(() => {
  const km = Number(store.distanceKm)
  return effortLevels.value?.find(e => e.maxKm == null || km <= e.maxKm)?.level ?? null
})
/** The level shown as chosen: the athlete's own, or while the training sets the distance, the one it falls in. */
/** The distance a level stands for, in the app's data tooltip (not a native title: it is data). */
const dataTip = useDataTip()
function showEffortTip(e: Event, level: EffortChoice) {
  dataTip.show(e.currentTarget as Element, { title: EFFORT_LABELS[level.level], rows: [{ text: `About ${level.targetKm} km for you` }] })
}
const shownEffort = computed(() => (store.trainingKm != null ? effortNow.value : store.effort))
/** Why "Match my training" cannot be switched on, in the words of the mode in use. */
const noTrainingText = computed(() => settingsStore.freeTrainingMode
  ? 'No open suggestion with a set length (or training is paused).'
  : 'No upcoming session in your plan this week (or training is paused).')
const ridingTime = computed(() => {
  const scale = store.effortScale?.[store.type]
  const km = Number(store.distanceKm)
  return scale && Number.isFinite(km) && km > 0 ? formatDuration(Math.round(km * scale.minPerKm)) : null
})

const authStore       = useAuthStore()
const activitiesStore = useActivitiesStore()
const settingsStore   = useSettingsStore()

onMounted(() => {
  const session = typeof routeQuery.query.session === 'string' ? routeQuery.query.session : null
  // Opened without a session (the header's pill, a reload): a day picked on an earlier visit is
  // over, so load() reads the next session again instead of keeping that day's.
  if (!session) store.sessionDate = null
  void store.load().then(async () => {
    // Opened from a session on the training card ("Find a route"): match that session.
    if (!session) return
    void router.replace({ path: '/routes' })
    // Matching a session: the form shows what it was set to.
    formOpen.value = true
    if (!(await store.useSession(session))) toast('info', 'No session to match', 'That session is no longer in your plan to ride. Set the distance yourself.', 6000)
  })
  authStore.startPolling()
  // Opened directly (a reload on this view), the header above has nothing to show yet: its
  // sync time, heart rate and power all come from what the dashboard normally loads.
  if (!activitiesStore.analysis) void activitiesStore.loadFromDb()
  window.addEventListener('keydown', onEditKey)
})
onBeforeUnmount(() => {
  dataTip.hide()
  window.removeEventListener('keydown', onEditKey)
  authStore.stopPolling()
  if (searchTimer) clearTimeout(searchTimer)
})
</script>
