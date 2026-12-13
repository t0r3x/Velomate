<template>
  <section class="dashboard-card glass-panel" id="sync-card">
    <div class="card-header">
      <i class="fa-solid fa-brain header-icon"></i>
      <h2>Free Training</h2>
      <HelpPopover title="How free training works">
        <dl class="help-list">
          <dt><i class="fa-solid fa-calendar-xmark"></i>One workout, no date</dt>
          <dd>
            The coach picks the single best next session. You decide when to ride it; the note on the
            suggestion says when it makes sense. A <strong>low</strong> priority means: recover first, this is
            the session to come back to.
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
            With a race, tour or big ride set in your training profile, each suggestion fits where you are on the
            way to it: base, build, peak, and a taper in the final 10 days. How you feel still comes first.
          </dd>
          <dt><i class="fa-solid fa-cloud-arrow-up"></i>Syncing and matching</dt>
          <dd>
            Sync puts it on your Garmin calendar for the day you press the button. The first ride on or after
            that day is matched to it and scored.
          </dd>

          <dt><i class="fa-solid fa-arrows-rotate"></i>When it changes</dt>
          <dd>
            After a new ride, a check-in or a ride rating, and once a day otherwise. A suggestion you synced but
            have not ridden yet is never swapped out on its own. Ask for a different one with
            <i class="fa-solid fa-rotate"></i> or <strong>Suggest Something Else</strong>: the coach remembers what you turn down.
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
        </dl>
      </HelpPopover>
      <div v-if="freeStore.state === 'loaded'" class="card-header-actions">
        <span v-if="statusText" class="ai-rec-status">{{ statusText }}</span>
        <button class="btn-icon-sm btn-icon-pause" title="Pause training (injury, illness or travel)" :disabled="pausing" @click="handlePause">
          <i class="fa-solid" :class="pausing ? 'fa-spinner fa-spin' : 'fa-circle-pause'"></i>
        </button>
        <!-- While an update runs this button stops it: the spinner turns into a cross on hover (a
             cross outright on touch screens). Not during the Garmin step, so a double-click on
             Refresh does not stop the refresh it just started. -->
        <button
          class="btn-icon-sm btn-icon-refresh"
          :class="{ 'is-busy': isUpdating }"
          :title="isUpdating ? 'Stop updating' : 'Refresh suggestion'"
          :aria-label="isUpdating ? 'Stop updating' : 'Refresh suggestion'"
          :disabled="cancelling || freeStore.refreshStep === 'garmin'"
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
      <DailyCheckinStrip v-if="freeStore.state === 'loaded'" />
      <!-- Right under the check-in, because that is what it answers: when to ride, given how
           the athlete says they feel. At the bottom of the card the link was lost. -->
      <p
        v-if="freeStore.state === 'loaded' && suggestion?.coachNote"
        class="ft-coach-note ft-coach-note-top"
        :class="{ 'is-updating': isUpdating }"
      >
        <i class="fa-solid fa-clock"></i>
        <span>{{ suggestion.coachNote }}</span>
      </p>

      <div class="card-body-scroll scroll-panel">

      <!-- State: not-configured -->
      <div v-show="freeStore.state === 'not-configured'" class="ai-rec-state">
        <div class="ai-rec-empty">
          <i class="fa-solid fa-brain ai-rec-empty-icon"></i>
          <p>Add an AI API key in <strong>Connections</strong>.</p>
          <button class="btn btn-secondary btn-sm" @click="emit('open-settings')">
            <span>Open Settings</span><i class="fa-solid fa-sliders"></i>
          </button>
        </div>
      </div>

      <!-- State: no-suggestion -->
      <div v-show="freeStore.state === 'no-suggestion'" class="ai-rec-state">
        <div class="ai-rec-empty ai-rec-intro">
          <p class="ai-rec-intro-lead">Free training gives you one workout at a time instead of a fixed schedule. AI reads your ride history, heart rate zones and training load and answers a single question: what is the best next session for you right now? You decide when to ride it.</p>
          <ul class="ai-rec-intro-list">
            <li><i class="fa-solid fa-calendar-xmark"></i><span><strong>No fixed day.</strong> The suggestion isn't tied to a date. Ride it today, in three days, or ask for a different one. Nothing is ever marked as missed.</span></li>
            <li><i class="fa-solid fa-cloud-arrow-up"></i><span><strong>Sync when you're ready.</strong> Push it to Garmin whenever you want. It's named and scheduled for the day you pressed the button, so you can always trace it back.</span></li>
            <li><i class="fa-solid fa-circle-check"></i><span><strong>Learns from what you ride.</strong> The first ride after a sync is matched to the suggestion and scored on zone data, RPE and feeling, on the same 0-100 scale the full plan uses.</span></li>
            <li><i class="fa-solid fa-arrows-rotate"></i><span><strong>Always the next best thing.</strong> Not in the mood for intervals? Ask for another suggestion. The AI remembers what you turn down and adjusts.</span></li>
          </ul>
          <button class="btn btn-primary" :disabled="generating" @click="handleGenerateFirst">
            <span>{{ generating ? 'Generating…' : 'Suggest my next workout' }}</span>
            <i v-if="generating" class="fa-solid fa-spinner fa-spin"></i>
          </button>
        </div>
      </div>

      <!-- State: loading -->
      <div v-show="freeStore.state === 'loading'" class="ai-rec-state">
        <div class="ai-rec-loading">
          <i class="fa-solid fa-spinner fa-spin"></i><span>Working out your next session…</span>
        </div>
      </div>

      <!-- State: paused -->
      <div v-show="freeStore.state === 'paused'" class="ai-rec-state">
        <div class="ai-rec-paused">
          <i class="fa-solid fa-circle-pause ai-rec-paused-icon"></i>
          <p class="ai-rec-paused-title">Training paused</p>
          <p v-if="freeStore.pauseReason" class="ai-rec-paused-reason">{{ freeStore.pauseReason }}</p>
          <p class="ai-rec-paused-since">Paused since {{ formatPausedDate(freeStore.pausedSince) }}</p>
          <button class="btn btn-primary btn-sm" :disabled="resuming" @click="handleResume">
            <span>{{ resuming ? 'Resuming…' : 'Resume training' }}</span>
            <i v-if="resuming" class="fa-solid fa-spinner fa-spin"></i>
          </button>
        </div>
      </div>

      <!-- State: loaded -->
      <div v-show="freeStore.state === 'loaded'" class="ai-rec-state">
        <template v-if="suggestion">
          <AiFallbackNote :fallback="suggestion.aiFallback" what="This suggestion" class="ai-rec-fallback" />
          <WarnNote :text="garminStaleText(suggestion.garminStale, 'This suggestion')" class="ai-rec-fallback" />
          <GoalEventLine class="ai-rec-goal" />

          <div class="ai-rec-content" :class="{ 'is-updating': isUpdating }">
            <div class="week-preview-header">
              <i class="fa-solid" :class="isRest ? 'fa-bed' : 'fa-dumbbell'"></i>
              <span>{{ isRest ? 'Rest Day' : 'Your Next Workout' }}</span>
              <span class="week-label">{{ isRest ? 'Recovery comes first' : 'Ride it whenever suits you' }}</span>
            </div>

            <!-- Same detail panel the weekly plan uses, minus everything date-bound -->
            <WorkoutDetailPanel
              :entry="asPlanEntry"
              :priority="suggestion.priority"
              :dateless="true"
            />

            <!-- Traceability: which day this was pushed to Garmin -->
            <p v-if="freeStore.isSynced && suggestion.syncedForDate" class="ft-synced-note">
              <i class="fa-solid fa-circle-check"></i>
              <span>Synced to Garmin on <strong>{{ formatSyncedDate(suggestion.syncedForDate) }}</strong>. Find it under that date in your Garmin calendar. Your next ride will be matched to it.</span>
            </p>

            <LoadAssessment
              v-if="suggestion.loadAssessment"
              :assessment="suggestion.loadAssessment"
              :generatedAt="suggestion.generatedAt"
            />
          </div>
        </template>
      </div>

      <!-- State: error -->
      <div v-show="freeStore.state === 'error'" class="ai-rec-state">
        <div class="ai-rec-error">
          <i class="fa-solid fa-circle-exclamation"></i>
          <p>{{ freeStore.errorMessage || 'Failed to get a suggestion.' }}</p>
          <button class="btn btn-secondary btn-sm" @click="freeStore.fetchCached()">
            <span>OK</span>
          </button>
        </div>
      </div>

    </div>

    <!-- Pinned action bar — always visible, never scrolled out of view -->
    <div class="card-pinned-footer ft-footer">
      <button
        class="btn btn-primary"
        :disabled="!freeStore.canSync || syncing || isUpdating"
        :title="syncTitle"
        @click="handleSync"
      >
        <span>{{ syncing ? 'Syncing Workout…' : freeStore.isSynced ? 'Sync Again' : 'Sync &amp; Schedule Workout' }}</span>
        <i v-if="syncing" class="fa-solid fa-spinner fa-spin"></i>
      </button>
      <button
        class="btn btn-secondary"
        :disabled="freeStore.state !== 'loaded' || dismissing || isUpdating"
        title="Ask the AI for a different workout"
        @click="handleDismiss"
      >
        <span>{{ dismissing ? 'Rethinking…' : 'Suggest Something Else' }}</span>
        <i v-if="dismissing" class="fa-solid fa-spinner fa-spin"></i>
      </button>
      <SyncResult :result="syncResult" :singleWorkout="true" @close="syncResult = null" />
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
import { useFreeTrainingStore } from '@/stores/freeTraining.store'
import { useToast }             from '@/composables/useToast'
import { useConfirm }           from '@/composables/useConfirm'
import { usePauseDialog }       from '@/composables/usePauseDialog'

