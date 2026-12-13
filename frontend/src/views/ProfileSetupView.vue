<template>
  <div class="tp-backdrop" :class="{ 'tp-modal-mode': modalMode }" @click.self="modalMode ? handleCancel() : undefined">
      <div class="tp-panel glass-panel">

        <!-- Header -->
        <div class="tp-header">
          <div class="tp-title">
            <i class="fa-solid fa-user-gear tp-title-icon"></i>
            <span>Training Profile</span>
          </div>
          <button v-if="modalMode" class="panel-close-btn" aria-label="Close" @click="handleCancel">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <!-- Body -->
        <div class="tp-body">

          <!-- Loading -->
          <div v-if="loadingState === 'loading'" class="ps-state">
            <div class="ps-loading-row">
              <i class="fa-solid fa-spinner fa-spin"></i>
              <span>Fetching your Garmin history…</span>
            </div>
          </div>

          <template v-else>

            <!-- ── About you ── -->
            <div class="tp-section-label">
              <i class="fa-solid fa-user"></i>
              About You
            </div>
            <div class="hr-stats-row">
              <div class="hr-stat-box">
                <span class="stat-label">Age</span>
                <input type="number" class="stat-value-input" :min="AGE_MIN" :max="AGE_MAX" step="1" placeholder="Optional" v-model.number="age" @input="ageTouched = true">
              </div>
            </div>
            <p class="helper-text tp-hint">
              The coach uses your age for recovery: from about 50 it leaves more room between hard sessions,
              without making them easier. It never sets your heart rate zones.
              {{ ageSourceText }}
            </p>

            <!-- ── Heart Rate Profile ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-heart-pulse" style="color: var(--z5-color)"></i>
              Heart Rate Profile
            </div>

            <div v-if="suggestionState !== 'hidden'" class="ps-suggestion-row">
              <div class="ps-suggestion-label">
                <i class="fa-solid fa-wand-magic-sparkles"></i>
                <span v-if="suggestionState === 'loading'" class="ps-suggestion-placeholder">Fetching Garmin history for suggestion…</span>
                <span v-else>
                  Derived from your data:
                  Max HR <strong>{{ suggestedMaxHr }}</strong> bpm, LTHR <strong>{{ suggestedLthr }}</strong> bpm
                </span>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" :disabled="suggestionState === 'loading'" @click="useSuggestion">
                <span>Use suggestion</span>
              </button>
            </div>

            <div v-if="noticeText" class="ps-notice ps-notice-info">{{ noticeText }}</div>

            <div class="hr-stats-row">
              <div class="hr-stat-box">
                <span class="stat-label">Max HR (bpm)</span>
                <input type="number" class="stat-value-input" min="100" max="250" v-model.number="maxHr">
              </div>
              <button type="button" class="hr-recalc-btn" title="Recalculate LTHR as 88% of Max HR" @click="recalcLthr">
                <i class="fa-solid fa-arrow-right"></i>
                <span class="hr-recalc-label">88%</span>
              </button>
              <div class="hr-stat-box">
                <span class="stat-label">LTHR (bpm)</span>
                <input type="number" class="stat-value-input" min="80" max="230" v-model.number="lthr">
              </div>
            </div>

            <div class="zones-visualizer-container">
              <h3>Training Zones Preview</h3>
              <p class="helper-text zones-hr-note">
                <i class="fa-solid fa-circle-info"></i>
                Make sure these zones match the ones on your heart rate monitor (e.g. Garmin). Drag a boundary between two zones to adjust it manually.
              </p>
              <HrZonesBar :zones="zones" :maxHr="maxHr" @update:zones="zones = $event" />
            </div>

            <!-- ── Power ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-bolt"></i>
              Power
            </div>

            <!-- Same row as the heart rate suggestion above: one value, one button. It disappears once
                 the field holds the suggested value, just as the HR one does after use. -->
            <div v-if="ftpSuggestion" class="ps-suggestion-row">
              <div class="ps-suggestion-label">
                <i class="fa-solid fa-wand-magic-sparkles"></i>
                <span>
                  Derived from your data:
                  FTP <strong>{{ ftpSuggestion.value }}</strong> W ({{ ftpSuggestion.source }})
                </span>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" @click="ftp = ftpSuggestion.value; ftpTouched = true">
                <span>Use suggestion</span>
              </button>
            </div>

            <div class="hr-stats-row">
              <div class="hr-stat-box">
                <span class="stat-label">FTP (W)</span>
                <input type="number" class="stat-value-input" :min="FTP_MIN" :max="FTP_MAX" placeholder="Optional" v-model.number="ftp" @input="ftpTouched = true">
              </div>
            </div>
            <p class="helper-text tp-hint">
              FTP is roughly the power you can hold for an hour. Only rides with a power meter use it: the
              coach reads power next to heart rate to check what you actually rode.
              {{ ftpSourceText }}
              {{ ftpSuggestion?.source.startsWith('95%') ? 'A suggestion from your best 20 minutes is only right if that was an all-out effort.' : '' }}
              Workouts on Garmin keep heart rate targets, so they work on every bike.
            </p>

            <!-- ── Training Mode ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-shuffle"></i>
              Training Mode
            </div>
            <label class="checkbox-label" for="ps-free-training">
              <input type="checkbox" id="ps-free-training" v-model="freeTrainingMode">
              <span>Free training mode</span>
            </label>
            <p class="helper-text tp-hint">
              Replaces the two-week schedule with a single suggestion for your next workout, with no fixed day.
              Ride it whenever suits you and sync it to Garmin when you're ready.
              Your weekly plan is kept, so you can switch back at any time.
            </p>

            <!-- ── Preferred Long Ride Days ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-calendar-week"></i>
              Preferred Long Ride Days
            </div>
            <div class="preferred-days-grid">
              <label v-for="day in ALL_DAYS" :key="day.value" class="day-chip">
                <input type="checkbox" :value="day.value" v-model="selectedDays">
                <span>{{ day.label }}</span>
              </label>
            </div>
            <p class="helper-text tp-hint">
              {{ freeTrainingMode
                ? 'Not used in free training mode. There is no schedule to place long rides on; you pick the day yourself.'
                : 'The AI will prefer these days for long endurance rides.' }}
            </p>

            <!-- ── Goal Event ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-flag-checkered"></i>
              Goal Event
            </div>
            <div class="ps-goal-row">
              <input
                v-model="goalName" type="text" class="ps-goal-name" :maxlength="GOAL_NAME_MAX"
                placeholder="e.g. Gravel tour, 120 km" aria-label="Event name"
              >
              <input v-model="goalDate" type="date" class="ps-goal-date" :min="today" aria-label="Event date">
              <button v-if="goalName || goalDate" type="button" class="btn btn-secondary btn-sm" @click="goalName = ''; goalDate = ''">
                <span>Clear</span>
              </button>
            </div>
            <p class="helper-text tp-hint">{{ goalHint }}</p>

            <!-- ── Other goals & constraints ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-bullseye"></i>
              Other Goals &amp; Constraints
            </div>
            <textarea
              v-model="goals"
              class="goals-textarea"
              placeholder="e.g. Build stamina for longer rides, no more than 3 sessions a week, long rides max 2.5 h, I ride a road bike and a gravel bike"
              maxlength="500"
              rows="3"
            ></textarea>
            <p class="helper-text tp-hint">Anything else the coach should know: what you want from your riding, your time, your bikes. A race or tour with a date goes in Goal Event above.</p>

            <!-- ── Auto-pause ── -->
            <div class="tp-section-label tp-section-divider">
              <i class="fa-solid fa-clock"></i>
              Auto-pause
            </div>
            <div class="ps-autopause-row">
              <label for="ps-inactivity-days" class="helper-text">Pause training after this many consecutive days without a recorded workout:</label>
              <input
                type="number"
                id="ps-inactivity-days"
                v-model.number="inactivityPauseDays"
                min="1"
                max="365"
                step="1"
                class="ps-autopause-input"
              >
            </div>

          </template>
        </div>

        <!-- Footer -->
        <div class="tp-footer">
          <button class="btn btn-primary" :disabled="saving || loadingState === 'loading'" @click="handleConfirm">
            <span>{{ saving ? 'Saving…' : 'Save Profile' }}</span>
            <i v-if="saving" class="fa-solid fa-spinner fa-spin"></i>
          </button>
        </div>

      </div>
    </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useRouter }  from 'vue-router'
