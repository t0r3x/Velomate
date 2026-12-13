import axios from 'axios';
import logger from '../logger';
import type { RouteIssue } from './database.service';

/**
 * Komoot, read without an account: Highlights near a point, the routing engine behind
 * komoot.com/plan, and Photon (Komoot's public geocoder).
 *
 * None of this is a documented API. The partner API has no highlight or discover endpoints
 * and is closed to personal projects, so these are the endpoints komoot.com itself calls.
 * Every one was checked against the live service on 2026-11-28; any of them can change
 * without notice, which is why the shapes are read defensively and a failure here must never
 * reach the rest of the app. Requests are kept few (cached highlights, a handful of routing
 * calls per generation) and carry nothing about the athlete beyond the coordinates asked for.
 */

export interface LatLng { lat: number; lng: number }
export interface RoutePoint extends LatLng { alt: number }

export interface Highlight {
  id: number;
  name: string;
  /** Komoot's sport of the rider who created it: racebike, touringbicycle, mtb_easy (gravel), mtb. */
  sport: string;
  kind: 'point' | 'segment';
  /** Mid point: where the highlight "is" for distance, bearing and scoring. */
  lat: number;
  lng: number;
  start: LatLng;
  end: LatLng;
  lengthM: number;
  /** Position in Komoot's own ordering for its sport around this point, 0 first. */
  rank: number;
  /** Other highlights within 500 m / 1.5 km, by name. Set by the route planner (markDensity()), not by Komoot. */
  close?: number;
  around?: number;
  imageUrl: string | null;
  /**
   * Komoot files it under `mtb_park`: a mountain bike trail (the MTB routes of a park, a named
   * singletrack). Its line (fetchHighlightLine()) marks singletrack where Komoot's way types say
   * only "path": they call the MTB route through the Loonse en Drunense Duinen a sand path.
   */
  mtbTrail?: boolean;
}

/**
 * The surface of a stretch. `single` is singletrack (Komoot's way type `trail`, a narrow path),
 * kept apart per point so the map can show it; in shares and everything computed from them it
 * counts as `trail` (unpaved): see shareGroupOf().
 */
export type SurfaceGroup = 'paved' | 'cobbles' | 'gravel' | 'trail' | 'single' | 'unknown';
/** The groups surface shares are kept in: singletrack is part of `trail`. */
export type ShareGroup = Exclude<SurfaceGroup, 'single'>;
export type SurfaceShares = Record<ShareGroup, number>;
export const shareGroupOf = (g: SurfaceGroup): ShareGroup => (g === 'single' ? 'trail' : g);
/** Gravel, unpaved and singletrack: what the bike type's unpaved share is made of. */
export const isUnpavedSurface = (g: SurfaceGroup | undefined): boolean => g === 'gravel' || g === 'trail' || g === 'single';

export interface RoutedTour {
  distanceM: number;
  /** Komoot's own estimate for an average rider, seconds. */
  durationS: number;
  elevationUp: number;
  elevationDown: number;
  coords: RoutePoint[];
  surfaces: SurfaceShares;
  /** Komoot's routing profile that drew it, when Komoot did (racebike, mtb_easy, mtb...). */
  profile?: string;
  /** Whose routing engine drew the line; 'mixed' when the stretches between stops were taken from both. */
  router: 'garmin' | 'komoot' | 'mixed';
  /** The surface of the stretch that starts at each point of `coords`, where the engine tells. */
  surfaceAt?: SurfaceGroup[];
  /**
   * Whether `surfaceAt` is Komoot's for the whole line, way types included (so singletrack is
   * in it): a line Komoot drew, or one Komoot followed afterwards (checkSurface() in route.service).
   */
  surfaceChecked?: boolean;
  /** Whether Komoot's MTB trails were laid over `surfaceAt` (markMtbTrails() in the route planner). */
  trailsChecked?: boolean;
  /** Share of the line's length (0..1) that Garmin's popularity routing drew. Absent means all or nothing, by `router`. */
  garminShare?: number;
  /** For a mixed line: Komoot's own complete route through the same points, kept for when Garmin cannot supply altitude. */
  komootVariant?: RoutedTour;
  /** What did not go as planned while this line was drawn (stored on the route, see RouteIssue). */
  issues?: RouteIssue[];
}

