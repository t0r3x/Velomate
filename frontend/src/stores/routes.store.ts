import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import {
  getRoutes, getRouteProgress, postGenerateRoutes, postRouteHome, postSaveRoute, deleteRoute,
  postSendRouteToGarmin, postReworkRoute, postRouteForm, postCancelRoutes, postReshapeRoute, postReverseRoute, postStepRouteEdit, postRouteEditDone, postRouteEditCancel, getNearbyHighlights, apiErrorText,
  postFillRouteSurface, getRouteHighlightDates, postRenameRoute, postImportGarminCourse, postImportGpx, getRouteTraining,
  postSendRouteWithWorkout, postRouteMap,
  type RouteEditChange
} from '@/api/client'
import { HIGHLIGHT_STALE_MONTHS, type SavedSort } from '@/utils/routes'
import type { EffortScale, HighlightDates, PlannedRoute, RouteTraining, RouteAdjustment, RouteEffort, RouteHighlight, RouteLimits, RoutePlace, RoutePrefs, RouteProgress, RouteType, RouteMapLayers, RoutingPreference } from '@/types'

/**
 * The route planner: the request form, the current batch of suggestions, the saved routes and
 * which route is selected on the map.
 *
 * It shares nothing with the plan or free-training stores. The planner is a separate view,
 * and a route is not a workout: nothing here feeds the coach, and nothing the coach decides
 * changes a route.
 */
export type RouteTab = 'suggestions' | 'saved'
export type RouteBusy = 'save' | 'send' | 'delete' | 'rework' | 'edit'

interface ActionResult { ok: boolean; error?: string; cancelled?: boolean }

const DEFAULT_LIMITS: RouteLimits = { minKm: 10, maxKm: 250, maxCount: 10, maxWishes: 300 }
/** Before the athlete has chosen: five AI routes, as they asked. */
const DEFAULT_COUNT = 5
/** The form is saved this long after the last change, so dragging a slider is one save. */
const FORM_SAVE_DELAY_MS = 800
const PROGRESS_POLL_MS = 1500
/** Progress polls in a row that may fail before a watched generation is given up on. */
const PROGRESS_MAX_FAILURES = 10