import { useProfileStore }  from '@/stores/profile.store'
import { useSettingsStore } from '@/stores/settings.store'
import { useActivitiesStore } from '@/stores/activities.store'
import { useToast }    from '@/composables/useToast'
import { calcZones }   from '@/composables/useZones'
import type { HrZones } from '@/types'
import { getTrainingGoals, postTrainingGoals, apiErrorText } from '@/api/client'
import { useClock } from '@/composables/useClock'
import { useReplacedWorkoutWarning } from '@/composables/useReplacedWorkoutWarning'
import { useRecommendationStore } from '@/stores/recommendation.store'
import { useFreeTrainingStore } from '@/stores/freeTraining.store'
import { goalStatus, countdown, GOAL_NAME_MAX, PHASE_LABELS } from '@/utils/goalEvent'

import HrZonesBar from '@/components/profile/HrZonesBar.vue'

const ALL_DAYS = [
  { value: 'Monday',    label: 'Mon' },
  { value: 'Tuesday',   label: 'Tue' },
  { value: 'Wednesday', label: 'Wed' },
  { value: 'Thursday',  label: 'Thu' },
  { value: 'Friday',    label: 'Fri' },
  { value: 'Saturday',  label: 'Sat' },
  { value: 'Sunday',    label: 'Sun' }
]

