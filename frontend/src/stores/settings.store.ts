import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { UiTheme, TrendHidden, TrendView, GoalEvent } from '@/types'
import {
  getGeminiKeyStatus,
  postGeminiKey,
  deleteGeminiKey,
  postGeminiModel,
  postGeminiModelFallback,
  postTrendCollapsed,
  postTrendHidden,
  postTrendView,
  postPreferredDays,
  postInactivityPauseDays,
  postInstantScoreOnNewActivity,
  postFreeTrainingMode,
  postSetupComplete,
  postTheme,
  postGoalEvent
} from '@/api/client'

const THEME_CACHE_KEY = 'velomate.theme'

/** Must match the html[data-theme='…'] blocks in style.css and UI_THEMES in server.ts. */
const THEME_IDS: UiTheme[] = ['slate', 'light', 'midnight', 'mintberry']

/**
 * The database is the source of truth, but it is a round trip away and the theme has to
 * be on the very first paint or the app visibly flashes from one palette to the other.
 * So the chosen theme is mirrored to localStorage purely as a paint-time cache: it is
 * read before anything renders and overwritten the moment the real value arrives.
 */
/** Exposed for main.ts, which needs the cached value before any store exists. */
export function readCachedThemeForBoot(): UiTheme {
  return readCachedTheme()
}

function readCachedTheme(): UiTheme {
  const cached = localStorage.getItem(THEME_CACHE_KEY) as UiTheme | null
  return cached && THEME_IDS.includes(cached) ? cached : 'slate'
}

/** Themes are selected by attribute; the CSS does the rest. */
export function applyTheme(next: UiTheme) {
  document.documentElement.dataset.theme = next
  localStorage.setItem(THEME_CACHE_KEY, next)
}

