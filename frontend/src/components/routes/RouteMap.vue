<template>
  <!-- The planner's map. Leaflet owns everything inside .rp-map-canvas; Vue only renders the
       controls on top of it. Colours come from CSS (class names on the paths), never from
       Leaflet options: a path option becomes an SVG attribute, where var() does not work. -->
  <div class="rp-map" :class="{ 'is-picking': picking, 'is-editing': editing, 'on-light': !mapIsDark, 'is-far': zoomedOut, 'on-cycling': base === 'cycling', 'with-heat': heatmap }">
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
      <!-- The layers behind one button: as a row of toggles they crowded the map. -->
      <div ref="menuWrap" class="rp-map-menu-wrap">
        <button
          type="button" class="rp-map-btn rp-map-gear" :class="{ 'is-active': menuOpen }"
          :aria-expanded="menuOpen" aria-haspopup="true" aria-label="Map settings" title="Map settings"
          @click="menuOpen = !menuOpen"
        ><i class="fa-solid fa-layer-group"></i></button>
        <div v-if="menuOpen" class="rp-map-menu" role="group" aria-label="Map settings" @keydown.esc.stop="menuOpen = false">
          <label class="rp-map-menu-row">
            <input v-model="showHighlights" type="checkbox" />
            <span>Highlights <small>what Komoot riders recommend</small></span>
          </label>
          <label class="rp-map-menu-row">
            <input v-model="kmMarks" type="checkbox" />
            <span>Kilometre marks <small>every km, fewer when zoomed out</small></span>
          </label>
          <label class="rp-map-menu-row">
            <input v-model="heatmap" type="checkbox" />
            <span>Popularity <small>where Garmin riders ride most</small></span>
          </label>
        </div>
      </div>
    </div>

    <!-- Undo / redo while editing, where the dragging happens (also Ctrl+Z / Ctrl+Y). -->
    <div v-if="editing" class="rp-map-history">
      <div class="rp-map-seg" role="group" aria-label="Edit history">
        <button
          type="button" class="rp-map-btn" :disabled="busy || !canUndo"
          aria-label="Undo" title="Undo (Ctrl+Z)" @click="emit('step-edit', 'undo')"
        ><i class="fa-solid fa-rotate-left"></i></button>
        <button
          type="button" class="rp-map-btn" :disabled="busy || !canRedo"
          aria-label="Redo" title="Redo (Ctrl+Y)" @click="emit('step-edit', 'redo')"
        ><i class="fa-solid fa-rotate-right"></i></button>
      </div>
      <!-- The other way round: routed again, so one-way streets stay legal. -->
      <button
        type="button" class="rp-map-btn rp-map-reverse" :disabled="busy || locked"
        title="Ride it the other way round" @click="emit('reverse')"
      >Reverse</button>
      <!-- Done and Cancel here too: on a phone the card's are below the whole form. -->
      <button type="button" class="rp-map-btn rp-map-cancel" :disabled="busy" @click="emit('cancel-edit')">Cancel</button>
      <button type="button" class="rp-map-btn rp-map-done" @click="emit('stop-edit')">Done</button>
    </div>

    <!-- A layer that could not be loaded says so, instead of the map just staying empty. -->
    <div v-if="mapWarnings.length" class="rp-map-warning" role="status">
      <p v-for="w in mapWarnings" :key="w"><i class="fa-solid fa-triangle-exclamation"></i> {{ w }}</p>
    </div>

    <div v-if="picking" class="rp-map-hint">Click the map to set the start</div>
    <div v-else-if="rerouting" class="rp-map-hint"><i class="fa-solid fa-spinner fa-spin"></i> Rerouting</div>
    <div v-else-if="editing" class="rp-map-hint">Drag the line or a white point to another road · drop it on a ring to pass that highlight · click the line to add a point, a point to remove it</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { HighlightDates, PlannedRoute, RouteHighlight, RouteMapLayers, RoutePlace, RouteType } from '@/types'
