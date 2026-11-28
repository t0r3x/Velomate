<template>
  <!-- Altitude along the selected route: one series, so no legend. Hovering shows the value
       and tells the map which point of the line it is. -->
  <div ref="wrap" class="rp-profile" @pointermove="onMove" @pointerleave="onLeave">
    <svg v-if="width > 0" :width="width" :height="HEIGHT" role="img" :aria-label="summary">
      <!-- Recessive grid: three altitude lines, labelled on the left. -->
      <g v-for="t in yTicks" :key="t">
        <line class="rp-profile-grid" :x1="PAD_L" :x2="width - PAD_R" :y1="y(t)" :y2="y(t)" />
        <text class="rp-profile-axis" :x="PAD_L - 6" :y="y(t) + 3" text-anchor="end">{{ t }}</text>
      </g>
      <text
        v-for="t in xTicks" :key="`x${t}`"
        class="rp-profile-axis" :x="x(t)" :y="HEIGHT - 4" text-anchor="middle"
      >{{ t }}</text>
      <text class="rp-profile-axis" :x="width - PAD_R" :y="HEIGHT - 4" text-anchor="end">km</text>

      <path class="rp-profile-area" :d="areaPath" />
      <path class="rp-profile-line" :d="linePath" />

      <g v-if="hoverIndex !== null">
        <line class="rp-profile-cross" :x1="hoverX" :x2="hoverX" :y1="PAD_T" :y2="HEIGHT - PAD_B" />
        <circle class="rp-profile-dot" :cx="hoverX" :cy="hoverY" r="4" />
      </g>
    </svg>

    <div
      v-if="hoverIndex !== null"
      class="trend-tooltip rp-profile-tip"
      :style="{ left: `${tipLeft}px` }"
    >
      <div class="tt-date">km {{ km[hoverIndex].toFixed(1) }}</div>
      <div class="rp-profile-tip-val">{{ Math.round(route.geometry[hoverIndex][2]) }} m</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PlannedRoute } from '@/types'
import { cumulativeKm } from '@/utils/routes'

const props = defineProps<{ route: PlannedRoute }>()
const emit = defineEmits<{ hover: [point: { lat: number; lng: number } | null] }>()

const HEIGHT = 104
const PAD_L = 38
const PAD_R = 12
const PAD_T = 8
const PAD_B = 18
/**
 * The altitude axis never spans less than this. Scaled to its own extremes, a loop through
 * the polder with 40 m of climbing would be drawn like a mountain stage.
 */
const MIN_SPAN_M = 80

const wrap  = ref<HTMLElement | null>(null)
const width = ref(0)
const hoverIndex = ref<number | null>(null)
let observer: ResizeObserver | null = null

const km = computed(() => cumulativeKm(props.route.geometry))
const totalKm = computed(() => km.value[km.value.length - 1] || 1)

const domain = computed(() => {
  const alts = props.route.geometry.map(p => p[2])
  let lo = Math.min(...alts)
  let hi = Math.max(...alts)
  if (hi - lo < MIN_SPAN_M) {
    const mid = (hi + lo) / 2
    lo = mid - MIN_SPAN_M / 2
    hi = mid + MIN_SPAN_M / 2
  }
  const pad = (hi - lo) * 0.08
  return { lo: lo - pad, hi: hi + pad }
})

const x = (k: number) => PAD_L + (k / totalKm.value) * (width.value - PAD_L - PAD_R)
const y = (alt: number) => {
  const { lo, hi } = domain.value
  return PAD_T + (1 - (alt - lo) / (hi - lo)) * (HEIGHT - PAD_T - PAD_B)
}

const linePath = computed(() =>
  props.route.geometry.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(km.value[i]).toFixed(1)},${y(p[2]).toFixed(1)}`).join('')
)
const areaPath = computed(() => {
  const base = HEIGHT - PAD_B
  return `${linePath.value}L${x(totalKm.value).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`
})

/** Three round altitudes inside the domain. */
const yTicks = computed(() => {
  const { lo, hi } = domain.value
  const step = [10, 20, 25, 50, 100, 200, 250, 500, 1000].find(s => (hi - lo) / s <= 3.5) ?? 2000
  const ticks: number[] = []
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t)
  return ticks
})

/** Round kilometres, about one per 90px, leaving room for the "km" label at the right end. */
const xTicks = computed(() => {
  const room = Math.max(2, Math.floor((width.value - PAD_L - PAD_R) / 90))
  const step = [1, 2, 5, 10, 20, 25, 50, 100].find(s => totalKm.value / s <= room) ?? 100
  const ticks: number[] = []
  for (let t = 0; t <= totalKm.value * 0.93; t += step) ticks.push(t)
  return ticks
})

const hoverX = computed(() => (hoverIndex.value === null ? 0 : x(km.value[hoverIndex.value])))
const hoverY = computed(() => (hoverIndex.value === null ? 0 : y(props.route.geometry[hoverIndex.value][2])))
const tipLeft = computed(() => Math.min(Math.max(hoverX.value + 10, 4), Math.max(4, width.value - 96)))

const summary = computed(() =>
  `Elevation profile: ${props.route.distanceKm} km, ${props.route.elevationUp} m of climbing`
)

function onMove(e: PointerEvent) {
  const rect = wrap.value?.getBoundingClientRect()
  if (!rect || width.value === 0) return
  const target = ((e.clientX - rect.left - PAD_L) / (width.value - PAD_L - PAD_R)) * totalKm.value
  if (target < 0 || target > totalKm.value) return onLeave()
  // Nearest point by distance along the route (the line is thinned, so points are uneven).
  let lo = 0
  let hi = km.value.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (km.value[mid] < target) lo = mid; else hi = mid
  }
  const index = target - km.value[lo] < km.value[hi] - target ? lo : hi
  if (index === hoverIndex.value) return
  hoverIndex.value = index
  const [lat, lng] = props.route.geometry[index]
  emit('hover', { lat, lng })
}

function onLeave() {
  if (hoverIndex.value === null) return
  hoverIndex.value = null
  emit('hover', null)
}

onMounted(() => {
  if (!wrap.value) return
  observer = new ResizeObserver(entries => { width.value = Math.floor(entries[0].contentRect.width) })
  observer.observe(wrap.value)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  emit('hover', null)
})
watch(() => props.route.id, onLeave)
</script>