import { workoutTypeLabel } from '@/utils'
import type { PlanEntry, SyncResult as SyncResultType } from '@/types'

import WorkoutDetailPanel from './WorkoutDetailPanel.vue'
import LoadAssessment     from './LoadAssessment.vue'
import SyncResult         from './SyncResult.vue'
import DailyCheckinStrip from '@/components/checkin/DailyCheckinStrip.vue'

const emit = defineEmits<{ 'open-settings': [] }>()

const freeStore = useFreeTrainingStore()
const { show }            = useToast()
const { confirm }         = useConfirm()
const { promptForReason } = usePauseDialog()

const suggestion = computed(() => freeStore.suggestion)

/** Rest is not a workout, and the card must not keep calling it one. */
const isRest = computed(() => suggestion.value?.workoutType === 'Rest')

/**
 * Adapt the suggestion to the shape WorkoutDetailPanel expects. An empty date is the
 * point: `dateless` hides the day label and the date-bound Skip/Move actions, leaving the
 * zone bar, step list, duration and reason — exactly the parts free mode needs.
 */
const asPlanEntry = computed<PlanEntry>(() => ({
  date:      '',
  type:      suggestion.value?.workoutType ?? 'Rest',
  reason:    suggestion.value?.reason ?? '',
  status:    'planned',
  structure: suggestion.value?.structure ?? null,
}))

