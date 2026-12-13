<template>
  <section class="dashboard-card glass-panel" id="sync-card">
    <div class="card-header">
      <!-- The card is a two-week schedule; the brain only said "AI", like half the app does. -->
      <i class="fa-solid fa-calendar-week header-icon"></i>
      <h2>AI Training Plan</h2>
      <HelpPopover title="How your plan works">
        <dl class="help-list">
          <dt><i class="fa-solid fa-calendar-week"></i>Two weeks</dt>
          <dd>
            <strong>This week</strong> has full workouts, ready to sync to Garmin. <strong>Next week</strong> is an
            outline: each day gets its full workout before you can ride it. The number of rides follows how often
            you usually ride.
          </dd>
          <dt><i class="fa-regular fa-face-smile"></i>How it reads you</dt>
          <dd>
            Your check-ins, ride ratings and heart rate zones decide how hard it goes. A check-in of 1 or 2,
            or a ride that felt very hard (RPE 8 or more, feeling 2 or less), makes it hold back for a few
            days. Otherwise you get a real training stimulus, and it takes one small step forward when the
            last comparable session went well. What you tell it outranks anything it infers from heart rate.
          </dd>
          <dt><i class="fa-solid fa-flag-checkered"></i>Goal event</dt>
          <dd>
            Set a race, tour or big ride with a date in your training profile and the plan works towards it:
            base more than 12 weeks out, build from 12 weeks, peak in the last three weeks, and a taper in the
            final 10 days (shorter rides, a little intensity). The event day itself gets no workout. How you
            feel still comes first: the phase never pushes you when you are tired.
          </dd>
          <dt><i class="fa-solid fa-arrows-rotate"></i>When it changes</dt>
          <dd>
            Every day, and right away after a check-in or a ride rating. A newly synced ride also triggers it,
            unless you switched that off in Preferences. The <i class="fa-solid fa-arrow-right-arrow-left"></i> button shows
            which days changed and why.
          </dd>
          <dt><i class="fa-solid fa-brain"></i>Scores</dt>
          <dd>
            After you ride a session the coach scores how well it matched, from 0 to 100:
            <table class="help-bands">
              <tbody>
                <tr><th scope="row">90-100</th><td>Textbook: the planned zones and duration.</td></tr>
                <tr><th scope="row">75-89</th><td>Good, with small deviations.</td></tr>
                <tr><th scope="row">60-74</th><td>Partial: a clearly shorter or lighter version.</td></tr>
                <tr><th scope="row">40-59</th><td>Poor: wrong intensity or a big shortfall.</td></tr>
                <tr><th scope="row">0-39</th><td>A different ride than the one planned.</td></tr>
              </tbody>
            </table>
            Riding <strong>less</strong> than planned makes the coach ease off; riding <strong>harder</strong> at a
            comfortable RPE tells it the session was too easy. Short sprints are never marked down because
            your heart rate could not catch up in 30 seconds.
          </dd>
          <dt><i class="fa-solid fa-gauge"></i>Fatigue and load</dt>
          <dd>
            The labels under this week are the coach's own reading of your state: fatigue low, moderate or high,
            and whether your load is going up, steady or down. The Trend card above computes its numbers without
            the coach, so you can compare the two.
          </dd>

          <dt><i class="fa-solid fa-hand-pointer"></i>Your controls</dt>
          <dd>
            Click a day for its workout, and to <strong>skip</strong> it or <strong>move</strong> it to another day.
            <strong>Sync &amp; Schedule</strong> puts this week's workouts on your Garmin calendar.
            <i class="fa-solid fa-pause"></i> pauses training for illness, injury or travel; training also pauses
            by itself after a long stretch without rides.
          </dd>
        </dl>
      </HelpPopover>
      <div v-if="recStore.state === 'loaded'" class="card-header-actions">
        <span v-if="statusText" class="ai-rec-status">{{ statusText }}</span>
        <!-- Only when the latest update actually has something to say (never on a first plan). -->
        <button
          v-if="hasChangeInfo"
          class="btn-icon-sm btn-icon-changes"
          :title="'What changed in your plan'"
          aria-label="What changed in the latest plan update"
          @click="changesOpen = true"
        >
          <i class="fa-solid fa-arrow-right-arrow-left"></i>
        </button>
        <button class="btn-icon-sm btn-icon-pause" title="Pause training (injury, illness or travel)" :disabled="pausing" @click="handlePause">
          <i class="fa-solid" :class="pausing ? 'fa-spinner fa-spin' : 'fa-circle-pause'"></i>
        </button>
        <!-- While an update runs this button stops it: the spinner turns into a cross on hover (a
             cross outright on touch screens). Not during the Garmin step, so a double-click on
             Refresh does not stop the refresh it just started. -->
        <button
          class="btn-icon-sm btn-icon-refresh"
          :class="{ 'is-busy': isUpdating }"
          :title="isUpdating ? 'Stop updating' : 'Refresh recommendation'"
          :aria-label="isUpdating ? 'Stop updating' : 'Refresh recommendation'"
          :disabled="cancelling || recStore.refreshStep === 'garmin'"
          @click="isUpdating ? handleCancel() : handleRefresh()"
        >
          <i class="fa-solid" :class="isUpdating ? 'fa-spinner fa-spin' : 'fa-rotate'"></i>
          <i v-if="isUpdating" class="fa-solid fa-xmark btn-icon-cancel" aria-hidden="true"></i>
        </button>
      </div>
    </div>
    <div class="card-body">
      <!-- Sits above the scroll area, not inside it: how the athlete feels today is the
           first input to everything below, and must not scroll out of view. -->
      <DailyCheckinStrip v-if="recStore.state === 'loaded'" />

      <div class="card-body-scroll scroll-panel">

      <!-- State: not-configured -->
      <div v-show="recStore.state === 'not-configured'" class="ai-rec-state">
        <div class="ai-rec-empty">
          <i class="fa-solid fa-brain ai-rec-empty-icon"></i>
          <p>Add an AI API key in <strong>Connections</strong>.</p>
          <button class="btn btn-secondary btn-sm" @click="emit('open-settings')">
            <span>Open Settings</span><i class="fa-solid fa-sliders"></i>
          </button>
        </div>
      </div>

      <!-- State: no-plan -->
      <div v-show="recStore.state === 'no-plan'" class="ai-rec-state">
        <div class="ai-rec-empty ai-rec-intro">
          <p class="ai-rec-intro-lead">AI analyses your ride history, heart rate zones and training load to build a continuously adaptive training plan, for as long as you want to train. It always shows the next 14 days ahead, but the plan has no end date: it rolls forward every day and adjusts to what you actually did.</p>
          <ul class="ai-rec-intro-list">
            <li><i class="fa-solid fa-rotate"></i><span><strong>Rolls forward every day.</strong> The plan always starts from today and regenerates automatically as your rides come in or the plan goes stale. Open the app, or hit Refresh, to see the latest.</span></li>
            <li><i class="fa-solid fa-circle-check"></i><span><strong>Detects what you actually did.</strong> After a Garmin sync, your rides are matched to the plan, and the coach scores each session from 0 to 100 on how well it matched, from your zones, RPE and feeling.</span></li>
            <li><i class="fa-solid fa-forward-step"></i><span><strong>Adapts to skips and changes.</strong> Missed a session? The plan recalculates. Want to ride a workout on another day? Click the day in This Week, then Move.</span></li>
            <li><i class="fa-solid fa-chart-line"></i><span><strong>Builds progression over time.</strong> The AI tracks your compliance and fatigue across weeks, gradually increasing load when you're ready and backing off when you need recovery.</span></li>
          </ul>
          <button class="btn btn-primary" :disabled="generating" @click="handleGenerateFirst">
            <span>{{ generating ? 'Generating…' : 'Generate my first plan' }}</span>
            <i v-if="generating" class="fa-solid fa-spinner fa-spin"></i>
          </button>
        </div>
      </div>

      <!-- State: loading -->
      <div v-show="recStore.state === 'loading'" class="ai-rec-state">
        <div class="ai-rec-loading">
          <i class="fa-solid fa-spinner fa-spin"></i><span>Updating AI Training Plan…</span>
        </div>
      </div>

      <!-- State: paused -->
      <div v-show="recStore.state === 'paused'" class="ai-rec-state">
        <div class="ai-rec-paused">
          <i class="fa-solid fa-circle-pause ai-rec-paused-icon"></i>
          <p class="ai-rec-paused-title">Training paused</p>
          <p v-if="recStore.pauseReason" class="ai-rec-paused-reason">{{ recStore.pauseReason }}</p>
          <p class="ai-rec-paused-since">Paused since {{ formatPausedDate(recStore.pausedSince) }}</p>
          <button class="btn btn-primary btn-sm" :disabled="resuming" @click="handleResume">
            <span>{{ resuming ? 'Resuming…' : 'Resume training' }}</span>
            <i v-if="resuming" class="fa-solid fa-spinner fa-spin"></i>
          </button>
        </div>
      </div>

      <!-- State: loaded -->
      <div v-show="recStore.state === 'loaded'" class="ai-rec-state">
        <template v-if="rec">
          <!-- Not the chosen model: the athlete should know who wrote this plan and its scores. -->
          <AiFallbackNote :fallback="rec.aiFallback" what="This plan" class="ai-rec-fallback" />
          <WarnNote :text="garminStaleText(rec.garminStale, 'This plan')" class="ai-rec-fallback" />
          <GoalEventLine class="ai-rec-goal" />

          <div class="ai-rec-content" :class="{ 'is-updating': isUpdating }">
            <!-- This week: rolling "today onwards" window — always shows the next 7 days in
                 full detail regardless of what weekday today is, grid + load assessment -->
            <div class="ai-week-section">
              <WeekGrid :plan="rec.weeklyPlan" :todayPriority="rec.priority" title="This Week" @reschedule="handleReschedule" @skip="handleSkip" />
              <LoadAssessment v-if="rec.loadAssessment" :assessment="rec.loadAssessment" :generatedAt="rec.generatedAt" />
            </div>

            <!-- Next week: rolling days 8-14, compact summary backed by real plan data -->
            <NextWeekSummary :plan="rec.weeklyPlan" :startOffset="7" :nextWeekFocus="rec.nextWeekFocus" />
          </div>
        </template>
      </div>

      <!-- State: error -->
      <div v-show="recStore.state === 'error'" class="ai-rec-state">
        <div class="ai-rec-error">
          <i class="fa-solid fa-circle-exclamation"></i>
          <p>{{ recStore.errorMessage || 'Failed to get recommendation.' }}</p>
          <button class="btn btn-secondary btn-sm" @click="recStore.fetchCached()">
            <span>OK</span>
          </button>
        </div>
      </div>

    </div>

    <!-- Pinned action bar — always visible, never scrolled out of view -->
    <div class="card-pinned-footer">
      <button
        class="btn btn-primary"
        :disabled="!recStore.canSync || syncing || isUpdating"
        @click="handleSync"
      >
        <span>{{ syncing ? 'Syncing Workouts…' : 'Sync &amp; Schedule Workouts' }}</span>
        <i v-if="syncing" class="fa-solid fa-spinner fa-spin"></i>
      </button>
      <SyncResult :result="syncResult" @close="syncResult = null" />
      <PlanChanges
        :open="changesOpen"
        :changes="rec?.changedEntries ?? []"
        :note="rec?.changeNote ?? null"
        :generatedAt="rec?.generatedAt ?? null"
        @close="changesOpen = false"
      />
    </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import HelpPopover from '@/components/ui/HelpPopover.vue'