import { GARMIN_HEATMAP_TYPE, highlightAge, highlightTipRows, visibleHighlights } from '@/utils/routes'
import { useRoutesStore } from '@/stores/routes.store'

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
  /** The route being edited is busy (an edit routing, a send, a save): it cannot be dragged. */
  busy?: boolean
  /** An edit is being routed. */
  rerouting?: boolean
  /** Komoot's highlights could not be loaded while editing. */
  nearbyFailed?: boolean
  /** Another route is being made or reworked: one change to the routes at a time. */
  locked?: boolean
  /** The route being edited has a change to undo / to redo. */
  canUndo?: boolean
  canRedo?: boolean
  /** When each highlight was created and last had a tip or photo, by id (loaded on demand). */
  dates?: Record<number, HighlightDates>
  staleMonths?: number
  /** Outdated highlights are left out (the planner's settings): no pin, no ring. */
  hideStale?: boolean
}>()

const emit = defineEmits<{
  select: [id: number]
  /** The athlete chose a start on the map: a click while picking, a right-click, or a drag of the marker. */
  pick: [point: { lat: number; lng: number }]
  /** The line grabbed at `from`, or via point `moveIndex` moved; both dropped at `to`. Or via point `removeIndex` taken out, or a point added on the line at `insertAt`. */
  reshape: [change: { from?: { lat: number; lng: number }; moveIndex?: number; removeIndex?: number; to?: { lat: number; lng: number }; insertAt?: { lat: number; lng: number } }]
  'step-edit': [direction: 'undo' | 'redo']
  /** Ride the route being edited the other way round. */
  reverse: []
  /** Stop editing (the map's Done). */
  'stop-edit': []
  'cancel-edit': []
  /** While editing: the part of the map in view (centre, radius to a corner in km), to load its highlights. */
  view: [view: { lat: number; lng: number; radiusKm: number }]
}>()

type BaseId = 'standard' | 'cycling'
const BASES: Array<{ id: BaseId; label: string }> = [
  { id: 'standard', label: 'Map' },
  { id: 'cycling',  label: 'Cycling' }
]

const canvas  = ref<HTMLElement | null>(null)
// The layer choices live in the planner's settings, so the map opens the way it was left.
const store = useRoutesStore()
const layer = <K extends keyof RouteMapLayers>(key: K) =>
  computed<RouteMapLayers[K]>({ get: () => store.mapLayers[key], set: v => store.setMapLayers({ [key]: v }) })
const base    = layer('base')
const heatmap = layer('heatmap')
/** Kilometre marks along the selected route: on until switched off, as the athlete asked. */
const kmMarks = layer('kmMarks')
/** Highlight dots and the rings beside the route; they can be in the way. */
const showHighlights = layer('highlights')
/** Zoomed out this far, unpaved dashes are drawn shorter and closer together. */
const FAR_ZOOM = 13
const zoomedOut = ref(false)

// ── Map settings menu ──
const menuOpen = ref(false)
const menuWrap = ref<HTMLElement | null>(null)
/** A click outside the menu closes it. */
function onDocPointer(e: PointerEvent) {
  if (menuOpen.value && menuWrap.value && !menuWrap.value.contains(e.target as Node)) menuOpen.value = false
}

/** Whether the tiles on screen are dark: the overlay colours (routes.css) follow the map. */
const mapIsDark = ref(true)

let map: L.Map | null = null
let baseLayer: L.TileLayer | null = null
let heatLayer: L.TileLayer | null = null
let startMarker: L.Marker | null = null
let hoverMarker: L.CircleMarker | null = null
const routeLayer     = L.layerGroup()
const highlightLayer = L.layerGroup()
/**
 * The rings beside the route while editing, in a layer (and pane) of their own: they arrive as
 * the map is panned, and redrawing every line for them made the route flicker on each move.
 */
const nearbyLayer    = L.layerGroup()
/** Kilometre marks, redrawn on zoom: their spacing depends on it. */
const kmLayer        = L.layerGroup()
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
/** Garmin's popularity tiles are failing (several errors and not one tile loaded). */
const heatFailed = ref(false)
/** Errors before a layer that never loaded a tile is called failed: one can be a hiccup. */
const HEAT_FAIL_AFTER = 3

function applyHeatmap() {
  if (!map) return
  heatLayer?.remove()
  heatLayer = null
  heatFailed.value = false
  if (!heatmap.value) return
  let loaded = 0
  let failed = 0
  heatLayer = L.tileLayer(`https://gcx.garmin.com/maptile/popular-routes/${GARMIN_HEATMAP_TYPE[props.type]}/{z}/{x}/{y}.png`, {
    minZoom: 8, maxNativeZoom: 16, maxZoom: 19, opacity: 0.85, className: 'rp-heat-tiles', pane: 'rp-heat',
    attribution: 'Popularity: Garmin'
  })
    .on('tileload', () => { loaded++; heatFailed.value = false })
    .on('tileerror', () => { failed++; if (loaded === 0 && failed >= HEAT_FAIL_AFTER) heatFailed.value = true })
    .addTo(map)
}

