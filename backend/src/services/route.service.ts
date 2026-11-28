import {
  getStoredActivities, getPlannedRoutes, replaceSuggestedRoutes, getSetting, setSetting, getTrackedActivityIds,
  NewPlannedRoute, PlannedRoute, RouteHighlight, RouteType
} from './database.service';
import { fetchHighlights, routeThrough, Highlight, LatLng, RoutedTour } from './komoot.service';
import {
  garminRoutingAvailable, garminRouteThrough, garminRoundTrips, finishGarminTour, withGarminSurface, ROUND_TRIP_DIRECTIONS
} from './garmin-routes.service';
import { syncActivityTracks, buildRiddenIndex, RiddenIndex } from './ridden.service';
import { generateJson } from './gemini.service';
import { loadPrompt, renderPrompt } from '../prompts/loader';
import logger from '../logger';

/**
 * The route planner: loops from a start point, built around Komoot Highlights and drawn by
 * cross-referencing two routing engines, Garmin's popularity routing and Komoot's.
 *
 * Two kinds of route come out of one generation:
 *   - AI routes. The AI picks highlights to build a loop around; code orders them, routes the
 *     loop, fits the distance and then adds short detours to highlights just off the line.
 *   - Garmin's own popular loops (its round-trip suggestions in four directions), which need
 *     no AI at all.
 * Both are then measured the same way: every highlight the finished line actually passes is
 * counted. That count is the quality signal, because a road that riders recommended many
 * pieces of is a road worth riding. Last, the AI names and describes each route from what it
 * really passes.
 *
 * Why two engines. Garmin's popularity routing follows where riders ride most, which between
 * two points is usually the efficient road. The athlete's words: "too linear", efficient roads
 * instead of the ones worth riding. The highlights are the evidence for the second kind. So
 * every stretch between two stops is drawn by both engines and the variant that passes more
 * highlights is kept (crossReference()); popularity only decides a tie. Highlights also steer
 * the route itself: the AI sees how many others lie around each one, and addDetours() bends a
 * fitted loop through highlights a short way off its line.
 *
 * The division of labour is the one the training plan uses: the AI decides, code computes. The
 * AI is never asked for geometry (an order of stops, a distance, a coordinate): those are the
 * things a language model gets wrong without noticing, and here they are cheap to compute.
 *
 * Garmin routing needs the Garmin session and is not a documented API. Without it (or when it
 * fails) the loops are drawn by Komoot's engine alone, so the planner keeps working; each route
 * records who drew it.
 */

// ── Types and configuration ──────────────────────────────────────────────────

export class RouteError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface RouteStart extends LatLng { label: string | null }

export interface RouteRequest {
  start: RouteStart;
  distanceKm: number;
  type: RouteType;
  /** How many AI routes to build. Garmin's loops come on top. */
  count: number;
  wishes: string | null;
  /** Adventure mode: steer away from roads already ridden and from the saved routes. */
  adventure: boolean;
}

interface TypeConfig {
  /** Word for this type in the prompts and in logs. */
  label: string;
  /** Komoot's routing profile, for the fallback. mtb_easy is what Komoot calls gravel riding. */
  komootSport: string;
  /** Whose highlights to read, the rider's own kind first. */
  highlightSports: string[];
  /** Garmin activity types whose rides give the athlete's own speed on this kind of route. */
  activityTypes: string[];
  /** Speed assumed for the riding time when the athlete has no rides of this kind (km/h). */
  typicalKmh: number;
}

export const ROUTE_TYPES: Record<RouteType, TypeConfig> = {
  road:   { label: 'road',   komootSport: 'racebike', highlightSports: ['racebike', 'touringbicycle'], activityTypes: ['road_biking', 'cycling'], typicalKmh: 25 },
  gravel: { label: 'gravel', komootSport: 'mtb_easy', highlightSports: ['mtb_easy', 'touringbicycle'], activityTypes: ['gravel_cycling'],         typicalKmh: 20 },
  mtb:    { label: 'mtb',    komootSport: 'mtb',      highlightSports: ['mtb', 'mtb_easy'],            activityTypes: ['mountain_biking'],        typicalKmh: 15 }
};

/** How Komoot's sports read in the prompt. */
const SPORT_WORDS: Record<string, string> = {
  racebike: 'road', touringbicycle: 'touring', mtb_easy: 'gravel', mtb: 'mtb', mtb_advanced: 'mtb'
};

export const MIN_DISTANCE_KM = 10;
export const MAX_DISTANCE_KM = 250;
export const MAX_ROUTE_COUNT = 4;
export const MAX_WISHES_CHARS = 300;

/** Highlights are read out to this share of the target distance from the start. */
const REACH_SHARE = 0.32;
/**
 * Straight-line distance from the start to the far end of a loop, as a share of its length.
 * A loop out to two points this far apart by 60-90 degrees, on roads a third longer than the
 * straight lines, comes out at the target. At 0.28 the AI's sets ran half as long again and
 * the fitting below had to drop most of what it chose.
 */
const TURNAROUND_SHARE = 0.23;
const HIGHLIGHTS_PER_SPORT = 300;
const SECTOR_NAMES = ['NORTH', 'NORTH-EAST', 'EAST', 'SOUTH-EAST', 'SOUTH', 'SOUTH-WEST', 'WEST', 'NORTH-WEST'];
/** Per compass direction: this many by Komoot's order, plus this many from the far band. */
const SECTOR_TOP = 6;
const SECTOR_FAR = 3;
/** Plus this many per direction that sit among the most other highlights. */
const SECTOR_DENSE = 2;
/** "Around" a highlight, for counting how many others lie near it (km). */
const CLUSTER_RADIUS_KM = 1.5;

/**
 * The loop is first fitted to a little under the asked distance, which leaves room for the
 * detours that are added afterwards.
 */
const FIT_AIM = 0.96;
/** Accept a routed loop within this share of the distance it is fitted to. */
const DISTANCE_TOLERANCE = 0.10;
const MAX_ROUTING_CALLS = 6;
const MAX_STOPS = 12;
/** A routed road is longer than the straight lines between its stops; first guess before any routing. */
const INITIAL_DETOUR_FACTOR = 1.3;

/** Garmin's loops are not fitted, only filtered: keep those this close to the asked distance. */
const ROUND_TRIP_TOLERANCE = 0.2;
/** How many of Garmin's loops are shown next to the AI routes. */
const GARMIN_LOOPS_SHOWN = 2;
/** Two routes sharing more than this much of their line are one route shown twice. */
const SAME_ROUTE_OVERLAP = 0.65;

/** A highlight counts as passed when the route comes this close to it (metres). */
const PASS_POINT_M = 120;
const PASS_SEGMENT_MID_M = 80;
const PASS_SEGMENT_END_M = 200;

/**
 * Choosing between Garmin's and Komoot's line for one stretch. A highlight passed is worth 1
 * (a segment 1.5: a stretch someone enjoyed riding says more about a road than a place beside
 * it; another bike type's highlight three quarters). Popularity is worth a quarter of a
 * highlight, so it decides a tie and never outvotes one. Each extra kilometre costs a tenth,
 * so a highlight is taken for a detour of a few kilometres but not for ten.
 */
const SEGMENT_VALUE = 1.5;
const OTHER_SPORT_VALUE = 0.75;
const POPULAR_BONUS = 0.25;
const EXTRA_KM_COST = 0.1;
/**
 * The bike type's say in the same comparison, per kilometre of unpaved riding (gravel or
 * trail) a stretch has. Gravel and mountain bike routes exist for it: three kilometres off
 * the asphalt outweigh a highlight. A road route loses a highlight and a half per kilometre
 * of it: the highlights of touring riders are in a road rider's pool, and some are sand.
 * The athlete's first gravel request came back as two of Garmin's popular loops, mostly over
 * asphalt: popular with gravel riders is not the same as gravel.
 */
const UNPAVED_KM_VALUE: Record<RouteType, number> = { road: -1.5, gravel: 0.35, mtb: 0.35 };
/** One of Garmin's own loops is only shown when at least this share of it is unpaved. */
const MIN_UNPAVED_SHARE: Record<RouteType, number> = { road: 0, gravel: 0.25, mtb: 0.35 };
/** The unpaved share at which a route counts as fully what the bike type is for, in the ranking. */
const WANTED_UNPAVED_SHARE: Record<RouteType, number> = { road: 0, gravel: 0.4, mtb: 0.6 };
/** At most this many of Garmin's loops get the extra calls that tell their surface. */
const GARMIN_LOOPS_CHECKED = 6;

/**
 * Adventure mode. A kilometre the athlete has ridden before costs this much of a highlight in
 * every comparison a line goes through (the stretch between two stops, a detour), scaled by
 * how well they know it (familiarity()). Enough to take the lane beside a known road, not
 * enough to ride past a cluster of highlights to stay off one. At 0.3 a real request went
 * from 43-50% new road to 55-62%, which the athlete's "more" asked to be more of.
 */
const FAMILIAR_KM_COST = 0.5;
/** A highlight already ridden past is worth this share of a new one when choosing stops and detours. */
const KNOWN_STOP_VALUE = 0.4;

/** The two lines may be swapped at a stop only where they meet this closely (metres). */
const SWITCH_GAP_M = 60;
const SWITCH_COST = 0.05;

/** Detours: highlights this far off the fitted line are worth turning off for (metres). */
const DETOUR_REACH_M = 1500;
const DETOUR_MAX = 6;
/** With detours the loop may grow to this share of the asked distance (estimate, then hard limit). */
const DETOUR_PLAN_SHARE = 1.07;
const DETOUR_LIMIT_SHARE = 1.10;
/**
 * Riding out and back over the same road. A stop at the end of more than this (metres) is
 * taken out of the loop again: a real run rode six kilometres to a sculpture and the same six
 * back. Shorter than this is the lane up to a viewpoint, and stays.
 */
const SPUR_MAX_M = 400;
/** A longer road ridden twice is accepted when what lies at its end is at least this many times as long. */
const SPUR_WORTH_RATIO = 4;
/** In choosing between fitted loops, a kilometre ridden twice counts like this many kilometres off the distance. */
const RETRACE_COST = 0.5;

/** Stored lines are thinned to this tolerance: invisible on a map, a fraction of the points. */
const SIMPLIFY_TOLERANCE_M = 4;

// ── Geometry ─────────────────────────────────────────────────────────────────

const toRad = (deg: number) => (deg * Math.PI) / 180;