import WarnNote from '@/components/ui/WarnNote.vue'
import GoalEventLine from './GoalEventLine.vue'
import { garminStaleText } from '@/utils/garminStale'
import AiFallbackNote from '@/components/ui/AiFallbackNote.vue'
import { computed, ref } from 'vue'
import { useRecommendationStore } from '@/stores/recommendation.store'
import { useToast }               from '@/composables/useToast'
import { useConfirm }             from '@/composables/useConfirm'
import { usePauseDialog }         from '@/composables/usePauseDialog'
import { useMoveDayDialog }       from '@/composables/useMoveDayDialog'

import type { SyncResult as SyncResultType } from '@/types'

import WeekGrid         from './WeekGrid.vue'
import NextWeekSummary  from './NextWeekSummary.vue'
import LoadAssessment   from './LoadAssessment.vue'
import PlanChanges      from './PlanChanges.vue'
import SyncResult       from './SyncResult.vue'
import DailyCheckinStrip from '@/components/checkin/DailyCheckinStrip.vue'

const emit = defineEmits<{ 'open-settings': [] }>()

const recStore  = useRecommendationStore()
const { show }  = useToast()
const { confirm } = useConfirm()
const { promptForReason } = usePauseDialog()
const { pickDay }         = useMoveDayDialog()

