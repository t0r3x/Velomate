import type { HighlightDates, PlannedRoute, RouteHighlight, RouteIssue, RouteProgress, RouteType } from '@/types'

/** The three bike types, in the order the form shows them. */
export const ROUTE_TYPES: Array<{ id: RouteType; label: string; icon: string; hint: string }> = [
  { id: 'road',   label: 'Road',   icon: 'fa-road',     hint: 'Paved roads and cycle paths' },
  { id: 'gravel', label: 'Gravel', icon: 'fa-tree',     hint: 'Unpaved roads and easy paths' },
  { id: 'mtb',    label: 'MTB',    icon: 'fa-mountain', hint: 'Trails and singletrack' }
]

export const routeTypeLabel = (type: RouteType): string =>
  ROUTE_TYPES.find(t => t.id === type)?.label ?? type

/** Garmin's name for a bike type in its popularity heatmap tiles. */
export const GARMIN_HEATMAP_TYPE: Record<RouteType, string> = {
  road: 'ROAD_CYCLING',
  gravel: 'GRAVEL_BIKING',
  mtb: 'MOUNTAIN_BIKING'
}

/** "2h05" / "45 min". */
export const formatDuration = (minutes: number | null): string => {
  if (minutes == null) return '-'
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}`
}

export const formatKm = (km: number): string => (km >= 100 ? km.toFixed(0) : km.toFixed(1))

/** What the status line says while a generation runs. */
export const progressText = (p: RouteProgress | null): string => {
  switch (p?.step) {
    case 'history': return 'Reading where you have ridden before'
    case 'age':     return 'Checking how recently the highlights had a tip or photo'
    case 'ai':      return 'The AI is choosing highlights to build routes around'
    case 'routing': return p.total ? `Comparing Garmin's and Komoot's lines: ${p.done ?? 0} of ${p.total} routes ready` : 'Routing'
    case 'naming':  return 'Naming the routes'
    default:        return 'Collecting Komoot highlights around the start'
  }
}

/** How the Saved list can be ordered. */
export type SavedSort = 'newest' | 'name' | 'distance' | 'ridden'
export const SAVED_SORTS: Array<{ id: SavedSort; label: string }> = [
  { id: 'newest', label: 'Newest first' },
  { id: 'ridden', label: 'Ridden lately' },
  { id: 'name', label: 'Name' },
  { id: 'distance', label: 'Shortest first' }
]

/** Lower case without accents, for searching ("Rovertsche" finds "Rövertsche"). */
const searchable = (s: string): string => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/** Routes whose name, description, start or a highlight on them holds every word of the query. */
export const searchRoutes = (routes: PlannedRoute[], query: string): PlannedRoute[] => {
  const words = searchable(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return routes
  return routes.filter(r => {
    const text = searchable([r.name, r.description ?? '', r.start?.label ?? '', ...r.highlights.map(h => h.name)].join(' '))
    return words.every(w => text.includes(w))
  })
}

const newestOf = (r: PlannedRoute): string => r.savedAt ?? r.generatedAt ?? ''
const lastRideOf = (r: PlannedRoute): string => (r.rides ?? []).reduce((a, x) => (x.date > a ? x.date : a), '')

/** The Saved list in the chosen order; ties (and never ridden, for "ridden lately") newest first. */
export const sortSavedRoutes = (routes: PlannedRoute[], sort: SavedSort): PlannedRoute[] => {
  const newest = (a: PlannedRoute, b: PlannedRoute) => newestOf(b).localeCompare(newestOf(a))
  const by: Record<SavedSort, (a: PlannedRoute, b: PlannedRoute) => number> = {
    newest,
    name: (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true }) || newest(a, b),
    distance: (a, b) => a.distanceKm - b.distanceKm || newest(a, b),
    ridden: (a, b) => lastRideOf(b).localeCompare(lastRideOf(a)) || newest(a, b)
  }
  return [...routes].sort(by[sort])
}

/** "92% paved, 8% cobbles", or null when the surface is not known: the same shares as the legend. */
export const surfaceText = (route: PlannedRoute): string | null => {
  const items = surfaceShares(route)
  return items ? items.map(l => `${l.share}% ${l.label.toLowerCase()}`).join(', ') : null
}

export const FIT_LABELS: Record<'good' | 'close' | 'poor', string> = {
  good: 'Good fit', close: 'Partly', poor: 'Poor fit'
}

export const EFFORT_LABELS: Record<NonNullable<PlannedRoute['effort']>['level'], string> = {
  easy: 'Easy', moderate: 'Moderate', hard: 'Hard', 'very-hard': 'Very hard'
}

/** "Longer than your typical ride (2h13), within your longest lately (2h58)", or a plain reason. */
export const effortText = (route: PlannedRoute): string | null => {
  const e = route.effort
  if (!e) return null
  if (e.typicalMin == null || e.longestMin == null) return 'by the clock alone: too few recent rides to compare with'
  const typical = formatDuration(e.typicalMin)
  const longest = formatDuration(e.longestMin)
  switch (e.level) {
    case 'easy': return `well under your typical ride lately (${typical})`
    case 'moderate': return `about your typical ride lately (${typical})`
    case 'hard': return `longer than your typical ride (${typical}), within your longest lately (${longest})`
    default: return `longer than your longest ride lately (${longest})`
  }
}

export const sourceLabel = (route: PlannedRoute): string =>
  route.source === 'garmin' ? 'Garmin popular loop'
    : route.source === 'highlights' ? 'Highlight route'
      : route.source === 'import' ? 'Imported' : 'AI route'

/** Who drew the line. A mixed line names both shares: it was put together stretch by stretch. */
export const routerText = (route: PlannedRoute): string => {
  if (route.source === 'import') return route.garminCourseId ? 'Imported from Garmin Connect' : 'Imported from a GPX file'
  if (route.router === 'mixed') {
    const garmin = Math.round(route.garminShare * 100)
    return `${garmin}% Garmin's popular roads, ${100 - garmin}% Komoot's routing`
  }
  if (route.source === 'garmin') return "Drawn by Garmin's popularity routing"
  if (route.router === 'garmin') {
    return route.issues?.includes('komoot-down')
      ? "Garmin's popular roads throughout: Komoot did not answer"
      : "Garmin's popular roads throughout: Komoot's line passed no more highlights"
  }
  return "Komoot's routing throughout"
}

/** What did not go as planned while a route was made, in the athlete's words (RouteIssue). */
export const ROUTE_ISSUE_TEXT: Record<RouteIssue, string> = {
  'komoot-down':     "Komoot's routing did not answer, so this route follows Garmin's line throughout, without the comparison for highlights and surface.",
  'garmin-altitude': "Garmin's altitude did not answer, so this route follows Komoot's line throughout instead of Garmin's popular roads.",
  'no-elevation':    'No altitude was available, so the climbing, the riding time and the profile leave the hills out.',
  'no-highlights':   "Komoot's highlights could not be loaded, so none are listed for this route.",
  'type-guessed':    'Garmin did not say which bike this course is for, so it was imported as a road route. Import it again with the right type if it is not.',
}

/** All of a route's issues as one remark, or null. */
export const routeIssuesText = (route: PlannedRoute): string | null =>
  route.issues?.length ? route.issues.map(i => ROUTE_ISSUE_TEXT[i]).filter(Boolean).join(' ') : null

/** Cumulative distance (km) at every point of a route's line. */
export const cumulativeKm = (geometry: PlannedRoute['geometry']): number[] => {
  const out = [0]
  const rad = Math.PI / 180
  for (let i = 1; i < geometry.length; i++) {
    const [lat1, lng1] = geometry[i - 1]
    const [lat2, lng2] = geometry[i]
    const dLat = (lat2 - lat1) * rad
    const dLng = (lng2 - lng1) * rad
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2
    out.push(out[i - 1] + 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))))
  }
  return out
}

/**
 * A highlight nobody added a tip or photo to for this long may describe a path that is gone or
 * closed (a "Komootje"): marked as possibly outdated.
 */
export const HIGHLIGHT_STALE_MONTHS = 18

export interface HighlightAge {
  /** "2019" or "Mar 2021": the newest sign of life. */
  short: string
  /** The full sentence for a tooltip. */
  text: string
  stale: boolean
}

const monthYear = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })

/** "8 months", "2 years". */
const quietFor = (months: number): string => {
  if (months < 24) { const m = Math.floor(months); return `${m} ${m === 1 ? 'month' : 'months'}` }
  return `${Math.floor(months / 12)} years`
}

const dayMonthYear = (date: string): string =>
  new Date(`${date.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

/**
 * Months since a highlight's newest sign of life: a tip or photo, its creation, or a ride of the
 * athlete's own past it. Null when nothing is known. Mirrored by the backend's
 * `services/highlight-age.ts` (it decides what the route planner leaves out): change both together.
 */
export const quietMonths = (d: HighlightDates | undefined | null, now = Date.now()): number | null => {
  if (!d) return null
  const last = d.lastActivityAt ?? d.createdAt
  if (!last) return null
  const rode = d.riddenAt ? `${d.riddenAt.slice(0, 10)}T12:00:00` : null
  const newest = rode && Date.parse(rode) > Date.parse(last) ? rode : last
  return (now - Date.parse(newest)) / (30.44 * 24 * 3600 * 1000)
}

/** Outdated: quiet for `staleMonths` or longer. Unknown is never outdated. */
export const isStaleHighlight = (d: HighlightDates | undefined | null, staleMonths = HIGHLIGHT_STALE_MONTHS, now = Date.now()): boolean => {
  const months = quietMonths(d, now)
  return months !== null && months >= staleMonths
}

/**
 * The highlights to show: all of them, or without the outdated ones when the athlete chose to
 * leave those out (the planner's settings). A highlight whose dates are not loaded is shown.
 */
export const visibleHighlights = <T extends { id: number }>(
  list: T[], dates: Record<number, HighlightDates> | undefined, staleMonths?: number, hide?: boolean
): T[] => (hide ? list.filter(h => !isStaleHighlight(dates?.[h.id], staleMonths)) : list)

/**
 * How fresh a highlight is, from when it was created and its newest tip or photo. A ride of the
 * athlete's own past it counts as a sign of life too: it resets the clock, so a highlight they
 * rode past recently is not marked outdated (in a quiet region Komoot's tips say little, the
 * athlete's tracks say more), while a ride long ago does not keep it fresh for ever.
 */
export const highlightAge = (d: HighlightDates | undefined, staleMonths = HIGHLIGHT_STALE_MONTHS, now = Date.now()): HighlightAge | null => {
  const months = quietMonths(d, now)
  if (!d || months === null) return null
  const last = (d.lastActivityAt ?? d.createdAt)!
  const stale = isStaleHighlight(d, staleMonths, now)
  const created = d.createdAt ? `Added ${monthYear(d.createdAt)}` : null
  const tip = d.lastActivityAt && d.lastActivityAt !== d.createdAt ? `newest tip or photo ${monthYear(d.lastActivityAt)}` : null
  const facts = [created, tip].filter(Boolean).join(', ') || `Last seen ${monthYear(last)}`
  const rodeText = d.riddenAt ? ` You rode here ${dayMonthYear(d.riddenAt)}.` : ''
  return {
    short: new Date(last).getFullYear() === new Date(now).getFullYear() ? monthYear(last) : String(new Date(last).getFullYear()),
    text: stale ? `${facts}.${rodeText} Nothing new in ${quietFor(months)}: the path may have changed or be closed.` : `${facts}.${rodeText}`,
    stale
  }
}

/**
 * The surface groups of `surfaceLine`, in legend order, with their labels. Singletrack (Komoot's
 * way type `trail`) is only known per point: in the stored shares it is part of Unpaved.
 */
export const SURFACE_LEGEND: Array<{ code: string; label: string }> = [
  { code: 'p', label: 'Paved' },
  { code: 'c', label: 'Cobbles' },
  { code: 'g', label: 'Gravel' },
  { code: 't', label: 'Unpaved' },
  { code: 's', label: 'Singletrack' },
  { code: 'u', label: 'Unknown' }
]

/** Which letter of `surfaceLine` each share key of `surfaces` stands for. */
const SHARE_KEYS: Record<string, keyof NonNullable<PlannedRoute['surfaces']>> = { p: 'paved', c: 'cobbles', g: 'gravel', t: 'trail', u: 'unknown' }

/**
 * A route's surface as legend items with whole-percent shares, or null when unknown. Measured
 * on the surface per point when the route has it (what the strip under the profile draws), else
 * from the stored shares. The card and the profile both use this, so they always agree.
 */
export const surfaceShares = (route: PlannedRoute): Array<{ code: string; label: string; share: number }> | null => {
  const line = route.surfaceLine
  let byCode: Record<string, number>
  if (line && line.length === route.geometry.length) {
    const km = cumulativeKm(route.geometry)
    byCode = {}
    for (let i = 0; i < line.length - 1; i++) byCode[line[i]] = (byCode[line[i]] ?? 0) + (km[i + 1] - km[i])
  } else if (route.surfaces) {
    byCode = Object.fromEntries(Object.entries(SHARE_KEYS).map(([code, key]) => [code, route.surfaces![key] ?? 0]))
  } else {
    return null
  }
  const total = Object.values(byCode).reduce((a, b) => a + b, 0)
  if (total <= 0) return null
  const items = SURFACE_LEGEND
    .map(l => ({ ...l, share: Math.round(((byCode[l.code] ?? 0) / total) * 100) }))
    .filter(l => l.share > 0)
  return items.length ? items : null
}

/** One highlight as rows of the data tooltip: what and where, then how fresh it is. */
export const highlightTipRows = (
  h: Pick<RouteHighlight, 'name' | 'kind' | 'chosen'> & { atKm?: number | null },
  dates: HighlightDates | undefined, staleMonths?: number
): Array<{ icon?: string; text: string; warn?: boolean; muted?: boolean }> => {
  const age = highlightAge(dates, staleMonths)
  const rows: Array<{ icon?: string; text: string; warn?: boolean; muted?: boolean }> = [
    { icon: h.chosen ? 'fa-star tt-icon--warn' : h.kind === 'segment' ? 'fa-route' : 'fa-location-dot', text: h.atKm != null ? `km ${h.atKm.toFixed(1)} · ${h.name}` : h.name, muted: !h.chosen }
  ]
  if (age) rows.push({ icon: age.stale ? 'fa-triangle-exclamation' : 'fa-clock', text: age.text, warn: age.stale, muted: !age.stale })
  return rows
}