export const distanceKm = (a: LatLng, b: LatLng): number => {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** Compass bearing from a to b, 0 = north, clockwise. */
const bearingDeg = (a: LatLng, b: LatLng): number => {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
};

const sectorOf = (bearing: number): number => Math.round(bearing / 45) % 8;

/** Metres on a flat plane around `origin`: exact enough for anything a bike route spans. */
const projector = (origin: LatLng) => {
  const kx = 111_320 * Math.cos(toRad(origin.lat));
  const ky = 110_540;
  return (p: LatLng): [number, number] => [(p.lng - origin.lng) * kx, (p.lat - origin.lat) * ky];
};

/** A route's line, prepared for "how close does it come to this point, and where". */
interface LineIndex {
  nearest: (p: LatLng) => { metres: number; at: number };
  /** False when the point lies further than `metres` outside the line's bounding box: a cheap way to skip it. */
  mayBeWithin: (p: LatLng, metres: number) => boolean;
  /** Metres ridden at every point of the line. */
  along: number[];
  /** The point this many metres into the line. */
  pointAt: (metres: number) => LatLng;
}

const indexLine = (coords: LatLng[]): LineIndex => {
  const project = projector(coords[0]);
  const line = coords.map(project);
  const along: number[] = [0];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < line.length; i++) {
    if (i > 0) along.push(along[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    minX = Math.min(minX, line[i][0]); maxX = Math.max(maxX, line[i][0]);
    minY = Math.min(minY, line[i][1]); maxY = Math.max(maxY, line[i][1]);
  }
  return {
    along,
    mayBeWithin: (p: LatLng, metres: number) => {
      const [x, y] = project(p);
      return x >= minX - metres && x <= maxX + metres && y >= minY - metres && y <= maxY + metres;
    },
    pointAt: (metres: number) => {
      let lo = 0, hi = along.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (along[mid] <= metres) lo = mid; else hi = mid;
      }
      const span = along[hi] - along[lo];
      const t = span > 0 ? Math.max(0, Math.min(1, (metres - along[lo]) / span)) : 0;
      return {
        lat: coords[lo].lat + t * (coords[hi].lat - coords[lo].lat),
        lng: coords[lo].lng + t * (coords[hi].lng - coords[lo].lng)
      };
    },
    nearest: (p: LatLng) => {
      const [px, py] = project(p);
      let best = Infinity;
      let at = 0;
      for (let i = 1; i < line.length; i++) {
        const [ax, ay] = line[i - 1];
        const dx = line[i][0] - ax, dy = line[i][1] - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (d < best) { best = d; at = along[i - 1] + t * Math.sqrt(len2); }
      }
      return { metres: best, at };
    }
  };
};

/** Share of route a's line that runs along route b's (within 150 m), from ~100 samples. */
const overlapShare = (a: RoutedTour, b: LineIndex): number => {
  const step = Math.max(1, Math.floor(a.coords.length / 100));
  let near = 0, total = 0;
  for (let i = 0; i < a.coords.length; i += step) {
    total++;
    if (b.nearest(a.coords[i]).metres <= 150) near++;
  }
  return total > 0 ? near / total : 0;
};

// ── Candidates: what the AI gets to choose from ──────────────────────────────

interface Candidate extends Highlight {
  distKm: number;
  sector: number;
  /** Recommended by riders of the requested bike type. */
  own: boolean;
  /** How many other highlights lie within CLUSTER_RADIUS_KM of this one. */
  nearby: number;
  /** Adventure mode: how many past rides (or saved routes) came past it. 0 otherwise. */
  ridden: number;
}

const normaliseName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The highlights within reach, at most SECTOR_TOP + SECTOR_FAR + SECTOR_DENSE per compass
 * direction. Per direction rather than overall, because Komoot's order follows popularity:
 * without it a single famous dike would fill the list and every route would head the same way.
 * The far band is added separately for the same reason, as the most recommended highlights of
 * a direction can all lie close to the start, and a loop needs something at its far end. The
 * dense ones are added because a place with many highlights around it is where a route gets
 * good, whatever its own rank.
 */
const pickCandidates = (pool: Highlight[], start: LatLng, targetKm: number, type: RouteType, avoid: RiddenIndex | null): Candidate[] => {
  const reachKm = targetKm * REACH_SHARE;
  const farFromKm = targetKm * TURNAROUND_SHARE * 0.7;
  const ownSport = ROUTE_TYPES[type].highlightSports[0];

  const seen: Candidate[] = [];
  const inReach = pool
    // A highlight sits beside the road as often as on it, hence the wider reach.
    .map(h => ({ ...h, distKm: distanceKm(start, h), sector: sectorOf(bearingDeg(start, h)), own: h.sport === ownSport, nearby: 0, ridden: avoid ? avoid.times(h, 3) : 0 }))
    .filter(h => h.distKm >= 0.3 && h.distKm <= reachKm && h.lengthM / 1000 <= targetKm * 0.35)
    // In adventure mode the places never ridden past come first, whatever Komoot's order says.
    .sort((a, b) => Number(a.ridden > 0) - Number(b.ridden > 0) || Number(b.own) - Number(a.own) || a.rank - b.rank)
    // The same stretch is often recommended twice under the same name.
    .filter(h => {
      const name = normaliseName(h.name);
      if (seen.some(s => normaliseName(s.name) === name && distanceKm(s, h) < 0.5)) return false;
      seen.push(h);
      return true;
    });
  // Counted after the doubles are gone, or one castle listed twice would be its own cluster.
  for (const h of inReach) {
    h.nearby = inReach.filter(o => o !== h && distanceKm(o, h) <= CLUSTER_RADIUS_KM).length;
  }

  const picked: Candidate[] = [];
  for (let sector = 0; sector < 8; sector++) {
    const here = inReach.filter(h => h.sector === sector);
    const top = here.slice(0, SECTOR_TOP);
    const far = here.filter(h => h.distKm >= farFromKm && !top.includes(h)).slice(0, SECTOR_FAR);
    const dense = here
      .filter(h => h.nearby >= 3 && !top.includes(h) && !far.includes(h))
      .sort((a, b) => b.nearby - a.nearby)
      .slice(0, SECTOR_DENSE);
    picked.push(...top, ...far, ...dense);
  }
  return picked;
};

const describeKind = (h: { kind: string; lengthM?: number; lengthKm?: number }): string => {
  const km = h.lengthKm ?? (h.lengthM ?? 0) / 1000;
  return h.kind === 'segment' ? `segment ${km.toFixed(1)} km` : 'point';
};

const formatCandidates = (candidates: Candidate[], adventure: boolean): string =>
  SECTOR_NAMES.map((name, sector) => {
    const here = candidates.filter(c => c.sector === sector).sort((a, b) => Number(b.own) - Number(a.own) || a.rank - b.rank);
    if (here.length === 0) return '';
    // The id is a bare number on purpose. Written as "[id 123]", the smallest model copied
    // the brackets into its answer ("highlightIds": [[id 123], ...]), which is not JSON, and
    // the athlete got no highlight routes at all.
    const lines = here.map(c => `${c.id} | ${c.name.replace(/\s+/g, ' ')} | ${describeKind(c)} | ${SPORT_WORDS[c.sport] ?? c.sport} | ${c.distKm.toFixed(1)} km | ${c.nearby} nearby${adventure ? (c.ridden > 0 ? ` | ridden ${c.ridden}x` : ' | new') : ''}`);
    return `${name}:\n${lines.join('\n')}`;
  }).filter(Boolean).join('\n\n');

// ── Loop ordering and distance fitting ───────────────────────────────────────

/**
 * The shortest closed loop from `start` through every stop: nearest neighbour, then 2-opt.
 * At most MAX_STOPS points, so this is exact in practice and instant. The AI is not asked for
 * the order because a zig-zag costs kilometres it cannot see.
 */
const orderLoop = <T extends LatLng>(start: LatLng, stops: T[]): T[] => {
  if (stops.length < 3) {
    return stops.length === 2 && distanceKm(start, stops[1]) < distanceKm(start, stops[0]) ? [stops[1], stops[0]] : [...stops];
  }
  const tour: LatLng[] = [start];
  const left = [...stops];
  while (left.length > 0) {
    const last = tour[tour.length - 1];
    let best = 0;
    for (let i = 1; i < left.length; i++) if (distanceKm(last, left[i]) < distanceKm(last, left[best])) best = i;
    tour.push(left.splice(best, 1)[0]);
  }
  const n = tour.length;
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = tour[i - 1], b = tour[i], c = tour[j], d = tour[(j + 1) % n];
        if (distanceKm(a, c) + distanceKm(b, d) < distanceKm(a, b) + distanceKm(c, d) - 1e-9) {
          tour.splice(i, j - i + 1, ...tour.slice(i, j + 1).reverse());
          improved = true;
        }
      }
    }
  }
  return tour.slice(1) as T[];
};

/**
 * How round the loop through these stops is: 1 for a circle, 0 for a line out and back, from
 * the area the loop encloses against its length. A narrow loop is the cause of most riding
 * twice over one road: its way out and its way home are a few kilometres apart, and both
 * routers put them on the same one.
 */
const roundness = (start: LatLng, stops: Candidate[]): number => {
  const project = projector(start);
  const ring = [start, ...orderLoop(start, stops)].map(project);
  let area = 0;
  let length = 0;
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[(i + 1) % ring.length];
    area += ax * by - bx * ay;
    length += Math.hypot(bx - ax, by - ay);
  }
  return length > 0 ? (4 * Math.PI * Math.abs(area / 2)) / (length * length) : 0;
};
/** Below this a loop counts as narrow, and the fitting works at widening it. */
const ROUND_ENOUGH = 0.5;
/** A loop that is not round at all counts as this share of the target distance off. */
const NARROW_COST = 0.25;

/** Straight-line length of the shortest loop through the stops. */
const loopKm = (start: LatLng, stops: Candidate[]): number => {
  let km = 0;
  let prev: LatLng = start;
  for (const s of orderLoop(start, stops)) { km += distanceKm(prev, s); prev = s; }
  return km + distanceKm(prev, start);
};

/** A point handed to the router, with the highlight it stands for (the start has none). */
interface Waypoint extends LatLng { stopId?: number }

/**
 * The points handed to the router. A segment is entered at the end nearest to where the rider
 * comes from and left at the other, through its middle, so the route rides the stretch that
 * was recommended instead of touching one end of it.
 */
const toWaypoints = (start: LatLng, ordered: Highlight[]): Waypoint[] => {
  const points: Waypoint[] = [{ lat: start.lat, lng: start.lng }];
  const push = (p: LatLng, stopId: number) => {
    if (distanceKm(points[points.length - 1], p) > 0.15) points.push({ lat: p.lat, lng: p.lng, stopId });
  };
  for (const h of ordered) {
    const mid = { lat: h.lat, lng: h.lng };
    if (h.kind === 'segment' && h.lengthM >= 600) {
      const prev = points[points.length - 1];
      const [first, last] = distanceKm(prev, h.start) <= distanceKm(prev, h.end) ? [h.start, h.end] : [h.end, h.start];
      push(first, h.id); push(mid, h.id); push(last, h.id);
    } else {
      push(mid, h.id);
    }
  }
  points.push({ lat: start.lat, lng: start.lng });
  return points;
};

