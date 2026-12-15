<template>
  <!-- Altitude along the selected route: one series, so no legend. Hovering shows the value
       and tells the map which point of the line it is. While editing, the highlights sit above
       it as badges at their kilometre and the surface runs under it as a strip with a legend. -->
  <div class="rp-profile-block">
  <div v-if="editing && width > 0" class="rp-profile-badges" aria-label="Highlights along the route">
    <button
      v-for="b in badges" :key="b.key" type="button"
      class="rp-profile-badge" :class="{ 'is-chosen': b.chosen, 'is-stale': b.stale }"
      :style="{ left: `${b.left}px` }" :aria-label="b.label + ': ' + b.names"
      @pointerenter="onBadge($event, b)" @pointerleave="offBadge"
      @focus="onBadge($event, b)" @blur="offBadge"
    >
      <i class="fa-solid" :class="b.stale ? 'fa-triangle-exclamation' : b.chosen ? 'fa-star' : 'fa-location-dot'"></i>
      {{ b.label }}
    </button>
  </div>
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
      <div v-if="editing && hoverSurface" class="rp-profile-tip-surface">{{ hoverSurface }}</div>
    </div>
  </div>
  <template v-if="editing && width > 0">
    <div v-if="runs.length" class="rp-surface-strip" role="img" :aria-label="surfaceSummary">
      <span
        v-for="(r, i) in runs" :key="i" class="rp-surface-run" :class="`is-${r.code}`"
        :style="{ left: `${x(r.from)}px`, width: `${Math.max(1, x(r.to) - x(r.from))}px` }"
      ></span>
    </div>
    <SurfaceLegend v-if="runs.length" class="rp-profile-legend" :route="route" />
    <div v-else class="rp-surface-legend rp-profile-legend">
      <span class="rp-surface-key">{{ surfaceLoading ? 'Looking up the surface…' : 'Surface not known for this line' }}</span>
    </div>
  </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HighlightDates, PlannedRoute } from '@/types'
import { SURFACE_LEGEND, cumulativeKm, highlightAge, highlightTipRows, surfaceText, visibleHighlights } from '@/utils/routes'
import { useDataTip } from '@/composables/useDataTip'
import SurfaceLegend from './SurfaceLegend.vue'

const props = defineProps<{
  route: PlannedRoute
  /** Editing the route: show the highlight badges and the surface strip. */
  editing?: boolean
  dates?: Record<number, HighlightDates>
  staleMonths?: number
  /** Outdated highlights are left out (the planner's settings): no badge. */
  hideStale?: boolean
  /** The surface per point is being looked up. */
  surfaceLoading?: boolean
}>()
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

// ── Surface strip ──
/** Runs of one surface along the line, in km. Empty when the line has no surface per point. */
const runs = computed(() => {
  const line = props.route.surfaceLine
  const g = props.route.geometry
  if (!line || line.length !== g.length) return []
  const out: Array<{ code: string; from: number; to: number }> = []
  for (let i = 0; i < g.length - 1; i++) {
    const code = line[i]
    const last = out[out.length - 1]
    if (last && last.code === code) last.to = km.value[i + 1]
    else out.push({ code, from: km.value[i], to: km.value[i + 1] })
  }
  return out
})
const surfaceSummary = computed(() => `Surface: ${surfaceText(props.route) ?? 'unknown'}`)
const hoverSurface = computed(() => {
  const line = props.route.surfaceLine
  const i = hoverIndex.value
  if (i === null || !line || line.length !== props.route.geometry.length) return null
  return SURFACE_LEGEND.find(l => l.code === line[i])?.label ?? null
})

// ── Highlight badges ──
/** Badges closer than this (px) are merged into one, which lists them all. */
const BADGE_MIN_PX = 58
const badges = computed(() => {
  const list = [...visibleHighlights(props.route.highlights, props.dates, props.staleMonths, props.hideStale)].sort((a, b) => a.atKm - b.atKm)
  const groups: Array<typeof list> = []
  // A badge stands at its first highlight, so the next one needs room from there.
  for (const h of list) {
    const last = groups[groups.length - 1]
    if (last && x(h.atKm) - x(last[0].atKm) < BADGE_MIN_PX) last.push(h)
    else groups.push([h])
  }
  return groups.map(group => {
    const first = group[0]
    const ages = group.map(h => highlightAge(props.dates?.[h.id], props.staleMonths))
    return {
      key: group.map(h => h.id).join('-'),
      left: x(first.atKm),
      label: group.length > 1 ? `${first.atKm.toFixed(0)} +${group.length - 1}` : first.atKm.toFixed(1),
      chosen: group.some(h => h.chosen),
      stale: ages.some(a => a?.stale),
      names: group.map(h => h.name).join(', '),
      rows: group.flatMap(h => highlightTipRows(h, props.dates?.[h.id], props.staleMonths)),
      count: group.length,
      point: { lat: first.lat, lng: first.lng }
    }
  })
})

// Hovering a badge: the app's own data tooltip, and the place on the map.
const dataTip = useDataTip()
function onBadge(e: Event, b: (typeof badges.value)[number]) {
  dataTip.show(e.currentTarget as Element, { title: b.count > 1 ? `${b.count} highlights` : 'Highlight', rows: b.rows })
  emit('hover', b.point)
}
function offBadge() {
  dataTip.hide()
  emit('hover', null)
}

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
  dataTip.hide()
  observer?.disconnect()
  emit('hover', null)
})
watch(() => props.route.id, onLeave)
</script>