/** What could not be loaded, said on the map. */
const mapWarnings = computed(() => [
  heatmap.value && heatFailed.value ? 'Garmin popularity could not be loaded' : null,
  props.editing && showHighlights.value && props.nearbyFailed ? 'Komoot highlights could not be loaded' : null
].filter((w): w is string => !!w))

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

/** Kilometre marks at least this many pixels apart, or the labels run into each other. */
const KM_MARK_MIN_PX = 44
/** The steps tried, smallest first: every kilometre when zoomed in far enough. */
const KM_MARK_STEPS = [1, 2, 5, 10, 20]

/** The smallest step whose marks stay KM_MARK_MIN_PX apart at the map's zoom. */
function kmStepAt(lat: number): number {
  if (!map) return 5
  const metresPerPx = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / 2 ** (map.getZoom() + 8)
  const pxPerKm = 1000 / metresPerPx
  return KM_MARK_STEPS.find(s => s * pxPerKm >= KM_MARK_MIN_PX) ?? KM_MARK_STEPS[KM_MARK_STEPS.length - 1]
}

/**
 * Kilometre marks along a route: every kilometre when zoomed in, thinned to every 2, 5, 10 or
 * 20 as the map zooms out, so they never overlap. Measured on the stored line.
 */
function kmMarksFor(route: PlannedRoute): L.Marker[] {
  const g = route.geometry
  if (!g.length) return []
  const step = kmStepAt(g[0][0])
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
        // Under the edit handles, so a label never covers a point that can be dragged.
        zIndexOffset: props.editing ? -1000 : 0,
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
  const el = document.createElement('div')
  el.className = 'trend-tooltip rp-tip-body'
  const row = document.createElement('div')
  row.className = 'tt-row'
  row.textContent = text
  el.appendChild(row)
  return el
}

/**
 * A highlight's map tooltip in the app's data tooltip markup (title, rows with an icon), built as
 * DOM nodes: names come from Komoot and are not markup. Read when it opens, so dates loaded
 * since are in it.
 */
function highlightTip(h: RouteHighlight, beside = false): HTMLElement {
  const el = document.createElement('div')
  el.className = 'trend-tooltip rp-tip-body'
  const title = document.createElement('div')
  title.className = 'tt-date'
  title.textContent = beside ? 'Beside the route' : 'Highlight'
  el.appendChild(title)
  for (const r of highlightTipRows(beside ? { ...h, atKm: null } : h, props.dates?.[h.id], props.staleMonths)) {
    const row = document.createElement('div')
    row.className = 'tt-row'
    const icon = document.createElement('i')
    icon.className = `fa-solid tt-icon ${r.icon ?? ''}${r.warn ? ' tt-icon--warn' : ''}${r.muted ? ' tt-icon--muted' : ''}`
    const text = document.createElement('span')
    text.textContent = r.text
    row.append(icon, text)
    el.appendChild(row)
  }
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
  // How fresh it is: an old highlight nobody touched in a long time may be a path that is gone.
  const age = highlightAge(props.dates?.[h.id], props.staleMonths)
  if (age) {
    const line = document.createElement('div')
    line.className = age.stale ? 'rp-popup-age is-stale' : 'rp-popup-age'
    line.textContent = age.text
    el.appendChild(line)
  }
  const link = document.createElement('a')
  link.href = `https://www.komoot.com/highlight/${h.id}`
  link.target = '_blank'
  link.rel = 'noopener'
  link.textContent = 'Open on Komoot'
  el.appendChild(link)
  return el
}

/**
 * The selected line in runs of one surface, by its surface per point (`surfaceLine`: p paved,
 * c cobbles, g gravel, t unpaved, s singletrack, u unknown). Each run is drawn in that surface's
 * colour and pattern (`.is-surf-<letter>`, the same colours as the legend). Neighbouring runs
 * share their end point, so the line has no gaps. Without a surface per point it is one run drawn
 * like paved (code p): dimmed as unknown, the selected route looked unselected.
 */