type Router = (points: LatLng[]) => Promise<RoutedTour>;

interface FittedLoop {
  tour: RoutedTour;
  stops: Candidate[];
  /** Highlights the loop was bent through after fitting (addDetours). */
  detours: Highlight[];
}

/**
 * Route the AI's set and fit it to the target distance. The estimate for a changed set is the
 * straight-line loop times the detour factor measured on the last real routing, so each
 * routing call teaches the next guess. Too long: drop the stop whose removal lands closest
 * to the target. Too short: add the candidate that does, preferring Komoot's higher ranked.
 * A stop that turns out to lie at the end of a road ridden out and back (retracing()) is taken
 * out and not offered again. Returns the best loop seen, which may still be off when the area
 * has too few highlights.
 */
const fitLoop = async (
  start: LatLng, chosen: Candidate[], candidates: Candidate[], targetKm: number, route: Router
): Promise<FittedLoop> => {
  let stops = [...chosen];
  let factor = INITIAL_DETOUR_FACTOR;
  const banned = new Set<number>();
  // A loop stays in the directions it was chosen for, one to either side included. Without
  // this, every replaced stop came from the area with the most highlights, and three routes
  // that set out north, east and south-west all ended up on the same heath.
  const home = new Set(chosen.flatMap(c => [c.sector, (c.sector + 1) % 8, (c.sector + 7) % 8]));

  /** How far a set is from what is wanted, in kilometres: off the distance, plus being narrow. */
  const offBy = (set: Candidate[]): number =>
    Math.abs(factor * loopKm(start, set) - targetKm) + targetKm * NARROW_COST * Math.max(0, ROUND_ENOUGH - roundness(start, set));

  const adjust = (): boolean => {
    const estimate = factor * loopKm(start, stops);
    const error = offBy(stops);
    if (error / targetKm <= 0.05) return false;

    let best: Candidate[] | null = null;
    let bestCost = Infinity;
    const consider = (next: Candidate[], penalty: number) => {
      const miss = offBy(next);
      if (miss >= error || miss + penalty >= bestCost) return;
      best = next;
      bestCost = miss + penalty;
    };
    // A few hundredths of the target per rank step, less for a stop among many highlights:
    // a tie-break between stops that fit the distance equally well, never the deciding term.
    const rankPenalty = (c: Candidate) =>
      Math.max(0, targetKm * (0.0003 * c.rank * (c.own ? 1 : 2) - 0.004 * Math.min(c.nearby, 6) + 0.008 * Math.min(c.ridden, 3)));
    const free = candidates.filter(c => !banned.has(c.id) && !stops.some(s => s.id === c.id));
    const nearHome = free.filter(c => home.has(c.sector));
    const unused = nearHome.length > 0 ? nearHome : free;
    // Dropping and adding are both tried whatever the distance says: a narrow loop of the
    // right length is mended by a stop to one side, or by losing the one that makes it narrow.
    if (stops.length > 1) stops.forEach((_, i) => consider(stops.filter((__, j) => j !== i), estimate > targetKm ? 0 : targetKm * 0.01));
    if (stops.length < MAX_STOPS) {
      for (const c of unused) consider([...stops, c], rankPenalty(c) + (estimate > targetKm ? targetKm * 0.01 : 0));
    }
    // Trading one stop for another reaches distances that adding or dropping cannot: a real
    // run stopped 12% long because every stop it could drop took the loop 20% short. It
    // costs a little extra, so the AI's own set is kept whenever a simpler move does as well.
    stops.forEach((_, i) => {
      for (const c of unused) consider(stops.map((s, j) => (j === i ? c : s)), targetKm * 0.02 + rankPenalty(c));
    });
    if (!best) return false;
    stops = best;
    return true;
  };

  for (let i = 0; i < 10 && adjust(); i++) { /* shape the set on the first guess before spending a routing call */ }

  let closest: (FittedLoop & { cost: number }) | null = null;
  for (let call = 0; call < MAX_ROUTING_CALLS && stops.length > 0; call++) {
    const ordered = orderLoop(start, stops);
    const points = toWaypoints(start, ordered);
    let tour: RoutedTour;
    try {
      tour = await route(points);
    } catch (err: any) {
      // A changed set that cannot be routed must not cost the loop already in hand.
      if (!closest) throw err;
      logger.warn(`[Routes] Fitting round ${call + 1} could not be routed (${err.message}); keeping the best loop so far`);
      break;
    }
    const km = tour.distanceM / 1000;
    const miss = Math.abs(km - targetKm);
    const retraced = retracing(tour, points);
    const cost = miss + RETRACE_COST * retraced.twiceKm;
    if (!closest || cost < closest.cost) closest = { tour, stops: ordered, detours: [], cost };

    // The straight-line loop goes out and back to such a stop too, so the factor still holds.
    factor = km / Math.max(loopKm(start, stops), 0.5);
    let changed = false;
    if (retraced.blamed.size > 0) {
      retraced.blamed.forEach(id => banned.add(id));
      logger.info(`[Routes] Out-and-back: ${stops.filter(c => banned.has(c.id)).map(c => c.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')} taken out (${retraced.twiceKm.toFixed(1)} km ridden twice)`);
      stops = stops.filter(c => !banned.has(c.id));
      changed = true;
    } else if (miss / targetKm <= DISTANCE_TOLERANCE) {
      break;
    }
    for (let i = 0; i < 6 && adjust(); i++) changed = true;
    if (!changed) break;
  }
  if (!closest) throw new Error('No loop could be routed through the chosen highlights.');
  return { tour: closest.tour, stops: closest.stops, detours: [] };
};

// ── Scoring: which highlights does the finished line pass ────────────────────

/** A highlight a line passes, with the exact point along the line where it does. */
interface Passed extends RouteHighlight { atM: number }

/**
 * Every highlight in the pool that the route actually passes, in riding order. This runs over
 * the whole pool, not the AI's picks: a road that happens to carry six more recommended
 * stretches is a better road, and that is the point of the count.
 *
 * The same castle or river is often a highlight twice (once from road riders, once from
 * touring riders), so a name already counted within two kilometres is not counted again;
 * left in, popular spots inflated the count.
 */
const passedHighlights = (line: LineIndex, pool: Highlight[], chosenIds: Set<number>, ownSport: string): Passed[] => {
  const passed: Passed[] = [];
  for (const h of pool) {
    if (!line.mayBeWithin(h, PASS_SEGMENT_END_M)) continue;
    const mid = line.nearest(h);
    const isPassed = h.kind === 'point'
      ? mid.metres <= PASS_POINT_M
      // A segment only counts when the route follows it, not when it merely crosses it.
      : mid.metres <= PASS_SEGMENT_MID_M && Math.min(line.nearest(h.start).metres, line.nearest(h.end).metres) <= PASS_SEGMENT_END_M;
    if (!isPassed) continue;
    passed.push({
      id: h.id, name: h.name, kind: h.kind, sport: h.sport, lat: h.lat, lng: h.lng,
      atKm: Math.round(mid.at / 100) / 10,
      atM: mid.at,
      lengthKm: Math.round(h.lengthM / 100) / 10,
      imageUrl: h.imageUrl,
      chosen: chosenIds.has(h.id)
    });
  }

  const kept: Passed[] = [];
  const priority = (h: Passed) => (h.chosen ? 0 : 2) + (h.sport === ownSport ? 0 : 1);
  for (const h of [...passed].sort((a, b) => priority(a) - priority(b))) {
    const name = normaliseName(h.name);
    if (kept.some(k => normaliseName(k.name) === name && Math.abs(k.atKm - h.atKm) < 2)) continue;
    kept.push(h);
  }
  return kept.sort((a, b) => a.atM - b.atM);
};

const highlightsAlong = (line: LineIndex, pool: Highlight[], chosenIds: Set<number>, ownSport: string): RouteHighlight[] =>
  passedHighlights(line, pool, chosenIds, ownSport).map(({ atM: _atM, ...h }) => h);

/** Kilometres of a line that are gravel or trail, as far as its surface per point tells. */
const unpavedKmOf = (tour: RoutedTour): number => {
  let km = 0;
  for (let i = 0; tour.surfaceAt && i < tour.coords.length - 1; i++) {
    if (tour.surfaceAt[i] === 'gravel' || tour.surfaceAt[i] === 'trail') km += distanceKm(tour.coords[i], tour.coords[i + 1]);
  }
  return km;
};

/** How well a road ridden this many times is known: once is an acquaintance, three times is home ground. */
const familiarity = (times: number): number => (times <= 0 ? 0 : times === 1 ? 0.6 : times === 2 ? 0.8 : 1);

/** Kilometres of a line the athlete has ridden before, weighted by how often, read every 50 m. */
const familiarKm = (line: LineIndex, ridden: RiddenIndex, fromM = 0, toM = line.along[line.along.length - 1]): number => {
  let km = 0;
  for (let m = fromM + 25; m < toM; m += 50) km += 0.05 * familiarity(ridden.times(line.pointAt(m)));
  return km;
};

/** Share of a line (0..1) the athlete has never ridden. */
const newShareOf = (line: LineIndex, ridden: RiddenIndex): number => {
  const total = line.along[line.along.length - 1];
  let samples = 0;
  let fresh = 0;
  for (let m = 25; m < total; m += 50) {
    samples++;
    if (ridden.times(line.pointAt(m)) === 0) fresh++;
  }
  return samples > 0 ? Math.round((fresh / samples) * 100) / 100 : 1;
};

/** What passing one highlight is worth when two lines are compared (see SEGMENT_VALUE). */
const highlightValue = (h: { kind: string; sport: string }, ownSport: string): number =>
  (h.kind === 'segment' ? SEGMENT_VALUE : 1) * (h.sport === ownSport ? 1 : OTHER_SPORT_VALUE);

// ── Cross-referencing Garmin's line with Komoot's ────────────────────────────

const lineKm = (coords: LatLng[]): number => {
  let km = 0;
  for (let i = 1; i < coords.length; i++) km += distanceKm(coords[i - 1], coords[i]);
  return km;
};

/**
 * Where a routed line visits each of the points it was routed through, as indices into its
 * coordinates. A loop can come past a stop twice; the visit is the first place, after the
 * previous stop, where the line is as close to it as it ever gets (within 40 m of that).
 */
const waypointIndices = (coords: LatLng[], points: LatLng[]): number[] => {
  const indices = [0];
  let from = 0;
  for (let k = 1; k < points.length - 1; k++) {
    const dist: number[] = [];
    let min = Infinity;
    for (let i = from; i < coords.length; i++) {
      const d = distanceKm(coords[i], points[k]);
      dist.push(d);
      if (d < min) min = d;
    }
    let at = dist.findIndex(d => d <= min + 0.04);
    while (at + 1 < dist.length && dist[at + 1] < dist[at]) at++;
    from += Math.max(0, at);
    indices.push(from);
  }
  indices.push(coords.length - 1);
  return indices;
};

