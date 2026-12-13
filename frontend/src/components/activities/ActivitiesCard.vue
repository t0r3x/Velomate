<template>
  <section class="dashboard-card glass-panel" id="activities-card">
    <div class="card-header">
      <i class="fa-solid fa-bicycle header-icon"></i>
      <h2>Recent Rides</h2>
      <HelpPopover title="Your rides and ratings">
        <dl class="help-list">
          <dt><i class="fa-solid fa-person-biking"></i>Rides</dt>
          <dd>
            Your cycling activities from Garmin. <i class="fa-solid fa-rotate"></i> fetches new ones; the app also
            syncs when it opens and every hour. Click a ride, or its <em>Details</em>, for speed, load, heart rate,
            power, time per zone and the coach's notes.
          </dd>

          <dt><i class="fa-solid fa-gauge-high"></i>RPE</dt>
          <dd>
            How hard the ride felt, from 1 (very easy) to 10 (maximal). It weighs more than heart rate: a ride that
            felt hard <em>was</em> hard, whatever the zones say.
          </dd>

          <dt><i class="fa-regular fa-face-smile"></i>Feeling</dt>
          <dd>
            How you felt afterwards, from exhausted to strong. The same five faces as the daily check-in.
          </dd>

          <dt><i class="fa-solid fa-bolt"></i>Power</dt>
          <dd>
            Only on rides with a power meter: average power on the ride, the rest in its details. <em>NP</em> (normalized power) is
            what the ride cost, counting the surges. <em>IF</em> is NP as a share of your FTP: about 0.65 for an easy
            ride, near 1.0 for an all-out hour. The coach uses power to check what you actually rode, alongside
            heart rate, and rides without it are judged as before. Workouts on Garmin keep heart rate targets,
            so they work on every bike. Set your FTP in Training Profile.
          </dd>

          <dt><i class="fa-solid fa-pen"></i>Rating a ride</dt>
          <dd>
            Fill these in on your watch, or use <i class="fa-solid fa-pen"></i> on a ride to set them here. They are saved to Garmin first, then
            here, so both always agree. A new rating makes the coach look at your plan again straight away.
          </dd>

          <dt><i class="fa-solid fa-brain"></i>Coach score</dt>
          <dd>
            How well the ride matched the planned workout, 0 to 100, with the workout type next to it. The ride's
            details have the coach's full explanation.
          </dd>
        </dl>
      </HelpPopover>
      <div class="card-header-actions">
        <span class="last-synced-label">{{ lastSyncedLabel }}</span>
        <button
          class="btn-icon-sm"
          :title="authStore.isLoggedIn ? 'Sync rides from Garmin' : 'Connect Garmin to sync rides'"
          aria-label="Sync rides from Garmin"
          :disabled="syncing || !authStore.isLoggedIn"
          @click="handleSync"
        >
          <i class="fa-solid" :class="syncing ? 'fa-spinner fa-spin' : 'fa-rotate'"></i>
        </button>
      </div>
    </div>
    <div class="card-body scroll-panel">
      <div id="activities-list-container">
        <p v-if="activitiesStore.activities.length === 0" class="helper-text empty-state-text">
          No rides yet. Use the refresh button above to sync your rides from Garmin.
        </p>
        <ul v-else class="activities-list">
          <ActivityItem
            v-for="act in activitiesStore.activities"
            :key="act.activityId"
            :activity="act"
            :planEntry="scoreByActivity.get(String(act.activityId)) ?? null"
            @rated="handleRated"
          />
        </ul>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import HelpPopover from '@/components/ui/HelpPopover.vue'
import { computed, ref } from 'vue'
import { useActivitiesStore }    from '@/stores/activities.store'
import { useRecommendationStore } from '@/stores/recommendation.store'
import { useFreeTrainingStore }   from '@/stores/freeTraining.store'
import { useSettingsStore }      from '@/stores/settings.store'
import { useAuthStore }          from '@/stores/auth.store'
import { useToast }              from '@/composables/useToast'
import { useTimeAgo }            from '@/composables/useTimeAgo'
import type { Activity, PlanEntry } from '@/types'
import ActivityItem from './ActivityItem.vue'

const activitiesStore    = useActivitiesStore()
const recommendationStore = useRecommendationStore()
const freeTrainingStore  = useFreeTrainingStore()
const settingsStore      = useSettingsStore()
const authStore          = useAuthStore()
const { show }           = useToast()
const { timeAgo }        = useTimeAgo()