const props = defineProps<{ modalMode?: boolean }>()
const emit  = defineEmits<{ confirmed: []; cancelled: [] }>()

const router         = useRouter()
const profileStore   = useProfileStore()
const settingsStore  = useSettingsStore()
const activitiesStore = useActivitiesStore()
const { show }       = useToast()
const recStore       = useRecommendationStore()
const freeStore      = useFreeTrainingStore()

// Form state
const maxHr        = ref(profileStore.profile?.maxHr ?? 190)
const lthr         = ref(profileStore.profile?.lthr  ?? 165)
// Zones start from a previously-saved custom shape if one exists, else the LTHR-formula
// baseline. Can then be dragged (HrZonesBar) to deviate from it — see the watcher below
// for when the baseline gets reapplied.
const zones        = ref<HrZones>(profileStore.profile?.zones ?? calcZones(lthr.value, maxHr.value))
const selectedDays        = ref<string[]>([...settingsStore.preferredLongRideDays])
const goals               = ref('')
// The goal event: both fields, or neither. Saved only when it differs from the stored one.
const goalName            = ref(settingsStore.goalEvent?.name ?? '')
const goalDate            = ref(settingsStore.goalEvent?.date ?? '')
const { today }           = useClock()
const warnReplaced        = useReplacedWorkoutWarning()
const goalPreview = computed(() =>
  goalName.value.trim() && goalDate.value ? goalStatus({ name: goalName.value.trim(), date: goalDate.value }, today.value) : null)