function surfaceRuns(route: PlannedRoute): Array<{ code: string; points: L.LatLngTuple[] }> {
  const g = route.geometry
  const line = route.surfaceLine
  const all = g.map(([lat, lng]) => [lat, lng] as L.LatLngTuple)
  if (!line || line.length !== g.length) return [{ code: 'p', points: all }]
  const runs: Array<{ code: string; points: L.LatLngTuple[] }> = []
  for (let i = 0; i < g.length - 1; i++) {
    const code = 'pcgtsu'.includes(line[i]) ? line[i] : 'u'
    const last = runs[runs.length - 1]
    if (last && last.code === code) last.points.push(all[i + 1])
    else runs.push({ code, points: [all[i], all[i + 1]] })
  }
  return runs
}

/** Rings for the highlights beside the route while editing, under the route's own dots. */
function drawNearby() {
  nearbyLayer.clearLayers()
  if (!map || !props.editing || !showHighlights.value) return
  for (const h of props.nearby ?? []) {
    L.circleMarker([h.lat, h.lng], { radius: (h.close ?? 0) >= 2 ? 8 : 6, className: 'rp-hl-near', pane: 'rp-rings' })
      .bindTooltip(() => highlightTip(h, true), { direction: 'top', offset: [0, -6], className: 'rp-tip' })
      .bindPopup(() => highlightPopup(h, true), { className: 'rp-popup-wrap', maxWidth: 260, minWidth: 220 })
      .addTo(nearbyLayer)
  }
}

/** The selected route's kilometre marks, at the spacing the zoom allows. */
function drawKmMarks() {
  kmLayer.clearLayers()
  const selected = props.routes.find(r => r.id === props.selectedId)
  // While editing they stay, set apart from the white handles (dark, below them, click-through).
  if (map && selected && kmMarks.value) kmMarksFor(selected).forEach(m => m.addTo(kmLayer))
}

let viewTimer: ReturnType<typeof setTimeout> | null = null

/** While editing, tell the planner what is in view (after the map has settled), so its highlights show too. */
function reportView() {
  if (viewTimer) clearTimeout(viewTimer)
  if (!props.editing) return
  viewTimer = setTimeout(() => {
    if (!map || !props.editing) return
    const c = map.getCenter()
    const corner = map.getBounds().getNorthEast()
    emit('view', { lat: c.lat, lng: c.lng, radiusKm: c.distanceTo(corner) / 1000 })
  }, 400)
}