/** The tour with one more issue noted. */
export const withIssue = <T extends { issues?: RouteIssue[] }>(tour: T, issue: RouteIssue): T =>
  tour.issues?.includes(issue) ? tour : { ...tour, issues: [...(tour.issues ?? []), issue] };

const http = axios.create({
  timeout: 25_000,
  headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Timeout of a quick request: one attempt, for lookups a line can do without (see routeThrough()). */
const QUICK_TIMEOUT_MS = 8_000;

/** GET/POST with two retries on a rate limit or a server-side error. Anything else throws at once. */
const request = async <T = any>(label: string, config: Parameters<typeof http.request>[0], maxAttempts = 3): Promise<{ data: T; headers: any }> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await http.request<T>(config);
      return { data: res.data, headers: res.headers };
    } catch (err: any) {
      const status = err.response?.status;
      const retryable = status === 429 || (status >= 500 && status < 600) || err.code === 'ECONNABORTED';
      if (!retryable || attempt >= maxAttempts) {
        logger.warn(`[Komoot] ${label} failed (${status ?? err.code ?? 'no response'}): ${err.message}`);
        throw err;
      }
      const retryAfter = parseInt(err.response?.headers?.['retry-after'] ?? '0', 10);
      await sleep(retryAfter > 0 ? Math.min(retryAfter, 20) * 1000 : 1500 * attempt);
    }
  }
};

// ── Highlights ───────────────────────────────────────────────────────────────

/** The list endpoint refuses a range above 100 items. */
const PAGE_SIZE = 100;
const HIGHLIGHT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const HIGHLIGHT_CACHE_MAX = 40;
const highlightCache = new Map<string, { at: number; items: Highlight[] }>();

const toLatLng = (p: any): LatLng | null =>
  p && Number.isFinite(p.y) && Number.isFinite(p.x) ? { lat: p.y, lng: p.x } : null;

const mapHighlight = (raw: any, rank: number): Highlight | null => {
  const mid = toLatLng(raw?.midPoint) ?? toLatLng(raw?.startPoint);
  if (!mid || !Number.isFinite(raw?.id) || typeof raw?.name !== 'string' || !raw.name.trim()) return null;
  const lengthM = Number(raw.distance) > 0 ? Number(raw.distance) : 0;
  return {
    id: raw.id,
    name: raw.name.trim(),
    sport: String(raw.sport ?? ''),
    kind: lengthM > 0 ? 'segment' : 'point',
    lat: mid.lat,
    lng: mid.lng,
    start: toLatLng(raw.startPoint) ?? mid,
    end: toLatLng(raw.endPoint) ?? mid,
    lengthM,
    rank,
    imageUrl: typeof raw.frontImageUrl === 'string' ? raw.frontImageUrl : null,
    mtbTrail: Array.isArray(raw.categories) && raw.categories.includes('mtb_park')
  };
};

/**
 * Highlights of one sport within `radiusM` of a point, in Komoot's own order. That order is
 * not by distance (the first rows around Utrecht were the Vecht and the Lekdijk, 10-18 km
 * out), so it is read as Komoot's ranking and kept as `rank`. There is no bounding-box
 * query, only point + radius, and the sport is the creator's, so a type asks for several.
 */