const goalHint = computed(() => {
  const s = goalPreview.value
  if (!s && goalName.value.trim() && goalDate.value && goalDate.value < today.value) {
    return 'This event is behind you, so the coach no longer plans around it. Clear it, or set your next one.'
  }
  if (s && s.daysToGo < 0) {
    return `The event was ${countdown(s.daysToGo)}: the coach keeps the days after it easy, then plans as usual. Set your next one whenever you like.`
  }
  if (!s) return 'Optional. A race, tour or big ride with a date: the coach plans the weeks towards it (base, build, peak) and tapers in the last 10 days, so you arrive fresh.'
  return `The coach plans towards it. Right now: ${PHASE_LABELS[s.phase].toLowerCase()} (${countdown(s.daysToGo)}). The event day itself stays free of workouts.`
})
const inactivityPauseDays = ref(settingsStore.inactivityPauseDays)
const freeTrainingMode    = ref(settingsStore.freeTrainingMode)
// '' when the field is emptied (v-model.number leaves a blank input as a string)
const ftp                 = ref<number | '' | null>(profileStore.profile?.ftp ?? null)
// Set by typing or by a suggestion button. Until then the field mirrors the stored FTP, and
// saving leaves the FTP alone: sending the value back unchanged would turn an FTP that follows
// Garmin into a manual one whenever Garmin updated it after this form was filled.
const ftpTouched          = ref(false)
// Same rule as the FTP: untouched, the stored age is left alone on save (it may follow Garmin).
const age                 = ref<number | '' | null>(profileStore.profile?.age ?? null)
const ageTouched          = ref(false)

const AGE_MIN = 10
const AGE_MAX = 100
const ageValue = computed<number | null>(() =>
  typeof age.value === 'number' && Number.isFinite(age.value) && age.value > 0 ? age.value : null)
/** By the backend's rule (setAgeFromAthlete): Garmin's own age, or an empty field, follows Garmin. */
const ageSourceText = computed(() => {
  const g = profileStore.profile?.garminAge
  if (g != null && (ageValue.value === g || ageValue.value == null)) return 'Taken from your birth date in Garmin.'
  if (ageValue.value == null) return ''
  return g != null
    ? `Your own value. Empty the field to use Garmin's again (${g}).`
    : ''
})

const FTP_MIN = 50
const FTP_MAX = 600

const ftpValue = computed<number | null>(() =>
  typeof ftp.value === 'number' && Number.isFinite(ftp.value) && ftp.value > 0 ? Math.round(ftp.value) : null)

/**
 * What saving this field will mean, by the backend's rule (setFtpFromAthlete): Garmin's own value,
 * or an empty field, follows Garmin from then on; any other value is the athlete's and is never
 * overwritten. Read from the field, so it is right before saving too.
 */
const ftpFollowsGarmin = computed(() => {
  const g = profileStore.profile?.garminFtp
  return g != null && (ftpValue.value === g || ftpValue.value == null)
})
const ftpSourceText = computed(() => {
  const g = profileStore.profile?.garminFtp
  if (ftpFollowsGarmin.value) return 'Taken from Garmin, and kept up to date from it until you enter your own.'
  if (ftpValue.value == null) return ''
  return g != null
    ? `Your own value: Garmin no longer changes it. Use Garmin's ${g} W or empty the field to follow Garmin again.`
    : 'Your own value. If Garmin works out an FTP later, it will not replace this one.'
})

/**
 * One suggested FTP, shown like the heart rate suggestion, and only when it differs from the
 * field. Garmin's comes first: the Edge works it out from real efforts. The 20-minute estimate
 * (95% of the best 20 minutes) is a lower bound, since easy rides say nothing about what the
 * athlete can hold, so it is only offered when there is no FTP or it shows the FTP is too LOW
 * (the same 3% margin as the coach's FTP CALIBRATION line), never to lower one. When it beats
 * Garmin's figure by that margin, Garmin's is out of date too and the estimate wins.
 */
const ftpSuggestion = computed<{ value: number; source: string } | null>(() => {
  const p = profileStore.profile
  const current = ftpValue.value
  const garmin = p?.garminFtp && p.garminFtp !== current ? p.garminFtp : null
  const estimate = p?.estimatedFtp && p.best20Power && (current == null || p.estimatedFtp > current * 1.03)
    ? p.estimatedFtp : null
  const bestDay = p?.best20Date
    ? `, ${new Date(p.best20Date + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`
    : ''
  const fromEstimate = { value: estimate!, source: `95% of your best 20 minutes, ${p?.best20Power} W${bestDay}` }
  if (garmin && estimate && estimate > garmin * 1.03) return fromEstimate
  if (garmin) return { value: garmin, source: 'from Garmin' }
  if (estimate) return fromEstimate
  return null
})