/**
 * One line out of two: Garmin's popularity routing and Komoot's routing through the same
 * points, compared stretch by stretch (a stretch runs from one stop to the next). The variant
 * that passes more highlights is kept; with nothing between them the popular one is. The two
 * can only be swapped at a stop where they actually meet, so the result is always a line that
 * can be ridden; which variant each stretch gets is settled over the whole loop at once.
 *
 * This is the planner's answer to "popular is not the same as worth riding": popularity alone
 * drew the efficient road between two highlights and rode past the stretch beside it that
 * riders had recommended.
 */
const crossReference = (
  garmin: RoutedTour, komoot: RoutedTour, points: LatLng[], pool: Highlight[], type: RouteType, avoid: RiddenIndex | null
): RoutedTour => {
  const ownSport = ROUTE_TYPES[type].highlightSports[0];
  const legs = points.length - 1;
  const variants = [garmin, komoot].map(tour => {
    const line = indexLine(tour.coords);
    const at = waypointIndices(tour.coords, points);
    const passed = passedHighlights(line, pool, new Set(), ownSport);
    const km: number[] = [];
    const value: number[] = [];
    let unpavedKm = 0;
    for (let k = 0; k < legs; k++) {
      const from = line.along[at[k]];
      const to = k === legs - 1 ? Infinity : line.along[at[k + 1]];
      km.push(((k === legs - 1 ? line.along[line.along.length - 1] : to) - from) / 1000);
      let unpaved = 0;
      for (let i = at[k]; tour.surfaceAt && i < at[k + 1]; i++) {
        if (tour.surfaceAt[i] === 'gravel' || tour.surfaceAt[i] === 'trail') unpaved += (line.along[i + 1] - line.along[i]) / 1000;
      }
      unpavedKm += unpaved;
      value.push(
        passed.filter(h => h.atM >= from && h.atM < to).reduce((sum, h) => sum + highlightValue(h, ownSport), 0)
        + UNPAVED_KM_VALUE[type] * unpaved
        - (avoid ? FAMILIAR_KM_COST * familiarKm(line, avoid, from, line.along[at[k + 1]]) : 0)
      );
    }
    return { tour, at, km, value, total: passed.length, unpavedKm };
  });
  const [g, k] = variants;

  const score = (v: number, leg: number): number => {
    const shorter = Math.min(g.km[leg], k.km[leg]);
    return variants[v].value[leg] - EXTRA_KM_COST * (variants[v].km[leg] - shorter) + (v === 0 ? POPULAR_BONUS : 0);
  };
  // best[leg][v]: the best total up to and including this stretch when it is drawn by v.
  const best: number[][] = [[score(0, 0), score(1, 0)]];
  const cameFrom: number[][] = [[0, 1]];
  for (let leg = 1; leg < legs; leg++) {
    const gap = distanceKm(g.tour.coords[g.at[leg]], k.tour.coords[k.at[leg]]) * 1000;
    best.push([0, 0]);
    cameFrom.push([0, 1]);
    for (const v of [0, 1]) {
      const stay = best[leg - 1][v];
      const swap = gap <= SWITCH_GAP_M ? best[leg - 1][1 - v] - SWITCH_COST : -Infinity;
      cameFrom[leg][v] = swap > stay ? 1 - v : v;
      best[leg][v] = Math.max(stay, swap) + score(v, leg);
    }
  }
  const choice: number[] = new Array(legs);
  choice[legs - 1] = best[legs - 1][1] > best[legs - 1][0] ? 1 : 0;
  for (let leg = legs - 1; leg > 0; leg--) choice[leg - 1] = cameFrom[leg][choice[leg]];

  const garminKm = choice.reduce((sum, v, leg) => sum + (v === 0 ? g.km[leg] : 0), 0);
  const komootKm = choice.reduce((sum, v, leg) => sum + (v === 1 ? k.km[leg] : 0), 0);
  const describe = (v: typeof g) => `${(v.tour.distanceM / 1000).toFixed(1)} km / ${v.total} highlights / ${v.tour.surfaceAt ? `${v.unpavedKm.toFixed(1)} km unpaved` : 'surface unknown'}`;
  logger.info(`[Routes] Cross-reference: Garmin ${describe(g)}, Komoot ${describe(k)}, stretches ${choice.map(v => (v === 0 ? 'G' : 'K')).join('')}`);
  if (komootKm === 0) return { ...garmin, garminShare: 1 };
  if (garminKm === 0) return { ...komoot, garminShare: 0 };

  const coords: RoutedTour['coords'] = [];
  const surfaceAt: NonNullable<RoutedTour['surfaceAt']> = [];
  for (let leg = 0; leg < legs; leg++) {
    const v = variants[choice[leg]];
    // The stop itself is the last point of one stretch and the first of the next.
    const from = leg > 0 && choice[leg - 1] === choice[leg] ? v.at[leg] + 1 : v.at[leg];
    for (let i = from; i <= v.at[leg + 1]; i++) {
      coords.push(v.tour.coords[i]);
      surfaceAt.push(v.tour.surfaceAt?.[i] ?? 'unknown');
    }
  }
  return {
    distanceM: lineKm(coords) * 1000,
    durationS: 0,
    // Garmin's stretches carry no altitude yet: the mixed line is finished like a Garmin one.
    elevationUp: 0, elevationDown: 0,
    coords,
    surfaceAt,
    surfaces: garmin.surfaces,
    router: 'mixed',
    garminShare: Math.round((garminKm / (garminKm + komootKm)) * 100) / 100,
    komootVariant: komoot
  };
};

// ── Detours: bending a fitted loop through highlights just off its line ──────

/** A road the line rides twice: the first pass, and what lies between it and the second. */
interface Stick { fromM: number; toM: number; enclosedFromM: number; enclosedToM: number }

/**
 * Every stretch a line rides twice, found by walking it in 50 m steps and looking for a later
 * step within 25 m. Out and back on the two sides of one road counts; so does the same road
 * in the same direction.
 */
const sticksOf = (coords: LatLng[]): Stick[] => {
  const STEP = 50;
  const line = indexLine(coords);
  const project = projector(coords[0]);
  const total = line.along[line.along.length - 1];
  const samples: Array<[number, number]> = [];
  for (let m = 0; m <= total; m += STEP) samples.push(project(line.pointAt(m)));

  const cells = new Map<string, number[]>();
  const cellOf = (x: number, y: number) => `${Math.floor(x / 25)},${Math.floor(y / 25)}`;
  samples.forEach(([x, y], i) => {
    const key = cellOf(x, y);
    const list = cells.get(key);
    if (list) list.push(i); else cells.set(key, [i]);
  });
  // partner[i]: a later sample, at least 300 m of riding on, at the same place.
  const partner = samples.map(([x, y], i) => {
    let best = -1;
    let bestD = 25;
    for (let dx = -25; dx <= 25; dx += 25) {
      for (let dy = -25; dy <= 25; dy += 25) {
        for (const j of cells.get(cellOf(x + dx, y + dy)) ?? []) {
          if (j - i <= 6) continue;
          const d = Math.hypot(samples[j][0] - x, samples[j][1] - y);
          if (d < bestD) { bestD = d; best = j; }
        }
      }
    }
    return best;
  });

  const sticks: Stick[] = [];
  let first = -1;
  let last = -1;
  const close = () => {
    if (first >= 0 && last - first >= 4) {
      sticks.push({ fromM: first * STEP, toM: last * STEP, enclosedFromM: last * STEP, enclosedToM: Math.min(partner[first], partner[last]) * STEP });
    }
    first = -1;
  };
  partner.forEach((j, i) => {
    if (j < 0) {
      // Two missing steps are a wide junction, not the end of the stretch.
      if (first >= 0 && i - last > 2) close();
      return;
    }
    if (first < 0) first = i;
    last = i;
  });
  close();
  return sticks;
};

/**
 * What a routed loop rides twice, and which stops are to blame. A stop is to blame when it
 * lies beyond a road ridden out and back that is longer than SPUR_MAX_M and not short for
 * what it leads to: 400 m to a single viewpoint is, 3 km to a 15 km round through the dunes
 * is not. The road out of the start and back in is nobody's fault and blames no one.
 */
const retracing = (tour: RoutedTour, points: Waypoint[]): { twiceKm: number; blamed: Set<number> } => {
  const sticks = sticksOf(tour.coords);
  const line = indexLine(tour.coords);
  const total = line.along[line.along.length - 1];
  const at = waypointIndices(tour.coords, points).map(i => line.along[i]);
  const blamed = new Set<number>();
  for (const stick of sticks) {
    const length = stick.toM - stick.fromM;
    const enclosed = Math.max(0, stick.enclosedToM - stick.enclosedFromM);
    if (length < SPUR_MAX_M || enclosed > total / 2 || enclosed > SPUR_WORTH_RATIO * length) continue;
    points.forEach((p, i) => {
      if (p.stopId !== undefined && at[i] >= stick.enclosedFromM - 100 && at[i] <= stick.enclosedToM + 100) blamed.add(p.stopId);
    });
  }
  return { twiceKm: sticks.reduce((sum, st) => sum + (st.toM - st.fromM), 0) / 1000, blamed };
};

interface Detour {
  h: Highlight;
  /** Where along the fitted line the turn-off lies. */
  atM: number;
  value: number;
  costKm: number;
}

/**
 * The turn-offs worth taking. A loop fitted to its distance still rides past highlights a
 * few hundred metres to one side, because nothing sent it there; this adds the best of those
 * as extra stops and routes the loop once more. "Best" is what it is worth (a segment more
 * than a point, more again when other highlights lie around it) per kilometre it adds, and
 * the loop may not outgrow the asked distance by more than the tolerance.
 *
 * A place with one road in turns a stop into riding out and back over the same road; such a
 * detour is dropped again (retracing()). At most three more routing rounds, and the fitted
 * loop is kept when the detours do not make it better.
 */