const fetchSportHighlights = async (center: LatLng, radiusM: number, sport: string, max: number): Promise<Highlight[]> => {
  const key = `${sport}:${center.lat.toFixed(2)},${center.lng.toFixed(2)}:${Math.round(radiusM / 1000)}:${max}`;
  const hit = highlightCache.get(key);
  if (hit && Date.now() - hit.at < HIGHLIGHT_CACHE_TTL_MS) return hit.items;

  const items: Highlight[] = [];
  for (let from = 0; from < max; from += PAGE_SIZE) {
    const to = Math.min(from + PAGE_SIZE, max) - 1;
    const { data, headers } = await request<any[]>(`highlights ${sport} ${from}-${to}`, {
      method: 'GET',
      url: 'https://api.komoot.de/v006/user_highlights/',
      params: {
        lat: center.lat.toFixed(5), lon: center.lng.toFixed(5),
        max_distance: Math.round(radiusM), items_range: `${from}-${to}`,
        srid: 4326, fields: 'start_point,mid_point,end_point,categories', sport
      }
    });
    if (!Array.isArray(data)) {
      // An answer in a shape this code does not know (a page of HTML, an error object, a changed
      // API). On the first page it is a failure, not "no highlights here": cached, it would read
      // as an empty area for twelve hours. Later pages end the list with what was read so far.
      if (from === 0) throw new Error(`Komoot answered highlights ${sport} in an unknown shape.`);
      break;
    }
    data.forEach((raw, i) => {
      const h = mapHighlight(raw, from + i);
      if (h) items.push(h);
    });
    if (data.length < PAGE_SIZE || String(headers?.['x-kmt-more-items']) !== 'true') break;
  }

  if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) {
    const oldest = [...highlightCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) highlightCache.delete(oldest[0]);
  }
  highlightCache.set(key, { at: Date.now(), items });
  return items;
};

/**
 * Highlights for several sports, merged. A sport that fails is skipped (the others still make
 * a usable pool); only when every sport fails does the error surface. `onMissing` hears which
 * sports were skipped, so a generation can say its pool is smaller than usual.
 */
export const fetchHighlights = async (
  center: LatLng, radiusM: number, sports: string[], maxPerSport: number, onMissing?: (sports: string[]) => void
): Promise<Highlight[]> => {
  const results = await Promise.allSettled(sports.map(s => fetchSportHighlights(center, radiusM, s, maxPerSport)));
  const ok = results.filter((r): r is PromiseFulfilledResult<Highlight[]> => r.status === 'fulfilled');
  if (ok.length === 0) throw new Error('Komoot highlights could not be loaded.');
  const missing = sports.filter((_, i) => results[i].status === 'rejected');
  if (missing.length > 0) {
    logger.warn(`[Komoot] Highlights for ${missing.join(', ')} failed; using the other sports`);
    onMissing?.(missing);
  }
  const byId = new Map<number, Highlight>();
  for (const r of ok) for (const h of r.value) if (!byId.has(h.id)) byId.set(h.id, h);
  return [...byId.values()];
};

const LINE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LINE_CACHE_MAX = 300;
const lineCache = new Map<number, { at: number; line: LatLng[] }>();

/**
 * The line of a segment highlight, as Komoot draws it (`/v007/highlights/{id}/coordinates`).
 * Cached a week; a quick request (one attempt, short timeout): only the surface depends on it.
 */
export const fetchHighlightLine = async (id: number): Promise<LatLng[]> => {
  const hit = lineCache.get(id);
  if (hit && Date.now() - hit.at < LINE_CACHE_TTL_MS) return hit.line;
  const { data } = await request<any>(`highlight ${id} line`, {
    method: 'GET',
    url: `https://api.komoot.de/v007/highlights/${id}/coordinates`,
    headers: { Accept: 'application/hal+json, application/json;q=0.9' },
    timeout: QUICK_TIMEOUT_MS
  }, 1);
  if (!Array.isArray(data?.items)) throw new Error(`Komoot answered the line of highlight ${id} in an unknown shape.`);
  const line = data.items
    .filter((p: any) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng))
    .map((p: any) => ({ lat: p.lat, lng: p.lng }));
  if (lineCache.size >= LINE_CACHE_MAX) {
    const oldest = [...lineCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) lineCache.delete(oldest[0]);
  }
  lineCache.set(id, { at: Date.now(), line });
  return line;
};

/**
 * When a highlight was created and the newest tip or photo on it (ISO dates). The list endpoint
 * carries no dates, so this costs three requests per highlight: its own page (`created_at`),
 * its tips and its photos. The photos come in Komoot's own order, not by date, and only the
 * first page is read, so `lastActivityAt` is the newest date seen, a lower bound. A part that
 * fails is left out; when every part fails, this throws.
 */