function drawRoutes() {
  if (!map) return
  // Rings arriving for the view must not take the preview away while it is still in use: during
  // the drag, and while its reroute runs (the busy watcher clears it after).
  if (!dragging && !props.busy) dragLayer.clearLayers()
  hideGrab()
  drawKmMarks()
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
    L.polyline(line, { className: 'rp-line-casing', interactive: false, noClip: true }).addTo(routeLayer)
    // A colour and pattern per surface (solid paved, dashed gravel and unpaved, dotted
    // singletrack): the casing under it stays whole, so the dashes read as one line with gaps
    // rather than as pieces.
    // Not clipped to the view: a clipped path is cut again after every pan, which restarted the
    // dash pattern (the dashes jumped) and left the line missing beyond the edge while dragging.
    for (const run of surfaceRuns(selected)) {
      L.polyline(run.points, { className: `rp-line is-selected is-surf-${run.code}`, interactive: false, noClip: true }).addTo(routeLayer)
    }
    arrowsFor(selected).forEach(m => m.addTo(routeLayer))
    // Editing: a wide grab line on top, pressed and dragged to move the route.
    if (props.editing) {
      // Pointer events on the element itself, not Leaflet's mouse events: on a touch screen those
      // only arrive after the finger lifts, so the drag never started and a long press reached
      // the map as a right-click instead (which set the start).
      const grab = L.polyline(line, { className: 'rp-line-grab', weight: COARSE ? 32 : 18 })
        .on('mousemove', e => showGrab(e as L.LeafletMouseEvent))
        .on('mouseout', hideGrab)
        .addTo(routeLayer)
      grab.getElement()?.addEventListener('pointerdown', ev => startDrag(ev as PointerEvent))
      // The via points the route hangs on, as handles: drag one to move it, or drag the line
      // between two of them to add one. Only the stretch between its neighbours is redrawn.
      ;(selected.waypoints ?? []).forEach(([lat, lng], index) => {
        const handle = L.marker([lat, lng], { icon: COARSE ? viaIconTouch : viaIcon, zIndexOffset: 800, keyboard: false, title: 'Drag to move this point, click to remove it' })
          .on('mouseover', hideGrab)
          .addTo(routeLayer)
        handle.getElement()?.addEventListener('pointerdown', ev => startDrag(ev as PointerEvent, index))
        // Right-click on a point offers the same as a click: removing it.
        handle.getElement()?.addEventListener('contextmenu', ev => {
          ev.preventDefault()
          ev.stopPropagation()
          if (map && !props.busy) offerRemove(map, index, L.latLng(lat, lng))
        })
      })
    }


    // Highlights as amber badges above the line: as small blue dots they were the route's own
    // colour and the athlete could not pick them out. The ones the route was built around carry
    // a star and are larger; the ones it merely passes are plain dots.
    // Possibly outdated ones are inverted (dark, amber rim, an exclamation mark), as the profile's
    // badges trade the star for a warning: in plain amber they looked like every other highlight.
    for (const h of showHighlights.value ? visibleHighlights(selected.highlights, props.dates, props.staleMonths, props.hideStale) : []) {
      const size = h.chosen ? 24 : 15
      const stale = highlightAge(props.dates?.[h.id], props.staleMonths)?.stale ?? false
      const pinClass = `rp-hl-pin${h.chosen ? ' is-chosen' : ''}${stale ? ' is-stale' : ''}`
      const glyph = stale ? 'fa-exclamation' : h.chosen ? 'fa-star' : null
      L.marker([h.lat, h.lng], {
        icon: L.divIcon({
          className: 'rp-hl-icon',
          html: `<span class="${pinClass}">${glyph ? `<i class="fa-solid ${glyph}"></i>` : ''}</span>`,
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2]
        }),
        zIndexOffset: h.chosen ? 600 : 500,
        keyboard: false
      })
        .bindTooltip(() => highlightTip(h), { direction: 'top', offset: [0, -size / 2], className: 'rp-tip' })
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
//
// As in Garmin's course editor: the route hangs on via points (the white handles). Grab the
// line or a handle and the stretch between the two neighbouring via points is what changes:
// while dragging it is greyed out and an elastic runs from one neighbour through the pointer
// to the other. On release the planner routes that stretch; the elastic stays until it has.

const dragIcon = L.divIcon({ className: 'rp-drag-icon', html: '<span></span>', iconSize: [18, 18], iconAnchor: [9, 9] })
/** A touch screen: bigger targets, and a long press is not a right-click. */
const COARSE = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches
/** A via point's handle: white with a dark rim, like Garmin's shaping points. */
const viaIcon = L.divIcon({ className: 'rp-via-icon', html: '<span></span>', iconSize: [16, 16], iconAnchor: [8, 8] })
/** The same, with a finger-sized target around it (the dot itself stays the same size). */
const viaIconTouch = L.divIcon({ className: 'rp-via-icon is-touch', html: '<span></span>', iconSize: [36, 36], iconAnchor: [18, 18] })
/** Where the line would be grabbed, under the pointer while it is over the line. */
const grabIcon = L.divIcon({ className: 'rp-grab-icon', html: '<span></span>', iconSize: [14, 14], iconAnchor: [7, 7] })
/** A drop within this many pixels of a ring lands on that highlight. */
const SNAP_PX = 22
/** Shorter than this a drag was a click, and nothing changes. */
const MIN_DRAG_PX = 8
/** A via point the line passes this much further on than its closest pass is still its first pass (metres). */
const VIA_PASS_SLACK_M = 25

/** The elastic, the greyed stretch and the dragged point: kept after release until the new line is in. */
const dragLayer = L.layerGroup()
let grabMarker: L.Marker | null = null

/** A route's line in metres along it, for placing points on it (the backend does the same). */
interface LineGeo { pts: Array<[number, number]>; along: number[] }

/** Per geometry array, so moving the pointer along a long line does not measure it again each time. */
const geoCache = new WeakMap<PlannedRoute['geometry'], LineGeo>()

function lineGeo(route: PlannedRoute): LineGeo {
  const hit = geoCache.get(route.geometry)
  if (hit) return hit
  const geo = measureLine(route)
  geoCache.set(route.geometry, geo)
  return geo
}

function measureLine(route: PlannedRoute): LineGeo {
  const pts = route.geometry.map(([lat, lng]) => [lat, lng] as [number, number])
  const along = [0]
  for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + metresBetween(pts[i - 1], pts[i]))
  return { pts, along }
}

