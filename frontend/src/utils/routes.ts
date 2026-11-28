import type { PlannedRoute, RouteProgress, RouteType } from '@/types'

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
    case 'ai':      return 'The AI is choosing highlights to build routes around'
    case 'routing': return p.total ? `Comparing Garmin's and Komoot's lines: ${p.done ?? 0} of ${p.total} routes ready` : 'Routing'
    case 'naming':  return 'Naming the routes'
    default:        return 'Collecting Komoot highlights around the start'
  }
}

const SURFACE_WORDS: Array<[keyof NonNullable<PlannedRoute['surfaces']>, string]> = [
  ['paved', 'paved'], ['cobbles', 'cobbles'], ['gravel', 'gravel'], ['trail', 'unpaved']
]

/** "92% paved, 8% cobbles", or null when the surface is not known. Shares under 3% are left out. */
export const surfaceText = (route: PlannedRoute): string | null => {
  const s = route.surfaces
  if (!s) return null
  const parts = SURFACE_WORDS
    .filter(([key]) => s[key] >= 0.03)
    .map(([key, word]) => `${Math.round(s[key] * 100)}% ${word}`)
  return parts.length > 0 ? parts.join(', ') : null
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
  route.source === 'garmin' ? 'Garmin popular loop' : route.source === 'highlights' ? 'Highlight route' : 'AI route'

/** Who drew the line. A mixed line names both shares: it was put together stretch by stretch. */
export const routerText = (route: PlannedRoute): string => {
  if (route.router === 'mixed') {
    const garmin = Math.round(route.garminShare * 100)
    return `${garmin}% Garmin's popular roads, ${100 - garmin}% Komoot's routing`
  }
  if (route.source === 'garmin') return "Drawn by Garmin's popularity routing"
  if (route.router === 'garmin') return "Garmin's popular roads throughout: Komoot's line passed no more highlights"
  return "Komoot's routing throughout"
}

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