export const fetchHighlightDates = async (id: number): Promise<{ createdAt: string | null; lastActivityAt: string | null }> => {
  const base = `https://api.komoot.de/v007/highlights/${id}`;
  // v007 answers HAL and refuses (406) a plain application/json Accept.
  const headers = { Accept: 'application/hal+json, application/json;q=0.9' };
  const [detail, tips, images] = await Promise.allSettled([
    request<any>(`highlight ${id}`, { method: 'GET', url: `${base}`, headers }),
    request<any>(`highlight ${id} tips`, { method: 'GET', url: `${base}/tips/`, params: { page: 0, limit: 20 }, headers }),
    request<any>(`highlight ${id} photos`, { method: 'GET', url: `${base}/images/`, params: { page: 0, limit: 20 }, headers })
  ]);
  if ([detail, tips, images].every(r => r.status === 'rejected')) throw new Error(`Highlight ${id}: no dates.`);
  const valid = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
  const createdAt = detail.status === 'fulfilled' ? valid(detail.value.data?.created_at) : null;
  const dates: string[] = createdAt ? [createdAt] : [];
  for (const r of [tips, images]) {
    if (r.status !== 'fulfilled') continue;
    const items = r.value.data?._embedded?.items;
    if (Array.isArray(items)) for (const it of items) { const d = valid(it?.created_at); if (d) dates.push(d); }
  }
  const lastActivityAt = dates.length ? dates.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
  return { createdAt, lastActivityAt };
};

// ── Routing ──────────────────────────────────────────────────────────────────

const SURFACE_GROUPS: Record<string, ShareGroup> = {
  asphalt: 'paved', paved: 'paved', concrete: 'paved',
  cobbles: 'cobbles', paving_stones: 'cobbles', sett: 'cobbles',
  compacted: 'gravel', gravel: 'gravel', fine_gravel: 'gravel',
  unpaved: 'trail', natural: 'trail', nature: 'trail', ground: 'trail', dirt: 'trail', sand: 'trail',
  grass: 'trail', wood: 'trail', alpine: 'trail', alpin: 'trail', stone: 'trail'
};