const rec = computed(() => recStore.recommendation)

// The plan adapts daily by design, so it has to show its working — from a header button
// that opens a dialog, so it never sits between This Week and Next Week.
const changesOpen   = ref(false)
const changeCount   = computed(() => rec.value?.changedEntries?.length ?? 0)
const hasChangeInfo = computed(() => changeCount.value > 0 || !!rec.value?.changeNote)

const generating = ref(false)

const pausing    = ref(false)
const resuming   = ref(false)
const syncing    = ref(false)
const syncResult = ref<SyncResultType | null>(null)

function formatPausedDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
}

async function handleGenerateFirst() {
  generating.value = true
  await recStore.refresh()
  generating.value = false
}

/**
 * Busy from the click until the new plan is in — or while any other regen (skip, move,
 * check-in, new ride) is running. Syncing now would push a plan that is on its way out.
 */
const isUpdating = computed(() => recStore.refreshStep !== null || recStore.isRegenerating)

const statusText = computed(() => {
  if (recStore.refreshStep === 'garmin') return 'Checking Garmin…'
  if (recStore.refreshStep !== null || recStore.isRegenerating) return 'Updating…'
  return ''
})

const cancelling = ref(false)

/** Stops the running update; what is on screen stays. */
async function handleCancel() {
  cancelling.value = true
  try { await recStore.cancel() } finally { cancelling.value = false }
}

