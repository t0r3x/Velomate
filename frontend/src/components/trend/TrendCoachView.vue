<template>
  <section class="trend-coach" aria-label="Coach's view">
    <div class="trend-coach-head">
      <span class="trend-coach-eyebrow"><i class="fa-solid fa-comments"></i>Coach's view</span>
      <button class="panel-close-btn" aria-label="Close the coach's view" @click="emit('close')">
        <i class="fa-solid fa-xmark"></i>
      </button>
    </div>

    <div v-if="store.generating" class="trend-coach-busy" role="status">
      <i class="fa-solid fa-spinner fa-spin"></i>The coach is looking at your trend…
    </div>

    <template v-else-if="review">
      <!-- The coach's words or the figures behind them, in the same space. -->
      <div v-if="!showFigures" class="trend-coach-body">
        <h3 class="trend-coach-headline">{{ review.headline }}</h3>
        <div class="trend-coach-cols">
          <div v-for="part in parts" :key="part.label" class="trend-coach-col">
            <span class="trend-coach-col-label">{{ part.label }}</span>
            <p class="trend-coach-text">{{ part.text }}</p>
          </div>
        </div>
      </div>

      <div v-else class="trend-coach-body">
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

      <div class="trend-coach-foot">
        <button class="trend-coach-link" @click="showFigures = !showFigures">
          {{ showFigures ? "Back to the coach's view" : 'Show the figures' }}
        </button>
        <span class="trend-coach-meta">
          {{ timeAgo(review.generatedAt) }}<template v-if="newRides > 0"> · {{ newRides }} new {{ newRides === 1 ? 'ride' : 'rides' }} since</template>
        </span>
        <button class="btn btn-secondary btn-sm" :disabled="!trend" @click="ask">Ask again</button>
      </div>
    </template>

    <div v-else class="trend-coach-empty">
      <h3 class="trend-coach-headline">How am I doing?</h3>
      <p>The coach tells you how you are doing as a rider: what is improving, what is working and where it is heading. Uses one AI request.</p>
      <button class="btn btn-secondary btn-sm" :disabled="!trend" @click="ask">Ask the coach</button>
    </div>

    <p v-if="store.error && !store.generating" class="trend-coach-error" role="alert">
      <i class="fa-solid fa-triangle-exclamation"></i>{{ store.error }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useReviewStore } from '@/stores/review.store'
import { useTimeAgo } from '@/composables/useTimeAgo'
import type { TrendSnapshot } from '@/types'

/**
 * The coach's view on the Trend card: where your form is, which way it is heading and what is
 * going well, as a few encouraging sentences. The card passes its own numbers (`trend`), so the
 * coach speaks about the form you see; the backend's figures are one click away.
 * The last view is kept server-side: opening this costs nothing until you ask again.
 */
const props = defineProps<{ trend: TrendSnapshot | null }>()
const emit = defineEmits<{ close: [] }>()

const store = useReviewStore()
const { timeAgo } = useTimeAgo()

const showFigures = ref(false)
const review   = computed(() => store.state?.review ?? null)
const newRides = computed(() => store.state?.newRides ?? 0)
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

function ask() {
  if (!props.trend) return
  showFigures.value = false
  store.generate(props.trend)
}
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

/* The part that scrolls when the text or the figures are taller than the chart was. */
.trend-coach-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.trend-coach-busy {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.5rem 0;
  font-size: 0.85rem;
  color: var(--text-secondary);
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
.trend-coach-empty .btn { margin-top: 0.25rem; }
.trend-coach-empty p {
  margin: 0;
  max-width: 60ch;
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--text-secondary);
}

.trend-coach-error {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  margin: 0;
  font-size: 0.8rem;
  color: var(--text-secondary);
}
.trend-coach-error i { color: #f59e0b; } /* the amber of the app's other warnings */

@media (max-width: 900px) {
  .trend-coach-cols,
  .trend-coach-fig-cols { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .trend-coach-foot { flex-wrap: wrap; }
}
</style>