export const useRoutesStore = defineStore('routes', () => {
  const suggestions = ref<PlannedRoute[]>([])
  const saved       = ref<PlannedRoute[]>([])
  const prefs       = ref<RoutePrefs>({ home: null, last: null })
  const limits      = ref<RouteLimits>(DEFAULT_LIMITS)
  /** Distance per effort level for each bike type, from the athlete's own rides. */
  const effortScale = ref<EffortScale | null>(null)
  /** The coach's next session, for "Match my training"; null without one. */
  const training    = ref<RouteTraining | null>(null)
  const loaded      = ref(false)

  // The request form. Lives here, not in the component, so it survives leaving the view.
  const start      = ref<RoutePlace | null>(null)
  const type       = ref<RouteType>('road')
  const distanceKm = ref(60)
  const count      = ref(DEFAULT_COUNT)
  const wishes     = ref('')
  /** Adventure mode: steer away from roads already ridden and from the saved routes. */
  const adventure  = ref(false)
  /** Months without a new tip or photo after which a highlight is marked as possibly outdated. */
  const staleMonths = ref(HIGHLIGHT_STALE_MONTHS)
  /** Outdated highlights are left out: of new routes, the map, the profile and the list. */
  const hideStale = ref(false)
  /** The request form folded to one line (by Generate, or the chevron); kept with the form. */
  const formFolded = ref(false)
  /** Stop pressed and not yet answered or finished: the link says "Stopping" meanwhile. */
  const cancelling = ref(false)
  /** The Stop request on its way: whether the server stopped a run (generate() waits for it). */
  let cancelRequest: Promise<boolean> | null = null
  /** The Saved list's search and order (this session; the list is short-lived on screen). */
  const savedQuery = ref('')
  const savedSort = ref<SavedSort>('newest')
  /** Build for the coach's next session: the distance follows it. */
  const matchTraining = ref(false)
  /** Variety before the wishes: one route follows them, the others head out in other directions. */
  const spread = ref(false)
  /** Which router's line is preferred where Garmin's and Komoot's differ (Garmin by default). */
  const routing = ref<RoutingPreference>('garmin')
  /** The map's layers (base map, popularity, km marks, highlights), kept as the athlete left them. */
  const mapLayers = ref<RouteMapLayers>({ base: 'standard', heatmap: false, kmMarks: true, highlights: true })
  function setMapLayers(change: Partial<RouteMapLayers>) {
    mapLayers.value = { ...mapLayers.value, ...change }
    postRouteMap(mapLayers.value)
      .then(r => { prefs.value = r.prefs })
      .catch(err => console.warn('[Routes] map layers not saved:', err))
  }
  /** A specific day's session, when the planner was opened from that day on the plan ("Find a route"). */
  const sessionDate = ref<string | null>(null)
  /** The effort asked for, or null (Any): the distance alone decides. */
  const effort     = ref<RouteEffort['level'] | null>(null)

  const generating = ref(false)
  const progress   = ref<RouteProgress | null>(null)
  const error      = ref<string | null>(null)
  /** Something about the last batch worth knowing that is not an error. */
  const notice     = ref<string | null>(null)

  const tab        = ref<RouteTab>('suggestions')
  const selectedId = ref<number | null>(null)
  /** Route ids with a save / send / delete / rework in flight, for per-card busy states. */
  const busy       = ref<Record<number, RouteBusy | undefined>>({})

  /**
   * A new batch is being made: the suggestions list shows its routes as they are drawn
   * (`partial`, provisional) instead of the batch it is replacing.
   */
  const batchRunning = ref(false)
  const partial = ref<PlannedRoute[]>([])
  const visible  = computed(() => (tab.value === 'saved' ? saved.value : batchRunning.value ? partial.value : suggestions.value))
  const selected = computed(() => visible.value.find(r => r.id === selectedId.value) ?? null)

  /** Select the first route of the list on screen when nothing valid is selected. */
  function ensureSelection() {
    if (!selected.value) selectedId.value = visible.value[0]?.id ?? null
  }

  async function load() {
    try {
      const data = await getRoutes()
      suggestions.value = data.suggestions
      saved.value       = data.saved
      prefs.value       = data.prefs
      limits.value      = data.limits ?? DEFAULT_LIMITS
      effortScale.value = data.effortScale ?? null
      // A day picked on the plan keeps its own session; the list's is the next one.
      if (!sessionDate.value) training.value = data.training ?? null
      history.value     = data.editHistory ?? {}
      // A route left mid-edit (a reload, a restart) opens in edit mode again: its changes count
      // only after Done, and Cancel can still put it back.
      const pending = !loaded.value ? data.saved.find(r => data.editing?.includes(r.id)) : undefined
      if (pending) {
        tab.value = 'saved'
        selectedId.value = pending.id
        void startEdit(pending.id)
      }
      if (!loaded.value) {
        // First load: open the form the way it was left (saved as it changes, generated or
        // not), the last start, home otherwise.
        const last = data.prefs.last
        const form = data.prefs.form ?? (last ? { type: last.type, distanceKm: last.distanceKm, count: last.count, adventure: last.adventure === true } : null)
        start.value = last?.start ?? data.prefs.home ?? null
        if (form) { type.value = form.type; distanceKm.value = form.distanceKm; count.value = form.count; adventure.value = form.adventure }
        effort.value = data.prefs.form?.effort ?? null
        staleMonths.value = data.prefs.form?.staleMonths ?? HIGHLIGHT_STALE_MONTHS
        hideStale.value = data.prefs.form?.hideStale === true
        formFolded.value = data.prefs.form?.folded === true
        spread.value = data.prefs.form?.spread === true
        routing.value = data.prefs.form?.routing ?? 'garmin'
        if (data.prefs.map) mapLayers.value = { ...data.prefs.map }
        // Saved as on, but there is no session now: off, so a session coming back later does not
        // silently take over a distance set by hand in the meantime.
        matchTraining.value = data.prefs.form?.matchTraining === true && !!data.training
        if (data.suggestions.length === 0 && data.saved.length > 0) tab.value = 'saved'
      }
      // A generation started before a reload is still running on the backend.
      if (data.progress && !generating.value) void watchRunningGeneration()
      ensureSelection()
    } catch (err) {
      console.warn('[Routes] load failed:', err)
    } finally {
      loaded.value = true
    }
  }

  // Remember the form as it changes. Only after the first load, or the defaults would be
  // saved over what was remembered before it arrived.
  let formTimer: ReturnType<typeof setTimeout> | null = null
  // ── Effort as a choice ──
  // A level is a riding time, and at the athlete's pace for the bike type a distance. Picking one
  // sets the distance; another bike type moves the distance to that level's for the type; a
  // distance set by hand outside the level's band puts the choice back to Any.
  const levelsFor = (t: RouteType) => effortScale.value?.[t]?.levels ?? null

  function chooseEffort(level: RouteEffort['level'] | null) {
    effort.value = level
    const target = level ? levelsFor(type.value)?.find(l => l.level === level)?.targetKm : null
    if (target != null) distanceKm.value = target
  }

  watch(type, t => {
    if (!effort.value || trainingKm.value != null) return
    const target = levelsFor(t)?.find(l => l.level === effort.value)?.targetKm
    if (target != null) distanceKm.value = target
  })

  watch(distanceKm, km => {
    const levels = levelsFor(type.value)
    // While the training sets the distance, the athlete's own effort choice waits aside.
    if (!effort.value || !levels || trainingKm.value != null) return
    const i = levels.findIndex(l => l.level === effort.value)
    const low = i > 0 ? levels[i - 1].maxKm ?? 0 : 0
    const high = levels[i]?.maxKm ?? Infinity
    if (!(Number(km) > low && Number(km) <= high)) effort.value = null
  })

  // Matching the training: the distance is the session's for the bike type. What the athlete had
  // chosen (distance, effort) is kept aside and put back when matching is switched off again.
  const trainingKm = computed(() => (matchTraining.value && training.value ? training.value.kmByType[type.value] ?? null : null))
  let beforeTraining: { distanceKm: number; effort: RouteEffort['level'] | null } | null = null
  watch(trainingKm, (km, was) => {
    if (km != null) {
      if (was == null) beforeTraining = { distanceKm: Number(distanceKm.value), effort: effort.value }
      distanceKm.value = km
    } else if (beforeTraining) {
      const back = beforeTraining
      beforeTraining = null
      distanceKm.value = back.distanceKm
      effort.value = back.effort
    }
  })

  watch([type, distanceKm, count, adventure, effort, staleMonths, hideStale, matchTraining, spread, routing, formFolded], () => {
    if (!loaded.value) return
    if (formTimer) clearTimeout(formTimer)
    formTimer = setTimeout(() => {
      const km = Number(distanceKm.value)
      if (!Number.isFinite(km) || km < limits.value.minKm || km > limits.value.maxKm) return
      postRouteForm({ type: type.value, distanceKm: km, count: count.value, adventure: adventure.value, effort: effort.value, staleMonths: staleMonths.value, hideStale: hideStale.value, matchTraining: matchTraining.value, spread: spread.value, routing: routing.value, folded: formFolded.value })
        .then(r => { prefs.value = r.prefs })
        .catch(err => console.warn('[Routes] form not saved:', err))
    }, FORM_SAVE_DELAY_MS)
  })

  /** Whether a generation is still running; null when the backend could not be asked. */
  async function pollProgress(): Promise<boolean | null> {
    try {
      const data = await getRouteProgress()
      progress.value = data.progress
      // A batch that just finished: its notice, also for a planner reloaded while it ran.
      if (batchRunning.value && !data.progress && data.notice !== undefined) notice.value = data.notice
      if (batchRunning.value && data.partial) {
        partial.value = data.partial
        // The first route drawn is selected, so the map shows something to look at.
        if (tab.value === 'suggestions' && !partial.value.some(r => r.id === selectedId.value)) selectedId.value = partial.value[0]?.id ?? null
      }
      return data.progress !== null
    } catch {
      return null
    }
  }

  /** A generation this tab did not start (reload mid-run): show it, then pick up its result. */
  async function watchRunningGeneration() {
    generating.value = true
    batchRunning.value = true
    partial.value = []
    tab.value = 'suggestions'
    // A backend that stops answering ends the wait (about 15 s), or Generate stayed disabled forever.
    let failures = 0
    for (;;) {
      const running = await pollProgress()
      if (running === false) break
      failures = running === null ? failures + 1 : 0
      if (failures >= PROGRESS_MAX_FAILURES) break
      await new Promise(r => setTimeout(r, PROGRESS_POLL_MS))
    }
    generating.value = false
    batchRunning.value = false
    partial.value = []
    progress.value = null
    if (failures >= PROGRESS_MAX_FAILURES) {
      error.value = 'Lost contact with the planner while routes were being made. Reload to see whether they arrived.'
      return
    }
    await load()
  }

  async function generate(): Promise<ActionResult> {
    if (!start.value || generating.value) return { ok: false }
    // The plan may have changed since the planner opened (a check-in, a new ride, midnight): read
    // the session again, so the form shows the distance the backend will build for.
    if (matchTraining.value) {
      try {
        training.value = (await getRouteTraining(sessionDate.value)).training
      } catch { /* the backend checks again anyway */ }
      if (!training.value) {
        matchTraining.value = false
        error.value = 'There is no upcoming session to match any more. Check the distance and generate again.'
        return { ok: false, error: error.value }
      }
    }
    // The suggestions take over the screen: an edit of a saved route ends, or its keys would
    // keep acting on a route that is no longer shown.
    stopEdit()
    generating.value = true
    cancelling.value = false
    error.value = null
    notice.value = null
    // Straight to the suggestions, which fill as the routes are drawn.
    const before = { tab: tab.value, selectedId: selectedId.value }
    batchRunning.value = true
    partial.value = []
    tab.value = 'suggestions'
    selectedId.value = null
    progress.value = { step: adventure.value ? 'history' : 'highlights' }
    const timer = setInterval(() => { void pollProgress() }, PROGRESS_POLL_MS)
    try {
      const data = await postGenerateRoutes({
        start: start.value, distanceKm: distanceKm.value, type: type.value, count: count.value, wishes: wishes.value, spread: spread.value, routing: routing.value,
        staleMonths: staleMonths.value, hideStale: hideStale.value,
        adventure: adventure.value, matchTraining: matchTraining.value && training.value !== null,
        sessionDate: matchTraining.value ? sessionDate.value : null
      })
      notice.value = data.notice ?? null
      // Keep looking at the same route if one was open while the batch finished: the final
      // routes have other ids and another order, but the same line.
      const looking = partial.value.find(r => r.id === selectedId.value)
      const same = looking
        ? data.suggestions.find(r => r.geometry.length === looking.geometry.length && r.geometry[0]?.[0] === looking.geometry[0]?.[0]
            && r.geometry[Math.floor(r.geometry.length / 2)]?.[1] === looking.geometry[Math.floor(looking.geometry.length / 2)]?.[1])
        : undefined
      suggestions.value = data.suggestions
      prefs.value = data.prefs
      tab.value = 'suggestions'
      selectedId.value = same?.id ?? data.suggestions[0]?.id ?? null
      return { ok: true }
    } catch (err) {
      // Stopped by the athlete: nothing went wrong, the list is simply the one before. Only when
      // the server says it stopped the run: a run that failed on its own as Stop was pressed
      // keeps its error.
      const stopped = cancelRequest ? await cancelRequest : false
      error.value = stopped ? null : (apiErrorText(err) ?? 'Routes could not be generated. Try again in a moment.')
      // The batch it would have replaced is back: show it the way it was, with a route selected.
      batchRunning.value = false
      tab.value = before.tab
      selectedId.value = before.selectedId
      ensureSelection()
      return { ok: false, error: error.value ?? undefined, cancelled: stopped }
    } finally {
      batchRunning.value = false
      partial.value = []
      clearInterval(timer)
      generating.value = false
      progress.value = null
    }
  }

  /**
   * Stop the running generation. The AI call stops at once, routing between routes; the routes
   * drawn so far go, the suggestions before stay. Also for a run this tab only watches (reload).
   */
  async function cancelGenerate(): Promise<boolean> {
    if (!batchRunning.value || cancelling.value) return false
    cancelling.value = true
    cancelRequest = postCancelRoutes().then(r => r.cancelled, () => false)
    const stopped = await cancelRequest
    // Nothing was running any more (it had just finished or failed): Stop is usable again.
    if (!stopped) cancelling.value = false
    return stopped
  }
  // A run that ended, however it ended, leaves nothing to stop.
  watch(generating, running => {
    if (running) return
    cancelling.value = false
    cancelRequest = null
  })

  function replace(route: PlannedRoute) {
    suggestions.value = suggestions.value.filter(r => r.id !== route.id)
    saved.value = saved.value.filter(r => r.id !== route.id)
    if (route.status === 'saved') saved.value = [route, ...saved.value]
    else suggestions.value = [...suggestions.value, route]
  }

  async function withBusy(id: number, what: RouteBusy, run: () => Promise<void>, fallback: string): Promise<ActionResult> {
    if (busy.value[id]) return { ok: false }
    busy.value = { ...busy.value, [id]: what }
    try {
      await run()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: apiErrorText(err) ?? fallback }
    } finally {
      const { [id]: _done, ...rest } = busy.value
      busy.value = rest
    }
  }

  /** Keep a suggestion. It moves to Saved and stays selected there. */
  const save = (id: number) => withBusy(id, 'save', async () => {
    const { route } = await postSaveRoute(id)
    replace(route)
    tab.value = 'saved'
    selectedId.value = route.id
  }, 'The route could not be saved.')

  // ── Editing a saved route by hand ──
  /** The saved route being edited on the map, or null. */
  const editingId = ref<number | null>(null)
  /** Highlights near it that it does not pass: the athlete's landmarks for dragging. */
  const nearby = ref<RouteHighlight[]>([])
  /** What can be undone and redone per route (this session's edits). */
  const history = ref<Record<number, { canUndo: boolean; canRedo: boolean }>>({})
  const canUndo = (id: number) => !!history.value[id]?.canUndo
  const canRedo = (id: number) => !!history.value[id]?.canRedo

  /** Komoot's highlights could not be loaded while editing: the map says so. */
  const nearbyFailed = ref(false)
  /** Map views whose highlights are loaded while editing (centre and radius, km). */
  let covered: Array<{ lat: number; lng: number; radiusKm: number }> = []

  /**
   * Start editing a route, or (same route, after an undo or redo) refresh the rings along its
   * line. The rings loaded for views stay: only what the line now passes leaves them.
   */
  async function startEdit(id: number) {
    if (editingId.value !== id) {
      nearby.value = []
      covered = []
      nearbyFailed.value = false
    }
    editingId.value = id
    selectedId.value = id
    try {
      const { highlights } = await getNearbyHighlights(id)
      if (editingId.value === id) { mergeNearby(id, highlights); nearbyFailed.value = false }
    } catch (err) {
      if (editingId.value === id) nearbyFailed.value = true
      console.warn('[Routes] nearby highlights not loaded:', err)
    }
  }

  /**
   * Leave edit mode. The edit counts (Done): leaving it any other way than Cancel (another route,
   * a generation, another tab) keeps the changes too, as they are on screen. `confirm` false only
   * for Cancel and for a route that is gone.
   */
  function stopEdit(confirm = true) {
    const id = editingId.value
    editingId.value = null
    nearby.value = []
    covered = []
    nearbyFailed.value = false
    if (confirm && id !== null && saved.value.some(r => r.id === id)) {
      postRouteEditDone(id).catch(err => console.warn('[Routes] edit not confirmed:', err))
    }
  }

  /** Cancel: the route as it was when the edit began, and out of edit mode. */
  const cancelEdit = async (id: number): Promise<ActionResult & { notPutBack?: boolean }> => {
    // Changes made, yet the backend had nothing kept to put back: they were confirmed meanwhile
    // (sent to Garmin from elsewhere), and the athlete is told the line stays.
    const hadChanges = history.value[id]?.canUndo === true
    let notPutBack = false
    const result = await withBusy(id, 'edit', async () => {
      const data = await postRouteEditCancel(id)
      notPutBack = hadChanges && !data.putBack
      putSaved(data.route)
      history.value = { ...history.value, [id]: { canUndo: data.canUndo, canRedo: data.canRedo } }
      if (editingId.value === id) stopEdit(false)
    }, 'The edit could not be cancelled.')
    return { ...result, notPutBack }
  }

  /** Add highlights to the rings, leaving out what the route passes now. */
  function mergeNearby(id: number, highlights: RouteHighlight[]) {
    const route = saved.value.find(r => r.id === id)
    const passed = new Set(route?.highlights.map(h => h.id) ?? [])
    const byId = new Map(nearby.value.filter(h => !passed.has(h.id)).map(h => [h.id, h]))
    for (const h of highlights) if (!passed.has(h.id) && !byId.has(h.id)) byId.set(h.id, h)
    nearby.value = [...byId.values()].slice(0, NEARBY_CAP)
  }

  /** At most this many rings at once: beyond it the map is a carpet of them. */
  const NEARBY_CAP = 600
  /** Komoot is asked for at most this radius (km); a wider view is covered from its centre. */
  const VIEW_RADIUS_MAX_KM = 15

  /**
   * The highlights in the part of the map being looked at while editing, added to the rings, so
   * a route dragged away from where it was still has landmarks around it. A view inside one
   * already loaded is not asked again.
   */
  async function loadNearbyInView(view: { lat: number; lng: number; radiusKm: number }) {
    const id = editingId.value
    if (id === null) return
    const radiusKm = Math.min(view.radiusKm, VIEW_RADIUS_MAX_KM)
    const kmBetween = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
      const r = Math.PI / 180
      return 6371 * Math.hypot((b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r), (b.lat - a.lat) * r)
    }
    if (covered.some(c => kmBetween(c, view) + radiusKm <= c.radiusKm)) return
    covered.push({ lat: view.lat, lng: view.lng, radiusKm })
    try {
      const { highlights } = await getNearbyHighlights(id, { lat: view.lat, lng: view.lng, radiusKm })
      if (editingId.value === id) { mergeNearby(id, highlights); nearbyFailed.value = false }
    } catch (err) {
      covered = covered.filter(c => c.lat !== view.lat || c.lng !== view.lng)
      if (editingId.value === id) nearbyFailed.value = true
      console.warn('[Routes] highlights in view not loaded:', err)
    }
  }

  function putSaved(route: PlannedRoute) {
    saved.value = saved.value.map(r => (r.id === route.id ? route : r))
  }

  /** The line grabbed at `from` and dropped at `to`. */
  const reshape = async (id: number, change: RouteEditChange) => {
    let wasInGarmin = false
    const result = await withBusy(id, 'edit', async () => {
      const data = await postReshapeRoute(id, change)
      putSaved(data.route)
      wasInGarmin = data.wasInGarmin
      history.value = { ...history.value, [id]: { canUndo: data.canUndo, canRedo: data.canRedo } }
      // The rings again: what the line no longer passes becomes a ring, what it now passes leaves.
      if (editingId.value === id) void startEdit(id)
    }, 'The route could not be changed.')
    return { ...result, wasInGarmin }
  }

  /** Ride it the other way round: an edit like any other, so undo puts it back. */
  const reverse = async (id: number) => {
    let wasInGarmin = false
    let changedKm = 0
    const result = await withBusy(id, 'edit', async () => {
      const data = await postReverseRoute(id)
      putSaved(data.route)
      wasInGarmin = data.wasInGarmin
      changedKm = data.changedKm
      history.value = { ...history.value, [id]: { canUndo: data.canUndo, canRedo: data.canRedo } }
      // The rings again: what the line no longer passes becomes a ring, what it now passes leaves.
      if (editingId.value === id) void startEdit(id)
    }, 'The route could not be reversed.')
    return { ...result, wasInGarmin, changedKm }
  }

  /** Undo or redo a hand edit. */
  const stepEdit = (id: number, direction: 'undo' | 'redo') => withBusy(id, 'edit', async () => {
    const data = await postStepRouteEdit(id, direction)
    putSaved(data.route)
    history.value = { ...history.value, [id]: { canUndo: data.canUndo, canRedo: data.canRedo } }
    if (editingId.value === id) void startEdit(id)
  }, direction === 'undo' ? 'The change could not be undone.' : 'The change could not be redone.')

  /** A route's history is gone (sent to Garmin, or deleted): the backend dropped it too. */
  function forgetUndo(id: number) {
    if (!(id in history.value)) return
    const next = { ...history.value }
    delete next[id]
    history.value = next
  }

  /** What the AI made of the last custom wish, for the toast. */
  const reworkSummary = ref<string | null>(null)
  /** The last custom wish was one the planner could not act on: the route was left as it was. */
  const reworkUnchanged = ref(false)
  /** What did not go as planned in the last rework (a service that did not answer), or null. */
  const reworkNotice = ref<string | null>(null)
  /**
   * The route again with one thing changed. A suggestion is replaced where it stands; a saved
   * route stays saved and the new version arrives among the suggestions, selected.
   */
  const rework = (id: number, adjust: RouteAdjustment, wish?: string) => withBusy(id, 'rework', async () => {
    reworkSummary.value = null
    reworkUnchanged.value = false
    reworkNotice.value = null
    stopEdit()
    generating.value = true
    progress.value = { step: 'routing', done: 0, total: 1 }
    const timer = setInterval(() => { void pollProgress() }, PROGRESS_POLL_MS)
    try {
      const { route, summary, unchanged, notice } = await postReworkRoute(id, adjust, adventure.value, wish)
      reworkSummary.value = summary
      reworkNotice.value = notice ?? null
      reworkUnchanged.value = unchanged === true
      if (route.id === id) {
        suggestions.value = suggestions.value.map(r => (r.id === id ? route : r))
      } else {
        suggestions.value = [...suggestions.value, route]
      }
      tab.value = 'suggestions'
      selectedId.value = route.id
    } finally {
      clearInterval(timer)
      generating.value = false
      progress.value = null
    }
  }, 'The route could not be reworked.')

  const remove = (id: number) => withBusy(id, 'delete', async () => {
    await deleteRoute(id)
    forgetUndo(id)
    if (editingId.value === id) stopEdit(false)
    suggestions.value = suggestions.value.filter(r => r.id !== id)
    saved.value = saved.value.filter(r => r.id !== id)
    if (selectedId.value === id) selectedId.value = null
    ensureSelection()
  }, 'The route could not be deleted.')

  /** Save the route as a course in Garmin. Sending also saves it here. */
  const sendToGarmin = async (id: number): Promise<ActionResult & { alreadySent: boolean }> => {
    let alreadySent = false
    const result = await withBusy(id, 'send', async () => {
      const data = await postSendRouteToGarmin(id)
      alreadySent = data.alreadySent
      if (!alreadySent) forgetUndo(id)
      // Sending confirms a hand edit (the backend drops what Cancel would put back): edit mode ends.
      if (editingId.value === id) stopEdit(false)
      replace(data.route)
      tab.value = 'saved'
      selectedId.value = data.route.id
    }, 'Garmin did not accept the route.')
    return { ...result, alreadySent }
  }

  /**
   * Opened from a session on the training card: match that session ('free' is free mode's
   * suggestion, a date a day of the plan). Returns false when there is no such session to match.
   */
  async function useSession(session: string): Promise<boolean> {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(session) ? session : null
    try {
      const found = (await getRouteTraining(date)).training
      if (!found) return false
      sessionDate.value = date
      training.value = found
      matchTraining.value = true
      tab.value = 'suggestions'
      return true
    } catch {
      return false
    }
  }

  // Switching matching off ends a picked day: back to the next session.
  watch(matchTraining, on => {
    if (on || !sessionDate.value) return
    sessionDate.value = null
    getRouteTraining().then(r => { training.value = r.training }).catch(() => { /* keeps the last */ })
  })

  /** A route made for a session, sent to Garmin with that session's workout. */
  const sendWithWorkout = async (id: number): Promise<ActionResult & { day?: string; workoutError?: string | null; workoutWarnings?: string[] }> => {
    let day: string | undefined
    let workoutError: string | null = null
    let workoutWarnings: string[] = []
    const result = await withBusy(id, 'send', async () => {
      const data = await postSendRouteWithWorkout(id)
      day = data.day
      workoutError = data.workoutError
      workoutWarnings = data.workoutWarnings ?? []
      forgetUndo(id)
      if (editingId.value === id) stopEdit(false)
      replace(data.route)
      tab.value = 'saved'
      selectedId.value = data.route.id
    }, 'Garmin did not accept the route.')
    return { ...result, day, workoutError, workoutWarnings }
  }

  /** A route from elsewhere arrives among the saved routes, selected. */
  function arriveImported(route: PlannedRoute) {
    stopEdit()
    saved.value = [route, ...saved.value.filter(r => r.id !== route.id)]
    tab.value = 'saved'
    selectedId.value = route.id
  }

  /** One of the athlete's Garmin courses as a saved route. */
  async function importGarmin(courseId: string, routeType?: RouteType): Promise<ActionResult & { name?: string }> {
    try {
      const { route } = await postImportGarminCourse(courseId, routeType)
      arriveImported(route)
      return { ok: true, name: route.name }
    } catch (err) {
      return { ok: false, error: apiErrorText(err) ?? 'The course could not be imported.' }
    }
  }

  /** A GPX file as a saved route. */
  async function importGpx(file: File, routeType: RouteType): Promise<ActionResult & { name?: string }> {
    try {
      const { route } = await postImportGpx(await file.text(), routeType, file.name)
      arriveImported(route)
      return { ok: true, name: route.name }
    } catch (err) {
      return { ok: false, error: apiErrorText(err) ?? 'The file could not be imported.' }
    }
  }

  /** A saved route renamed by the athlete. A course already in Garmin keeps its old name. */
  const rename = async (id: number, name: string) => {
    let wasInGarmin = false
    const result = await withBusy(id, 'save', async () => {
      const data = await postRenameRoute(id, name)
      putSaved(data.route)
      wasInGarmin = data.wasInGarmin
    }, 'The route could not be renamed.')
    return { ...result, wasInGarmin }
  }

  // ── Surface per point and highlight dates, looked up on demand ──
  /** Routes whose surface lookup was already tried this session (it costs a Garmin call). */
  const surfaceTried = new Set<number>()
  /** Whether a route's surface per point is mostly unknown. */
  // The same rule as the backend's surfaceNeedsFill(): none, mostly unknown, only paved /
  // unpaved while the route's shares know cobbles or gravel (a coarser lookup than it deserves),
  // or not yet Komoot's for the whole line (Garmin's stretches do not tell singletrack).
  const surfaceMissing = (route: PlannedRoute) => {
    const line = route.surfaceLine
    if (!line || line.length !== route.geometry.length || !route.surfaceChecked) return true
    let unknown = 0
    for (const ch of line) if (ch === 'u') unknown++
    if (unknown > line.length / 2) return true
    const finer = (route.surfaces?.cobbles ?? 0) + (route.surfaces?.gravel ?? 0) > 0.01
    return finer && !/[cg]/.test(line)
  }
  /** Fills in the surface per point of a route stored without one, once per session. */
  const surfaceLoading = ref(false)
  async function ensureSurface(id: number) {
    const route = saved.value.find(r => r.id === id) ?? suggestions.value.find(r => r.id === id)
    if (!route || !surfaceMissing(route) || surfaceTried.has(id)) return
    surfaceTried.add(id)
    surfaceLoading.value = true
    try {
      const { route: filled } = await postFillRouteSurface(id)
      // Only when the line is still the one that was measured.
      const update = (r: PlannedRoute) => (r.id === id && r.geometry.length === filled.geometry.length
        ? { ...r, surfaceLine: filled.surfaceLine, surfaceChecked: filled.surfaceChecked, surfaces: filled.surfaces } : r)
      saved.value = saved.value.map(update)
      suggestions.value = suggestions.value.map(update)
    } catch (err) {
      console.warn('[Routes] surface not looked up:', err)
    } finally {
      surfaceLoading.value = false
    }
  }
  // The map draws unpaved dashed and editing shows the surface strip: fill in the surface of
  // the selected route when it was stored without one.
  watch(selectedId, id => { if (id !== null) void ensureSurface(id) }, { immediate: true })

  /**
   * When each highlight was created and last had a tip or photo, and the athlete's latest ride
   * past it, by highlight id.
   */
  const highlightDates = ref<Record<number, HighlightDates>>({})
  /** When each route's dates were last asked for (ms), this session. */
  const datesAsked = new Map<string, number>()
  /**
   * Asked again for a route after this long even when every highlight has dates: a ride synced
   * since (hourly) may have confirmed one, and the app can stay open for days. Komoot's dates are
   * stored for a month on the server, so asking again only re-reads the ride tracks there.
   */
  const DATES_REASK_MS = 60 * 60 * 1000
  async function loadHighlightDates(route: PlannedRoute) {
    if (route.id <= 0) return   // a provisional route of a running batch: not stored yet
    const missing = route.highlights.some(h => h.id > 0 && !(h.id in highlightDates.value))
    const key = `${route.id}:${route.highlights.map(h => h.id).join(',')}`
    const asked = datesAsked.get(key)
    // Every highlight already known (through another route): fresh enough, the clock starts now.
    if (asked === undefined && !missing) { datesAsked.set(key, Date.now()); return }
    if (asked !== undefined && Date.now() - asked < DATES_REASK_MS) return
    datesAsked.set(key, Date.now())
    try {
      const { dates } = await getRouteHighlightDates(route.id)
      highlightDates.value = { ...highlightDates.value, ...dates }
    } catch (err) {
      datesAsked.delete(key)
      console.warn('[Routes] highlight dates not loaded:', err)
    }
  }
  watch(selected, route => { if (route) void loadHighlightDates(route) }, { immediate: true })

  async function setHome(home: RoutePlace | null): Promise<boolean> {
    try {
      prefs.value = (await postRouteHome(home)).prefs
      return true
    } catch {
      return false
    }
  }

  function setTab(next: RouteTab) {
    stopEdit()
    tab.value = next
    ensureSelection()
  }

  return {
    suggestions, saved, prefs, limits, loaded, effortScale,
    start, type, distanceKm, count, wishes, spread, routing, mapLayers, setMapLayers, adventure, staleMonths, hideStale, formFolded, cancelling, cancelGenerate, savedQuery, savedSort, effort, chooseEffort, matchTraining, training, trainingKm,
    generating, progress, error, notice,
    tab, selectedId, busy, visible, selected, reworkSummary, reworkUnchanged, reworkNotice,
    editingId, nearby, nearbyFailed, canUndo, canRedo, startEdit, stopEdit, cancelEdit, reshape, reverse, stepEdit, loadNearbyInView,
    load, generate, save, rework, remove, sendToGarmin, setHome, setTab,
    rename, ensureSurface, surfaceLoading, highlightDates, importGarmin, importGpx,
    sessionDate, useSession, sendWithWorkout, batchRunning, partial
  }
})
