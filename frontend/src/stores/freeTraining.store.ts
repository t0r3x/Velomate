import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import {
  getFreeTraining,
  postFreeTrainingRefresh,
  postFreeTrainingDismiss,
  postFreeTrainingCancel,
  postFreeTrainingSync,
  postPauseTraining,
  postResumeTraining
} from '@/api/client'
import { useAuthStore } from '@/stores/auth.store'
import { REFRESH_POLL_ATTEMPTS, POLL_HARD_CAP } from '@/utils'
import { createPollCanceller } from '@/utils/pollCanceller'
import type { FreeSuggestion, FreeState, RefreshOutcome, RefreshStep, SyncResult } from '@/types'

/**
 * Free training mode: one dateless "next workout" suggestion instead of the 14-day plan.
 * Deliberately mirrors recommendation.store's state machine and method names — the two
 * modes swap out one card in the dashboard, so keeping their shapes aligned means the
 * surrounding components behave identically whichever mode is active.
 */
export const useFreeTrainingStore = defineStore('freeTraining', () => {
  const state        = ref<FreeState>('loading')
  const suggestion   = ref<FreeSuggestion | null>(null)
  const history      = ref<FreeSuggestion[]>([])
  const stale        = ref(false)
  const errorMessage = ref('')
  const pausedSince  = ref<string | null>(null)
  const pauseReason  = ref<string | null>(null)
  /** True while a background AI regen (triggered by refresh/dismiss/resume/sync) is in
   *  flight — drives a small inline indicator instead of blanking the whole card. */
  const indicatorPolls = ref(0)
  /** A count, not a flag: see recommendation.store. */
  const isRegenerating = computed(() => indicatorPolls.value > 0)
  /** Which half of an explicit refresh is running — see recommendation.store. */
  const refreshStep = ref<RefreshStep | null>(null)
  const canceller = createPollCanceller()

  /** A Rest suggestion is real advice, but there is no workout file to push to Garmin. */
  const isSyncable = computed(() =>
    !!suggestion.value && suggestion.value.workoutType !== 'Rest'
  )

  const canSync = computed(() =>
    useAuthStore().isLoggedIn && isSyncable.value && state.value === 'loaded'
  )

  const isSynced = computed(() => suggestion.value?.status === 'synced')

  function applyPayload(data: any) {
    suggestion.value = data.suggestion
    history.value    = Array.isArray(data.history) ? data.history : []
    stale.value      = !!data.stale
    state.value      = 'loaded'
  }

  /** Load the stored suggestion — no AI call. */
  async function fetchCached() {
    // Same as the plan store: a re-fetch keeps the suggestion on screen instead of flashing
    // the loading state over it.
    const hadSuggestion = state.value === 'loaded' && suggestion.value != null
    if (!hadSuggestion) state.value = 'loading'
    try {
      const data = await getFreeTraining()
      if ('notConfigured' in data) { state.value = 'not-configured'; return }
      // A replacement being generated (just after a dismiss) is not the first-suggestion intro.
      if ('noSuggestion' in data) {
        // A replacement being generated (just after a dismiss): keep what is on screen, or
        // show loading, but never the first-suggestion intro.
        if (data.regenerating) { if (!hadSuggestion) state.value = 'loading'; return }
        state.value = 'no-suggestion'
        return
      }
      if ('paused' in data) {
        pausedSince.value = data.pausedSince
        pauseReason.value = data.pauseReason ?? null
        suggestion.value  = null
        state.value       = 'paused'
        return
      }
      applyPayload(data)
    } catch (err) {
      console.error('[FreeTraining] fetchCached failed:', err)
      if (hadSuggestion) return
      errorMessage.value = 'Failed to connect to backend.'
      state.value = 'error'
    }
  }

  /**
   * Ask the AI for a new suggestion — also the "generate my first one" path. When a
   * suggestion already exists, the backend syncs Garmin, starts the AI in the background
   * and responds with the current one (`regenerating: true`) — so this only shows the full
   * loading state for the very first suggestion.
   *
   * Resolves only once the new suggestion is in (or the attempt is over), so the card can
   * keep one continuous busy state — see recommendation.store's refresh().
   */
  async function refresh(): Promise<RefreshOutcome> {
    const isFirstGeneration = state.value !== 'loaded'
    // A suggestion on screen stays there when the refresh fails: the caller's toast reports it.
    const hadSuggestion = !isFirstGeneration && suggestion.value != null
    if (isFirstGeneration) state.value = 'loading'
    refreshStep.value = 'garmin'
    errorMessage.value = ''
    const epoch = canceller.epoch
    try {
      const result = await postFreeTrainingRefresh()
      // Cancelled during the Garmin step: the AI run started after the cancel went out.
      if (canceller.epoch !== epoch) {
        if (result.regenerating) await postFreeTrainingCancel().catch(() => undefined)
        return 'cancelled'
      }
      applyPayload(result)
      if (!result.regenerating) return 'changed'
      refreshStep.value = 'ai'
      return await pollForUpdate(result.suggestion?.generatedAt, REFRESH_POLL_ATTEMPTS, true, true)
    } catch (err: unknown) {
      console.error('[FreeTraining] refresh failed:', err)
      const e = err as { details?: string; message?: string }
      errorMessage.value = e.details || e.message || 'Failed to get a suggestion.'
      if (!hadSuggestion) state.value = 'error'
      return 'failed'
    } finally {
      refreshStep.value = null
    }
  }

  /**
   * "Not this one" — reject the current suggestion and ask for another. Recorded
   * separately from a plain refresh so the AI learns what this athlete turns down.
   */
  async function dismiss(): Promise<'ok' | 'failed'> {
    try {
      const result = await postFreeTrainingDismiss()
      applyPayload(result)
      if (result.regenerating) pollForUpdate(result.suggestion?.generatedAt, 20, true)
      return 'ok'
    } catch (err) {
      console.error('[FreeTraining] dismiss failed:', err)
      await fetchCached()
      return 'failed'
    }
  }

  /**
   * Stop the update that is running, whatever started it. The backend aborts the AI call and
   * writes nothing (after a dismiss the dismissed suggestion comes back); the polls end at once.
   */
  async function cancel() {
    canceller.cancel()
    try { await postFreeTrainingCancel() } catch (err) { console.error('[FreeTraining] cancel failed:', err) }
    await fetchCached()
  }

  /**
   * Push the suggestion to Garmin. The backend stamps it with today's date — the day the
   * button was pressed — which becomes the workout name and its calendar slot.
   */
  async function syncWorkout(): Promise<SyncResult | null> {
    try {
      const result = await postFreeTrainingSync()
      applyPayload(result)
      return result
    } catch (err) {
      console.error('[FreeTraining] syncWorkout failed:', err)
      return null
    }
  }

  // Pause/resume are mode-agnostic on the backend (/api/training/*); free mode just needs
  // its own copy of the resulting UI state, since it owns the card while it is active.
  async function pauseTraining(reason?: string): Promise<boolean> {
    try {
      const result = await postPauseTraining(reason)
      pausedSince.value = result.pausedSince
      pauseReason.value = result.pauseReason ?? null
      suggestion.value  = null
      state.value       = 'paused'
      return true
    } catch (err) {
      console.error('[FreeTraining] pauseTraining failed:', err)
      return false
    }
  }

  async function resumeTraining(): Promise<boolean> {
    try {
      const result = await postResumeTraining()
      pausedSince.value = null
      pauseReason.value = null
      // Shows the pre-pause suggestion immediately; the pause-aware regen runs in the background.
      await fetchCached()
      if (result.regenerating) pollForUpdate(suggestion.value?.generatedAt, 20, true)
      return true
    } catch (err) {
      console.error('[FreeTraining] resumeTraining failed:', err)
      state.value = 'error'
      return false
    }
  }

  /**
   * Poll silently until the stored suggestion changes. Called both for a *confirmed* regen
   * (the backend said `regenerating: true` after refresh/dismiss/resume/activity-sync) and
   * speculatively on every dashboard mount, in case the server's own startup/hourly
   * auto-check is regenerating independently with no other way to signal the frontend. Only
   * the confirmed case shows `isRegenerating` — the speculative mount-time check has no
   * evidence anything is actually happening, so it must stay invisible or the banner would
   * flash on every single startup.
   *
   * 'changed' means a different workout type; the same type again is 'unchanged', which the
   * card reports as the AI standing by it. `detectFailure`: see recommendation.store.
   */
  async function pollForUpdate(
    knownGeneratedAt: string | undefined,
    maxAttempts = 20,
    showIndicator = false,
    detectFailure = false
  ): Promise<RefreshOutcome> {
    const previousType = suggestion.value?.workoutType
    const epoch = canceller.epoch
    if (showIndicator) indicatorPolls.value++
    try {
      // maxAttempts counts only polls with nothing in flight; see POLL_HARD_CAP.
      let idle = 0
      /** Set once a new suggestion has arrived, kept while a follow-up run is still going. */
      let arrived: RefreshOutcome | null = null
      for (let i = 0; i < POLL_HARD_CAP && idle < maxAttempts; i++) {
        await canceller.nap(4000)
        if (canceller.epoch !== epoch) return 'cancelled'
        try {
          const data = await getFreeTraining()
          if ('notConfigured' in data || 'paused' in data) return arrived ?? 'failed'
          // Right after a dismiss there is briefly no current suggestion: the old one is
          // dismissed and the replacement not yet written. That is waiting, not failure.
          const busy = (data as { regenerating?: boolean }).regenerating === true
          if ('noSuggestion' in data) {
            if (busy) continue
            // Nothing coming: show the honest empty state, not the dismissed suggestion.
            await fetchCached()
            return 'failed'
          }
          if (data.suggestion?.generatedAt !== knownGeneratedAt) {
            applyPayload(data)
            knownGeneratedAt = data.suggestion?.generatedAt
            arrived = data.suggestion?.workoutType === previousType ? 'unchanged' : 'changed'
          }
          // A change made while a run was going queues one more run that sees it: the suggestion
          // that just arrived predates it, so keep waiting for that one (see recommendation.store).
          if (!busy) {
            if (arrived) return arrived
            if (detectFailure) return 'failed'
            idle++
          }
        } catch { idle++ /* poll errors count as idle, or a dead backend would be polled for 10 min */ }
      }
      return arrived ?? 'timeout'
    } finally {
      if (showIndicator) indicatorPolls.value--
    }
  }

  return {
    state,
    suggestion,
    history,
    stale,
    errorMessage,
    pausedSince,
    pauseReason,
    isRegenerating,
    refreshStep,
    isSyncable,
    isSynced,
    canSync,
    fetchCached,
    pollForUpdate,
    refresh,
    cancel,
    dismiss,
    syncWorkout,
    pauseTraining,
    resumeTraining
  }
})