export const useSettingsStore = defineStore('settings', () => {
  const loaded              = ref(false)
  const geminiConfigured    = ref(false)
  const setupComplete       = ref(false)
  const maskedKey           = ref<string | null>(null)
  const preferredLongRideDays = ref<string[]>([])
  const geminiModel         = ref('gemini-4-hydrogen')
  const geminiModelFallback = ref(true)
  const geminiLastModel     = ref<string | null>(null)
  const trendCollapsed      = ref(false)
  const trendHidden         = ref<TrendHidden>({ lines: [], zones: [], rows: [] })
  const trendView           = ref<TrendView>({ range: '6m', from: null, to: null, table: false })
  const inactivityPauseDays = ref(14)
  const instantScoreOnNewActivity = ref(true)
  const freeTrainingMode          = ref(false)
  const theme                     = ref<UiTheme>(readCachedTheme())
  const mintberryUnlocked         = ref(false)
  const goalEvent                 = ref<GoalEvent | null>(null)

  async function init() {
    if (loaded.value) return
    try {
      const data = await getGeminiKeyStatus()
      geminiConfigured.value      = data.hasKey
      setupComplete.value         = data.setupComplete
      maskedKey.value             = data.hasKey ? data.maskedKey : null
      preferredLongRideDays.value = Array.isArray(data.preferredLongRideDays) ? data.preferredLongRideDays : []
      geminiModel.value           = data.geminiModel || 'gemini-4-hydrogen'
      geminiModelFallback.value   = data.geminiModelFallback ?? true
      geminiLastModel.value       = data.geminiLastModel ?? null
      trendCollapsed.value        = data.trendCollapsed ?? false
      trendHidden.value           = data.trendHidden ?? { lines: [], zones: [], rows: [] }
      trendView.value             = data.trendView ?? { range: '6m', from: null, to: null, table: false }
      inactivityPauseDays.value   = data.inactivityPauseDays ?? 14
      instantScoreOnNewActivity.value = data.instantScoreOnNewActivity ?? true
      freeTrainingMode.value      = data.freeTrainingMode ?? false
      theme.value                 = data.uiTheme ?? 'slate'
      mintberryUnlocked.value     = data.mintberryUnlocked ?? false
      goalEvent.value             = data.goalEvent ?? null
      applyTheme(theme.value)
    } catch (err) {
      console.warn('[Settings] init failed (backend offline?):', err)
    } finally {
      loaded.value = true
    }
  }

  /**
   * Optimistic writes per field, counted. A reload (after every generation, see AppHeader) may
   * have been read on the server before such a write landed: a field written since it started
   * keeps the athlete's value instead of snapping back to the one in that response.
   */
  const writes = { trendCollapsed: 0, trendHidden: 0, trendView: 0, theme: 0 }

  /** Reload settings without resetting the loaded flag (used after save). */
  async function reload() {
    const before = { ...writes }
    try {
      const data = await getGeminiKeyStatus()
      geminiConfigured.value      = data.hasKey
      setupComplete.value         = data.setupComplete
      maskedKey.value             = data.hasKey ? data.maskedKey : null
      preferredLongRideDays.value = Array.isArray(data.preferredLongRideDays) ? data.preferredLongRideDays : []
      geminiModel.value           = data.geminiModel || 'gemini-4-hydrogen'
      geminiModelFallback.value   = data.geminiModelFallback ?? true
      geminiLastModel.value       = data.geminiLastModel ?? null
      if (writes.trendCollapsed === before.trendCollapsed) trendCollapsed.value = data.trendCollapsed ?? false
      if (writes.trendHidden === before.trendHidden) trendHidden.value = data.trendHidden ?? { lines: [], zones: [], rows: [] }
      if (writes.trendView === before.trendView) trendView.value = data.trendView ?? { range: '6m', from: null, to: null, table: false }
      inactivityPauseDays.value   = data.inactivityPauseDays ?? 14
      instantScoreOnNewActivity.value = data.instantScoreOnNewActivity ?? true
      freeTrainingMode.value      = data.freeTrainingMode ?? false
      if (writes.theme === before.theme) {
        theme.value = data.uiTheme ?? 'slate'
        applyTheme(theme.value)
      }
      mintberryUnlocked.value     = data.mintberryUnlocked || mintberryUnlocked.value
      goalEvent.value             = data.goalEvent ?? null
    } catch (err) {
      console.warn('[Settings] reload failed:', err)
    }
  }

  async function saveAll(apiKey: string, model: string, modelFallback: boolean): Promise<boolean> {
    try {
      const modelChanged = model !== geminiModel.value
      await postGeminiModel(model)
      await postGeminiModelFallback(modelFallback)
      if (apiKey.trim()) {
        await postGeminiKey(apiKey.trim())
      }
      await reload()
      // The last plan's model was a choice, not a fallback, once the athlete picks another one:
      // without this the header said the fallback took over until the next plan arrived.
      if (modelChanged) geminiLastModel.value = null
      return true
    } catch (err) {
      console.error('[Settings] saveAll failed:', err)
      return false
    }
  }

  /** Applied immediately; reverted if the write fails. */
  async function saveTrendCollapsed(next: boolean): Promise<boolean> {
    writes.trendCollapsed++
    const previous = trendCollapsed.value
    trendCollapsed.value = next
    try {
      await postTrendCollapsed(next)
      return true
    } catch (err) {
      console.error('[Settings] saveTrendCollapsed failed:', err)
      trendCollapsed.value = previous
      return false
    }
  }

  /** Applied immediately (the chart reacts at once); reverted if the write fails. */
  async function saveTrendHidden(next: TrendHidden): Promise<boolean> {
    writes.trendHidden++
    const previous = trendHidden.value
    trendHidden.value = next
    try {
      await postTrendHidden(next)
      return true
    } catch (err) {
      console.error('[Settings] saveTrendHidden failed:', err)
      trendHidden.value = previous
      return false
    }
  }

  /** Applied immediately (the chart reacts at once); reverted if the write fails. */
  async function saveTrendView(next: TrendView): Promise<boolean> {
    writes.trendView++
    const previous = trendView.value
    trendView.value = next
    try {
      await postTrendView(next)
      return true
    } catch (err) {
      console.error('[Settings] saveTrendView failed:', err)
      trendView.value = previous
      return false
    }
  }

  async function saveInactivityPauseDays(days: number): Promise<boolean> {
    try {
      await postInactivityPauseDays(days)
      inactivityPauseDays.value = days
      return true
    } catch (err) {
      console.error('[Settings] saveInactivityPauseDays failed:', err)
      return false
    }
  }

  async function saveInstantScoreOnNewActivity(enabled: boolean): Promise<boolean> {
    try {
      await postInstantScoreOnNewActivity(enabled)
      instantScoreOnNewActivity.value = enabled
      return true
    } catch (err) {
      console.error('[Settings] saveInstantScoreOnNewActivity failed:', err)
      return false
    }
  }

  /**
   * Switch between the 14-day AI plan and free training mode. The backend keeps both
   * artefacts side by side, so flipping this never destroys the other mode's data.
   */
  /** Applied immediately so the choice is visible while the write is in flight. */
  async function saveTheme(next: UiTheme): Promise<boolean> {
    writes.theme++
    const previous = theme.value
    theme.value = next
    applyTheme(next)
    try {
      await postTheme(next)
      if (next === 'mintberry') mintberryUnlocked.value = true
      return true
    } catch (err) {
      console.error('[Settings] saveTheme failed:', err)
      theme.value = previous
      applyTheme(previous)
      return false
    }
  }

  async function saveFreeTrainingMode(enabled: boolean): Promise<boolean> {
    try {
      await postFreeTrainingMode(enabled)
      freeTrainingMode.value = enabled
      return true
    } catch (err) {
      console.error('[Settings] saveFreeTrainingMode failed:', err)
      return false
    }
  }

  /**
   * Sets or clears the goal event. The server re-plans when it changed; the result carries the
   * free-mode warning (a synced suggestion replaced). Throws with the server's message on a 400.
   */
  async function saveGoalEvent(next: GoalEvent | null) {
    const res = await postGoalEvent(next)
    goalEvent.value = res.goalEvent
    return res
  }

  async function disconnectGemini(): Promise<boolean> {
    try {
      await deleteGeminiKey()
      geminiConfigured.value = false
      maskedKey.value        = null
      return true
    } catch (err) {
      console.error('[Settings] disconnectGemini failed:', err)
      return false
    }
  }

  async function savePreferredDays(days: string[]): Promise<boolean> {
    try {
      await postPreferredDays(days)
      preferredLongRideDays.value = days
      return true
    } catch (err) {
      console.error('[Settings] savePreferredDays failed:', err)
      return false
    }
  }

  async function markSetupComplete() {
    try {
      await postSetupComplete()
      setupComplete.value = true
    } catch (err) {
      console.warn('[Settings] markSetupComplete failed:', err)
    }
  }

  return {
    loaded,
    geminiConfigured,
    setupComplete,
    maskedKey,
    preferredLongRideDays,
    geminiModel,
    geminiModelFallback,
    geminiLastModel,
    trendCollapsed,
    trendHidden,
    trendView,
    saveTrendView,
    inactivityPauseDays,
    instantScoreOnNewActivity,
    freeTrainingMode,
    theme,
    mintberryUnlocked,
    goalEvent,
    saveGoalEvent,
    init,
    reload,
    saveAll,
    disconnectGemini,
    savePreferredDays,
    saveInactivityPauseDays,
    saveInstantScoreOnNewActivity,
    saveTrendCollapsed,
    saveTrendHidden,
    saveFreeTrainingMode,
    saveTheme,
    markSetupComplete
  }
})
