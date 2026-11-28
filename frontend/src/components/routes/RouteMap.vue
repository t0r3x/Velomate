<template>
  <!-- The planner's map. Leaflet owns everything inside .rp-map-canvas; Vue only renders the
       controls on top of it. Colours come from CSS (class names on the paths), never from
       Leaflet options: a path option becomes an SVG attribute, where var() does not work. -->
  <div class="rp-map" :class="{ 'is-picking': picking, 'is-editing': editing, 'on-light': !mapIsDark }">
    <div ref="canvas" class="rp-map-canvas"></div>

    <div class="rp-map-controls">
      <div class="rp-map-seg" role="radiogroup" aria-label="Map style">
        <button
          v-for="b in BASES" :key="b.id"
          type="button" role="radio" :aria-checked="base === b.id"
          class="rp-map-btn" :class="{ 'is-active': base === b.id }"
          @click="base = b.id"
        >{{ b.label }}</button>
      </div>
      <button
        type="button" class="rp-map-btn" :class="{ 'is-active': showHighlights }" :aria-pressed="showHighlights"
        title="Komoot highlights on and beside the selected route"
        @click="showHighlights = !showHighlights"
      >Highlights</button>
      <button
        type="button" class="rp-map-btn" :class="{ 'is-active': kmMarks }" :aria-pressed="kmMarks"
        title="Kilometre marks along the selected route"
        @click="kmMarks = !kmMarks"
      >Km</button>
      <button
        type="button" class="rp-map-btn" :class="{ 'is-active': heatmap }" :aria-pressed="heatmap"
        title="Where Garmin riders of this bike type ride most"
        @click="heatmap = !heatmap"
      >Popularity</button>
    </div>

    <div v-if="picking" class="rp-map-hint">Click the map to set the start</div>
    <div v-else-if="busy" class="rp-map-hint"><i class="fa-solid fa-spinner fa-spin"></i> Rerouting</div>
    <div v-else-if="editing" class="rp-map-hint">Drag the line to another road · drop it on a ring to pass that highlight</div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { PlannedRoute, RouteHighlight, RoutePlace, RouteType } from '@/types'
import { GARMIN_HEATMAP_TYPE } from '@/utils/routes'

const props = defineProps<{
  /** Routes to draw. Every one is drawn; the selected one on top. */
  routes: PlannedRoute[]
  selectedId: number | null
  start: RoutePlace | null
  /** True while the next map click sets the start. */
  picking: boolean
  /** Bike type of the form: decides which popularity heatmap is shown. */
  type: RouteType
  /** A point of the selected route to mark (the elevation profile's hover). */
  hover: { lat: number; lng: number } | null
  /** The selected route is a saved one being edited: its line can be dragged. */
  editing?: boolean
  /** Highlights near the route being edited, shown as rings to steer by. */
  nearby?: RouteHighlight[]
  /** An edit is being routed. */
  busy?: boolean
}>()

const emit = defineEmits<{
  select: [id: number]
  /** The athlete chose a start on the map: a click while picking, a right-click, or a drag of the marker. */
  pick: [point: { lat: number; lng: number }]
  /** The line was grabbed at `from` and dropped at `to`. */
  reshape: [change: { from: { lat: number; lng: number }; to: { lat: number; lng: number } }]
}>()

type BaseId = 'standard' | 'cycling'
const BASES: Array<{ id: BaseId; label: string }> = [
  { id: 'standard', label: 'Map' },
  { id: 'cycling',  label: 'Cycling' }
]

const canvas  = ref<HTMLElement | null>(null)
const base    = ref<BaseId>('standard')
const heatmap = ref(false)
/** Kilometre marks along the selected route: on until switched off, as the athlete asked. */
const kmMarks = ref(true)
/** Highlight dots and the rings beside the route; they can be in the way. */
const showHighlights = ref(true)
/** Whether the tiles on screen are dark: the overlay colours (routes.css) follow the map. */
const mapIsDark = ref(true)

let map: L.Map | null = null
let baseLayer: L.TileLayer | null = null
let heatLayer: L.TileLayer | null = null
let startMarker: L.Marker | null = null
let hoverMarker: L.CircleMarker | null = null
const routeLayer     = L.layerGroup()
const highlightLayer = L.layerGroup()
let resizeObserver: ResizeObserver | null = null
let themeObserver: MutationObserver | null = null
/** The route the view was last fitted to, so re-renders do not yank the map around. */
let fittedTo: string | null = null

const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'