async function handleRefresh() {
  const outcome = await recStore.refresh()
  if (outcome === 'cancelled') return   // the athlete stopped it: nothing to report
  const changed = rec.value?.changedEntries?.length ?? 0

  if (outcome === 'changed') {
    show('success', 'Plan updated',
      changed ? `${changed} ${changed === 1 ? 'day' : 'days'} changed. The changes button at the top of the card shows what moved and why.` : 'Your plan is up to date.')
  } else if (outcome === 'unchanged') {
    show('info', 'Plan checked', 'The AI looked again and kept your plan as it was.')
  } else if (outcome === 'timeout') {
    show('warn', 'Taking longer than usual', 'The AI is still working on it. Check back in a minute.')
  } else {
    // A plan that was on screen stays there; the toast says what went wrong.
    show('error', 'Refresh failed', recStore.state === 'error'
      ? recStore.errorMessage
      : `${recStore.errorMessage ? `${recStore.errorMessage.replace(/([^.!?])$/, '$1.')} ` : 'The AI could not update your plan. '}Your current plan still stands.`)
  }
}

async function handlePause() {
  const reason = await promptForReason()
  if (reason === null) return  // cancelled

  pausing.value = true
  const ok = await recStore.pauseTraining(reason || undefined)
  pausing.value = false
  if (ok) {
    show('info', 'Training paused', 'AI suggestions are suspended. Resume when you\'re ready.')
  } else {
    show('error', 'Pause Failed', 'Could not pause training.')
  }
}

async function handleResume() {
  resuming.value = true
  const ok = await recStore.resumeTraining()
  resuming.value = false
  if (ok) {
    show('success', 'Training resumed', 'A fresh plan is being generated for your return.')
  } else {
    show('error', 'Resume Failed', 'Could not resume training.')
  }
}

async function handleSkip(date: string) {
  const confirmed = await confirm({
    title:        'Skip this workout?',
    message:      'This will mark the day as skipped and ask AI to recalculate the rest of your week.',
    confirmLabel: 'Skip workout',
    danger:       true,
  })
  if (!confirmed) return

  const result = await recStore.skipToday(date)
  if (result.ok) {
    show('success', 'Workout skipped', 'Your plan is being updated…')
  } else {
    show('error', 'Skip Failed', result.error ?? 'Could not skip this workout.')
  }
}

async function handleReschedule(fromDate: string) {
  const plan  = rec.value?.weeklyPlan ?? []
  const entry = plan.find(e => e.date === fromDate)
  if (!entry) return

  const toDate = await pickDay(entry, plan)
  if (!toDate) return

  const result = await recStore.reschedule(fromDate, toDate)
  if (result.ok) {
    show('success', 'Workout moved', 'Your week is being recalculated…')
  } else {
    show('error', 'Move Failed', result.error ?? 'Could not move workout.')
  }
}

async function handleSync() {
  syncing.value    = true
  syncResult.value = null
  const outcome    = await recStore.syncWorkouts()
  syncing.value    = false

  if (!outcome.ok) {
    if (outcome.nothingToSync) {
      // Not a failure: the plan simply has nothing to send this week (it may have changed).
      show('info', 'Nothing to sync', outcome.error ?? 'There are no planned workouts in the next 7 days to send to Garmin.')
      await recStore.fetchCached()
    } else {
      show('error', 'Sync failed', outcome.error ?? 'Could not reach the backend.')
    }
    return
  }

  const result     = outcome.result
  syncResult.value = result

  if (result.usingFallback?.length) {
    show('warn', 'Default structures used',
      `${result.usingFallback.join(', ')} used built-in defaults. Regenerate the AI plan for personalised workouts.`)
  }
  result.scheduleErrors?.forEach(msg => show('warn', 'Scheduling incomplete', msg))
}
</script>