const syncing = ref(false)

/**
 * A rating is the athlete telling the app how the ride actually felt, so it feeds the same
 * re-evaluation a newly completed ride does. Reuses the sync path's polling so the updated
 * plan arrives without a reload.
 */
function handleRated(regenerating: boolean) {
  if (!regenerating) return
  if (settingsStore.freeTrainingMode) {
    freeTrainingStore.pollForUpdate(freeTrainingStore.suggestion?.generatedAt, 20, true)
  } else {
    recommendationStore.pollForUpdate(recommendationStore.recommendation?.generatedAt, 20, true)
  }
}

const lastSyncedLabel = computed(() => {
  const updatedAt = activitiesStore.analysis?.updatedAt
  return updatedAt ? `Last synced ${timeAgo(updatedAt)}` : ''
})

/**
 * Activity id → scored entry, for the execution score badge on each ride. Only the ride that
 * completed the session gets it: on a day with a commute and a Threshold session, the commute
 * is not the one the coach scored.
 * Both modes produce the same 0-100 score, they just store it differently: free mode on the
 * suggestion, with the ride it was matched to (completedActivityId); the plan on the dated
 * entry, completed by the ride bestRidePerDate() picks in the backend (one named "Velomate"
 * wins, else the longest; mirrored in bestRideIdPerDate()). Normalised to PlanEntry so
 * ActivityItem is unchanged.
 */
const scoreByActivity = computed(() => {
  const map = new Map<string, PlanEntry>()
  if (settingsStore.freeTrainingMode) {
    for (const s of freeTrainingStore.history) {
      if (s.executionScore == null || !s.completedDate || !s.completedActivityId) continue
      map.set(String(s.completedActivityId), {
        date:           s.completedDate,
        type:           s.workoutType,
        reason:         s.reason,
        status:         'completed',
        executionScore: s.executionScore,
        executionNote:  s.executionNote,
      })
    }
  } else {
    const bestRide = bestRideIdPerDate(activitiesStore.activities)
    for (const e of recommendationStore.recommendation?.weeklyPlan ?? []) {
      const id = bestRide.get(e.date)
      if (e.executionScore != null && id) map.set(id, e)
    }
  }
  return map
})

/** Mirrors bestRidePerDate() in backend gemini.service.ts: same order, same tie-breaks. */
function bestRideIdPerDate(activities: Activity[]): Map<string, string> {
  const best = new Map<string, Activity>()
  const isApp = (a: Activity) => (a.name || '').toLowerCase().includes('velomate')
  for (const a of activities) {
    if (!a.startTime) continue
    const date = a.startTime.slice(0, 10)
    const existing = best.get(date)
    if (!existing
      || (isApp(a) && !isApp(existing))
      || (isApp(a) === isApp(existing) && a.durationMinutes > existing.durationMinutes)) {
      best.set(date, a)
    }
  }
  return new Map([...best].map(([date, a]) => [date, String(a.activityId)]))
}

async function handleSync() {
  syncing.value = true
  try {
    const { newCount, planRegenTriggered, garminFailed } = await activitiesStore.syncFromGarmin()
    // Reload the active mode's output to reflect newly matched rides (e.g. Done badge)
    if (settingsStore.freeTrainingMode) {
      await freeTrainingStore.fetchCached()
      if (planRegenTriggered) {
        // Regen was triggered non-blocking — poll until scores arrive, showing the inline indicator
        freeTrainingStore.pollForUpdate(freeTrainingStore.suggestion?.generatedAt, 20, true)
      }
    } else {
      await recommendationStore.fetchCached()
      if (planRegenTriggered) {
        recommendationStore.pollForUpdate(recommendationStore.recommendation?.generatedAt, 20, true)
      }
    }
    const total = activitiesStore.activities.length
    if (garminFailed) {
      show('warn', 'Garmin did not answer', `Your rides could not be updated, so these are the ${total} stored before. Try again in a moment.`)
      return
    }
    // "0 new rides added" is the common case and reads like a failure — name it plainly.
    const added = newCount === 0
      ? 'No new rides'
      : `${newCount} new ${newCount === 1 ? 'ride' : 'rides'} added`
    show('success', 'Synced from Garmin', `${added}. ${total} total stored.`)
  } catch {
    show('error', 'Refresh Failed', 'Could not reach the backend.')
  } finally {
    syncing.value = false
  }
}
</script>