function metresBetween(a: [number, number], b: [number, number]): number {
  const r = Math.PI / 180
  const x = (b[1] - a[1]) * r * Math.cos(((a[0] + b[0]) / 2) * r)
  return 6371000 * Math.hypot(x, (b[0] - a[0]) * r)
}

/** The first place at or after `fromM` where the line passes `p` (within the slack of its closest pass). */
function placeOn(geo: LineGeo, p: [number, number], fromM = 0): { at: number; point: [number, number] } {
  const hits: Array<{ d: number; at: number; point: [number, number] }> = []
  let best = Infinity
  const r = Math.PI / 180
  const kx = Math.cos(p[0] * r)
  for (let i = 1; i < geo.pts.length; i++) {
    if (geo.along[i] < fromM) continue
    const [ay, ax] = geo.pts[i - 1]
    const [by, bx] = geo.pts[i]
    const dx = (bx - ax) * kx, dy = by - ay
    const len2 = dx * dx + dy * dy
    let t = len2 > 0 ? (((p[1] - ax) * kx) * dx + (p[0] - ay) * dy) / len2 : 0
    const seg = geo.along[i] - geo.along[i - 1]
    const tMin = seg > 0 ? Math.max(0, (fromM - geo.along[i - 1]) / seg) : 0
    t = Math.max(tMin, Math.min(1, t))
    const point: [number, number] = [ay + t * (by - ay), ax + t * (bx - ax)]
    const d = metresBetween(point, p)
    hits.push({ d, at: geo.along[i - 1] + t * seg, point })
    best = Math.min(best, d)
  }
  const first = hits.find(h => h.d <= best + VIA_PASS_SLACK_M)
  return first ? { at: first.at, point: first.point } : { at: fromM, point: geo.pts[geo.pts.length - 1] }
}

/** The line between two places along it, as map points. */
function lineBetween(geo: LineGeo, fromM: number, toM: number): L.LatLngTuple[] {
  const out: L.LatLngTuple[] = []
  for (let i = 0; i < geo.pts.length; i++) if (geo.along[i] >= fromM && geo.along[i] <= toM) out.push(geo.pts[i])
  return out
}

/**
 * What a drag changes: the neighbouring via points (or the start and finish) of the grabbed
 * place, and the stretch of line between them. `viaIndex` when a handle was grabbed.
 */
function dragSpan(route: PlannedRoute, grab: L.LatLng, viaIndex?: number) {
  const geo = lineGeo(route)
  const total = geo.along[geo.along.length - 1] ?? 0
  const vias: Array<{ at: number; point: [number, number] }> = []
  let from = 0
  for (const w of route.waypoints ?? []) {
    const v = placeOn(geo, w, from)
    vias.push(v)
    from = v.at
  }
  const start = { at: 0, point: geo.pts[0] }
  const end = { at: total, point: geo.pts[geo.pts.length - 1] }
  let prev = start
  let next = end
  if (viaIndex != null) {
    prev = vias[viaIndex - 1] ?? start
    next = vias[viaIndex + 1] ?? end
  } else {
    const at = placeOn(geo, [grab.lat, grab.lng]).at
    for (const v of vias) {
      if (v.at <= at) prev = v
      else { next = v; break }
    }
  }
  return { prev: prev.point, next: next.point, stretch: lineBetween(geo, prev.at, next.at) }
}

/** The ring a pointer is over, when highlights are shown. */
function ringAt(m: L.Map, at: L.LatLng): RouteHighlight | null {
  const p = m.latLngToContainerPoint(at)
  let snap: RouteHighlight | null = null
  // A fingertip covers more than a pointer does.
  let best = COARSE ? SNAP_PX * 1.5 : SNAP_PX
  for (const h of showHighlights.value ? props.nearby ?? [] : []) {
    const d = m.latLngToContainerPoint([h.lat, h.lng]).distanceTo(p)
    if (d < best) { best = d; snap = h }
  }
  return snap
}

/** Over the line while editing: a hollow handle under the pointer says "grab here". */
function showGrab(e: L.LeafletMouseEvent) {
  if (!map || props.busy || dragging) return
  const selected = props.routes.find(r => r.id === props.selectedId)
  if (!selected) return
  const p = placeOn(lineGeo(selected), [e.latlng.lat, e.latlng.lng]).point
  if (grabMarker) grabMarker.setLatLng(p)
  else grabMarker = L.marker(p, { icon: grabIcon, interactive: false, keyboard: false, zIndexOffset: 700 }).addTo(map)
}
function hideGrab() {
  grabMarker?.remove()
  grabMarker = null
}

