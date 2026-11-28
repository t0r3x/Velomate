import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import {
  getRoutes, getRouteProgress, postGenerateRoutes, postRouteHome, postSaveRoute, deleteRoute,
  postSendRouteToGarmin, postReworkRoute, postRouteForm, postReshapeRoute, postReverseRoute, postStepRouteEdit, getNearbyHighlights, apiErrorText,
  type RouteEditChange
} from '@/api/client'
import type { EffortScale, PlannedRoute, RouteAdjustment, RouteEffort, RouteHighlight, RouteLimits, RoutePlace, RoutePrefs, RouteProgress, RouteType } from '@/types'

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

interface ActionResult { ok: boolean; error?: string }

const DEFAULT_LIMITS: RouteLimits = { minKm: 10, maxKm: 250, maxCount: 10, maxWishes: 300 }
/** Before the athlete has chosen: five AI routes, as they asked. */
const DEFAULT_COUNT = 5
/** The form is saved this long after the last change, so dragging a slider is one save. */
const FORM_SAVE_DELAY_MS = 800
const PROGRESS_POLL_MS = 1500

export const useRoutesStore = defineStore('routes', () => {
  const suggestions = ref<PlannedRoute[]>([])
  const saved       = ref<PlannedRoute[]>([])
  const prefs       = ref<RoutePrefs>({ home: null, last: null })
  const limits      = ref<RouteLimits>(DEFAULT_LIMITS)
  /** Distance per effort level for each bike type, from the athlete's own rides. */
  const effortScale = ref<EffortScale | null>(null)
  const loaded      = ref(false)

  // The request form. Lives here, not in the component, so it survives leaving the view.
  const start      = ref<RoutePlace | null>(null)
  const type       = ref<RouteType>('road')
  const distanceKm = ref(60)
  const count      = ref(DEFAULT_COUNT)
  const wishes     = ref('')
  /** Adventure mode: steer away from roads already ridden and from the saved routes. */
  const adventure  = ref(false)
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

  const visible  = computed(() => (tab.value === 'saved' ? saved.value : suggestions.value))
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
      history.value     = data.editHistory ?? {}
      if (!loaded.value) {
        // First load: open the form the way it was left (saved as it changes, generated or
        // not), the last start, home otherwise.
        const last = data.prefs.last
        const form = data.prefs.form ?? (last ? { type: last.type, distanceKm: last.distanceKm, count: last.count, adventure: last.adventure === true } : null)
        start.value = last?.start ?? data.prefs.home ?? null
        if (form) { type.value = form.type; distanceKm.value = form.distanceKm; count.value = form.count; adventure.value = form.adventure }
        effort.value = data.prefs.form?.effort ?? null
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
    if (!effort.value) return
    const target = levelsFor(t)?.find(l => l.level === effort.value)?.targetKm
    if (target != null) distanceKm.value = target
  })

  watch(distanceKm, km => {
    const levels = levelsFor(type.value)
    if (!effort.value || !levels) return
    const i = levels.findIndex(l => l.level === effort.value)
    const low = i > 0 ? levels[i - 1].maxKm ?? 0 : 0
    const high = levels[i]?.maxKm ?? Infinity
    if (!(Number(km) > low && Number(km) <= high)) effort.value = null
  })

  watch([type, distanceKm, count, adventure, effort], () => {
    if (!loaded.value) return
    if (formTimer) clearTimeout(formTimer)
    formTimer = setTimeout(() => {
      const km = Number(distanceKm.value)
      if (!Number.isFinite(km) || km < limits.value.minKm || km > limits.value.maxKm) return
      postRouteForm({ type: type.value, distanceKm: km, count: count.value, adventure: adventure.value, effort: effort.value })
        .then(r => { prefs.value = r.prefs })
        .catch(err => console.warn('[Routes] form not saved:', err))
    }, FORM_SAVE_DELAY_MS)
  })

  async function pollProgress(): Promise<boolean> {
    try {
      const data = await getRouteProgress()
      progress.value = data.progress
      return data.progress !== null
    } catch {
      return true
    }
  }

  /** A generation this tab did not start (reload mid-run): show it, then pick up its result. */
  async function watchRunningGeneration() {
    generating.value = true
    while (await pollProgress()) await new Promise(r => setTimeout(r, PROGRESS_POLL_MS))
    generating.value = false
    progress.value = null
    await load()
  }

  async function generate(): Promise<ActionResult> {
    if (!start.value || generating.value) return { ok: false }
    // The suggestions take over the screen: an edit of a saved route ends, or its keys would
    // keep acting on a route that is no longer shown.
    stopEdit()
    generating.value = true
    error.value = null
    notice.value = null
    progress.value = { step: adventure.value ? 'history' : 'highlights' }
    const timer = setInterval(() => { void pollProgress() }, PROGRESS_POLL_MS)
    try {
      const data = await postGenerateRoutes({
        start: start.value, distanceKm: distanceKm.value, type: type.value, count: count.value, wishes: wishes.value,
        adventure: adventure.value
      })
      notice.value = data.notice ?? null
      suggestions.value = data.suggestions
      prefs.value = data.prefs
      tab.value = 'suggestions'
      selectedId.value = data.suggestions[0]?.id ?? null
      return { ok: true }
    } catch (err) {
      error.value = apiErrorText(err) ?? 'Routes could not be generated. Try again in a moment.'
      return { ok: false, error: error.value }
    } finally {
      clearInterval(timer)
      generating.value = false
      progress.value = null
    }
  }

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

  function stopEdit() {
    editingId.value = null
    nearby.value = []
    covered = []
    nearbyFailed.value = false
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
  /**
   * The route again with one thing changed. A suggestion is replaced where it stands; a saved
   * route stays saved and the new version arrives among the suggestions, selected.
   */
  const rework = (id: number, adjust: RouteAdjustment, wish?: string) => withBusy(id, 'rework', async () => {
    reworkSummary.value = null
    reworkUnchanged.value = false
    stopEdit()
    generating.value = true
    progress.value = { step: 'routing', done: 0, total: 1 }
    const timer = setInterval(() => { void pollProgress() }, PROGRESS_POLL_MS)
    try {
      const { route, summary, unchanged } = await postReworkRoute(id, adjust, adventure.value, wish)
      reworkSummary.value = summary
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
    if (editingId.value === id) stopEdit()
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
      replace(data.route)
      tab.value = 'saved'
      selectedId.value = data.route.id
    }, 'Garmin did not accept the route.')
    return { ...result, alreadySent }
  }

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
    start, type, distanceKm, count, wishes, adventure, effort, chooseEffort,
    generating, progress, error, notice,
    tab, selectedId, busy, visible, selected, reworkSummary, reworkUnchanged,
    editingId, nearby, nearbyFailed, canUndo, canRedo, startEdit, stopEdit, reshape, reverse, stepEdit, loadNearbyInView,
    load, generate, save, rework, remove, sendToGarmin, setHome, setTab
  }
})