// Suggestion state
type LoadState = 'loading' | 'form'
type SugState  = 'loading' | 'shown' | 'hidden'

const loadingState   = ref<LoadState>('loading')
const suggestionState = ref<SugState>('loading')
const suggestedMaxHr = ref(0)
const suggestedLthr  = ref(0)
const noticeText     = ref('')
const saving         = ref(false)

// Recompute the formula baseline whenever Max HR / LTHR change (initial load, "Use
// suggestion", the 88% recalc button). A manual drag on HrZonesBar only updates `zones`
// directly and doesn't touch maxHr/lthr, so it isn't undone by this watcher.
watch([maxHr, lthr], ([newMaxHr, newLthr]) => {
  zones.value = calcZones(newLthr, newMaxHr)
})

onMounted(async () => {
  const hasCustom = profileStore.profile?.hasCustomOverrides ?? false

  maxHr.value        = profileStore.profile?.maxHr ?? 190
  lthr.value         = profileStore.profile?.lthr  ?? 165
  selectedDays.value      = [...settingsStore.preferredLongRideDays]
  freeTrainingMode.value  = settingsStore.freeTrainingMode

  try {
    const data = await getTrainingGoals()
    goals.value = data.goals ?? ''
  } catch { /* non-fatal */ }

  if (hasCustom) {
    loadingState.value = 'form'
  }

  try {
    await activitiesStore.syncFromGarmin()
    // The sync can bring Garmin's FTP in for the first time.
    if (!ftpTouched.value) ftp.value = profileStore.profile?.ftp ?? null
    if (!ageTouched.value) age.value = profileStore.profile?.age ?? null
    const analysis = activitiesStore.analysis

    if (analysis?.estimatedMaxHr) {
      const sugMaxHr = analysis.estimatedMaxHr
      const sugLthr  = analysis.estimatedLthr || lthr.value

      suggestedMaxHr.value = sugMaxHr
      suggestedLthr.value  = sugLthr

      if (!hasCustom) {
        maxHr.value = sugMaxHr
        lthr.value  = sugLthr
      }
      suggestionState.value = 'shown'
    } else {
      suggestionState.value = 'hidden'
      if (!hasCustom) noticeText.value = 'No Garmin rides yet, so defaults are used. Adjust them to match your fitness level.'
    }
  } catch {
    suggestionState.value = 'hidden'
    if (!hasCustom) noticeText.value = 'Garmin data unavailable, so defaults are used. You can update them at any time.'
  }

  loadingState.value = 'form'
})

function recalcLthr() {
  lthr.value = Math.round(maxHr.value * 0.88)
  // Force the reset even if lthr's numeric value happens to be unchanged (e.g. after
  // a manual zone drag) — the watcher below only fires on an actual value change.
  zones.value = calcZones(lthr.value, maxHr.value)
}

function useSuggestion() {
  maxHr.value = suggestedMaxHr.value
  lthr.value  = suggestedLthr.value
  zones.value = calcZones(lthr.value, maxHr.value)
  suggestionState.value = 'hidden'
}