const addDetours = async (
  start: LatLng, fitted: FittedLoop, pool: Highlight[], targetKm: number, type: RouteType, route: Router, avoid: RiddenIndex | null
): Promise<FittedLoop> => {
  const ownSport = ROUTE_TYPES[type].highlightSports[0];
  // What a line is worth: its highlights, and its surface by the bike type's own measure, so
  // a road loop is not bent down a sand track for one more highlight.
  const worth = (tour: RoutedTour, passed: Passed[]) =>
    passed.reduce((sum, h) => sum + highlightValue(h, ownSport), 0) + UNPAVED_KM_VALUE[type] * unpavedKmOf(tour)
    - (avoid ? FAMILIAR_KM_COST * familiarKm(indexLine(tour.coords), avoid) : 0);
  const baseKm = fitted.tour.distanceM / 1000;
  const budgetKm = targetKm * DETOUR_PLAN_SHARE - baseKm;
  if (budgetKm < 1) return fitted;

  const waypoints = toWaypoints(start, fitted.stops);
  const line = indexLine(fitted.tour.coords);
  const chosenIds = new Set(fitted.stops.map(s => s.id));
  const passed = passedHighlights(line, pool, chosenIds, ownSport);
  const passedIds = new Set(passed.map(h => h.id));
  const passedNames = new Set(passed.map(h => normaliseName(h.name)));
  const baseValue = worth(fitted.tour, passed);

  const off = pool
    .filter(h => !passedIds.has(h.id) && !passedNames.has(normaliseName(h.name)) && line.mayBeWithin(h, DETOUR_REACH_M))
    .filter(h => distanceKm(start, h) > 0.3 && h.lengthM / 1000 <= targetKm * 0.15)
    .map(h => ({ h, near: line.nearest(h) }))
    .filter(o => o.near.metres <= DETOUR_REACH_M);
  const options: Detour[] = off.map(({ h, near }) => {
    const around = off.filter(o => o.h !== h && distanceKm(o.h, h) <= 0.6).length;
    return {
      h, atM: near.at,
      value: (highlightValue(h, ownSport) + 0.5 * Math.min(around, 3)) * (avoid && avoid.times(h, 3) > 0 ? KNOWN_STOP_VALUE : 1),
      // Out to it and back to the line, on roads a third longer than the straight line.
      costKm: Math.max(0.2, (2 * near.metres * 1.3) / 1000)
    };
  }).sort((a, b) => b.value / b.costKm - a.value / a.costKm);

  let picked: Detour[] = [];
  let spent = 0;
  for (const option of options) {
    if (picked.length >= DETOUR_MAX) break;
    if (spent + option.costKm > budgetKm) continue;
    // One stop takes the route into a cluster; its neighbours are then passed on the way.
    if (picked.some(p => distanceKm(p.h, option.h) <= 0.6)) continue;
    picked.push(option);
    spent += option.costKm;
  }
  if (picked.length === 0) return fitted;

  /** The fitted loop's own stops with the detours slotted in where their turn-off lies. */
  const at = waypointIndices(fitted.tour.coords, waypoints);
  const withDetours = (detours: Detour[]): Waypoint[] => {
    const stops: Array<{ atM: number; points: Waypoint[] }> = waypoints.slice(1, -1).map((p, i) => ({ atM: line.along[at[i + 1]], points: [p] }));
    for (const d of detours) {
      const mid = { lat: d.h.lat, lng: d.h.lng };
      let through: LatLng[] = [mid];
      if (d.h.kind === 'segment' && d.h.lengthM >= 600) {
        through = line.nearest(d.h.start).at <= line.nearest(d.h.end).at ? [d.h.start, mid, d.h.end] : [d.h.end, mid, d.h.start];
      }
      stops.push({ atM: d.atM, points: through.map(p => ({ lat: p.lat, lng: p.lng, stopId: d.h.id })) });
    }
    stops.sort((a, b) => a.atM - b.atM);
    const points: Waypoint[] = [waypoints[0]];
    for (const stop of stops) {
      for (const p of stop.points) {
        if (distanceKm(points[points.length - 1], p) > 0.15) points.push(p);
      }
    }
    points.push(waypoints[waypoints.length - 1]);
    return points;
  };

  for (let round = 0; round < 3 && picked.length > 0; round++) {
    const points = withDetours(picked);
    let tour: RoutedTour;
    try {
      tour = await route(points);
    } catch (err: any) {
      // Detours are an extra: when they cannot be routed, the fitted loop stands.
      logger.warn(`[Routes] Detours could not be routed (${err.message}); keeping the fitted loop`);
      return fitted;
    }
    const km = tour.distanceM / 1000;
    const blamed = retracing(tour, points).blamed;
    const spurs = picked.filter(d => blamed.has(d.h.id));
    const tooLong = km > targetKm * DETOUR_LIMIT_SHARE;
    if (spurs.length === 0 && !tooLong) {
      if (worth(tour, passedHighlights(indexLine(tour.coords), pool, chosenIds, ownSport)) <= baseValue) break;
      logger.info(`[Routes] Detours: ${picked.length} added (${picked.map(d => d.h.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')}), ${baseKm.toFixed(1)} → ${km.toFixed(1)} km`);
      return { tour, stops: fitted.stops, detours: picked.map(d => d.h) };
    }
    picked = picked.filter(d => !spurs.includes(d));
    if (tooLong && spurs.length === 0) {
      // The estimate was too kind. Shed the share of the detours that the overshoot is of
      // what they added, the ones that give least per kilometre first.
      const shed = Math.max(1, Math.ceil(picked.length * (km - targetKm * DETOUR_PLAN_SHARE) / Math.max(km - baseKm, 0.1)));
      picked = picked.slice(0, Math.max(0, picked.length - shed));
    }
    logger.info(`[Routes] Detours: ${spurs.length} out-and-back dropped${tooLong ? `, ${km.toFixed(1)} km was too long` : ''}, ${picked.length} left`);
  }
  return fitted;
};

/** Douglas-Peucker on the projected line, keeping the altitude of the points that stay. */
const simplifyTour = (tour: RoutedTour): Array<[number, number, number]> => {
  const coords = tour.coords;
  const pts = coords.map(projector(coords[0]));
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  // An explicit stack: a 200 km route has thousands of points, too deep to recurse on.
  const stack: Array<[number, number]> = [[0, coords.length - 1]];
  while (stack.length > 0) {
    const [from, to] = stack.pop()!;
    const [ax, ay] = pts[from];
    const dx = pts[to][0] - ax, dy = pts[to][1] - ay;
    const len = Math.hypot(dx, dy);
    let worst = 0, index = -1;
    for (let i = from + 1; i < to; i++) {
      const d = len > 0
        ? Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / len
        : Math.hypot(pts[i][0] - ax, pts[i][1] - ay);
      if (d > worst) { worst = d; index = i; }
    }
    if (index >= 0 && worst > SIMPLIFY_TOLERANCE_M) {
      keep[index] = 1;
      stack.push([from, index], [index, to]);
    }
  }
  const out: Array<[number, number, number]> = [];
  coords.forEach((c, i) => {
    if (keep[i]) out.push([Math.round(c.lat * 1e6) / 1e6, Math.round(c.lng * 1e6) / 1e6, Math.round(c.alt * 10) / 10]);
  });
  return out;
};

// ── Riding time ──────────────────────────────────────────────────────────────

/**
 * The athlete's own average speed on this kind of ride (km/h), from the stored rides, or null
 * with fewer than three. A typical speed would tell someone who rides road at 31 km/h that a
 * 90 km loop takes over three and a half hours.
 */
const athleteSpeedKmh = (type: RouteType): number | null => {
  const types = ROUTE_TYPES[type].activityTypes;
  const rides = getStoredActivities().filter(a =>
    types.includes(String(a.type ?? '')) && a.distanceKm >= 10 && a.durationMinutes >= 20
  );
  if (rides.length < 3) return null;
  const km = rides.reduce((s, a) => s + a.distanceKm, 0);
  const hours = rides.reduce((s, a) => s + a.durationMinutes, 0) / 60;
  const speed = km / hours;
  return speed >= 8 && speed <= 50 ? speed : null;
};

// ── Preferences ──────────────────────────────────────────────────────────────

export interface RoutePrefs {
  home: RouteStart | null;
  last: { start: RouteStart; distanceKm: number; type: RouteType; count: number; adventure: boolean } | null;
}

const isCoord = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' && typeof lng === 'number' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

export const sanitizeStart = (raw: any): RouteStart | null => {
  if (!raw || !isCoord(raw.lat, raw.lng)) return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 120) : null;
  return { lat: raw.lat, lng: raw.lng, label };
};

export const isRouteType = (v: unknown): v is RouteType => typeof v === 'string' && v in ROUTE_TYPES;

export const getRoutePrefs = (): RoutePrefs => {
  let raw: any = null;
  try { raw = JSON.parse(getSetting('route_prefs') ?? 'null'); } catch { /* treated as unset */ }
  const lastStart = sanitizeStart(raw?.last?.start);
  return {
    home: sanitizeStart(raw?.home),
    last: lastStart && isRouteType(raw.last.type) && Number.isFinite(raw.last.distanceKm)
      ? { start: lastStart, distanceKm: raw.last.distanceKm, type: raw.last.type, count: Number(raw.last.count) || 3, adventure: raw.last.adventure === true }
      : null
  };
};

const saveRoutePrefs = (prefs: RoutePrefs): void => setSetting('route_prefs', JSON.stringify(prefs));

export const setRouteHome = (home: RouteStart | null): RoutePrefs => {
  const prefs = { ...getRoutePrefs(), home };
  saveRoutePrefs(prefs);
  return prefs;
};

/** Validates a request body. Throws a RouteError naming the first thing that is wrong. */
export const parseRouteRequest = (body: any): RouteRequest => {
  const start = sanitizeStart(body?.start);
  if (!start) throw new RouteError(400, 'Choose a start point first.');
  if (!isRouteType(body?.type)) throw new RouteError(400, 'Unknown bike type.');
  const km = Number(body?.distanceKm);
  if (!Number.isFinite(km) || km < MIN_DISTANCE_KM || km > MAX_DISTANCE_KM) {
    throw new RouteError(400, `Distance must be between ${MIN_DISTANCE_KM} and ${MAX_DISTANCE_KM} km.`);
  }
  const count = Math.round(Number(body?.count ?? 3));
  const wishes = typeof body?.wishes === 'string' && body.wishes.trim() ? body.wishes.trim().slice(0, MAX_WISHES_CHARS) : null;
  return { start, type: body.type, distanceKm: Math.round(km), count: Math.max(1, Math.min(MAX_ROUTE_COUNT, count || 3)), wishes, adventure: body?.adventure === true };
};

// ── Generation ───────────────────────────────────────────────────────────────

export interface RouteProgress {
  step: 'highlights' | 'history' | 'ai' | 'routing' | 'naming';
  done?: number;
  total?: number;
}

let progress: RouteProgress | null = null;
let inFlight: Promise<PlannedRoute[]> | null = null;

/** Something the athlete should know about the last generation that is not an error, or null. */
let notice: string | null = null;
export const getRouteNotice = (): string | null => notice;

/** What a running generation is doing right now, or null when none is running. */
export const getRouteProgress = (): RouteProgress | null => progress;

const SELECT_SYSTEM_INSTRUCTION = loadPrompt('routes/system');
const DESCRIBE_SYSTEM_INSTRUCTION = loadPrompt('routes/describe-system');