/** The theme's page colour decides between the dark and the light base map. */
function isDarkTheme(): boolean {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--surface-0').trim()
  const hex = raw.match(/^#([0-9a-f]{6})$/i)?.[1]
  if (!hex) return true
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128
}

function makeBase(): L.TileLayer {
  if (base.value === 'cycling') {
    return L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', {
      maxZoom: 19, subdomains: 'abc',
      attribution: `${OSM} | <a href="https://www.cyclosm.org" target="_blank" rel="noopener">CyclOSM</a>`
    })
  }
  // OpenStreetMap's own tiles: the keyless base maps that come in a dark version (CARTO's)
  // started answering "API key required". In a dark theme the tiles are darkened by a CSS
  // filter instead (.rp-tiles-dark in routes.css).
  return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: OSM, className: isDarkTheme() ? 'rp-tiles-dark' : ''
  })
}

function applyBase() {
  mapIsDark.value = base.value === 'standard' && isDarkTheme()
  if (!map) return
  baseLayer?.remove()
  baseLayer = makeBase().addTo(map)
  baseLayer.bringToBack()
}

/** Garmin's popularity heatmap for the bike type, as the Course Creator draws it. */
function applyHeatmap() {
  if (!map) return
  heatLayer?.remove()
  heatLayer = null
  if (!heatmap.value) return
  heatLayer = L.tileLayer(`https://gcx.garmin.com/maptile/popular-routes/${GARMIN_HEATMAP_TYPE[props.type]}/{z}/{x}/{y}.png`, {
    minZoom: 8, maxNativeZoom: 16, maxZoom: 19, opacity: 0.85, className: 'rp-heat-tiles',
    attribution: 'Popularity: Garmin'
  }).addTo(map)
}

// A pin with a flag, not one more dot: as a blue dot it read as just another point on the
// route, the same colour as the line and the highlights. The tip sits on the start.
const startIcon = L.divIcon({
  className: 'rp-start-icon',
  html: '<span class="rp-start-pin"><i class="fa-solid fa-flag"></i></span>',
  iconSize: [34, 42],
  iconAnchor: [17, 40]
})

function applyStart() {
  if (!map) return
  if (!props.start) {
    startMarker?.remove()
    startMarker = null
    return
  }
  const at: L.LatLngExpression = [props.start.lat, props.start.lng]
  if (!startMarker) {
    startMarker = L.marker(at, { icon: startIcon, draggable: true, zIndexOffset: 1000, title: 'Start (drag to move)' }).addTo(map)
    startMarker.on('dragend', () => {
      const p = startMarker!.getLatLng()
      emit('pick', { lat: p.lat, lng: p.lng })
    })
  } else {
    startMarker.setLatLng(at)
  }
  // With no route to frame, the start is what there is to look at: bring it into view, and
  // close enough to see the roads around it.
  if (props.routes.length === 0 && (map.getZoom() < 11 || !map.getBounds().pad(-0.2).contains(at))) {
    map.setView(at, Math.max(map.getZoom(), 12))
  }
}

/**
 * Kilometre marks along a route: every 5 km up to 60 km, every 10 km beyond, so a long route
 * does not turn into a row of labels. Measured on the stored line.
 */
function kmMarksFor(route: PlannedRoute): L.Marker[] {
  const g = route.geometry
  const step = route.distanceKm > 60 ? 10 : 5
  const rad = Math.PI / 180
  const out: L.Marker[] = []
  let along = 0
  let next = step
  for (let i = 1; i < g.length; i++) {
    const [lat1, lng1] = g[i - 1]
    const [lat2, lng2] = g[i]
    const h = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2
    const seg = 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
    while (seg > 0 && along + seg >= next && next < route.distanceKm - step / 3) {
      const t = (next - along) / seg
      const at: L.LatLngTuple = [lat1 + t * (lat2 - lat1), lng1 + t * (lng2 - lng1)]
      const label = document.createElement('span')
      label.className = 'rp-km'
      label.textContent = String(next)
      out.push(L.marker(at, {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: 'rp-km-icon', html: label, iconSize: [24, 16], iconAnchor: [12, 8] })
      }))
      next += step
    }
    along += seg
  }
  return out
}

/** A few arrowheads along the line: a loop reads differently clockwise and anticlockwise. */
function arrowsFor(route: PlannedRoute): L.Marker[] {
  const g = route.geometry
  const out: L.Marker[] = []
  for (const share of [0.12, 0.37, 0.62, 0.87]) {
    const i = Math.min(g.length - 2, Math.max(0, Math.floor(g.length * share)))
    const [lat1, lng1] = g[i]
    const [lat2, lng2] = g[Math.min(g.length - 1, i + 3)]
    const angle = Math.atan2((lng2 - lng1) * Math.cos((lat1 * Math.PI) / 180), lat2 - lat1) * (180 / Math.PI)
    out.push(L.marker([lat1, lng1], {
      interactive: false, keyboard: false,
      icon: L.divIcon({
        className: 'rp-arrow-icon',
        html: `<i class="fa-solid fa-chevron-up" style="transform: rotate(${angle.toFixed(0)}deg)"></i>`,
        iconSize: [16, 16], iconAnchor: [8, 8]
      })
    }))
  }
  return out
}

