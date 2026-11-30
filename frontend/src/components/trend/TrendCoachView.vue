<template>
  <section class="trend-coach" aria-label="Coach's view">
    <div class="trend-coach-head">
      <span class="trend-coach-eyebrow"><i class="fa-solid fa-comments"></i>Coach's view</span>
      <button class="panel-close-btn" aria-label="Close the coach's view" @click="emit('close')">
        <i class="fa-solid fa-xmark"></i>
      </button>
    </div>

    <template v-if="review">
      <!-- The coach's words or the figures behind them, in the same space: both are always laid out
           on top of each other (the hidden one invisible), so the panel is as tall as the taller of
           the two and switching never changes its height. -->
      <div class="trend-coach-stack">
        <div class="trend-coach-body" :class="{ 'is-hidden': showFigures }" :aria-hidden="showFigures" :inert="showFigures || undefined">
          <h3 class="trend-coach-headline">{{ review.headline }}</h3>
          <div class="trend-coach-cols">
            <div v-for="part in parts" :key="part.label" class="trend-coach-col">
              <span class="trend-coach-col-label">{{ part.label }}</span>
              <p class="trend-coach-text">{{ part.text }}</p>
            </div>
          </div>
        </div>

        <div class="trend-coach-body" :class="{ 'is-hidden': !showFigures }" :aria-hidden="!showFigures" :inert="!showFigures || undefined">
          <div class="trend-coach-fig-cols">
            <div v-for="block in figureBlocks" :key="block.key" class="trend-coach-figures">
              <span></span>
              <span class="trend-coach-fig-head">{{ block.now }}</span>
              <span class="trend-coach-fig-head">{{ block.before }}</span>
              <template v-for="f in block.rows" :key="f.label">
                <span class="trend-coach-fig-label">{{ f.label }}</span>
                <span class="trend-coach-fig-value">{{ f.recent }}</span>
                <span class="trend-coach-fig-value is-before">{{ f.baseline }}</span>
              </template>
            </div>
          </div>
        </div>
      </div>

      <div class="trend-coach-foot">
        <button class="trend-coach-link" @click="showFigures = !showFigures">
          {{ showFigures ? "Back to the coach's view" : 'Show the figures' }}
        </button>
        <span class="trend-coach-meta">
          <template v-if="updating"><i class="fa-solid fa-spinner fa-spin"></i> Updating with your {{ planWord }}</template>
          <template v-else>Written with your {{ planWord }} {{ timeAgo(review.generatedAt) }}<template v-if="waiting"> · {{ waiting.meta }}</template></template>
        </span>
      </div>
    </template>

    <div v-else class="trend-coach-empty">
      <h3 class="trend-coach-headline">How am I doing?</h3>
      <p>
        The coach tells you how you are doing as a rider: what is improving, what is working and where
        it is heading. It is written with your {{ planWord }}, so {{ waiting?.empty ?? 'it arrives with the next update' }}.
      </p>
      <span v-if="updating" class="trend-coach-meta"><i class="fa-solid fa-spinner fa-spin"></i> Updating with your {{ planWord }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useReviewStore } from '@/stores/review.store'
import { useRecommendationStore } from '@/stores/recommendation.store'
import { useFreeTrainingStore } from '@/stores/freeTraining.store'
import { useSettingsStore } from '@/stores/settings.store'
import { useTimeAgo } from '@/composables/useTimeAgo'

/**
 * The coach's view on the Trend card: how you are doing as a rider over the months, as a few
 * encouraging sentences, with the backend's figures one click away.
 *
 * The coach writes it in the same call as the plan (or free suggestion), so there is no button:
 * it is read again whenever the active mode's plan has been updated.
 */
const emit = defineEmits<{ close: [] }>()

const store = useReviewStore()
const recStore = useRecommendationStore()
const freeStore = useFreeTrainingStore()
const settingsStore = useSettingsStore()
const { timeAgo } = useTimeAgo()

/** The active mode's plan: when it changes, so may the view; while it is being made, so is the view. */
const planStamp = computed(() =>
  settingsStore.freeTrainingMode ? freeStore.suggestion?.generatedAt : recStore.recommendation?.generatedAt)
const updating = computed(() =>
  settingsStore.freeTrainingMode ? freeStore.isRegenerating : recStore.isRegenerating)
watch(planStamp, (now, before) => { if (now && now !== before) store.fetch() })

const planWord = computed(() => (settingsStore.freeTrainingMode ? 'suggestion' : 'plan'))
/**
 * When no update is coming soon, say what brings the next one: nothing writes the view while
 * training is paused or before the first plan, and a synced free suggestion is only replaced
 * after its ride.
 */