/** A finished, measured loop, before it has a name. */
interface Draft {
  source: PlannedRoute['source'];
  tour: RoutedTour;
  line: LineIndex;
  highlights: RouteHighlight[];
  km: number;
  per10Km: number;
  /** Kilometres of road the loop rides twice. */
  twiceKm: number;
  /** Share of the loop the athlete has never ridden, or null when no ridden tracks are known. */
  newShare: number | null;
}

const makeDraft = (source: Draft['source'], tour: RoutedTour, pool: Highlight[], chosenIds: Set<number>, ownSport: string, known: RiddenIndex | null): Draft => {
  const line = indexLine(tour.coords);
  const highlights = highlightsAlong(line, pool, chosenIds, ownSport);
  const km = tour.distanceM / 1000;
  const twiceKm = sticksOf(tour.coords).reduce((sum, st) => sum + (st.toM - st.fromM), 0) / 1000;
  return {
    source, tour, line, highlights, km, per10Km: Math.round((highlights.length / Math.max(km, 1)) * 100) / 10, twiceKm,
    newShare: known ? newShareOf(line, known) : null
  };
};

/** The AI's sets, validated: unknown ids dropped, near-identical sets dropped, at most `count`. */
const parsePicks = (raw: any, byId: Map<number, Candidate>, count: number): Candidate[][] => {
  const list: any[] = Array.isArray(raw?.routes) ? raw.routes : [];
  const out: Candidate[][] = [];
  for (const r of list) {
    const ids: number[] = Array.isArray(r?.highlightIds) ? r.highlightIds.map((v: any) => Number(v)) : [];
    const chosen = [...new Set(ids)].map(id => byId.get(id)).filter((c): c is Candidate => !!c).slice(0, MAX_STOPS);
    if (chosen.length === 0) continue;
    const isRepeat = out.some(o => o.filter(c => chosen.some(x => x.id === c.id)).length / Math.min(o.length, chosen.length) > 0.6);
    if (isRepeat) continue;
    out.push(chosen);
    if (out.length >= count) break;
  }
  return out;
};

/**
 * Sets chosen by code, for when the AI does not answer: without them a failed AI call left
 * only Garmin's own loops, which is the one kind of route the planner exists to improve on.
 * Per pair of neighbouring directions: the stop worth most near the far end of each, and one
 * closer in on each side, where "worth" is how many highlights lie around it. The pairs with
 * the most around them win, at least two directions apart so the loops are different rides.
 * Cruder than the AI (no wishes, no reading of names), but the same fitting, cross-referencing
 * and detours follow.
 */
const fallbackPicks = (candidates: Candidate[], count: number, targetKm: number): Candidate[][] => {
  const turnaround = targetKm * TURNAROUND_SHARE;
  const worth = (c: Candidate) => (c.nearby + 1) * (c.own ? 1.3 : 1) * (c.kind === 'segment' ? 1.2 : 1) * (c.ridden > 0 ? KNOWN_STOP_VALUE : 1);
  const bestIn = (sector: number, fromKm: number, toKm: number, taken: Candidate[]): Candidate | undefined =>
    candidates
      .filter(c => c.sector === sector && c.distKm >= fromKm && c.distKm < toKm && !taken.some(t => distanceKm(t, c) <= CLUSTER_RADIUS_KM))
      .sort((a, b) => worth(b) - worth(a))[0];

  const loops: Array<{ sector: number; stops: Candidate[]; worth: number }> = [];
  for (let sector = 0; sector < 8; sector++) {
    const next = (sector + 1) % 8;
    const stops: Candidate[] = [];
    for (const [where, from, to] of [[sector, 0.65, 1.2], [next, 0.65, 1.2], [sector, 0.25, 0.65], [next, 0.25, 0.65]] as const) {
      const stop = bestIn(where, from * turnaround, to * turnaround, stops);
      if (stop) stops.push(stop);
    }
    if (stops.length >= 2 && stops.some(c => c.distKm >= 0.65 * turnaround)) {
      loops.push({ sector, stops, worth: stops.reduce((sum, c) => sum + worth(c), 0) });
    }
  }
  const picked: typeof loops = [];
  for (const loop of loops.sort((a, b) => b.worth - a.worth)) {
    if (picked.length >= count) break;
    const apart = (other: number) => Math.min((loop.sector - other + 8) % 8, (other - loop.sector + 8) % 8);
    if (picked.every(p => apart(p.sector) >= 2)) picked.push(loop);
  }
  return picked.map(l => l.stops);
};

/** The surface shares of a line from its surface per point: what a line mixed from two engines has to go on. */
const surfaceShares = (tour: RoutedTour): RoutedTour['surfaces'] => {
  const shares: RoutedTour['surfaces'] = { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 0 };
  let total = 0;
  for (let i = 0; tour.surfaceAt && i < tour.coords.length - 1; i++) {
    const km = distanceKm(tour.coords[i], tour.coords[i + 1]);
    shares[tour.surfaceAt[i] ?? 'unknown'] += km;
    total += km;
  }
  if (total <= 0) return { ...shares, unknown: 1 };
  (Object.keys(shares) as Array<keyof typeof shares>).forEach(key => { shares[key] = Math.round((shares[key] / total) * 1000) / 1000; });
  return shares;
};

/** Share of a line that is gravel or trail, or null when its surface is not known. */
const unpavedShare = (tour: RoutedTour): number | null =>
  tour.surfaces.unknown > 0.5 ? null : tour.surfaces.gravel + tour.surfaces.trail;

/**
 * How well a line's surface suits the bike type, 0.5 to 1, for the ranking. A gravel route
 * with no gravel is worth half of one that has its share; a road route loses what is unpaved.
 */
const surfaceFit = (tour: RoutedTour, type: RouteType): number => {
  const share = unpavedShare(tour);
  if (share === null) return 0.8;
  if (type === 'road') return Math.max(0.5, 1 - share);
  return 0.5 + 0.5 * Math.min(1, share / WANTED_UNPAVED_SHARE[type]);
};

/**
 * How many loops are fitted at the same time. Each costs up to nine rounds of routing calls,
 * one after the other; three loops in a row took over a minute. Two at a time halves the wait
 * without sending either service more than a handful of requests at once.
 */
const FIT_CONCURRENCY = 2;

/** How long each model in the chain may take over choosing highlights: someone is watching. */
const SELECT_STEP_MS = 30_000;

/** Highlights the athlete has already been shown around here: the last batch and everything saved. */
const alreadyUsedIds = (candidates: Candidate[]): number[] => {
  const known = new Set(candidates.map(c => c.id));
  const used = new Set<number>();
  for (const route of [...getPlannedRoutes('suggested'), ...getPlannedRoutes('saved')]) {
    for (const h of route.highlights) if (h.chosen && known.has(h.id)) used.add(h.id);
  }
  return [...used];
};

/**
 * Garmin's own loops in all four directions, measured against the highlights. Up to twelve
 * come back; those far from the asked distance are dropped. Never throws: this is an extra,
 * and when the endpoint is not available the planner simply shows AI routes only.
 */
const collectGarminLoops = async (req: RouteRequest, pool: Highlight[], ownSport: string, known: RiddenIndex | null): Promise<Draft[]> => {
  const results = await Promise.allSettled(
    ROUND_TRIP_DIRECTIONS.map(d => garminRoundTrips(req.type, req.start, req.distanceKm * 1000, d))
  );
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length > 0) {
    const reason = failed[0].reason;
    logger.warn(`[Routes] Garmin round trips: ${failed.length}/4 directions failed (${reason?.response?.status ?? reason?.message})`);
  }
  const drafts: Draft[] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const tour of r.value) {
      if (Math.abs(tour.distanceM / 1000 - req.distanceKm) / req.distanceKm > ROUND_TRIP_TOLERANCE) continue;
      drafts.push(makeDraft('garmin', tour, pool, new Set(), ownSport, known));
    }
  }
  return drafts;
};

const formatSurface = (s: RoutedTour['surfaces']): string | null => {
  if (s.unknown > 0.5) return null;
  const words: Array<[string, number]> = [['paved', s.paved], ['cobbles', s.cobbles], ['gravel', s.gravel], ['unpaved', s.trail]];
  const parts = words.filter(([, share]) => share >= 0.05).map(([w, share]) => `${Math.round(share * 100)}% ${w}`);
  return parts.length > 0 ? parts.join(', ') : null;
};

/** Where the loop goes: the direction and distance of its farthest point from the start. */
const farEnd = (start: LatLng, tour: RoutedTour): { km: number; direction: string } => {
  let far = tour.coords[0];
  let km = 0;
  for (const c of tour.coords) {
    const d = distanceKm(start, c);
    if (d > km) { km = d; far = c; }
  }
  return { km, direction: SECTOR_NAMES[sectorOf(bearingDeg(start, far))].toLowerCase() };
};

/** How long the naming call may take before the computed names are used instead. */
const NAMING_BUDGET_MS = 25_000;
/** At most this many highlights per route go into the naming prompt, the chosen ones first. */
const DESCRIBE_HIGHLIGHTS = 24;

const formatDraft = (draft: Draft, index: number, start: LatLng): string => {
  const far = farEnd(start, draft.tour);
  const surface = formatSurface(draft.tour.surfaces);
  const head = [
    `ROUTE ${index + 1}`,
    `${draft.km.toFixed(1)} km`,
    `${Math.round(draft.tour.elevationUp)} m climbing`,
    ...(surface ? [`surface: ${surface}`] : []),
    `far end ${far.km.toFixed(0)} km ${far.direction} of the start`
  ].join(' | ');
  const shown = draft.highlights.length <= DESCRIBE_HIGHLIGHTS
    ? draft.highlights
    : [...draft.highlights].sort((a, b) => Number(b.chosen) - Number(a.chosen)).slice(0, DESCRIBE_HIGHLIGHTS).sort((a, b) => a.atKm - b.atKm);
  const lines = shown.map(h => `- km ${h.atKm.toFixed(1)} | ${h.name.replace(/\s+/g, ' ')} | ${describeKind(h)}`);
  return `${head}\nHIGHLIGHTS PASSED (${draft.highlights.length}):\n${lines.length > 0 ? lines.join('\n') : '- none'}`;
};

interface Naming { name: string; description: string | null }

/** A name and description written by code, for when the AI's naming call fails. */
const fallbackNaming = (draft: Draft, start: LatLng): Naming => {
  const lead = draft.highlights.find(h => h.chosen) ?? draft.highlights[0];
  const far = farEnd(start, draft.tour);
  const direction = far.direction.charAt(0).toUpperCase() + far.direction.slice(1);
  return {
    name: lead ? `${lead.name.slice(0, 50)} loop` : `${direction} loop`,
    description: draft.highlights.length > 0
      ? `Heads ${far.direction} and passes ${draft.highlights.slice(0, 3).map(h => h.name).join(', ')}.`
      : `Heads ${far.direction}, ${far.km.toFixed(0)} km out at its far end.`
  };
};