const syncTitle = computed(() => {
  if (!freeStore.isSyncable) return 'Rest days have no workout to sync'
  if (!freeStore.canSync)    return 'Connect Garmin to sync workouts'
  return 'Upload and schedule this workout on today’s date'
})

const generating = ref(false)
const pausing    = ref(false)
const resuming   = ref(false)
const syncing    = ref(false)
const dismissing = ref(false)
const syncResult = ref<SyncResultType | null>(null)

function formatPausedDate(iso: string | null): string {
  if (!iso) return ''
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
}

function formatSyncedDate(date: string): string {
  return new Date(date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
}

async function handleGenerateFirst() {
  generating.value = true
  await freeStore.refresh()
  generating.value = false
}

/**
 * Busy from the click until a new suggestion is in — or while any other regen (dismiss,
 * check-in, new ride) is running. The suggestion on screen is about to be replaced, so
 * syncing or dismissing it now would act on something that is on its way out.
 */
const isUpdating = computed(() => freeStore.refreshStep !== null || freeStore.isRegenerating)

const statusText = computed(() => {
  if (freeStore.refreshStep === 'garmin') return 'Checking Garmin…'
  if (freeStore.refreshStep !== null || freeStore.isRegenerating) return 'Updating…'
  return ''
})

const cancelling = ref(false)

/** Stops the running update; what is on screen stays. */
async function handleCancel() {
  cancelling.value = true
  try { await freeStore.cancel() } finally { cancelling.value = false }
}

async function handleRefresh() {
  const outcome = await freeStore.refresh()
  if (outcome === 'cancelled') return   // the athlete stopped it: nothing to report
  const label   = workoutTypeLabel[suggestion.value?.workoutType ?? ''] ?? suggestion.value?.workoutType

  if (outcome === 'changed') {
    show('success', 'New suggestion', `Next up: ${label}.`)
  } else if (outcome === 'unchanged') {
    show('info', 'Same suggestion', `The AI looked again and still recommends ${label}.`)
  } else if (outcome === 'timeout') {
    show('warn', 'Taking longer than usual', 'The AI is still working on it. Check back in a minute.')
  } else {
    // A suggestion that was on screen stays there; the toast says what went wrong.
    show('error', 'Refresh failed', freeStore.state === 'error'
      ? freeStore.errorMessage
      : `${freeStore.errorMessage ? `${freeStore.errorMessage.replace(/([^.!?])$/, '$1.')} ` : 'The AI could not come up with a new suggestion. '}Your current one still stands.`)
  }
}

async function handleDismiss() {
  const confirmed = await confirm({
    title:        'Suggest something else?',
    message:      'The AI will replace this workout with a different one and remember that you passed on it.',
    confirmLabel: 'Suggest another',
  })
  if (!confirmed) return

  dismissing.value = true
  const result = await freeStore.dismiss()
  dismissing.value = false

  if (result === 'ok') {
    show('success', 'Suggestion dismissed', 'Picking a different workout…')
  } else {
    show('error', 'Failed', 'Could not get a different suggestion.')
  }
}

async function handlePause() {
  const reason = await promptForReason()
  if (reason === null) return  // cancelled

  pausing.value = true
  const ok = await freeStore.pauseTraining(reason || undefined)
  pausing.value = false
  if (ok) {
    show('info', 'Training paused', 'AI suggestions are suspended. Resume when you\'re ready.')
  } else {
    show('error', 'Pause Failed', 'Could not pause training.')
  }
}

async function handleResume() {
  resuming.value = true
  const ok = await freeStore.resumeTraining()
  resuming.value = false
  if (ok) {
    show('success', 'Training resumed', 'A fresh suggestion is being worked out for your return.')
  } else {
    show('error', 'Resume Failed', 'Could not resume training.')
  }
}

async function handleSync() {
  syncing.value    = true
  syncResult.value = null
  const result     = await freeStore.syncWorkout()
  syncing.value    = false

  if (!result) {
    show('error', 'Sync Failed', 'Could not upload the workout to Garmin.')
    return
  }

  syncResult.value = result

  if (result.usingFallback?.length) {
    show('warn', 'Default structure used',
      `${result.usingFallback.join(', ')} used a built-in default. Refresh the suggestion for a personalised workout.`)
  }
  result.scheduleErrors?.forEach(msg => show('warn', 'Scheduling incomplete', msg))
}
</script>

<style scoped>
/* Two actions share the footer here, unlike the plan card's single sync button. */
.ft-footer {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.ft-footer .btn {
  flex: 1 1 auto;
}

/* Same callout as Assessment / Focus / Why in premium.css: --surface-2, a 2px left edge
   and no other border. An edge, not a wash — a tinted fill here was one of four competing
   panel colours inside the same card. */
.ft-coach-note,
.ft-synced-note {
  margin: 0.75rem 0 0;
  padding: 0.75rem 0.95rem;
  border-radius: var(--radius-sm);
  font-size: 0.82rem;
  line-height: 1.55;
  color: var(--text-secondary);
  background: var(--surface-2);
}

/* The coach note is AI text, so it gets the shared label instead of an icon. */
.ft-coach-note {
  display: block;
  border-left: 2px solid var(--primary-color);
}
.ft-coach-note i { display: none; }
/* Under the check-in, outside the scroll area: same 1rem gap as the other blocks in the card,
   and dimmed with the rest while a new suggestion is on its way. */
.ft-coach-note-top { margin: 0 0 1rem; }   /* the check-in above already leaves 1rem */
.ft-coach-note-top.is-updating { opacity: 0.6; }
.ft-coach-note::before {
  content: 'Coach note';
  display: block;
  margin-bottom: 0.3rem;
  font-size: 0.62rem;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--text-muted);
}

/* The synced note is a status, not AI text: it keeps its icon, in green. */
.ft-synced-note {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  border-left: 2px solid var(--z2-color);
}
.ft-synced-note i {
  margin-top: 0.2rem;
  flex-shrink: 0;
  color: var(--z2-color);
}
</style>