const waiting = computed<{ empty: string; meta: string } | null>(() => {
  const free = settingsStore.freeTrainingMode
  const state = free ? freeStore.state : recStore.state
  if (state === 'paused') return { empty: 'it arrives when you resume training', meta: 'updates when you resume training' }
  if (state === 'no-plan' || state === 'no-suggestion')
    return { empty: `it arrives with your first ${planWord.value}`, meta: `updates with your next ${planWord.value}` }
  if (free && freeStore.isSynced) return { empty: 'it arrives after you ride this workout', meta: 'updates after your next ride' }
  return null
})

const showFigures = ref(false)
const review   = computed(() => store.state?.review ?? null)
/** Rows of the card's own numbers in reviews written before they were left out: already on screen. */
const TREND_LABELS = ['Fitness', 'Fatigue', 'Form']
const shortDate = (date: string) => {
  const d = new Date(date + 'T12:00:00')
  return `${d.getDate()} ${d.toLocaleDateString('en-GB', { month: 'short' })}`
}
/**
 * The ride figures, the last six weeks against the months before (with their dates), split over
 * three columns so they fit where the chart was.
 */
const figureBlocks = computed(() => {
  const r = review.value
  if (!r) return []
  const rides = r.figures.filter(f => f.group !== 'trend' && !(f.group == null && TREND_LABELS.includes(f.label)))
  const before = r.baseline ? `${shortDate(r.baseline.from)} – ${shortDate(r.baseline.to)}` : 'Before'
  const per = Math.ceil(rides.length / 3)
  return [0, 1, 2]
    .map(i => ({ key: `rides${i}`, now: 'Last 6 weeks', before, rows: rides.slice(i * per, (i + 1) * per) }))
    .filter(b => b.rows.length)
})
/** Side by side on a wide card, so the words fit where the chart was. */
const parts = computed(() => [
  { label: 'Your progress', text: review.value?.progress ?? '' },
  { label: 'Going well', text: review.value?.goingWell ?? '' },
  { label: 'From here', text: review.value?.ahead ?? '' },
].filter(p => p.text))

onMounted(() => { store.fetch() })
</script>

<style scoped>
/* A panel that means something: --surface-2 with a 2px accent edge, like the coach's other notes. */
.trend-coach {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  min-height: 12rem;
  box-sizing: border-box;
  padding: 1rem 1.15rem;
  background: var(--surface-2);
  border-left: 2px solid var(--primary-color);
  border-radius: var(--radius-sm);
}

.trend-coach-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.trend-coach-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.68rem;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.trend-coach-eyebrow i { color: var(--primary-color); letter-spacing: 0; }

/* Text and figures share one grid cell: the panel takes the taller of the two. */
.trend-coach-stack {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}
.trend-coach-body.is-hidden { visibility: hidden; }

/* The part that scrolls when the text or the figures are taller than the chart was. */
.trend-coach-body {
  grid-area: 1 / 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.trend-coach-headline {
  margin: 0;
  font-family: var(--font-numeric);
  font-size: 1.1rem;
  font-weight: 600;
  line-height: 1.3;
  color: var(--text-primary);
}
.trend-coach-cols {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.75rem 2rem;
}
.trend-coach-col { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; }
.trend-coach-col-label {
  font-size: 0.62rem;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.trend-coach-text {
  margin: 0;
  font-size: 0.88rem;
  line-height: 1.6;
  color: var(--text-secondary);
}

.trend-coach-fig-cols {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.75rem 2rem;
}
.trend-coach-figures {
  display: grid;
  align-content: start;
  grid-template-columns: minmax(0, 1fr) auto auto;
  column-gap: 1.5rem;
  row-gap: 0.15rem;
  font-size: 0.75rem;
}
.trend-coach-fig-head {
  font-size: 0.6rem;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-muted);
  text-align: right;
}
.trend-coach-fig-label { color: var(--text-muted); min-width: 0; }
.trend-coach-fig-value { color: var(--text-primary); text-align: right; white-space: nowrap; }
.trend-coach-fig-value.is-before { color: var(--text-secondary); }

.trend-coach-foot {
  display: flex;
  align-items: center;
  gap: 0.9rem;
  margin-top: auto;
  padding-top: 0.15rem;
}
.trend-coach-link {
  padding: 0;
  font: inherit;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--primary-color);
  background: none;
  border: none;
  cursor: pointer;
}
.trend-coach-link:hover { text-decoration: underline; }
.trend-coach-meta { margin-left: auto; font-size: 0.72rem; color: var(--text-muted); }

/* Before the first view: heading, text and button stacked, top left, like a written view. */
.trend-coach-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.6rem;
}
.trend-coach-empty p {
  margin: 0;
  max-width: 60ch;
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--text-secondary);
}


@media (max-width: 900px) {
  .trend-coach-cols,
  .trend-coach-fig-cols { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .trend-coach-foot { flex-wrap: wrap; }
}
</style>