/** Words that say what a thing is, not where it is: these are free to appear in any route's text. */
const GENERIC_WORDS = new Set([
  'gravel', 'paved', 'unpaved', 'cobbles', 'cobbled', 'cobblestone', 'trail', 'trails', 'track', 'tracks', 'paths', 'route',
  'routes', 'cycle', 'cycling', 'cyclists', 'circuit', 'round', 'section', 'segment', 'stretch', 'forest', 'forests',
  'woods', 'heath', 'heather', 'heathland', 'fields', 'field', 'dunes', 'river', 'canal', 'bridge', 'tunnel', 'village',
  'castle', 'church', 'windmill', 'nature', 'reserve', 'national', 'estate', 'views', 'viewpoint', 'north', 'south',
  'east', 'west', 'northern', 'southern', 'eastern', 'western', 'through', 'along', 'towards', 'toward', 'around',
  'across', 'between', 'before', 'after', 'heads', 'passes', 'passing', 'returns', 'returning', 'heading', 'continues',
  'follows', 'circles', 'climbs', 'route', 'start', 'riding', 'rider', 'quiet', 'short', 'paden', 'fietspad', 'zandpad',
  'bospad', 'bossen', 'heide', 'uitzicht', 'gravelpad', 'gravelweg', 'valley', 'lakes', 'ponds', 'hills', 'climb',
  'descent', 'avenue', 'street', 'square', 'tower', 'station', 'monument', 'monuments', 'beach', 'harbour', 'garden',
  'museum', 'country', 'landscape', 'scenic', 'crossing', 'water', 'meadow', 'meadows', 'farmland', 'route'
]);

/** The words of a text that could be a name: letters only, five or more, lower case. */
const nameWords = (text: string): string[] =>
  text.toLowerCase().split(/[^\p{L}]+/u).filter(w => w.length >= 5 && !GENERIC_WORDS.has(w));

/**
 * Names and descriptions for the finished loops. Written last, from what each line really
 * passes: the first design let the selecting call name its own picks, and a route called
 * after a dike kept that name after the distance fitting had dropped the dike.
 *
 * All routes go into one call, so each name can be told apart from the others, and that has
 * a price: the athlete got a loop to the north named after the Kampina, a heath that only the
 * eastern route's list mentioned. So every answer is checked. A word that stands in another
 * route's highlights and not in this one's own is a name from the wrong route; that route is
 * asked about again, alone, where there is nothing to borrow from, and gets a computed name
 * when that fails too.
 */
const nameDrafts = async (drafts: Draft[], req: RouteRequest): Promise<Naming[]> => {
  const fallback = drafts.map(d => fallbackNaming(d, req.start));
  const ownWords = drafts.map(d => new Set(nameWords(d.highlights.map(h => h.name).join(' '))));
  const borrowed = (i: number, naming: Naming): string | undefined =>
    nameWords(`${naming.name} ${naming.description ?? ''}`)
      .find(w => !ownWords[i].has(w) && ownWords.some((words, j) => j !== i && words.has(w)));

  /** One call for the given routes; null per route the answer has nothing usable for. */
  const ask = async (indices: number[]): Promise<Array<Naming | null>> => {
    const prompt = renderPrompt('routes/describe-request', {
      TYPE: ROUTE_TYPES[req.type].label,
      ROUTES: indices.map((index, n) => formatDraft(drafts[index], n, req.start)).join('\n\n')
    });
    logger.info(`[Routes] Naming prompt (${prompt.length} chars):\n${prompt}`);
    // Quick on purpose: the routes are finished, and the athlete is waiting on a caption.
    // A real run sat on this call for over a minute while the chosen model was overloaded.
    const answer = await generateJson('Route names', DESCRIBE_SYSTEM_INSTRUCTION, prompt, { temperature: 0.4, maxOutputTokens: 4096, quickMs: NAMING_BUDGET_MS });
    logger.info(`[Routes] Naming answer: ${JSON.stringify(answer).slice(0, 1200)}`);
    const list: any[] = Array.isArray(answer?.routes) ? answer.routes : Array.isArray(answer) ? answer : [];
    // "route": 1, "1" and "ROUTE 1" have all come back; with no number at all, the order has to do.
    const numberOf = (e: any) => Number(String(e?.route ?? '').match(/\d+/)?.[0]);
    const numbered = list.some(e => Number.isFinite(numberOf(e)));
    return indices.map((index, n) => {
      const entry = numbered ? list.find(e => numberOf(e) === n + 1) : list.length === indices.length ? list[n] : undefined;
      const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, 80) : '';
      const description = typeof entry?.description === 'string' ? entry.description.trim().slice(0, 400) : '';
      return name ? { name, description: description || fallback[index].description } : null;
    });
  };

  try {
    const all = drafts.map((_, i) => i);
    const names = await ask(all);
    const suspect = all.filter(i => names[i] && borrowed(i, names[i]!));
    await Promise.all(suspect.map(async i => {
      const word = borrowed(i, names[i]!);
      logger.warn(`[Routes] Name "${names[i]!.name}" borrows "${word}" from another route; asking again for this route alone`);
      const [again] = await ask([i]).catch(() => [null]);
      names[i] = again && !borrowed(i, again) ? again : null;
    }));
    return names.map((n, i) => n ?? fallback[i]);
  } catch (err: any) {
    logger.warn(`[Routes] Naming call failed (${err.response?.data?.error?.message ?? err.message}), using computed names`);
    return fallback;
  }
};

