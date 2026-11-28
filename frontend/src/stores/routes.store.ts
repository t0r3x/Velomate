import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  getRoutes, getRouteProgress, postGenerateRoutes, postRouteHome, postSaveRoute, deleteRoute,
  postSendRouteToGarmin, postReworkRoute, apiErrorText
} from '@/api/client'
import type { PlannedRoute, RouteAdjustment, RouteLimits, RoutePlace, RoutePrefs, RouteProgress, RouteType } from '@/types'

/**
 * The route planner: the request form, the current batch of suggestions, the saved routes and
 * which route is selected on the map.
 *
 * It shares nothing with the plan or free-training stores. The planner is a separate view,
 * and a route is not a workout: nothing here feeds the coach, and nothing the coach decides
 * changes a route.
 */
export type RouteTab = 'suggestions' | 'saved'
export type RouteBusy = 'save' | 'send' | 'delete' | 'rework'

interface ActionResult { ok: boolean; error?: string }

const DEFAULT_LIMITS: RouteLimits = { minKm: 10, maxKm: 250, maxCount: 10, maxWishes: 300 }
const PROGRESS_POLL_MS = 1500

export const useRoutesStore = defineStore('routes', () => {
  const suggestions = ref<PlannedRoute[]>([])
  const saved       = ref<PlannedRoute[]>([])
  const prefs       = ref<RoutePrefs>({ home: null, last: null })
  const limits      = ref<RouteLimits>(DEFAULT_LIMITS)
  const loaded      = ref(false)

  // The request form. Lives here, not in the component, so it survives leaving the view.
  const start      = ref<RoutePlace | null>(null)
  const type       = ref<RouteType>('road')
  const distanceKm = ref(60)
  const count      = ref(3)
  const wishes     = ref('')
  /** Adventure mode: steer away from roads already ridden and from the saved routes. */
  const adventure  = ref(false)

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
      if (!loaded.value) {
        // First load: open the form the way it was last used, at home otherwise.
        const last = data.prefs.last
        start.value = last?.start ?? data.prefs.home ?? null
        if (last) { type.value = last.type; distanceKm.value = last.distanceKm; count.value = last.count; adventure.value = last.adventure === true }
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

  /**
   * The route again with one thing changed. A suggestion is replaced where it stands; a saved
   * route stays saved and the new version arrives among the suggestions, selected.
   */
  /** What the AI made of the last custom wish, for the toast. */
  const reworkSummary = ref<string | null>(null)
  const rework = (id: number, adjust: RouteAdjustment, wish?: string) => withBusy(id, 'rework', async () => {
    reworkSummary.value = null
    generating.value = true
    progress.value = { step: 'routing', done: 0, total: 1 }
    const timer = setInterval(() => { void pollProgress() }, PROGRESS_POLL_MS)
    try {
      const { route, summary } = await postReworkRoute(id, adjust, adventure.value, wish)
      reworkSummary.value = summary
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
    tab.value = next
    ensureSelection()
  }

  return {
    suggestions, saved, prefs, limits, loaded,
    start, type, distanceKm, count, wishes, adventure,
    generating, progress, error, notice,
    tab, selectedId, busy, visible, selected, reworkSummary,
    load, generate, save, rework, remove, sendToGarmin, setHome, setTab
  }
})