let dragging = false
/** Ends the drag in progress, if any: the map going away must not leave its window listeners. */
let endDrag: (() => void) | null = null

/**
 * A press on the line or on a handle (`viaIndex`), by mouse, pen or finger alike: pointer events
 * throughout, followed on the window so a drag that leaves the line keeps going.
 */
function startDrag(e: PointerEvent, viaIndex?: number) {
  if (!map || props.busy || dragging) return
  if (e.pointerType === 'mouse' && e.button !== 0) return
  const selected = props.routes.find(r => r.id === props.selectedId)
  if (!selected) return
  // Not to the map (it would pan), and no text selection across the page while dragging.
  e.preventDefault()
  e.stopPropagation()
  const m = map
  m.dragging.disable()
  hideGrab()
  dragging = true
  const pointerId = e.pointerId
  const latLngOf = (ev: PointerEvent) => m.mouseEventToLatLng(ev as unknown as MouseEvent)
  const from = latLngOf(e)
  const span = dragSpan(selected, from, viaIndex)
  dragLayer.clearLayers()
  // The stretch that is about to change, greyed over the route.
  if (span.stretch.length > 1) L.polyline(span.stretch, { className: 'rp-drag-old', interactive: false }).addTo(dragLayer)
  const elastic = L.polyline([span.prev, from, span.next], { className: 'rp-drag-guide', interactive: false }).addTo(dragLayer)
  const ghost = L.marker(from, { icon: dragIcon, interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(dragLayer)
  let done = false
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return
    ev.preventDefault()
    // Over a ring the point jumps onto it: that is where it will land.
    const latlng = latLngOf(ev)
    const ring = ringAt(m, latlng)
    const at = ring ? L.latLng(ring.lat, ring.lng) : latlng
    ghost.setLatLng(at)
    ghost.getElement()?.classList.toggle('is-snapped', !!ring)
    elastic.setLatLngs([span.prev, at, span.next])
  }
  const finish = (to: L.LatLng | null) => {
    if (done) return
    done = true
    dragging = false
    endDrag = null
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', cancel)
    m.dragging.enable()
    // A click or a drag by how far the pointer itself moved, before any snapping: a point beside
    // a ring snapped onto it on a mere click, and moved there instead of offering its menu.
    if (!to || m.latLngToContainerPoint(from).distanceTo(m.latLngToContainerPoint(to)) < MIN_DRAG_PX) {
      dragLayer.clearLayers()
      // A click on a point, not a drag: offer to remove it.
      if (to && viaIndex != null) {
        const [lat, lng] = selected.waypoints?.[viaIndex] ?? [from.lat, from.lng]
        offerRemove(m, viaIndex, L.latLng(lat, lng))
      }
      // A click on the line: a new point there, to steer the stretch around it by dragging.
      else if (to) emit('reshape', { insertAt: { lat: from.lat, lng: from.lng } })
      return
    }
    const ring = ringAt(m, to)
    const target = ring ? L.latLng(ring.lat, ring.lng) : to
    // The elastic stays, at the drop, until the new line has been drawn (drawRoutes clears it).
    ghost.setLatLng(target)
    elastic.setLatLngs([span.prev, target, span.next])
    emit('reshape', viaIndex != null
      ? { moveIndex: viaIndex, to: { lat: target.lat, lng: target.lng } }
      : { from: { lat: from.lat, lng: from.lng }, to: { lat: target.lat, lng: target.lng } })
  }
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== pointerId) return
    // Let go outside the map: the drag is cancelled.
    const r = m.getContainer().getBoundingClientRect()
    const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom
    finish(inside ? latLngOf(ev) : null)
  }
  // The system took the pointer (a scroll, an incoming call): nothing changes.
  const cancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(null) }
  endDrag = () => finish(null)
  window.addEventListener('pointermove', move, { passive: false })
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', cancel)
}

/**
 * A small menu at a via point with one action, as Garmin's course editor has: remove the point,
 * after which the line goes the router's way from the point before it to the point after it.
 * Built as DOM nodes, like the highlight popups.
 */