/**
 * Tooltip text as a DOM node. Leaflet sets a string as innerHTML, and a highlight's name (or a
 * route name built from one) is whatever someone typed on Komoot: text, never markup.
 */
function tipText(text: string): HTMLElement {
  const el = document.createElement('span')
  el.textContent = text
  return el
}

/** Popup content is built as DOM nodes: highlight names come from Komoot and are not markup. */
function highlightPopup(h: RouteHighlight, beside = false): HTMLElement {
  const el = document.createElement('div')
  el.className = 'rp-popup'
  if (h.imageUrl) {
    const img = document.createElement('img')
    img.src = `${h.imageUrl}?width=480&height=260&crop=true`
    img.alt = ''
    img.loading = 'lazy'
    img.addEventListener('error', () => img.remove())
    el.appendChild(img)
  }
  const name = document.createElement('div')
  name.className = 'rp-popup-name'
  name.textContent = h.name
  el.appendChild(name)
  const meta = document.createElement('div')
  meta.className = 'rp-popup-meta'
  const what = h.kind === 'segment' ? `Segment, ${h.lengthKm.toFixed(1)} km` : 'Point'
  meta.textContent = beside
    ? `${what}, not on the route${h.close ? `; ${h.close} other${h.close === 1 ? '' : 's'} within 500 m` : ''}`
    : `${what} at km ${h.atKm.toFixed(1)}`
  el.appendChild(meta)
  const link = document.createElement('a')
  link.href = `https://www.komoot.com/highlight/${h.id}`
  link.target = '_blank'
  link.rel = 'noopener'
  link.textContent = 'Open on Komoot'
  el.appendChild(link)
  return el
}

function drawRoutes() {
  if (!map) return
  routeLayer.clearLayers()
  highlightLayer.clearLayers()
  const selected = props.routes.find(r => r.id === props.selectedId) ?? null

  for (const route of props.routes) {
    if (route === selected) continue
    const line = route.geometry.map(([lat, lng]) => [lat, lng] as L.LatLngTuple)
    L.polyline(line, { className: 'rp-line', interactive: false }).addTo(routeLayer)
    // A wide invisible line on top: a 3px line is too thin a target to click.
    L.polyline(line, { className: 'rp-line-hit', weight: 16 })
      .on('click', e => { L.DomEvent.stopPropagation(e); emit('select', route.id) })
      .bindTooltip(tipText(route.name), { sticky: true, className: 'rp-tip' })
      .addTo(routeLayer)
  }

  if (selected) {
    const line = selected.geometry.map(([lat, lng]) => [lat, lng] as L.LatLngTuple)
    L.polyline(line, { className: 'rp-line-casing', interactive: false }).addTo(routeLayer)
    L.polyline(line, { className: 'rp-line is-selected', interactive: false }).addTo(routeLayer)
    arrowsFor(selected).forEach(m => m.addTo(routeLayer))
    if (kmMarks.value) kmMarksFor(selected).forEach(m => m.addTo(routeLayer))
    // Editing: a wide grab line on top, pressed and dragged to move the route.
    if (props.editing) {
      L.polyline(line, { className: 'rp-line-grab', weight: 18 })
        .on('mousedown', e => startDrag(e as L.LeafletMouseEvent))
        .addTo(routeLayer)
    }

    // Rings for the highlights beside the route while editing, under the route's own dots.
    if (props.editing && showHighlights.value) {
      for (const h of props.nearby ?? []) {
        L.circleMarker([h.lat, h.lng], { radius: (h.close ?? 0) >= 2 ? 7 : 5, className: 'rp-hl-near' })
          .bindTooltip(tipText(h.name), { direction: 'top', offset: [0, -6], className: 'rp-tip' })
          .bindPopup(() => highlightPopup(h, true), { className: 'rp-popup-wrap', maxWidth: 260, minWidth: 220 })
          .addTo(highlightLayer)
      }
    }

    for (const h of showHighlights.value ? selected.highlights : []) {
      L.circleMarker([h.lat, h.lng], { radius: h.chosen ? 6 : 4.5, className: h.chosen ? 'rp-hl is-chosen' : 'rp-hl' })
        .bindTooltip(tipText(h.name), { direction: 'top', offset: [0, -6], className: 'rp-tip' })
        .bindPopup(() => highlightPopup(h), { className: 'rp-popup-wrap', maxWidth: 260, minWidth: 220 })
        .addTo(highlightLayer)
    }

    // While editing, the view stays where the athlete is working: a new line after each drag
    // would otherwise zoom out to the whole route.
    const key = `${selected.id}:${selected.geometry.length}`
    if (props.editing && fittedTo?.startsWith(`${selected.id}:`)) fittedTo = key
    if (fittedTo !== key) {
      fittedTo = key
      map.fitBounds(L.latLngBounds(line), { padding: [48, 48] })
    }
  } else {
    fittedTo = null
  }
}

