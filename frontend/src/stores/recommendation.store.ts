import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import {
  getRecommendation,
  postRefreshRecommendation,
  postCancelRecommendation,
  postSkipToday,
  postReschedule,
  postSyncWorkouts,
  postPauseTraining,
  postResumeTraining,
  apiErrorStatus,
  apiErrorText
} from '@/api/client'
import { useClock } from '@/composables/useClock'
import { useAuthStore } from '@/stores/auth.store'
import { isoDate, REFRESH_POLL_ATTEMPTS, POLL_HARD_CAP } from '@/utils'
import { createPollCanceller } from '@/utils/pollCanceller'
import type { Recommendation, RecState, RefreshOutcome, RefreshStep, SyncResult } from '@/types'

/** Workout types that become a Garmin workout (SYNCABLE_TYPES in the backend's workout.service). */
const SYNCABLE_TYPES = ['Sprint', 'VO2Max', 'Threshold', 'Tempo', 'LongRide']

/** How a plan change (skip, move) went; `error` is the backend's own words, when it gave any. */
export interface PlanChangeResult { ok: boolean; error: string | null }

/** How a workout sync went. `nothingToSync`: nothing planned this week (a notice, not a failure). */
export type SyncOutcome =
  | { ok: true; result: SyncResult }
  | { ok: false; nothingToSync: boolean; error: string | null }