function offerRemove(m: L.Map, index: number, at: L.LatLng) {
  const el = document.createElement('div')
  el.className = 'rp-via-menu'
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'rp-via-remove'
  const icon = document.createElement('i')
  icon.className = 'fa-solid fa-trash-can'
  button.append(icon, document.createTextNode(' Remove point'))
  button.addEventListener('click', () => {
    m.closePopup()
    if (!props.busy) emit('reshape', { removeIndex: index })
  })
  el.appendChild(button)
  // After the click that asked for it: opened during that click, the map's own click handling
  // (closePopupOnClick) closed it again straight away.
  setTimeout(() => {
    if (map !== m) return
    L.popup({ className: 'rp-popup-wrap rp-via-popup', closeButton: false, offset: [0, -6], minWidth: 0, maxWidth: 200 })
      .setLatLng(at)
      .setContent(el)
      .openOn(m)
  }, 0)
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
  document.addEventListener('pointerdown', onDocPointer)
  if (!canvas.value) return
  const first = props.start ?? props.routes[0]?.start
  map = L.map(canvas.value, { zoomControl: false, attributionControl: true })
    .setView(first ? [first.lat, first.lng] : [52.1, 5.3], first ? 12 : 8)
  map.attributionControl.setPrefix(false)
  L.control.zoom({ position: 'bottomright' }).addTo(map)
  // The rings' own pane sits above the route lines (overlayPane is 400), so the wide grab line
  // never covers them, and below the markers (600).
  map.createPane('rp-rings').style.zIndex = '450'
  // Garmin's popularity above the route lines, so a line that follows a popular road takes its
  // colour and one that leaves it stays blue: underneath, the line hid exactly what the athlete
  // wanted to compare it with. Below the rings and markers, and never in the way of a click.
  const heatPane = map.createPane('rp-heat')
  heatPane.style.zIndex = '420'
  heatPane.style.pointerEvents = 'none'
  routeLayer.addTo(map)
  nearbyLayer.addTo(map)
  highlightLayer.addTo(map)
  kmLayer.addTo(map)
  dragLayer.addTo(map)
  map.on('zoomend', drawKmMarks)
  zoomedOut.value = map.getZoom() < FAR_ZOOM
  map.on('zoomend', () => { zoomedOut.value = (map?.getZoom() ?? FAR_ZOOM) < FAR_ZOOM })
  map.on('moveend', reportView)

  map.on('click', e => { if (props.picking) emit('pick', { lat: e.latlng.lat, lng: e.latlng.lng }) })
  // Right-click sets the start at any time, without entering picking mode first.
  // Not while editing, and not on a touch screen: there a long press is how a finger grabs
  // the line, and it set the start instead.
  map.on('contextmenu', e => {
    const pe = e.originalEvent as PointerEvent
    if (props.editing || COARSE || pe.pointerType === 'touch' || pe.pointerType === 'pen') return
    emit('pick', { lat: e.latlng.lat, lng: e.latlng.lng })
  })

  applyBase()
  applyHeatmap()
  applyStart()
  drawRoutes()
  drawNearby()

  // The map is laid out by CSS, and Leaflet only learns its size when told.
  resizeObserver = new ResizeObserver(() => map?.invalidateSize())
  resizeObserver.observe(canvas.value)
  themeObserver = new MutationObserver(() => { if (base.value === 'standard') applyBase() })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointer)
  endDrag?.()
  if (viewTimer) clearTimeout(viewTimer)
  resizeObserver?.disconnect()
  themeObserver?.disconnect()
  map?.remove()
  map = null
})

watch(base, applyBase)
watch([heatmap, () => props.type], applyHeatmap)
watch(() => props.start, applyStart, { deep: true })
// Dates arrive after the route is drawn (and the outdated months can change): the pins follow.
watch([() => props.routes, () => props.selectedId, kmMarks, showHighlights, () => props.editing, () => props.dates, () => props.staleMonths, () => props.hideStale], drawRoutes)
watch([() => props.nearby, () => props.editing, showHighlights, () => props.selectedId], drawNearby)
watch(() => props.hover, applyHover)
// Entering edit mode: the view as it is counts too, not only the next pan.
watch(() => props.editing, editing => { if (editing) reportView() })
// An edit that failed leaves the line as it was: the preview goes when the routing is over.
watch(() => props.busy, busy => { if (!busy) dragLayer.clearLayers() })
</script>