// ── Dragging the line (editing a saved route) ──

const dragIcon = L.divIcon({ className: 'rp-drag-icon', html: '<span></span>', iconSize: [16, 16], iconAnchor: [8, 8] })
/** A drop within this many pixels of a ring lands on that highlight. */
const SNAP_PX = 22
/** Shorter than this a drag was a click, and nothing changes. */
const MIN_DRAG_PX = 8

function startDrag(e: L.LeafletMouseEvent) {
  if (!map || props.busy) return
  // stop() on a Leaflet event only stops it reaching the map; the DOM mousedown's default
  // (starting a text selection across the page while dragging) needs the original event.
  L.DomEvent.stop(e)
  L.DomEvent.preventDefault(e.originalEvent)
  const m = map
  m.dragging.disable()
  const from = e.latlng
  const ghost = L.marker(from, { icon: dragIcon, interactive: false, keyboard: false }).addTo(m)
  const guide = L.polyline([from, from], { className: 'rp-drag-guide', interactive: false }).addTo(m)
  let done = false
  const move = (ev: L.LeafletMouseEvent) => {
    ghost.setLatLng(ev.latlng)
    guide.setLatLngs([from, ev.latlng])
  }
  const finish = (to: L.LatLng | null) => {
    if (done) return
    done = true
    m.off('mousemove', move)
    m.off('mouseup', up)
    document.removeEventListener('mouseup', outside)
    m.dragging.enable()
    ghost.remove()
    guide.remove()
    if (!to) return
    // Snap to a ring: the athlete steers by the highlights.
    const p = m.latLngToContainerPoint(to)
    let snap: RouteHighlight | null = null
    let best = SNAP_PX
    for (const h of showHighlights.value ? props.nearby ?? [] : []) {
      const d = m.latLngToContainerPoint([h.lat, h.lng]).distanceTo(p)
      if (d < best) { best = d; snap = h }
    }
    const target = snap ? L.latLng(snap.lat, snap.lng) : to
    if (m.latLngToContainerPoint(from).distanceTo(m.latLngToContainerPoint(target)) < MIN_DRAG_PX) return
    emit('reshape', { from: { lat: from.lat, lng: from.lng }, to: { lat: target.lat, lng: target.lng } })
  }
  const up = (ev: L.LeafletMouseEvent) => finish(ev.latlng)
  // Let go outside the map: the drag is cancelled.
  const outside = () => setTimeout(() => finish(null), 0)
  m.on('mousemove', move)
  m.on('mouseup', up)
  document.addEventListener('mouseup', outside)
}

function applyHover() {
  if (!map) return
  if (!props.hover) {
    hoverMarker?.remove()
    hoverMarker = null
    return
  }
  const at: L.LatLngExpression = [props.hover.lat, props.hover.lng]
  if (hoverMarker) hoverMarker.setLatLng(at)
  else hoverMarker = L.circleMarker(at, { radius: 6, className: 'rp-hover', interactive: false }).addTo(map)
}

onMounted(() => {
  if (!canvas.value) return
  const first = props.start ?? props.routes[0]?.start
  map = L.map(canvas.value, { zoomControl: false, attributionControl: true })
    .setView(first ? [first.lat, first.lng] : [52.1, 5.3], first ? 12 : 8)
  map.attributionControl.setPrefix(false)
  L.control.zoom({ position: 'bottomright' }).addTo(map)
  routeLayer.addTo(map)
  highlightLayer.addTo(map)

  map.on('click', e => { if (props.picking) emit('pick', { lat: e.latlng.lat, lng: e.latlng.lng }) })
  // Right-click sets the start at any time, without entering picking mode first.
  map.on('contextmenu', e => emit('pick', { lat: e.latlng.lat, lng: e.latlng.lng }))

  applyBase()
  applyHeatmap()
  applyStart()
  drawRoutes()

  // The map is laid out by CSS, and Leaflet only learns its size when told.
  resizeObserver = new ResizeObserver(() => map?.invalidateSize())
  resizeObserver.observe(canvas.value)
  themeObserver = new MutationObserver(() => { if (base.value === 'standard') applyBase() })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  themeObserver?.disconnect()
  map?.remove()
  map = null
})

watch(base, applyBase)
watch([heatmap, () => props.type], applyHeatmap)
watch(() => props.start, applyStart, { deep: true })
watch([() => props.routes, () => props.selectedId, kmMarks, showHighlights, () => props.editing, () => props.nearby], drawRoutes)
watch(() => props.hover, applyHover)
</script>