const runGeneration = async (req: RouteRequest): Promise<PlannedRoute[]> => {
  const config = ROUTE_TYPES[req.type];
  const ownSport = config.highlightSports[0];
  const startedAt = Date.now();

  progress = { step: 'highlights' };
  const reachM = Math.round(req.distanceKm * REACH_SHARE * 1000);
  let pool: Highlight[];
  try {
    pool = await fetchHighlights(req.start, reachM, config.highlightSports, HIGHLIGHTS_PER_SPORT);
  } catch {
    throw new RouteError(502, 'Komoot could not be reached for highlights. Try again in a moment.');
  }

  // Where the athlete has been: their recorded rides and their saved routes. `known` is for
  // telling how much of a route is new; `avoid` is the same thing, and only set in adventure
  // mode, where it steers. New tracks are only fetched for adventure mode: the first time that
  // is a call per ride.
  notice = null;
  if (req.adventure) {
    progress = { step: 'history' };
    await syncActivityTracks().catch((err: any) => logger.warn(`[Routes] Ride tracks could not be synced: ${err.message}`));
  }
  const savedLines = getPlannedRoutes('saved').map(r => r.geometry.map(([lat, lng]): [number, number] => [lat, lng]));
  const known = buildRiddenIndex(req.start, req.distanceKm * REACH_SHARE + 5, savedLines);
  const avoid = req.adventure ? known : null;
  // "New to you" is only a fact once ride tracks are stored. From the saved routes alone,
  // every road the athlete has ridden for years would be called new.
  const measured = getTrackedActivityIds().size > 0 ? known : null;
  if (req.adventure && !known) {
    notice = 'Adventure mode had nothing to go by: no ridden or saved routes are known around this start, so these are ordinary routes.';
    logger.info('[Routes] Adventure mode without any ridden line near the start');
  } else if (known) {
    logger.info(`[Routes] ${known.lines} ridden or saved line(s) near the start${avoid ? ', steering away from them' : ''}`);
  }

  const candidates = pickCandidates(pool, req.start, req.distanceKm, req.type, avoid);
  logger.info(`[Routes] ${config.label} ${req.distanceKm} km: ${pool.length} highlights within ${(reachM / 1000).toFixed(0)} km, ${candidates.length} offered to the AI`);

  // Every loop is routed by both engines at once and cross-referenced stretch by stretch.
  // Without a Garmin session, or from its first failure on, Komoot draws the lines alone;
  // when it is Komoot that fails, Garmin does.
  let garmin = await garminRoutingAvailable();
  if (!garmin) logger.info('[Routes] No Garmin session: routing on Komoot, no Garmin loops');
  // Komoot is given up on for this generation after two service failures in a row, not one:
  // a single hiccup must not cost the cross-referencing, but an outage retried on every round
  // (three attempts of 25 s each) would stretch one generation to many minutes.
  let komootUp = true;
  let komootFailures = 0;
  const route: Router = async points => {
    const [popular, komoot] = await Promise.allSettled([
      // With its surface, so the bike type can weigh Garmin's stretches like Komoot's.
      garmin ? garminRouteThrough(req.type, points).then(withGarminSurface) : Promise.reject(new Error('no Garmin session')),
      komootUp ? routeThrough(config.komootSport, points) : Promise.reject(new Error('Komoot routing is not answering'))
    ]);
    if (komoot.status === 'fulfilled') {
      komootFailures = 0;
    } else if (komootUp) {
      const status = komoot.reason?.response?.status;
      // No status is a timeout or a dropped connection; 4xx other than 429 is about these points.
      if ((status === undefined || status === 429 || status >= 500) && ++komootFailures >= 2 && garmin) {
        komootUp = false;
        logger.warn(`[Routes] Komoot routing failed twice in a row (${status ?? komoot.reason?.message}); Garmin draws the rest of this generation alone`);
      }
    }
    if (garmin && popular.status === 'rejected') {
      if (popular.reason?.noRoute) {
        // These points, not the service: Komoot draws this one, Garmin stays in for the next.
        logger.info('[Routes] Garmin has no route through these stops for this bike type; Komoot draws this round alone');
      } else {
        garmin = false;
        logger.warn(`[Routes] Garmin popularity routing failed (${popular.reason?.response?.status ?? popular.reason?.message}), routing on Komoot alone`);
      }
    }
    if (popular.status === 'fulfilled' && komoot.status === 'fulfilled') {
      return crossReference(popular.value, komoot.value, points, pool, req.type, avoid);
    }
    if (popular.status === 'fulfilled') {
      logger.warn(`[Routes] Komoot routing failed (${(komoot as PromiseRejectedResult).reason?.message}), using Garmin's line as it is`);
      return { ...popular.value, garminShare: 1 };
    }
    if (komoot.status === 'fulfilled') return { ...komoot.value, garminShare: 0 };
    throw komoot.reason;
  };
  // Altitude and surface for a line Garmin drew all or part of. A mixed line that Garmin
  // cannot finish would be flat on Garmin's stretches only, so Komoot's own route through
  // the same points takes its place.
  const finish = async (tour: RoutedTour): Promise<RoutedTour> => {
    if (tour.router === 'komoot') return tour;
    const finished = await finishGarminTour(tour);
    if (tour.router !== 'mixed') return finished;
    if (finished === tour && tour.komootVariant) return { ...tour.komootVariant, garminShare: 0 };
    return { ...finished, surfaces: surfaceShares(finished) };
  };

  // Started now, so Garmin's loops arrive while the AI is still thinking.
  const garminLoops = garmin ? collectGarminLoops(req, pool, ownSport, measured) : Promise.resolve<Draft[]>([]);

  const aiDrafts: Draft[] = [];
  if (candidates.length >= 3) {
    progress = { step: 'ai' };
    const used = alreadyUsedIds(candidates);
    const prompt = renderPrompt('routes/request', {
      TYPE: config.label,
      DISTANCE_KM: req.distanceKm,
      TURNAROUND_KM: Math.round(req.distanceKm * TURNAROUND_SHARE),
      COUNT: req.count,
      WISHES: req.wishes ? `WISHES (the rider's own words): ${req.wishes.replace(/\s+/g, ' ')}\n` : '',
      ADVENTURE: avoid ? 'ADVENTURE: yes\n' : '',
      ALREADY_USED: used.length > 0 ? `ALREADY USED: ${used.join(', ')}\n` : '',
      HIGHLIGHT_COUNT: candidates.length,
      HIGHLIGHTS: formatCandidates(candidates, avoid !== null)
    });
    logger.info(`[Routes] Prompt (${prompt.length} chars):\n${prompt}`);

    // Warmer than the plan's 0.2: the athlete presses this to see something new.
    const ask = async (limits: { stepMs?: number; quickMs?: number }): Promise<Candidate[][]> => {
      const answer = await generateJson('Route suggestions', SELECT_SYSTEM_INSTRUCTION, prompt, {
        temperature: 0.7, maxOutputTokens: 4096, ...limits,
        // Ids dressed up as "[id 123]" or "id 123": seen from the smallest model.
        repair: raw => raw.replace(/\[\s*id\s*(\d+)\s*\]/gi, '$1').replace(/\bid\s+(\d+)/gi, '$1')
      });
      logger.info(`[Routes] AI answer: ${JSON.stringify(answer)}`);
      return parsePicks(answer, new Map(candidates.map(c => [c.id, c])), req.count);
    };
    let picks: Candidate[][] = [];
    let source: Draft['source'] = 'ai';
    try {
      picks = await ask({ stepMs: SELECT_STEP_MS });
    } catch (err: any) {
      logger.warn(`[Routes] AI call failed: ${err.response?.data?.error?.message ?? err.message}`);
      // An unreadable answer is worth one more try on the fastest model; a used-up quota is not.
      if (err.response?.status !== 429) {
        picks = await ask({ quickMs: SELECT_STEP_MS }).catch((again: any) => {
          logger.warn(`[Routes] AI call failed again: ${again.response?.data?.error?.message ?? again.message}`);
          return [];
        });
      }
    }
    if (picks.length === 0) {
      picks = fallbackPicks(candidates, req.count, req.distanceKm);
      source = 'highlights';
      logger.warn(`[Routes] No usable AI answer: ${picks.length} set(s) chosen by code instead`);
    }

    // Fitted side by side, then kept in the AI's own order so the first choice wins a tie.
    let done = 0;
    progress = { step: 'routing', done, total: picks.length };
    const built: Array<{ draft: Draft; tour: RoutedTour; fitted: FittedLoop } | null> = new Array(picks.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < picks.length) {
        const i = next++;
        try {
          const loop = await fitLoop(req.start, picks[i], candidates, req.distanceKm * FIT_AIM, route);
          const fitted = await addDetours(req.start, loop, pool, req.distanceKm, req.type, route, avoid);
          const tour = await finish(fitted.tour);
          built[i] = { draft: makeDraft(source, tour, pool, new Set([...fitted.stops, ...fitted.detours].map(s => s.id)), ownSport, measured), tour, fitted };
        } catch (err: any) {
          logger.warn(`[Routes] Route ${i + 1} could not be routed: ${err.message}`);
        }
        progress = { step: 'routing', done: ++done, total: picks.length };
      }
    };
    await Promise.all(Array.from({ length: Math.min(FIT_CONCURRENCY, picks.length) }, worker));

    built.forEach((b, i) => {
      if (!b) return;
      const { draft, tour, fitted } = b;
      // Two sets can route onto the same roads.
      if (aiDrafts.some(d => overlapShare(draft.tour, d.line) > SAME_ROUTE_OVERLAP)) {
        logger.info(`[Routes] Route ${i + 1} dropped: same roads as an earlier one`);
        return;
      }
      aiDrafts.push(draft);
      logger.info(`[Routes] Route ${i + 1} (${source}): ${draft.km.toFixed(1)} km (target ${req.distanceKm}) on ${tour.router}${tour.router === 'mixed' ? ` (${Math.round((tour.garminShare ?? 0) * 100)}% Garmin)` : ''}, ${fitted.stops.length} stops + ${fitted.detours.length} detours, ${draft.highlights.length} highlights passed, ${draft.twiceKm.toFixed(1)} km ridden twice${draft.newShare !== null ? `, ${Math.round(draft.newShare * 100)}% new` : ''}`);
    });
  }

  // Garmin's best loops by highlights, leaving out any that repeat a route already kept and,
  // for gravel and mountain bike, any that is mostly asphalt: Garmin's loops follow where
  // riders of the type ride, and in a flat country that is often the road.
  const drafts: Draft[] = [...aiDrafts];
  const loops = (await garminLoops).sort((a, b) => b.per10Km - a.per10Km);
  let shown = 0;
  let checked = 0;
  for (const loop of loops) {
    if (shown >= GARMIN_LOOPS_SHOWN || checked >= GARMIN_LOOPS_CHECKED) break;
    if (drafts.some(d => overlapShare(loop.tour, d.line) > SAME_ROUTE_OVERLAP)) continue;
    // The round-trip answer carries altitude but no surface; that takes one more call.
    const tour = await finishGarminTour(loop.tour);
    checked++;
    const unpaved = unpavedShare(tour);
    if (unpaved !== null && unpaved < MIN_UNPAVED_SHARE[req.type]) {
      logger.info(`[Routes] Garmin loop of ${loop.km.toFixed(1)} km left out: ${Math.round(unpaved * 100)}% unpaved is too little for ${config.label}`);
      continue;
    }
    drafts.push({ ...loop, tour: { ...tour, garminShare: 1 } });
    shown++;
  }
  logger.info(`[Routes] ${aiDrafts.length} highlight route(s), ${shown} of ${loops.length} Garmin loop(s) kept`);

  if (drafts.length === 0) {
    throw new RouteError(candidates.length < 3 ? 422 : 502, candidates.length < 3
      ? 'There are too few Komoot highlights around this start for that bike type. Try another type, a longer distance or a different start.'
      : 'No route could be built this time. Try again in a moment.');
  }

  // Best first: the most highlights per kilometre, marked down for missing the asked distance,
  // for a surface that is not what the bike type is for, and for road ridden twice (beyond the
  // first kilometre, which is the way out of the start and back in).
  const rank = (d: Draft) => d.per10Km
    * (1 - Math.min(0.5, Math.abs(d.km - req.distanceKm) / req.distanceKm))
    * surfaceFit(d.tour, req.type)
    * (1 - Math.min(0.5, (2 * Math.max(0, d.twiceKm - 1)) / d.km))
    // Adventure mode: a route that is all known road counts for half.
    * (avoid && d.newShare !== null ? 0.5 + 0.5 * d.newShare : 1);
  drafts.sort((a, b) => rank(b) - rank(a));

  progress = { step: 'naming' };
  const names = await nameDrafts(drafts, req);
  const speed = athleteSpeedKmh(req.type);
  const taken = new Set<string>();
  const routes: NewPlannedRoute[] = drafts.map((d, i) => {
    let name = names[i].name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${names[i].name} ${n}`;
    taken.add(name.toLowerCase());
    return {
      name,
      description: names[i].description,
      type: req.type,
      source: d.source,
      router: d.tour.router,
      garminShare: d.tour.garminShare ?? (d.tour.router === 'garmin' ? 1 : 0),
      newShare: d.newShare,
      targetKm: req.distanceKm,
      distanceKm: Math.round(d.km * 10) / 10,
      elevationUp: Math.round(d.tour.elevationUp),
      elevationDown: Math.round(d.tour.elevationDown),
      durationMin: Math.round((d.km / (speed ?? config.typicalKmh)) * 60),
      durationSource: speed ? 'athlete' : 'typical',
      start: req.start,
      geometry: simplifyTour(d.tour),
      highlights: d.highlights,
      surfaces: d.tour.surfaces.unknown > 0.5 ? null : d.tour.surfaces,
      highlightCount: d.highlights.length,
      highlightsPer10Km: d.per10Km
    };
  });

  replaceSuggestedRoutes(routes);
  saveRoutePrefs({ ...getRoutePrefs(), last: { start: req.start, distanceKm: req.distanceKm, type: req.type, count: req.count, adventure: req.adventure } });
  logger.info(`[Routes] ${routes.length} route(s) stored in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${routes.map(r => `"${r.name}" ${r.distanceKm} km, ${r.highlightCount} highlights (${r.source}/${r.router})`).join(' | ')}`);
  return getPlannedRoutes('suggested');
};

/**
 * Generate a batch of suggestions. One at a time: a second request while one runs is refused
 * rather than joined, because it may ask for something else entirely.
 */
export const generateRoutes = (req: RouteRequest): Promise<PlannedRoute[]> => {
  if (inFlight) return Promise.reject(new RouteError(409, 'Routes are already being generated.'));
  inFlight = runGeneration(req).finally(() => { inFlight = null; progress = null; });
  return inFlight;
};

// ── GPX ──────────────────────────────────────────────────────────────────────

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Course points are capped: head units limit how many a course may carry. */
const MAX_GPX_WAYPOINTS = 50;

/**
 * The route as GPX 1.1: one track, plus the highlights it passes as waypoints, so a head unit
 * that reads them can announce what is coming up.
 */
export const buildGpx = (route: PlannedRoute): string => {
  const points = route.geometry
    .map(([lat, lng, alt]) => `      <trkpt lat="${lat}" lon="${lng}"><ele>${alt}</ele></trkpt>`)
    .join('\n');
  const waypoints = route.highlights.slice(0, MAX_GPX_WAYPOINTS)
    .map(h => `  <wpt lat="${h.lat}" lon="${h.lng}"><name>${xml(h.name.slice(0, 60))}</name></wpt>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Velomate" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${xml(route.name)}</name>${route.description ? `<desc>${xml(route.description)}</desc>` : ''}</metadata>`,
    ...waypoints,
    '  <trk>',
    `    <name>${xml(route.name)}</name>`,
    '    <type>cycling</type>',
    '    <trkseg>',
    points,
    '    </trkseg>',
    '  </trk>',
    '</gpx>',
    ''
  ].join('\n');
};

/** A file name that is safe everywhere: letters, digits and dashes. */
export const gpxFileName = (route: PlannedRoute): string => {
  const base = route.name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${base || 'velomate-route'}.gpx`;
};