export const useRecommendationStore = defineStore('recommendation', () => {
  const state          = ref<RecState>('loading')
  const recommendation = ref<Recommendation | null>(null)
  const errorMessage   = ref('')
  const pausedSince    = ref<string | null>(null)
  const pauseReason    = ref<string | null>(null)
  /** True while a background AI regen (triggered by refresh/skip/reschedule/resume/sync) is
   *  in flight — drives a small inline indicator instead of blanking the whole card. */
  const indicatorPolls = ref(0)
  /** A count, not a flag: with two polls running (a check-in, then a rating), the first one to end
   *  must not switch the indicator off while the other is still waiting. */
  const isRegenerating = computed(() => indicatorPolls.value > 0)
  /** Which half of an explicit refresh is running: the Garmin sync the backend does first,
   *  then the AI. Null outside a refresh. Lets the card say what it is waiting on. */
  const refreshStep = ref<RefreshStep | null>(null)
  const canceller = createPollCanceller()

  /**
   * Something the sync would send: a planned workout (not Rest) from today to today+6, local
   * dates as buildWeekWindow() uses. The backend sends exactly these and answers 409 without any.
   */
  const { today } = useClock()
  const hasSyncableWorkout = computed(() => {
    const from = today.value
    const end = new Date(from + 'T12:00:00')
    end.setDate(end.getDate() + 6)
    const to = isoDate(end)
    return recommendation.value?.weeklyPlan?.some(e =>
      e.status === 'planned' && SYNCABLE_TYPES.includes(e.type) && e.date >= from && e.date <= to
    ) ?? false
  })

  const canSync = computed(() =>
    useAuthStore().isLoggedIn && hasSyncableWorkout.value && state.value === 'loaded'
  )

  /** Load cached plan from DB — no AI call. */
  async function fetchCached() {
    // Re-fetching while a plan is on screen keeps it there. Dropping to 'loading' made the
    // card flash "Updating AI Training Plan…" for seconds on every launch, right after the
    // dashboard's own Garmin sync re-fetched a plan that was already showing.
    const hadPlan = state.value === 'loaded' && recommendation.value != null
    if (!hadPlan) state.value = 'loading'
    try {
      const data = await getRecommendation()
      if ('notConfigured' in data) { state.value = 'not-configured'; return }
      if ('noData' in data)        { state.value = 'no-plan';        return }
      if ('paused' in data) {
        pausedSince.value    = data.pausedSince
        pauseReason.value    = data.pauseReason ?? null
        recommendation.value = null
        state.value          = 'paused'
        return
      }
      recommendation.value = data as Recommendation
      state.value = 'loaded'
    } catch (err) {
      console.error('[Recommendation] fetchCached failed:', err)
      if (hadPlan) return   // a failed background re-fetch keeps the plan that is showing
      errorMessage.value = 'Failed to connect to backend.'
      state.value = 'error'
    }
  }

  /**
   * Force-regenerate via AI. When a plan already exists, the backend syncs Garmin, starts
   * the AI in the background and responds with the current plan (`regenerating: true`) —
   * so this only shows the full loading state for the very first plan.
   *
   * Resolves only once the whole thing is over, new plan included, so the caller can keep
   * one continuous busy state and say how it ended. Without that, the button stopped
   * spinning after the Garmin step — exactly when the slow part was starting.
   */
  async function refresh(): Promise<RefreshOutcome> {
    const isFirstGeneration = state.value !== 'loaded'
    // A plan on screen stays there when the refresh fails: the caller's toast reports it.
    const hadPlan = !isFirstGeneration && recommendation.value != null
    if (isFirstGeneration) state.value = 'loading'
    refreshStep.value = 'garmin'
    errorMessage.value = ''
    const epoch = canceller.epoch
    try {
      const result = await postRefreshRecommendation()
      // Cancelled during the Garmin step: the AI run started after the cancel went out.
      if (canceller.epoch !== epoch) {
        if (result.regenerating) await postCancelRecommendation().catch(() => undefined)
        return 'cancelled'
      }
      recommendation.value = result
      state.value = 'loaded'
      if (!result.regenerating) return 'changed'
      refreshStep.value = 'ai'
      return await pollForUpdate(result.generatedAt, REFRESH_POLL_ATTEMPTS, true, true)
    } catch (err: unknown) {
      console.error('[Recommendation] refresh failed:', err)
      const e = err as { details?: string; message?: string }
      errorMessage.value = e.details || e.message || 'Failed to get recommendation.'
      if (!hadPlan) state.value = 'error'
      return 'failed'
    } finally {
      refreshStep.value = null
    }
  }

  async function skipToday(date?: string): Promise<PlanChangeResult> {
    try {
      const result = await postSkipToday(date)
      recommendation.value = result
      state.value = 'loaded'
      if (result.regenerating) pollForUpdate(result.generatedAt, 20, true)
      return { ok: true, error: null }
    } catch (err) {
      console.error('[Recommendation] skipToday failed:', err)
      // 400 for a rest day, 409 when the day is no longer planned (a sync just completed it).
      await fetchCached()
      return { ok: false, error: apiErrorText(err) }
    }
  }

  async function reschedule(fromDate: string, toDate: string): Promise<PlanChangeResult> {
    if (fromDate === toDate) return { ok: false, error: null }
    try {
      const result = await postReschedule(fromDate, toDate)
      recommendation.value = result
      state.value = 'loaded'
      if (result.regenerating) pollForUpdate(result.generatedAt, 20, true)
      return { ok: true, error: null }
    } catch (err) {
      console.error('[Recommendation] reschedule failed:', err)
      // 409 when either day is no longer planned.
      await fetchCached()
      return { ok: false, error: apiErrorText(err) }
    }
  }

  /**
   * Poll GET /api/recommendation silently in the background until `generatedAt` changes.
   * Called both for a *confirmed* regen (the backend said `regenerating: true` after
   * refresh/skip/reschedule/resume/activity-sync) and speculatively on every dashboard
   * mount, in case the server's own startup/hourly auto-check is regenerating independently
   * with no other way to signal the frontend. Only the confirmed case shows `isRegenerating`
   * — the speculative mount-time check has no evidence anything is actually happening, so
   * it must stay invisible or the banner would flash on every single startup.
   *
   * `detectFailure` ends the poll as soon as the backend reports nothing in flight while
   * the plan is unchanged — the generation finished without writing, i.e. it failed. Only
   * for a generation known to be running already (an explicit refresh): the speculative
   * mount-time poll is waiting for one that may not have started yet.
   */
  async function pollForUpdate(
    knownGeneratedAt: string | undefined,
    maxAttempts = 20,
    showIndicator = false,
    detectFailure = false
  ): Promise<RefreshOutcome> {
    const epoch = canceller.epoch
    if (showIndicator) indicatorPolls.value++
    try {
      // maxAttempts counts only polls with nothing in flight; see POLL_HARD_CAP.
      let idle = 0
      /** Set once a new plan has arrived: the outcome, kept while a follow-up run is still going. */
      let arrived: RefreshOutcome | null = null
      for (let i = 0; i < POLL_HARD_CAP && idle < maxAttempts; i++) {
        await canceller.nap(4000)
        if (canceller.epoch !== epoch) return 'cancelled'
        try {
          const data = await getRecommendation()
          if ('notConfigured' in data || 'noData' in data || 'paused' in data) return arrived ?? 'failed'
          const rec = data as Recommendation
          if (rec.generatedAt !== knownGeneratedAt) {
            recommendation.value = rec
            state.value = 'loaded'
            knownGeneratedAt = rec.generatedAt
            arrived = rec.changedEntries?.length ? 'changed' : (arrived ?? 'unchanged')
          }
          // A change made while a run was going (a check-in, a rating, a skip) queues one more run
          // that sees it: the plan that just arrived predates it, so keep waiting for that one.
          if (rec.regenerating !== true) {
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

  /**
   * Stop the update that is running, whatever started it. The backend aborts the AI call and
   * writes nothing (after a dismiss the dismissed suggestion comes back); the polls end at once.
   */
  async function cancel() {
    canceller.cancel()
    try { await postCancelRecommendation() } catch (err) { console.error('[Recommendation] cancel failed:', err) }
    await fetchCached()
  }

  async function pauseTraining(reason?: string): Promise<boolean> {
    try {
      const result = await postPauseTraining(reason)
      pausedSince.value    = result.pausedSince
      pauseReason.value    = result.pauseReason ?? null
      recommendation.value = null
      state.value          = 'paused'
      return true
    } catch (err) {
      console.error('[Recommendation] pauseTraining failed:', err)
      return false
    }
  }

  async function resumeTraining(): Promise<boolean> {
    try {
      const result = await postResumeTraining()
      pausedSince.value = null
      pauseReason.value = null
      // Shows the pre-pause plan immediately; the pause-aware regen runs in the background.
      await fetchCached()
      if (result.regenerating) pollForUpdate(recommendation.value?.generatedAt, 20, true)
      return true
    } catch (err) {
      console.error('[Recommendation] resumeTraining failed:', err)
      state.value = 'error'
      return false
    }
  }

  /** Each workout goes on its own plan day; the backend reads the dates from the stored plan. */
  async function syncWorkouts(): Promise<SyncOutcome> {
    try {
      return { ok: true, result: await postSyncWorkouts() }
    } catch (err) {
      console.error('[Recommendation] syncWorkouts failed:', err)
      // 409: nothing planned in the next 7 days, e.g. the plan changed since this page loaded.
      return { ok: false, nothingToSync: apiErrorStatus(err) === 409, error: apiErrorText(err) }
    }
  }

  return {
    state,
    recommendation,
    errorMessage,
    pausedSince,
    pauseReason,
    isRegenerating,
    refreshStep,
    hasSyncableWorkout,
    canSync,
    fetchCached,
    pollForUpdate,
    refresh,
    cancel,
    skipToday,
    reschedule,
    pauseTraining,
    resumeTraining,
    syncWorkouts
  }
})