const groupSurfaces = (raw: any): SurfaceShares => {
  const shares: SurfaceShares = { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 0 };
  if (!Array.isArray(raw)) return { ...shares, unknown: 1 };
  for (const s of raw) {
    const amount = Number(s?.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    // "sb#asphalt" for the bike profiles, "sm#nature" for the mountain bike one.
    const name = String(s?.type ?? '').replace(/^[a-z]+#/, '');
    shares[SURFACE_GROUPS[name] ?? 'unknown'] += amount;
  }
  const total = Object.values(shares).reduce((a, b) => a + b, 0);
  if (total <= 0) return { ...shares, unknown: 1 };
  (Object.keys(shares) as ShareGroup[]).forEach(k => { shares[k] = Math.round((shares[k] / total) * 1000) / 1000; });
  return shares;
};

/**
 * Komoot's surface per stretch ({ from, to, element } over coordinate indices), as one group per
 * point, with its singletrack on top: a way type `wt#trail` (`wt#trail_d1`..`_d5`, the suffix is
 * Komoot's difficulty) is `single` unless its surface is paved or cobbles. Komoot's other way
 * types (street, minor_road, service, cycleway, way: a field or forest track) say nothing the
 * surface does not.
 */
const surfacesAlong = (items: any, wayTypes: any, count: number): SurfaceGroup[] | undefined => {
  const hasSurface = Array.isArray(items) && items.length > 0;
  const hasWays = Array.isArray(wayTypes) && wayTypes.length > 0;
  if (!hasSurface && !hasWays) return undefined;
  const at: SurfaceGroup[] = new Array(count).fill('unknown');
  const spans = (list: any[], each: (s: any, i: number) => void) => {
    for (const s of list) {
      const from = Math.max(0, Number(s?.from) || 0);
      const to = Math.min(count - 1, Number(s?.to) || 0);
      for (let i = from; i < to; i++) each(s, i);
    }
  };
  if (hasSurface) spans(items, (s, i) => { at[i] = SURFACE_GROUPS[String(s?.element ?? '').replace(/^[a-z]+#/, '')] ?? 'unknown'; });
  if (hasWays) {
    spans(wayTypes, (w, i) => {
      if (/^(?:[a-z]+#)?trail(?:_|$)/.test(String(w?.element ?? '')) && at[i] !== 'paved' && at[i] !== 'cobbles') at[i] = 'single';
    });
  }
  return at;
};

/**
 * A tour through the given points, in order, on Komoot's routing engine for one sport
 * (racebike / mtb_easy / mtb). The sport decides which roads and surfaces it prefers, which is
 * the whole point of asking Komoot rather than a generic router.
 */
/**
 * `quick`: one attempt with a short timeout, for lookups a line can do without (following a
 * stored line for its surface): a slow Komoot must not hold up a generation or an edit.
 */
export const routeThrough = async (sport: string, points: LatLng[], opts: { quick?: boolean } = {}): Promise<RoutedTour> => {
  if (points.length < 2) throw new Error('A route needs at least two points.');
  const { data } = await request<any>(`routing ${sport} (${points.length} points)`, {
    ...(opts.quick ? { timeout: QUICK_TIMEOUT_MS } : {}),
    method: 'POST',
    url: 'https://www.komoot.com/api/routing/tour',
    params: { sport, _embedded: 'coordinates,surfaces,way_types' },
    headers: { 'Content-Type': 'application/json' },
    data: {
      sport,
      constitution: 3,
      path: points.map(p => ({ location: { lat: p.lat, lng: p.lng } })),
      segments: points.slice(1).map(() => ({ type: 'Routed', geometry: [] }))
    }
  }, opts.quick ? 1 : 3);

  const rawCoords: any[] = data?._embedded?.coordinates?.items ?? [];
  const coords: RoutePoint[] = rawCoords
    .filter(c => Number.isFinite(c?.lat) && Number.isFinite(c?.lng))
    .map(c => ({ lat: c.lat, lng: c.lng, alt: Number.isFinite(c.alt) ? c.alt : 0 }));
  if (coords.length < 2 || !Number.isFinite(data?.distance)) throw new Error('Komoot returned no route.');

  // Indices only line up when no coordinate was dropped above.
  const surfaceAt = coords.length === rawCoords.length ? surfacesAlong(data?._embedded?.surfaces?.items, data?._embedded?.way_types?.items, coords.length) : undefined;
  return {
    distanceM: data.distance,
    durationS: Number(data.duration) || 0,
    elevationUp: Number(data.elevation_up) || 0,
    elevationDown: Number(data.elevation_down) || 0,
    coords,
    surfaces: groupSurfaces(data?.summary?.surfaces),
    surfaceAt,
    surfaceChecked: !!surfaceAt,
    router: 'komoot'
  };
};

// ── Geocoding (Photon) ───────────────────────────────────────────────────────

export interface Place extends LatLng { label: string }

const placeLabel = (p: any): string => {
  const first = p?.name ?? [p?.street, p?.housenumber].filter(Boolean).join(' ');
  const parts = [first, p?.city && p.city !== first ? p.city : null, p?.state && !p?.city ? p.state : null, p?.country]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return [...new Set(parts)].join(', ');
};

const toPlace = (feature: any): Place | null => {
  const [lng, lat] = feature?.geometry?.coordinates ?? [];
  const label = placeLabel(feature?.properties);
  return Number.isFinite(lat) && Number.isFinite(lng) && label ? { lat, lng, label } : null;
};

/** Places matching free text, nearest to `near` first when given. */
export const searchPlaces = async (query: string, near?: LatLng): Promise<Place[]> => {
  const { data } = await request<any>('place search', {
    method: 'GET',
    url: 'https://photon.komoot.io/api/',
    params: { q: query, limit: 6, lang: 'en', ...(near ? { lat: near.lat.toFixed(3), lon: near.lng.toFixed(3) } : {}) }
  });
  const places = (data?.features ?? []).map(toPlace).filter((p: Place | null): p is Place => p !== null);
  const seen = new Set<string>();
  return places.filter((p: Place) => !seen.has(p.label) && !!seen.add(p.label));
};

/** A name for a point picked on the map, or null when Photon knows nothing nearby. */
export const reversePlace = async (point: LatLng): Promise<string | null> => {
  try {
    const { data } = await request<any>('reverse geocode', {
      method: 'GET',
      url: 'https://photon.komoot.io/reverse',
      params: { lat: point.lat.toFixed(5), lon: point.lng.toFixed(5), lang: 'en' }
    });
    return toPlace(data?.features?.[0])?.label ?? null;
  } catch {
    return null;
  }
};