async function handleConfirm() {
  if (ftpValue.value != null && (ftpValue.value < FTP_MIN || ftpValue.value > FTP_MAX)) {
    show('error', 'Check your FTP', `FTP must be between ${FTP_MIN} and ${FTP_MAX} W, or left empty.`)
    return
  }
  if (ageValue.value != null && (!Number.isInteger(ageValue.value) || ageValue.value < AGE_MIN || ageValue.value > AGE_MAX)) {
    show('error', 'Check your age', `Age must be a whole number between ${AGE_MIN} and ${AGE_MAX}, or left empty.`)
    return
  }
  // Checked here because the input is not inside a <form>, so its min/max are never enforced,
  // and the backend's 400 used to disappear behind a "Training Profile Updated" toast.
  const name = goalName.value.trim()
  if (!!name !== !!goalDate.value) {
    show('error', 'Check your goal event', 'Give the event both a name and a date, or clear both.')
    return
  }
  const goalNext = name ? { name, date: goalDate.value } : null
  const stored = settingsStore.goalEvent
  const goalChanged = (goalNext?.name ?? '') !== (stored?.name ?? '') || (goalNext?.date ?? '') !== (stored?.date ?? '')
  // Only a date the athlete just typed is held to "not in the past": an event that has since
  // passed stays stored (the coach uses it for the recovery days after), and must not block
  // saving the rest of the profile.
  if (goalChanged && goalDate.value && goalDate.value < today.value) {
    show('error', 'Check your goal event', 'The event date has already passed.')
    return
  }
  const pauseDays = Number(inactivityPauseDays.value)
  if (!Number.isInteger(pauseDays) || pauseDays < 1 || pauseDays > 365) {
    show('error', 'Check auto-pause', 'Auto-pause must be a whole number of days between 1 and 365.')
    return
  }
  saving.value = true
  try {
    const profile = {
      maxHr: maxHr.value, lthr: lthr.value, zones: zones.value, hasCustomOverrides: true,
      // Absent = leave the stored FTP alone (see ftpTouched); null clears it.
      ...(ftpTouched.value ? { ftp: ftpValue.value } : {}),
      ...(ageTouched.value ? { age: ageValue.value } : {}),
    }
    // Captured before saving — switching mode swaps out the whole training card, so it is
    // worth calling out in the toast rather than letting the dashboard silently change shape.
    const modeChanged = freeTrainingMode.value !== settingsStore.freeTrainingMode
    const [ok, daysOk, pauseOk, modeOk, goalsOk] = await Promise.all([
      profileStore.save(profile),
      settingsStore.savePreferredDays(selectedDays.value),
      settingsStore.saveInactivityPauseDays(pauseDays),
      modeChanged ? settingsStore.saveFreeTrainingMode(freeTrainingMode.value) : Promise.resolve(true),
      postTrainingGoals(goals.value).then(() => true).catch(() => false)
    ])
    if (!ok) {
      show('error', 'Save Failed', 'Could not save profile. Please try again.')
      return
    }
    // Each part saves on its own; say which ones did not, instead of reporting success.
    const failed = [
      !daysOk  && 'long ride days',
      !pauseOk && 'auto-pause',
      !modeOk  && 'training mode',
      !goalsOk && 'goals',
    ].filter(Boolean)
    if (failed.length) {
      show('error', 'Partly saved', `Your zones were saved, but ${failed.join(', ')} could not be. Please try again.`)
      return
    }
    // Last, and on its own: the server re-plans when the event changed, and its 400 has a message.
    if (goalChanged) {
      try {
        const res = await settingsStore.saveGoalEvent(goalNext)
        warnReplaced(res.replacedSyncedWorkout)
        if (res.regenerating) {
          if (settingsStore.freeTrainingMode) freeStore.pollForUpdate(freeStore.suggestion?.generatedAt, 20, true)
          else recStore.pollForUpdate(recStore.recommendation?.generatedAt, 20, true)
        }
      } catch (err) {
        show('error', 'Partly saved', `Your profile was saved, but the goal event was not. ${apiErrorText(err) ?? "Please try again."}`)
        return
      }
    }
    if (props.modalMode) {
      if (modeChanged) {
        show('success', freeTrainingMode.value ? 'Free training mode on' : 'Free training mode off',
          freeTrainingMode.value
            ? 'Your weekly plan is kept safe. Ask for your next workout whenever you like.'
            : 'Back to the two-week AI plan. Refresh it to bring it up to date.')
      } else {
        show('success', 'Training Profile Updated', 'Zones, power, preferences and goals saved.')
      }
      emit('confirmed')
    } else {
      await settingsStore.markSetupComplete()
      await activitiesStore.loadFromDb()
      router.push({ name: 'dashboard' })
    }
  } finally {
    saving.value = false
  }
}

function handleCancel() {
  if (props.modalMode) {
    emit('cancelled')
  } else {
    router.push({ name: 'setup' })
  }
}
</script>
