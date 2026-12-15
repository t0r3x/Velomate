import {
  getStoredActivities, getPlannedRoutes, getPlannedRoute, replaceSuggestedRoutes, addSuggestedRoute, rewriteSuggestedRoute, savePlannedRoute,
  updateRouteLine, RouteLineUpdate, RouteIssue, setRouteSurfaceLine, markRouteSurfaceChecked, renamePlannedRoute, addImportedRoute, getImportedCourseIds,
  saveRouteRide, getRouteRides, getActivityTrack, getFreeSuggestionHistory, RouteRide, RouteRideLink, getHighlightDates, saveHighlightDates, HighlightDates,
  getSetting, setSetting, getTrackedActivityIds, getDatedActivityTracks, activityTracksVersion,
  NewPlannedRoute, PlannedRoute, RouteEffort, RouteHighlight, RouteType, RouteTrainingFit,
  getStoredRecommendation, getCurrentFreeSuggestion, WorkoutStructure, AiFallback, AiFailure,
  getRouteEditBase, setRouteEditBase, routesBeingEdited
} from './database.service';
import { localDate, toRpe, toFeeling } from '../utils';
import { fetchHighlights, fetchHighlightDates, fetchHighlightLine, routeThrough, reversePlace, Highlight, LatLng, RoutePoint, RoutedTour, SurfaceGroup, SurfaceShares, ShareGroup, shareGroupOf, isUnpavedSurface, withIssue } from './komoot.service';
import {
  garminRoutingAvailable, garminRouteThrough, garminRoundTrips, finishGarminTour, withGarminSurface, ROUND_TRIP_DIRECTIONS,
  listGarminCourses, fetchGarminCourse, GarminCourseSummary
} from './garmin-routes.service';
import { syncActivityTracks, buildRiddenIndex, RiddenIndex } from './ridden.service';
import { isStaleHighlight } from './highlight-age';
import { generateJson, aiFallbackOf, aiFailReason, uniqueFailures, getGeminiModel, getModelChain, isGenerationCancelled } from './gemini.service';
import { fallbackMinutes } from './workout.service';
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
 * highlights is kept (crossReference()). Which line is preferred is the planner's setting
 * (RoutingPreference): by default Garmin's keeps a stretch unless Komoot's passes clearly more;
 * "both" lets popularity decide only a tie; "komoot" is the mirror of the default. Highlights also steer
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
  /** Variety before the wishes: one route follows them, the others spread over directions (the planner's settings). */
  spread?: boolean;
  /** Which router's line is preferred (the planner's settings, see ROUTER_BONUS). */
  routing?: RoutingPreference;
  /** "Match my training": the coach's next session the route is for; `distanceKm` then comes from it. */
  training?: TrainingTarget | null;
  /** Outdated highlights (the planner's settings): after how many quiet months, and whether to leave them out. */
  stale?: { months: number; hide: boolean };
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
/**
 * Up to ten at the athlete's request (it was four). Each route is several rounds of routing
 * on both engines, three loops at a time, so ten take a few minutes; the form says so.
 */
export const MAX_ROUTE_COUNT = 10;
export const MAX_WISHES_CHARS = 300;

/** Highlights are read out to this share of the target distance from the start. */
const REACH_SHARE = 0.28;
/**
 * Straight-line distance from the start to the far end of a loop, as a share of its length.
 * A loop out to two points this far apart by 60-90 degrees, on roads a third longer than the
 * straight lines, comes out at the target. At 0.28 the AI's sets ran half as long again and
 * the fitting below had to drop most of what it chose.
 */
const TURNAROUND_SHARE = 0.19;
const HIGHLIGHTS_PER_SPORT = 300;
const SECTOR_NAMES = ['NORTH', 'NORTH-EAST', 'EAST', 'SOUTH-EAST', 'SOUTH', 'SOUTH-WEST', 'WEST', 'NORTH-WEST'];
/** Per compass direction: this many by Komoot's order, plus this many from the far band. */
const SECTOR_TOP = 6;
const SECTOR_FAR = 3;
/**
 * A cluster in the athlete's sense: highlights within this of each other (km). Their own
 * example is the Regte Heide near Goirle, several highlights "vaak binnen 500 m van elkaar".
 * The first version counted within 1.5 km, and around Tilburg two thirds of all highlights
 * had three or more such neighbours, so it told a cluster from a scattering hardly at all.
 */
const CLUSTER_CORE_KM = 0.5;

/**
 * What one highlight says about the road, by how many others lie around it. The athlete's own
 * rule for reading Komoot: "hoe meer highlights in hetzelfde gebied, hoe enthousiaster mensen
 * zijn; een enkele highlight zonder punten in de buurt is niet veel waard". A neighbour within
 * 500 m counts fully, one further out up to 1.5 km a tenth. A lone highlight weighs a quarter,
 * two close neighbours make a full one, a real cluster up to one and a half. At a quarter for
 * the outer ring, a highlight with nobody within 500 m but twelve within 1.5 km weighed 1.22,
 * next to 1.42 for one in the middle of the Regte Heide: the 500 m the athlete named hardly
 * mattered. At a tenth it is 0.81 against 1.33. Used wherever a
 * line is judged (the stretch comparison, the detours, the ranking), so a road through an area
 * riders keep recommending pieces of beats one past scattered single points.
 */
const densityWeight = (h: { close?: number; around?: number }): number => {
  const close = h.close ?? 0;
  const score = close + 0.1 * Math.max(0, (h.around ?? 0) - close);
  return 0.25 + 1.25 * (1 - Math.exp(-score / 2));
};

/**
 * Counts, for every highlight in the pool, the others within CLUSTER_CORE_KM and within
 * CLUSTER_RADIUS_KM. Counted by name: the same castle recommended by road and touring riders
 * is one place, not a cluster.
 */
const markDensity = (pool: Highlight[]): void => {
  const named = pool.map(h => ({ h, name: normaliseName(h.name) }));
  for (const { h, name } of named) {
    const close = new Set<string>();
    const around = new Set<string>();
    for (const o of named) {
      if (o.h === h || o.name === name || Math.abs(o.h.lat - h.lat) > 0.02) continue;
      const km = distanceKm(o.h, h);
      if (km <= CLUSTER_RADIUS_KM) around.add(o.name);
      if (km <= CLUSTER_CORE_KM) close.add(o.name);
    }
    h.close = close.size;
    h.around = around.size;
  }
};

/** Plus this many per direction that sit among the most other highlights. */
const SECTOR_DENSE = 2;
/** "Around" a highlight, for counting how many others lie near it (km). */
const CLUSTER_RADIUS_KM = 1.5;

/**
 * The loop is first fitted to a little under the asked distance, which leaves room for the
 * detours that are added afterwards.
 */
const FIT_AIM = 0.88;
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

/**
 * A highlight counts as passed when the route comes this close to it (metres). Was 120 / 80:
 * the athlete saw route dots beside the line, and the furthest was "Paadje door stukje bos"
 * at 107 m, i.e. a path the route does not take, counted and drawn as if it did. Within 60 m
 * a castle or a viewpoint really is at the roadside, and its dot sits on the line on the map.
 */
const PASS_POINT_M = 60;
const PASS_SEGMENT_MID_M = 50;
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
/**
 * Which router's line is preferred, the planner's setting. `garmin` is the default since 12 Dec
 * 2026 (the athlete: "Garmin is better at finding routes, Komoot is for the highlights"):
 * Komoot's line takes a stretch only when it passes about one well-placed highlight more than
 * Garmin's (a lone one is worth 0.25-1, one in a cluster up to 1.5), or for gravel some 1.5 km
 * more unpaved, after its extra kilometres are paid for. `komoot` is the mirror image. `both`
 * is how it was before: the better line wins, popularity (POPULAR_BONUS) only breaks a tie.
 * The stops are highlights either way: every line passes them.
 */
export type RoutingPreference = 'garmin' | 'both' | 'komoot';
const ROUTING_PREFERENCES: ReadonlyArray<RoutingPreference> = ['garmin', 'both', 'komoot'];
export const DEFAULT_ROUTING: RoutingPreference = 'garmin';
/** Garmin's line's bonus per stretch in crossReference(), per preference. */
const ROUTER_BONUS: Record<RoutingPreference, number> = { garmin: 1.0, both: POPULAR_BONUS, komoot: -1.0 };
const EXTRA_KM_COST = 0.1;
/**
 * The bike type's say in the same comparison, per kilometre of unpaved riding (gravel or
 * trail) a stretch has. Gravel and mountain bike routes exist for it: three kilometres off
 * the asphalt outweigh a highlight. A road route loses a highlight and a half per kilometre
 * of it: the highlights of touring riders are in a road rider's pool, and some are sand.
 * The athlete's first gravel request came back as two of Garmin's popular loops, mostly over
 * asphalt: popular with gravel riders is not the same as gravel.
 */
const UNPAVED_KM_VALUE: Record<RouteType, number> = { road: -1.5, gravel: 0.8, mtb: 0.6 };
/** One of Garmin's own loops is only shown when at least this share of it is unpaved. */
const MIN_UNPAVED_SHARE: Record<RouteType, number> = { road: 0, gravel: 0.25, mtb: 0.35 };
/** The unpaved share at which a route counts as fully what the bike type is for, in the ranking. */
/** Gravel: the athlete's own last three gravel rides were 43%, 49% and 55% unpaved by Garmin's count. */
const WANTED_UNPAVED_SHARE: Record<RouteType, number> = { road: 0, gravel: 0.5, mtb: 0.7 };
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

/**
 * The two lines may be swapped at a stop only where the arriving line's stop point lies this
 * close to the other line (metres, measured to its segments, not its points); the new line is
 * picked up at the nearest place on it, so the join is at most this long and runs straight onto
 * the new road. Swapping was allowed at 60 m between the two stop points, a straight piece no
 * router drew that could cut across a field or a path closed to bikes where the routers had
 * snapped to different roads. Not tighter than 25 m: Garmin and Komoot draw the same road on
 * different maps, and a cycle path beside the carriageway is the same way too. The cross-
 * reference log line counts the swaps that were possible, to check this on real loops.
 */
const SWITCH_GAP_M = 25;
/** How far back along the other line, before its own stop, the join is looked for (metres). */
const SWITCH_SEARCH_M = 150;
/** Where a swap picks up the other line: the point on it, the index of its next point, and the surface between. */
interface Join { point: RoutePoint; index: number; surface: SurfaceGroup }
const SWITCH_COST = 0.05;

/** Detours: highlights this far off the fitted line are worth turning off for (metres). */
const DETOUR_REACH_M = 1500;
/** Turn-offs are where a loop gets the twists a ridden one has (the athlete's: 5.5-7 turns per 10 km). */
const DETOUR_MAX = 8;
/** With detours the loop may grow to this share of the asked distance (estimate, then hard limit). */
const DETOUR_PLAN_SHARE = 1.04;
const DETOUR_LIMIT_SHARE = 1.10;

/** What the athlete can ask of one finished route ("this one, but more unpaved"). */
export const ROUTE_ADJUSTMENTS = ['unpaved', 'paved', 'highlights', 'shorter', 'longer', 'custom'] as const;
/** The longest wish a custom rework takes, in characters. */
export const MAX_REWORK_NOTE_CHARS = 200;
export type RouteAdjustment = typeof ROUTE_ADJUSTMENTS[number];

/**
 * The knobs a line is built with. A generation uses the bike type's own; reworking one route
 * turns some of them, and everything downstream (the stretch comparison, the detours, the
 * fitting) follows without knowing why.
 */
interface Tilt {
  /** Komoot's routing profile. On one test line: racebike 6% unpaved, touringbicycle and mtb_easy 14%, mtb 82%. */
  komootSport: string;
  /**
   * A second, rougher Komoot profile drawn next to it, or null. For gravel: Komoot's gravel
   * profile routes much like its touring one, and the athlete's first gravel routes came out
   * 60-85% paved ("je rijdt toch gravel om niet grootste deel paved te hebben?"). The mountain
   * bike line is the one that finds the sand and forest tracks; the comparison decides per
   * stretch whether it is worth it.
   */
  komootRough: string | null;
  /** Garmin's popularity routing for this kind of riding. */
  garminType: RouteType;
  /** What an unpaved kilometre is worth against a highlight (UNPAVED_KM_VALUE for the bike type). */
  unpavedKm: number;
  detourShare: number;
  detourMax: number;
  /** How far off the line a highlight may lie to be turned off for (metres). */
  detourReachM: number;
  /** The base loop is fitted to this share of the distance; the detours fill the rest. */
  fitAim: number;
  distanceScale: number;
  /** A session that wants flowing road (trainingTilt()): no long second round of turn-offs either. */
  flow?: boolean;
}

const baseTilt = (type: RouteType): Tilt => ({
  komootSport: ROUTE_TYPES[type].komootSport, komootRough: type === 'gravel' ? 'mtb' : null,
  garminType: type, unpavedKm: UNPAVED_KM_VALUE[type],
  detourShare: DETOUR_PLAN_SHARE, detourMax: DETOUR_MAX, detourReachM: DETOUR_REACH_M, fitAim: FIT_AIM, distanceScale: 1
});

/**
 * One adjustment as knobs. "More unpaved" moves both engines one profile rougher and values an
 * unpaved kilometre higher; "more paved" the other way. Komoot's touring and gravel profiles
 * route alike, so a gravel route asked for more paved goes to touring with a negative value
 * on unpaved, which is what tips the comparison.
 */
const tiltFor = (type: RouteType, adjust: RouteAdjustment): Tilt => {
  const base = baseTilt(type);
  switch (adjust) {
    case 'unpaved':
      return type === 'road'
        ? { ...base, komootSport: 'touringbicycle', komootRough: 'mtb_easy', garminType: 'gravel', unpavedKm: 0.3 }
        : { ...base, komootSport: 'mtb', komootRough: null, garminType: 'mtb', unpavedKm: 1.5 };
    case 'paved':
      if (type === 'road') return { ...base, unpavedKm: -4 };
      return type === 'gravel'
        ? { ...base, komootSport: 'touringbicycle', komootRough: null, garminType: 'road', unpavedKm: -0.5 }
        : { ...base, komootSport: 'mtb_easy', komootRough: null, garminType: 'gravel', unpavedKm: 0 };
    case 'highlights':
      // The base line a sixth shorter and the turn-offs reaching further, so the extra highlights
      // come from detours and the distance stays what it was. With only a larger detour budget
      // a real rework went from 17 highlights to 18.
      return { ...base, fitAim: 0.84, detourShare: 1.06, detourMax: 12, detourReachM: 2500 };
    case 'shorter':
      return { ...base, distanceScale: 0.8 };
    case 'longer':
      return { ...base, distanceScale: 1.25 };
    case 'custom':
      // Decided by interpretWish() once the AI has read the rider's words.
      return base;
  }
};
/**
 * Riding out and back over the same road. A stop at the end of more than this (metres) is
 * taken out of the loop again: a real run rode six kilometres to a sculpture and the same six
 * back. Shorter than this is the lane up to a viewpoint, and stays.
 */
const SPUR_MAX_M = 400;
/** A longer road ridden twice is accepted when what lies at its end is at least this many times as long. */
const SPUR_WORTH_RATIO = 4;
/** In choosing between fitted loops, a kilometre ridden twice counts like this many kilometres off the distance. */
const RETRACE_COST = 2;

/**
 * The athlete's rule, in their words: going somewhere and back is fine, "gewoon niet terug over
 * dezelfde weg". So what counts is road ridden twice, and only beyond SAME_ROAD_OK_M at a time
 * (crossing a junction, a bridge both ways) and outside the first and last HOME_ROAD_KM, where
 * leaving home and coming back by the same street is how most rides start and end.
 */
const SAME_ROAD_OK_M = 500;
const HOME_ROAD_KM = 2;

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
  /**
   * Where the line passes `p` first at or after `fromM`: the earliest place within `slackM` of
   * the closest. On a road ridden out and back, `nearest()` always answers the way out.
   */
  nearestFrom: (p: LatLng, fromM: number, slackM: number) => { metres: number; at: number };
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
    nearestFrom: (p: LatLng, fromM: number, slackM: number) => {
      const [px, py] = project(p);
      const hits: Array<{ d: number; at: number }> = [];
      let best = Infinity;
      for (let i = 1; i < line.length; i++) {
        if (along[i] < fromM) continue;
        const [ax, ay] = line[i - 1];
        const dx = line[i][0] - ax, dy = line[i][1] - ay;
        const len = Math.sqrt(dx * dx + dy * dy);
        const tMin = len > 0 ? Math.max(0, (fromM - along[i - 1]) / len) : 0;
        const t = len > 0 ? Math.max(tMin, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len))) : 0;
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        hits.push({ d, at: along[i - 1] + t * len });
        best = Math.min(best, d);
      }
      const first = hits.find(h => h.d <= best + slackM);
      return first ? { metres: first.d, at: first.at } : { metres: Infinity, at: Math.min(fromM, along[along.length - 1]) };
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
  /** Gravel and mountain bike only: by its name or its recommenders, probably unpaved riding (looksUnpaved()). */
  rough: boolean;
  /** How many other highlights lie within CLUSTER_CORE_KM (500 m) of this one. */
  nearby: number;
  /** Adventure mode: how many past rides (or saved routes) came past it. 0 otherwise. */
  ridden: number;
  /** Outdated (the planner's settings): nothing new on Komoot and no ride of the athlete's past it for a long time. */
  quiet?: boolean;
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
/**
 * Words in a highlight's name that mean the riding there is unpaved, in Dutch and English.
 * Komoot only tells a highlight's surface with an extra request per highlight; the names say
 * it often enough ("Zandpad", "onverhard doorsteekje", "Gravelpad Rielse Heide"). Paved words
 * like "fietspad" or "kanaaldijk" are deliberately not here: most of those are asphalt.
 */
const UNPAVED_WORDS = /gravel|grind|zand|onverhard|unpaved|bospad|bosweg|boswachterij|forest (path|trail|track)|trail|singletrack|single track|heide|heath|duin|dune|graspad|grass|dirt|mtb|mountainbike|bospaadje|paadje|dirt road|sandy|sand/i;

/**
 * Whether a highlight is probably unpaved riding: by its name, or because gravel or mountain
 * bike riders recommended it. Only asked for gravel and mountain bike routes. The athlete's own
 * last three gravel rides were 43-55% unpaved by Garmin's count; the planner's came out 16-50%,
 * because the stops the AI chose lay along canals and through villages, and between such stops
 * no routing profile finds much gravel.
 */
const looksUnpaved = (h: Highlight): boolean => UNPAVED_WORDS.test(h.name) || h.sport === 'mtb' || h.sport === 'mtb_easy';

/** One highlight as something a loop can be built through. */
const asCandidate = (h: Highlight, start: LatLng, ownSport: string, avoid: RiddenIndex | null): Candidate => ({
  ...h, distKm: distanceKm(start, h), sector: sectorOf(bearingDeg(start, h)), own: h.sport === ownSport,
  nearby: h.close ?? 0, ridden: avoid ? avoid.times(h, 3) : 0,
  rough: ownSport !== 'racebike' && looksUnpaved(h)
});

const pickCandidates = (pool: Highlight[], start: LatLng, targetKm: number, type: RouteType, avoid: RiddenIndex | null): Candidate[] => {
  const reachKm = targetKm * REACH_SHARE;
  const farFromKm = targetKm * TURNAROUND_SHARE * 0.7;
  const ownSport = ROUTE_TYPES[type].highlightSports[0];

  const seen: Candidate[] = [];
  const inReach = pool
    // A highlight sits beside the road as often as on it, hence the wider reach.
    .map(h => asCandidate(h, start, ownSport, avoid))
    .filter(h => h.distKm >= 0.3 && h.distKm <= reachKm && h.lengthM / 1000 <= targetKm * 0.35)
    // In adventure mode the places never ridden past come first, whatever Komoot's order says.
    // Gravel and mtb: probably-unpaved highlights first in every direction. What the AI is shown
    // is what it can choose from, and a fallback model (the athlete's quota for the chosen one
    // ran out) built two gravel routes out of 3 around canals and the Efteling, 20-29% unpaved,
    // with an "unpaved" marker it ignored. `rough` is false for road, so road is unchanged.
    .sort((a, b) => Number(a.ridden > 0) - Number(b.ridden > 0) || Number(b.rough) - Number(a.rough) || Number(b.own) - Number(a.own) || a.rank - b.rank)
    // The same stretch is often recommended twice under the same name.
    .filter(h => {
      const name = normaliseName(h.name);
      if (seen.some(s => normaliseName(s.name) === name && distanceKm(s, h) < 0.5)) return false;
      seen.push(h);
      return true;
    });

  const picked: Candidate[] = [];
  for (let sector = 0; sector < 8; sector++) {
    const here = inReach.filter(h => h.sector === sector);
    const top = here.slice(0, SECTOR_TOP);
    const far = here.filter(h => h.distKm >= farFromKm && !top.includes(h)).slice(0, SECTOR_FAR);
    const dense = here
      .filter(h => h.nearby >= 2 && !top.includes(h) && !far.includes(h))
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

const formatCandidates = (candidates: Candidate[], adventure: boolean, surfaceHint: boolean): string =>
  SECTOR_NAMES.map((name, sector) => {
    const here = candidates.filter(c => c.sector === sector).sort((a, b) => Number(b.rough) - Number(a.rough) || Number(b.own) - Number(a.own) || a.rank - b.rank);
    if (here.length === 0) return '';
    // The id is a bare number on purpose. Written as "[id 123]", the smallest model copied
    // the brackets into its answer ("highlightIds": [[id 123], ...]), which is not JSON, and
    // the athlete got no highlight routes at all.
    const lines = here.map(c => `${c.id} | ${c.name.replace(/\s+/g, ' ')} | ${describeKind(c)} | ${SPORT_WORDS[c.sport] ?? c.sport} | ${c.distKm.toFixed(1)} km | ${c.nearby} close${surfaceHint && c.rough ? ' | unpaved' : ''}${c.quiet ? ' | quiet' : ''}${adventure ? (c.ridden > 0 ? ` | ridden ${c.ridden}x` : ' | new') : ''}`);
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

// No penalty on narrow loops. There was one (a minimum roundness for the stops), against riding
// twice over one road, and it made circles: the athlete's own gravel rides measure 0.10-0.32
// round, the planner's came out 0.23-0.38. And a narrow loop is often exactly the good one:
// out along a highlight path and back along a parallel one 100 m away. What the athlete
// objects to is the same road twice and turning on the spot, and both are measured directly
// (doubledKm(), cutStubs()).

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
  start: LatLng, chosen: Candidate[], candidates: Candidate[], targetKm: number, route: Router,
  pinned: ReadonlySet<number> = new Set()
): Promise<FittedLoop> => {
  let stops = [...chosen];
  let factor = INITIAL_DETOUR_FACTOR;
  const banned = new Set<number>();
  // The rider's wishes (the AI's wishIds): a set that holds one of those places keeps at least
  // one, whatever fits the distance better. A run asked for Kampina and got its three Kampina
  // stops taken out here for riding a heath path twice.
  const holdsWish = (set: Candidate[]) => set.some(c => pinned.has(c.id));
  const mustHoldWish = holdsWish(chosen);
  // A loop stays in the directions it was chosen for, one to either side included. Without
  // this, every replaced stop came from the area with the most highlights, and three routes
  // that set out north, east and south-west all ended up on the same heath.
  const home = new Set(chosen.flatMap(c => [c.sector, (c.sector + 1) % 8, (c.sector + 7) % 8]));

  /** How far a set is from the distance, in kilometres, by the straight-line estimate. */
  const offBy = (set: Candidate[]): number => Math.abs(factor * loopKm(start, set) - targetKm);

  const adjust = (): boolean => {
    const estimate = factor * loopKm(start, stops);
    const error = offBy(stops);
    if (error / targetKm <= 0.05) return false;

    let best: Candidate[] | null = null;
    let bestCost = Infinity;
    const consider = (next: Candidate[], penalty: number) => {
      if (mustHoldWish && !holdsWish(next)) return;
      const miss = offBy(next);
      if (miss >= error || miss + penalty >= bestCost) return;
      best = next;
      bestCost = miss + penalty;
    };
    // A few hundredths of the target per rank step, less for a stop among many highlights:
    // a tie-break between stops that fit the distance equally well, never the deciding term.
    const rankPenalty = (c: Candidate) =>
      Math.max(0, targetKm * (0.0003 * c.rank * (c.own ? 1 : 2) - 0.008 * Math.min(c.nearby, 4) + 0.008 * Math.min(c.ridden, 3) - (c.rough ? 0.02 : 0)));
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
    // A loop with a dead end in it is only kept when no round produced one without: weighed
    // as kilometres it lost to a loop that missed the distance by more, and a real route
    // came back with 1 km into a sand track and back after that stop had been taken out.
    const cost = miss + RETRACE_COST * retraced.twiceKm + (retraced.blamed.size > 0 ? targetKm : 0);
    if (!closest || cost < closest.cost) closest = { tour, stops: ordered, detours: [], cost };

    // The straight-line loop goes out and back to such a stop too, so the factor still holds.
    factor = km / Math.max(loopKm(start, stops), 0.5);
    let changed = false;
    const blamed = new Set(retraced.blamed);
    // The last wish place stays, out and back or not: the one with most highlights around it.
    const wished = stops.filter(c => pinned.has(c.id));
    if (wished.length > 0 && wished.every(c => blamed.has(c.id))) {
      const keep = [...wished].sort((a, b) => b.nearby - a.nearby)[0];
      blamed.delete(keep.id);
      logger.info(`[Routes] Out-and-back: ${keep.name.replace(/\s+/g, ' ').slice(0, 30)} kept, the rider asked for it`);
    }
    if (blamed.size > 0) {
      blamed.forEach(id => banned.add(id));
      logger.info(`[Routes] Out-and-back: ${stops.filter(c => blamed.has(c.id)).map(c => c.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')} taken out (${retraced.twiceKm.toFixed(1)} km ridden twice)`);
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
      chosen: chosenIds.has(h.id),
      close: h.close ?? 0,
      around: h.around ?? 0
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

/**
 * A route's stored highlights measured again on a changed line, for when Komoot's pool cannot be
 * fetched: each gets its place along the new line, and one the line no longer comes past is
 * dropped. A stored highlight has only its middle point, so a segment counts as passed by the
 * middle alone (PASS_SEGMENT_MID_M), a point as in passedHighlights().
 */
const storedHighlightsAlong = (line: LineIndex, highlights: RouteHighlight[]): RouteHighlight[] =>
  highlights
    .map(h => ({ h, near: line.nearest(h) }))
    .filter(({ h, near }) => near.metres <= (h.kind === 'point' ? PASS_POINT_M : PASS_SEGMENT_MID_M))
    .map(({ h, near }) => ({ ...h, atKm: Math.round(near.at / 100) / 10 }))
    .sort((a, b) => a.atKm - b.atKm);

/** Kilometres of a line that are gravel or trail, as far as its surface per point tells. */
const unpavedKmOf = (tour: RoutedTour): number => {
  let km = 0;
  for (let i = 0; tour.surfaceAt && i < tour.coords.length - 1; i++) {
    if (isUnpavedSurface(tour.surfaceAt[i])) km += distanceKm(tour.coords[i], tour.coords[i + 1]);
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
const highlightValue = (h: { kind: string; sport: string; close?: number; around?: number }, ownSport: string): number =>
  (h.kind === 'segment' ? SEGMENT_VALUE : 1) * (h.sport === ownSport ? 1 : OTHER_SPORT_VALUE) * densityWeight(h);

// ── Stubs: riding into a lane and straight back out ─────────────────────────

/**
 * A routed line has to pass through every stop exactly. A point highlight often lies beside the
 * road (a viewpoint, a marker on a path the route does not follow), and both engines then ride
 * into the lane to it, turn, and come back the same way. The athlete saw five of those in one
 * 49 km loop, 180-330 m each, all at a chosen point highlight: "af en toe en weg in en dan
 * weer terug". They are cut from every line as it comes out of a router, before anything is
 * measured, so the comparison, the fitting and the detours all see the line as it will be
 * ridden. The highlight at the tip then usually no longer counts as passed, which is the truth.
 *
 * Under STUB_MIN_M each way it is the width of a junction, invisible on the map. Long ones are
 * cut too, up to STUB_MAX_M each way: the cap was 1 km at first, leaving longer dead ends to
 * retracing(), and one of 1.5 km each way still reached the athlete ("er zit een hele grote heen
 * en weer in"); cut only at the very end, it then took 3 km off a route already fitted to its
 * distance. Never more than STUB_MAX_SHARE of a line, so a loop that is mostly one road out
 * and back is left for retracing() and the ranking to deal with.
 */
const STUB_MIN_M = 40;
const STUB_MAX_M = 5000;
const STUB_MAX_SHARE = 0.25;
/** Two points count as the same place on the road within this (metres): the two lanes, GPS rounding. */
const STUB_SAME_M = 20;
const STUB_STEP_M = 10;

/** Every stub in a line, as the stretch [fromM, toM] that goes in and comes back out. */
const stubsOf = (line: LineIndex, maxM = STUB_MAX_M): Array<{ fromM: number; toM: number }> => {
  const total = line.along[line.along.length - 1];
  const n = Math.floor(total / STUB_STEP_M);
  const at = (i: number) => line.pointAt(i * STUB_STEP_M);
  const maxSteps = Math.ceil(maxM / STUB_STEP_M) + 1;
  const stubs: Array<{ fromM: number; toM: number }> = [];
  let t = 3;
  while (t < n - 3) {
    // Walk away from t in both directions for as long as the two walks stay on the same spot.
    let d = 3;
    while (t - d >= 0 && t + d <= n && d <= maxSteps && distanceKm(at(t - d), at(t + d)) * 1000 <= STUB_SAME_M) d++;
    const lengthM = (d - 1) * STUB_STEP_M;
    if (d > 3 && lengthM >= STUB_MIN_M && lengthM <= maxM) {
      stubs.push({ fromM: (t - d + 1) * STUB_STEP_M, toM: (t + d - 1) * STUB_STEP_M });
      t += d;
    } else {
      t++;
    }
  }
  return stubs;
};

const climbOf = (coords: RoutedTour['coords']): { up: number; down: number } => {
  let up = 0, down = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = coords[i].alt - coords[i - 1].alt;
    if (d > 0) up += d; else down -= d;
  }
  return { up, down };
};

/**
 * The line without its stubs. Distance, climbing and riding time shrink by what was cut, in
 * proportion, so each engine's own way of measuring is kept; the surface shares are recounted
 * when the line carries its surface per point.
 */
const cutStubs = (tour: RoutedTour, maxM = STUB_MAX_M): RoutedTour => {
  // Again on the result, a few times: a lane with a spur of its own is cut from the inside
  // out, and the outer part only shows as a stub once the inner one is gone. A single pass
  // left 140 m into a sculpture garden and back in a finished route.
  // STUB_MAX_SHARE holds for all passes together, not per pass: four passes of a quarter each
  // could otherwise cut most of a line that is mostly one road out and back.
  const floorKm = lineKm(tour.coords) * (1 - STUB_MAX_SHARE);
  let current = tour;
  for (let pass = 0; pass < 4; pass++) {
    const next = cutStubsOnce(current, maxM);
    if (next === current || lineKm(next.coords) < floorKm) break;
    current = next;
  }
  return current;
};

/** The point `metres` into the line, on it, with its altitude, and the index of the segment it lies on. */
const pointOnLine = (coords: RoutePoint[], line: LineIndex, metres: number): { point: RoutePoint; seg: number } => {
  let lo = 0, hi = line.along.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (line.along[mid] <= metres) lo = mid; else hi = mid;
  }
  const span = line.along[hi] - line.along[lo];
  const t = span > 0 ? Math.max(0, Math.min(1, (metres - line.along[lo]) / span)) : 0;
  const a = coords[lo], b = coords[hi];
  return { point: { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng), alt: a.alt + t * (b.alt - a.alt) }, seg: lo };
};

/**
 * The line with the stretches [fromM, toM] taken out (in-and-backs), joined where each one
 * starts and ends. Those two places are where the way in and the way out are still the same
 * road (within STUB_SAME_M of each other), so the join is that short. Dropping only the points
 * in between joined the nearest points kept instead: at a junction with long straight roads
 * either side, a diagonal of hundreds of metres across whatever lay in the corner.
 * Spans are in line order; one that overlaps the previous is left for the next pass.
 */
const withoutSpans = (
  coords: RoutePoint[], surfaceAt: SurfaceGroup[] | undefined, line: LineIndex, spans: Array<{ fromM: number; toM: number }>
): { coords: RoutePoint[]; surfaceAt: SurfaceGroup[] | undefined } => {
  const cuts: Array<{ fromM: number; toM: number }> = [];
  for (const span of [...spans].sort((a, b) => a.fromM - b.fromM)) {
    if (cuts.length === 0 || span.fromM >= cuts[cuts.length - 1].toM) cuts.push(span);
  }
  const outCoords: RoutePoint[] = [];
  const outSurface: SurfaceGroup[] = [];
  // A point put in where a cut starts or ends that lands on the point before it takes its place.
  let justCut = false;
  const push = (p: RoutePoint, s: SurfaceGroup, inserted: boolean) => {
    if ((inserted || justCut) && outCoords.length > 0 && distanceKm(outCoords[outCoords.length - 1], p) * 1000 < 1) {
      outSurface[outSurface.length - 1] = s;
    } else {
      outCoords.push(p);
      outSurface.push(s);
    }
    justCut = inserted;
  };
  let next = 0;
  for (let i = 0; i < coords.length; i++) {
    const m = line.along[i];
    if (cuts.some(c => m > c.fromM && m < c.toM)) continue;
    while (next < cuts.length && cuts[next].toM <= m) {
      const into = pointOnLine(coords, line, cuts[next].fromM);
      const outOf = pointOnLine(coords, line, cuts[next].toM);
      // The way in up to where the cut starts; the short join on the surface of the way out.
      push(into.point, surfaceAt?.[outOf.seg] ?? 'unknown', true);
      push(outOf.point, surfaceAt?.[outOf.seg] ?? 'unknown', true);
      next++;
    }
    push(coords[i], surfaceAt?.[i] ?? 'unknown', false);
  }
  return { coords: outCoords, surfaceAt: surfaceAt ? outSurface : undefined };
};

const cutStubsOnce = (tour: RoutedTour, maxM: number): RoutedTour => {
  if (tour.coords.length < 10) return tour;
  const line = indexLine(tour.coords);
  const stubs = stubsOf(line, maxM);
  if (stubs.length === 0) return tour;
  const total = line.along[line.along.length - 1];
  // A loop that is mostly one road out and back would lose most of itself.
  if (stubs.reduce((sum, st) => sum + st.toM - st.fromM, 0) > total * STUB_MAX_SHARE) return tour;

  const { coords, surfaceAt } = withoutSpans(tour.coords, tour.surfaceAt, line, stubs);
  const share = lineKm(coords) / Math.max(lineKm(tour.coords), 0.001);
  const before = climbOf(tour.coords);
  const after = climbOf(coords);
  const cut: RoutedTour = {
    ...tour,
    coords,
    surfaceAt,
    distanceM: tour.distanceM * share,
    durationS: tour.durationS * share,
    elevationUp: before.up > 0 ? tour.elevationUp * (after.up / before.up) : tour.elevationUp,
    elevationDown: before.down > 0 ? tour.elevationDown * (after.down / before.down) : tour.elevationDown
  };
  if (surfaceAt) cut.surfaces = surfaceShares(cut);
  logger.info(`[Routes] ${tour.router}: ${stubs.length} in-and-back stub(s) cut, ${Math.round(stubs.reduce((sum, st) => sum + st.toM - st.fromM, 0))} m`);
  return cut;
};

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
 * that passes more highlights is kept; with nothing between them the popular one is
 * (`garminBonus`, ROUTER_BONUS: more for "prefer Garmin", negative for "prefer Komoot"). The two
 * can only be swapped at a stop where they actually meet, so the result is always a line that
 * can be ridden; which variant each stretch gets is settled over the whole loop at once.
 *
 * This is the planner's answer to "popular is not the same as worth riding": popularity alone
 * drew the efficient road between two highlights and rode past the stretch beside it that
 * riders had recommended.
 */
const crossReference = (
  garmin: RoutedTour | null, komoots: RoutedTour[], points: LatLng[], pool: Highlight[], type: RouteType, avoid: RiddenIndex | null,
  unpavedKmValue = UNPAVED_KM_VALUE[type], garminBonus = POPULAR_BONUS
): RoutedTour => {
  const ownSport = ROUTE_TYPES[type].highlightSports[0];
  const legs = points.length - 1;
  const tours = [...(garmin ? [garmin] : []), ...komoots];
  const isGarmin = (v: number) => garmin !== null && v === 0;
  const variants = tours.map(tour => {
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
        if (isUnpavedSurface(tour.surfaceAt[i])) unpaved += (line.along[i + 1] - line.along[i]) / 1000;
      }
      unpavedKm += unpaved;
      value.push(
        passed.filter(h => h.atM >= from && h.atM < to).reduce((sum, h) => sum + highlightValue(h, ownSport), 0)
        + unpavedKmValue * unpaved
        - (avoid ? FAMILIAR_KM_COST * familiarKm(line, avoid, from, line.along[at[k + 1]]) : 0)
      );
    }
    return { tour, line, at, km, value, total: passed.length, unpavedKm };
  });
  const n = variants.length;

  /**
   * Where line v picks up line u when u has ridden stretch leg - 1 and v rides stretch leg: the
   * place on v nearest u's stop point, as the point itself (on v's road, with v's altitude) and
   * the index of v's first point after it. Null when u's stop point does not lie on v.
   *
   * Looked for only up to v's own stop (the segment it lies on included): picked up after it, the
   * joined line would skip the stop that v's stretch is credited for in the scoring.
   */
  const joinAt = (u: number, v: number, leg: number): Join | null => {
    const from = variants[u].tour.coords[variants[u].at[leg]];
    const { tour: { coords }, at, line } = variants[v];
    const project = projector(from);
    const stopM = line.along[at[leg]];
    const first = Math.max(at[leg - 1] + 1, 1);
    const last = Math.min(at[leg] + 1, at[leg + 1]);
    let best = Infinity;
    let join: Join | null = null;
    for (let i = first; i <= last; i++) {
      if (line.along[i] < stopM - SWITCH_SEARCH_M) continue;
      const [ax, ay] = project(coords[i - 1]);
      const [bx, by] = project(coords[i]);
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) {
        best = d;
        const a = coords[i - 1], b = coords[i];
        join = {
          index: i,
          point: { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng), alt: a.alt + t * (b.alt - a.alt) },
          surface: variants[v].tour.surfaceAt?.[i - 1] ?? 'unknown'
        };
      }
    }
    return best <= SWITCH_GAP_M ? join : null;
  };

  const score = (v: number, leg: number): number => {
    const shorter = Math.min(...variants.map(x => x.km[leg]));
    return variants[v].value[leg] - EXTRA_KM_COST * (variants[v].km[leg] - shorter) + (isGarmin(v) ? garminBonus : 0);
  };
  // best[leg][v]: the best total up to and including this stretch when it is drawn by v. Two
  // lines can only be swapped at a stop where they meet.
  const best: number[][] = [variants.map((_, v) => score(v, 0))];
  const cameFrom: number[][] = [variants.map((_, v) => v)];
  // joins[leg][u][v]: where v's stretch is picked up after u's (joinAt), null where they do not
  // meet; unused for u === v (the line simply goes on).
  const joins: Array<Array<Array<Join | null>>> = [[]];
  let possibleSwaps = 0;
  for (let leg = 1; leg < legs; leg++) {
    best.push(new Array(n).fill(-Infinity));
    cameFrom.push(variants.map((_, v) => v));
    joins.push(variants.map((_, u) => variants.map((__, v) => (u === v ? null : joinAt(u, v, leg)))));
    possibleSwaps += joins[leg].flat().filter(j => j !== null).length;
    for (let v = 0; v < n; v++) {
      for (let u = 0; u < n; u++) {
        if (u !== v && joins[leg][u][v] === null) continue;
        const total = best[leg - 1][u] - (u === v ? 0 : SWITCH_COST);
        if (total > best[leg][v]) { best[leg][v] = total; cameFrom[leg][v] = u; }
      }
      best[leg][v] += score(v, leg);
    }
  }
  const choice: number[] = new Array(legs);
  choice[legs - 1] = best[legs - 1].indexOf(Math.max(...best[legs - 1]));
  for (let leg = legs - 1; leg > 0; leg--) choice[leg - 1] = cameFrom[leg][choice[leg]];

  const names = variants.map((x, v) => (isGarmin(v) ? 'Garmin' : `Komoot ${x.tour.profile ?? ''}`.trim()));
  const describe = (x: typeof variants[number]) => `${(x.tour.distanceM / 1000).toFixed(1)} km / ${x.total} highlights / ${x.tour.surfaceAt ? `${x.unpavedKm.toFixed(1)} km unpaved` : 'surface unknown'}`;
  // possible: how many (stop, line, other line) swaps the lines allowed. Near zero on many loops
  // means SWITCH_GAP_M is too tight for how far apart Garmin's and Komoot's maps draw a road.
  logger.info(`[Routes] Cross-reference: ${variants.map((x, v) => `${names[v]} ${describe(x)}`).join(', ')}, stretches ${choice.map(c => (isGarmin(c) ? 'G' : c === (garmin ? 1 : 0) ? 'K' : 'R')).join('')} (${possibleSwaps} swap(s) possible at ${Math.max(0, legs - 1)} stop(s))`);

  const used = [...new Set(choice)];
  if (used.length === 1) return { ...variants[used[0]].tour, garminShare: isGarmin(used[0]) ? 1 : 0 };

  const coords: RoutedTour['coords'] = [];
  const surfaceAt: NonNullable<RoutedTour['surfaceAt']> = [];
  let garminM = 0;
  for (let leg = 0; leg < legs; leg++) {
    const c = choice[leg];
    const v = variants[c];
    const startsAt = coords.length;
    let from = v.at[leg];
    if (leg > 0 && choice[leg - 1] === c) {
      // The stop itself is the last point of one stretch and the first of the next.
      from = v.at[leg] + 1;
    } else if (leg > 0) {
      // A swap: from the old line's stop point onto the new line's road, at the place on it
      // nearest that point (within SWITCH_GAP_M), then along the new line. The piece between
      // the two lies on the new road, so it gets the new line's surface.
      const join = joins[leg][choice[leg - 1]][c]!;
      surfaceAt[surfaceAt.length - 1] = join.surface;
      if (distanceKm(coords[coords.length - 1], join.point) * 1000 > 1 && distanceKm(join.point, v.tour.coords[join.index]) * 1000 > 1) {
        coords.push(join.point);
        surfaceAt.push(join.surface);
      }
      from = join.index;
    }
    for (let i = from; i <= v.at[leg + 1]; i++) {
      coords.push(v.tour.coords[i]);
      surfaceAt.push(v.tour.surfaceAt?.[i] ?? 'unknown');
    }
    // This stretch as it ended up in the line, the swap's piece included.
    if (isGarmin(c)) garminM += lineKm(coords.slice(Math.max(0, startsAt - 1))) * 1000;
  }
  const totalM = lineKm(coords) * 1000;
  const withGarmin = garminM > 0;
  const climb = climbOf(coords);
  // Where one line's stretch arrives at a stop along the road the next stretch leaves by, the
  // joined line turns on the spot: a stub no engine drew.
  return cutStubs({
    distanceM: totalM,
    durationS: 0,
    // Garmin's stretches carry no altitude yet: a line with any is finished like a Garmin one.
    // Komoot's carry theirs, so a line of Komoot stretches alone is measured as it stands.
    elevationUp: withGarmin ? 0 : climb.up, elevationDown: withGarmin ? 0 : climb.down,
    coords,
    surfaceAt,
    surfaces: { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 1 },
    router: withGarmin ? 'mixed' : 'komoot',
    garminShare: Math.round((garminM / Math.max(totalM, 1)) * 100) / 100,
    komootVariant: komoots[0]
  });
};

// ── Detours: bending a fitted loop through highlights just off its line ──────

/** A road the line rides twice: the first pass, and what lies between it and the second. */
interface Stick {
  fromM: number; toM: number; enclosedFromM: number; enclosedToM: number;
  /** Where the second pass comes back out at the start of the first: the end of the whole excursion. */
  backToM: number;
}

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
      sticks.push({ fromM: first * STEP, toM: last * STEP, enclosedFromM: last * STEP, enclosedToM: Math.min(partner[first], partner[last]) * STEP, backToM: Math.max(partner[first], partner[last]) * STEP });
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

/** Kilometres of a line ridden twice by the athlete's rule (see SAME_ROAD_OK_M). */
const doubledKm = (coords: LatLng[]): number => {
  const sticks = sticksOf(coords);
  if (sticks.length === 0) return 0;
  const line = indexLine(coords);
  const total = line.along[line.along.length - 1];
  const home = HOME_ROAD_KM * 1000;
  return sticks.reduce((sum, st) => {
    const length = st.toM - st.fromM;
    if (length < SAME_ROAD_OK_M) return sum;
    // The way out of the start and back in: the first pass begins near the start and the
    // second ends near the finish. Only what reaches beyond HOME_ROAD_KM counts.
    if (st.fromM < home && st.backToM > total - home) return sum + Math.max(0, st.toM - home) / 1000;
    return sum + length / 1000;
  }, 0);
};

/**
 * What a routed loop rides twice, and which stops are to blame. A stop is to blame when it
 * lies on or beyond a road ridden out and back that is longer than SPUR_MAX_M and not short for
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
    // Every stop the excursion was made for, not only one at its far end: a real route rode
    // 1.2 km into a dead end and back with two stops along the way and none at the turn.
    points.forEach((p, i) => {
      if (p.stopId !== undefined && at[i] >= stick.fromM - 100 && at[i] <= stick.backToM + 100) blamed.add(p.stopId);
    });
  }
  return { twiceKm: doubledKm(tour.coords), blamed };
};

interface Detour {
  h: Highlight;
  /** Where along the fitted line the turn-off lies. */
  atM: number;
  value: number;
  costKm: number;
}

/**
 * The points a highlight is routed through: a long segment from the end the line reaches first,
 * through its middle, to the other; anything else its middle.
 */
const throughPoints = (h: Highlight, line: LineIndex): LatLng[] => {
  const mid = { lat: h.lat, lng: h.lng };
  if (h.kind === 'segment' && h.lengthM >= 600) {
    return line.nearest(h.start).at <= line.nearest(h.end).at ? [h.start, mid, h.end] : [h.end, mid, h.start];
  }
  return [mid];
};

/** A turn-off may also be ridden as a way around: leaving the line up to this far before it and rejoining up to this far after (metres). */
const WAY_AROUND_REACH_M = 2000;
const WAY_AROUND_STEP_M = 250;

/**
 * What turning off for a highlight adds to the loop (km), the cheaper of two ways to ride it.
 * Out to it and back to the line, on roads a third longer than the straight line; or as a way
 * around, leaving the line before it and rejoining after, in place of the stretch in between.
 * A gravel strip 800 m beside a straight road is not 2 km out and back but a few hundred metres
 * more than the road: the athlete's own edit of a generated route took 4 km of gravel, cobbles
 * and sand for 3.5 km of asphalt, 0.45 km more, which the out-and-back estimate put at 2.1 km
 * and so last in line. The way around never skips `fixedAt` (a stop, a turn-off already taken,
 * a highlight the line passes), and its roads are taken to wind like the line it replaces
 * (1.05-1.3 times the straight line).
 */
const turnOffCostKm = (h: Highlight, near: { metres: number; at: number }, line: LineIndex, fixedAt: number[]): number => {
  const outAndBack = Math.max(0.2, (2 * near.metres * 1.3) / 1000);
  const total = line.along[line.along.length - 1];
  // A fixed point right at the turn-off (a stop beside the highlight) is a limit too: the way
  // around may then only leave or rejoin there, never skip it.
  const lo = Math.max(0, near.at - WAY_AROUND_REACH_M, ...fixedAt.filter(m => m <= near.at));
  const hi = Math.min(total, near.at + WAY_AROUND_REACH_M, ...fixedAt.filter(m => m >= near.at));
  const through = throughPoints(h, line);
  const entry = through[0];
  const exit = through[through.length - 1];
  const inner = through.length > 1 ? h.lengthM : 0;
  let best = Infinity;
  for (let a = near.at; a >= lo; a -= WAY_AROUND_STEP_M) {
    const pa = line.pointAt(a);
    for (let b = near.at; b <= hi; b += WAY_AROUND_STEP_M) {
      const replaced = b - a;
      if (replaced < WAY_AROUND_STEP_M) continue;
      const pb = line.pointAt(b);
      const chord = distanceKm(pa, pb) * 1000;
      const winding = chord > 50 ? Math.max(1.05, Math.min(1.3, replaced / chord)) : 1.3;
      const extra = winding * (distanceKm(pa, entry) + distanceKm(exit, pb)) * 1000 + inner - replaced;
      if (extra < best) best = extra;
    }
  }
  return Math.min(outAndBack, Math.max(0.2, best / 1000));
};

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
  start: LatLng, fitted: FittedLoop, pool: Highlight[], targetKm: number, type: RouteType, route: Router, avoid: RiddenIndex | null,
  tilt: Tilt = baseTilt(type)
): Promise<FittedLoop> => {
  const ownSport = ROUTE_TYPES[type].highlightSports[0];
  // What a line is worth: its highlights, and its surface by the bike type's own measure, so
  // a road loop is not bent down a sand track for one more highlight.
  const worth = (tour: RoutedTour, passed: Passed[]) =>
    passed.reduce((sum, h) => sum + highlightValue(h, ownSport), 0) + tilt.unpavedKm * unpavedKmOf(tour)
    - (avoid ? FAMILIAR_KM_COST * familiarKm(indexLine(tour.coords), avoid) : 0);
  const baseKm = fitted.tour.distanceM / 1000;
  const budgetKm = targetKm * tilt.detourShare - baseKm;
  if (budgetKm < 1) return fitted;

  const waypoints = toWaypoints(start, fitted.stops);
  const line = indexLine(fitted.tour.coords);
  // A second round (settleDistance(), "more highlights") starts from a loop that already has
  // turn-offs: they stay stops, or the new line would be routed without them.
  const chosenIds = new Set([...fitted.stops, ...fitted.detours].map(s => s.id));
  const passed = passedHighlights(line, pool, chosenIds, ownSport);
  const passedIds = new Set(passed.map(h => h.id));
  const passedNames = new Set(passed.map(h => normaliseName(h.name)));
  const baseValue = worth(fitted.tour, passed);
  const baseDoubled = doubledKm(fitted.tour.coords);
  const at = waypointIndices(fitted.tour.coords, waypoints);
  // What a way around must not skip: the stops, the earlier turn-offs, the highlights passed; a
  // segment by both its ends as well as its middle.
  const byId = new Map(pool.map(h => [h.id, h]));
  const endsAt = (h: Highlight | undefined) => (h && h.kind === 'segment' ? [line.nearest(h.start).at, line.nearest(h.end).at] : []);
  const fixedAt = [
    ...at.slice(1, -1).map(i => line.along[i]),
    ...fitted.detours.flatMap(h => [line.nearest(h).at, ...endsAt(h)]),
    ...passed.flatMap(h => [h.atM, ...endsAt(byId.get(h.id))])
  ];

  const off = pool
    .filter(h => !passedIds.has(h.id) && !passedNames.has(normaliseName(h.name)) && line.mayBeWithin(h, tilt.detourReachM))
    .filter(h => distanceKm(start, h) > 0.3 && h.lengthM / 1000 <= targetKm * 0.15)
    .map(h => ({ h, near: line.nearest(h) }))
    .filter(o => o.near.metres <= tilt.detourReachM);
  const options: Detour[] = off.map(({ h, near }) => {
    const around = off.filter(o => o.h !== h && distanceKm(o.h, h) <= 0.6).length;
    return {
      h, atM: near.at,
      value: (highlightValue(h, ownSport) + 0.5 * Math.min(around, 3))
        * (avoid && avoid.times(h, 3) > 0 ? KNOWN_STOP_VALUE : 1)
        // Where unpaved is wanted (gravel, mtb, a "more unpaved" rework), a turn-off to sand or
        // forest track is worth more than one to a church; not on a "more paved" rework.
        * (tilt.unpavedKm > 0 && looksUnpaved(h) ? 1.5 : 1),
      costKm: turnOffCostKm(h, near, line, fixedAt)
    };
  }).sort((a, b) => b.value / b.costKm - a.value / a.costKm);

  let picked: Detour[] = [];
  let spent = 0;
  for (const option of options) {
    if (picked.length >= tilt.detourMax) break;
    if (spent + option.costKm > budgetKm) continue;
    // One stop takes the route into a cluster; its neighbours are then passed on the way.
    if (picked.some(p => distanceKm(p.h, option.h) <= 0.6)) continue;
    picked.push(option);
    spent += option.costKm;
  }
  if (picked.length === 0) return fitted;

  /** The fitted loop's own stops with the detours slotted in where their turn-off lies. */
  const throughOf = (h: Highlight): Waypoint[] => throughPoints(h, line).map(p => ({ lat: p.lat, lng: p.lng, stopId: h.id }));
  const earlier = fitted.detours.map(h => ({ atM: line.nearest(h).at, points: throughOf(h) }));
  const withDetours = (detours: Detour[]): Waypoint[] => {
    const stops: Array<{ atM: number; points: Waypoint[] }> = [
      ...waypoints.slice(1, -1).map((p, i) => ({ atM: line.along[at[i + 1]], points: [p] })),
      ...earlier
    ];
    for (const d of detours) stops.push({ atM: d.atM, points: throughOf(d.h) });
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
    const tooLong = km > targetKm * Math.max(DETOUR_LIMIT_SHARE, tilt.detourShare + 0.03);
    // A turn-off that brings the rider back over the road they came by breaks the rule the
    // detours must keep most of all: half of them go and the rest is tried again.
    const doubled = doubledKm(tour.coords);
    if (spurs.length === 0 && !tooLong && doubled > baseDoubled + 0.1) {
      logger.info(`[Routes] Detours: ${(doubled - baseDoubled).toFixed(1)} km more of the same road twice, ${Math.floor(picked.length / 2)} of ${picked.length} kept`);
      picked = picked.slice(0, Math.floor(picked.length / 2));
      continue;
    }
    if (spurs.length === 0 && !tooLong) {
      if (worth(tour, passedHighlights(indexLine(tour.coords), pool, chosenIds, ownSport)) <= baseValue) break;
      logger.info(`[Routes] Detours: ${picked.length} added (${picked.map(d => d.h.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')}), ${baseKm.toFixed(1)} → ${km.toFixed(1)} km`);
      return { tour, stops: fitted.stops, detours: [...fitted.detours, ...picked.map(d => d.h)] };
    }
    picked = picked.filter(d => !spurs.includes(d));
    if (tooLong && spurs.length === 0) {
      // The estimate was too kind. Shed the share of the detours that the overshoot is of
      // what they added, the ones that give least per kilometre first.
      const shed = Math.max(1, Math.ceil(picked.length * (km - targetKm * tilt.detourShare) / Math.max(km - baseKm, 0.1)));
      picked = picked.slice(0, Math.max(0, picked.length - shed));
    }
    logger.info(`[Routes] Detours: ${spurs.length} out-and-back dropped${tooLong ? `, ${km.toFixed(1)} km was too long` : ''}, ${picked.length} left`);
  }
  return fitted;
};

/**
 * Douglas-Peucker on the projected line: which points stay. Every point where the surface
 * changes stays too, so the stored line can say exactly where a gravel stretch begins.
 */
const keptIndices = (tour: RoutedTour): Uint8Array => {
  const coords = tour.coords;
  const pts = coords.map(projector(coords[0]));
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const surfaceAt = tour.surfaceAt?.length === coords.length ? tour.surfaceAt : null;
  for (let i = 1; surfaceAt && i < coords.length; i++) if (surfaceAt[i] !== surfaceAt[i - 1]) keep[i] = 1;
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
  return keep;
};

/** The surface groups as stored in `surfaceLine`, one letter per point. */
const SURFACE_LETTER: Record<SurfaceGroup, string> = { paved: 'p', cobbles: 'c', gravel: 'g', trail: 't', single: 's', unknown: 'u' };
const LETTER_SURFACE: Record<string, SurfaceGroup> = { p: 'paved', c: 'cobbles', g: 'gravel', t: 'trail', s: 'single', u: 'unknown' };

/** A stored surface line back to one group per point; all unknown when there is none. */
const surfacesOfLine = (line: string | null, count: number): SurfaceGroup[] =>
  line && line.length === count ? [...line].map(ch => LETTER_SURFACE[ch] ?? 'unknown') : new Array(count).fill('unknown');

/** One letter per point, or null when nothing is known. */
const encodeSurfaceLine = (groups: SurfaceGroup[]): string | null =>
  groups.some(g => g !== 'unknown') ? groups.map(g => SURFACE_LETTER[g] ?? 'u').join('') : null;

/** The line as stored (thinned, altitude kept) plus the surface of each stored point. */
const simplifyWithSurface = (tour: RoutedTour): { geometry: Array<[number, number, number]>; surfaceLine: string | null } => {
  const keep = keptIndices(tour);
  const geometry: Array<[number, number, number]> = [];
  const groups: SurfaceGroup[] = [];
  const surfaceAt = tour.surfaceAt?.length === tour.coords.length ? tour.surfaceAt : null;
  tour.coords.forEach((c, i) => {
    if (!keep[i]) return;
    geometry.push([Math.round(c.lat * 1e6) / 1e6, Math.round(c.lng * 1e6) / 1e6, Math.round(c.alt * 10) / 10]);
    groups.push(surfaceAt?.[i] ?? 'unknown');
  });
  return { geometry, surfaceLine: surfaceAt ? encodeSurfaceLine(groups) : null };
};

// ── Riding time ──────────────────────────────────────────────────────────────

/**
 * Riding time. Not the distance over one average speed: the athlete's own rides show that
 * surface matters ("unpaved doe je echt langer over"). Their road rides average 24.5-25.5 km/h;
 * their gravel rides, about half unpaved by Garmin's count, 22-23 km/h. That puts their speed
 * on unpaved at about 0.84 of the paved one, which is the factor used here; cobbles are rattled
 * over a little faster, technical trail on a mountain bike slower. Climbing adds a minute per
 * CLIMB_M_PER_MIN metres: in a flat country a small term, in the hills not.
 */
const SURFACE_PACE: Record<RouteType, { cobbles: number; gravel: number; trail: number }> = {
  road:   { cobbles: 0.85, gravel: 0.8, trail: 0.7 },
  gravel: { cobbles: 0.88, gravel: 0.84, trail: 0.84 },
  mtb:    { cobbles: 0.9, gravel: 0.85, trail: 0.75 }
};
/** The unpaved share a ride of this type has when its own is not known; gravel is the athlete's measured 43-55%. */
const TYPICAL_RIDE_UNPAVED: Record<RouteType, number> = { road: 0, gravel: 0.5, mtb: 0.6 };
/** Speed on asphalt when the athlete has too few rides of the type (km/h). */
const TYPICAL_PAVED_KMH: Record<RouteType, number> = { road: 25, gravel: 24, mtb: 20 };
const CLIMB_M_PER_MIN = 15;

/** How much longer a kilometre takes, on average, at these surface shares (1 = all paved). */
const slowdown = (type: RouteType, s: { paved: number; cobbles: number; gravel: number; trail: number; unknown: number }): number => {
  const pace = SURFACE_PACE[type];
  const total = s.paved + s.cobbles + s.gravel + s.trail + s.unknown || 1;
  return (s.paved + s.unknown + s.cobbles / pace.cobbles + s.gravel / pace.gravel + s.trail / pace.trail) / total;
};

/**
 * The athlete's speed on asphalt for this kind of ride (km/h), from their stored rides of the
 * type (3+): each ride's distance is first turned into paved-equivalent kilometres at the
 * type's typical unpaved share, so a gravel ride's slow sand does not pass for slow legs.
 */
type StoredRides = ReturnType<typeof getStoredActivities>;

const pavedSpeedKmh = (type: RouteType, activities: StoredRides = getStoredActivities()): { kmh: number; source: 'athlete' | 'typical' } => {
  const types = ROUTE_TYPES[type].activityTypes;
  const rides = activities.filter(a =>
    types.includes(String(a.type ?? '')) && a.distanceKm >= 10 && a.durationMinutes >= 20
  );
  if (rides.length >= 3) {
    const u = TYPICAL_RIDE_UNPAVED[type];
    const factor = slowdown(type, { paved: 1 - u, cobbles: 0, gravel: 0, trail: u, unknown: 0 });
    const km = rides.reduce((s, a) => s + a.distanceKm, 0) * factor;
    const hours = rides.reduce((s, a) => s + a.durationMinutes, 0) / 60;
    const speed = km / hours;
    if (speed >= 8 && speed <= 50) return { kmh: speed, source: 'athlete' };
  }
  return { kmh: TYPICAL_PAVED_KMH[type], source: 'typical' };
};

/** Minutes for a route of this length, surface and climbing. */
const ridingMinutes = (type: RouteType, km: number, surfaces: PlannedRoute['surfaces'], climbM: number, pavedKmh: number): number => {
  const shares = surfaces
    ? { paved: surfaces.paved ?? 0, cobbles: surfaces.cobbles ?? 0, gravel: surfaces.gravel ?? 0, trail: surfaces.trail ?? 0, unknown: surfaces.unknown ?? 0 }
    // Unknown surface: the type's usual mix rather than all asphalt.
    : { paved: 1 - TYPICAL_RIDE_UNPAVED[type], cobbles: 0, gravel: 0, trail: TYPICAL_RIDE_UNPAVED[type], unknown: 0 };
  return Math.round((km / pavedKmh) * slowdown(type, shares) * 60 + Math.max(0, climbM) / CLIMB_M_PER_MIN);
};

/** How many days back "lately" reaches for the effort comparison, and the fewest rides it needs. */
const EFFORT_DAYS = 90;
const EFFORT_MIN_RIDES = 3;

/**
 * How hard a route is for this athlete now: its riding time (surface and climbing included)
 * against their own rides lately. Easy is well under their typical ride, moderate around it,
 * hard longer than usual but within the longest they have done lately, very hard beyond that.
 * Their recent rides are the honest yardstick for fitness here: what someone has been riding is
 * what they can ride, and the time already carries the surface and the climbing. Computed when
 * routes are read, so it follows the athlete rather than the day the route was made.
 */
const routeEffort = (minutes: number | null, activities: StoredRides = getStoredActivities()): RouteEffort => {
  const since = new Date(Date.now() - EFFORT_DAYS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const recent = activities
    .filter(a => String(a.startTime ?? '') >= since && a.durationMinutes >= 20 && !/virtual|indoor/i.test(String(a.type ?? '')))
    .map(a => Number(a.durationMinutes))
    .sort((x, y) => x - y);
  if (minutes == null) return { level: 'moderate', typicalMin: null, longestMin: null, rides: 0 };
  if (recent.length < EFFORT_MIN_RIDES) {
    // No yardstick: by the clock alone.
    const level = minutes <= 75 ? 'easy' : minutes <= 150 ? 'moderate' : minutes <= 240 ? 'hard' : 'very-hard';
    return { level, typicalMin: null, longestMin: null, rides: recent.length };
  }
  const typical = recent[Math.floor(recent.length / 2)];
  const longest = recent[recent.length - 1];
  const level = minutes <= typical * 0.75 ? 'easy'
    : minutes <= typical * 1.15 ? 'moderate'
    : minutes <= longest ? 'hard'
    : 'very-hard';
  return { level, typicalMin: typical, longestMin: longest, rides: recent.length };
};

// ── Effort as a choice in the form ───────────────────────────────────────────

/** Climbing assumed per kilometre when a distance is turned into a riding time before any route exists. */
const PLANNING_CLIMB_M_PER_KM = 2;

export interface EffortChoice {
  level: RouteEffort['level'];
  /** The distance the form is set to when this level is picked. */
  targetKm: number;
  /** Up to this distance a route counts as this level; null for the last one. */
  maxKm: number | null;
}

/** Per bike type: how many minutes a kilometre takes for this athlete, and the distance per effort level. */
export type EffortScale = Record<RouteType, { minPerKm: number; levels: EffortChoice[] }>;

/**
 * The form's effort choice, turned into distances. A route's effort is its riding time against
 * the athlete's own rides (`routeEffort()`), so picking a level means picking a riding time, and
 * at the athlete's pace for the bike type that is a distance. The same bands as `routeEffort()`,
 * each with a target inside it: easy at 60% of a typical ride, moderate at 95%, hard halfway to
 * the longest, very hard 15% beyond it. Without enough rides, the clock-only bands.
 */
export const effortScale = (limits: { minKm: number; maxKm: number }): EffortScale => {
  const activities = getStoredActivities();
  const yardstick = routeEffort(0, activities);
  const t = yardstick.typicalMin;
  const l = yardstick.longestMin;
  const bands: Array<{ level: RouteEffort['level']; target: number; max: number | null }> = t != null && l != null
    ? [
        { level: 'easy', target: Math.max(30, t * 0.6), max: t * 0.75 },
        { level: 'moderate', target: t * 0.95, max: t * 1.15 },
        { level: 'hard', target: (Math.min(t * 1.15, l) + l) / 2, max: Math.max(l, t * 1.15) },
        { level: 'very-hard', target: Math.max(l, t * 1.15) * 1.15, max: null }
      ]
    : [
        { level: 'easy', target: 55, max: 75 },
        { level: 'moderate', target: 110, max: 150 },
        { level: 'hard', target: 190, max: 240 },
        { level: 'very-hard', target: 270, max: null }
      ];
  const out = {} as EffortScale;
  for (const type of Object.keys(ROUTE_TYPES) as RouteType[]) {
    const speed = pavedSpeedKmh(type, activities);
    const minPerKm = ridingMinutes(type, 10, null, 10 * PLANNING_CLIMB_M_PER_KM, speed.kmh) / 10;
    const levels: EffortChoice[] = [];
    let low = 0;
    for (const b of bands) {
      const maxKm = b.max == null ? null : Math.round((b.max / minPerKm) * 10) / 10;
      const high = Math.min(maxKm ?? Infinity, limits.maxKm);
      // A band with no room (the longest ride hardly longer than a typical one leaves Hard
      // empty, a band below the shortest distance allowed) is no choice at all.
      if (high <= Math.max(low, limits.minKm - 1)) { if (maxKm != null) low = Math.max(low, maxKm); continue; }
      // The slider moves in steps of 5 km; a target that rounds out of its band, or below the
      // shortest distance, is put inside it, or picking the level would read as another one.
      let targetKm = Math.max(limits.minKm, Math.round(b.target / minPerKm / 5) * 5);
      if (targetKm <= low || targetKm > high) targetKm = Math.max(limits.minKm, Math.min(Math.floor(high), Math.floor(low) + 1));
      levels.push({ level: b.level, targetKm, maxKm });
      if (maxKm != null) low = maxKm;
    }
    out[type] = { minPerKm: Math.round(minPerKm * 100) / 100, levels };
  }
  return out;
};

// ── Training fit: the route against the coach's next session ─────────────────

/** The session a route is held against: what, how long, and how to name when it is. */
interface NextSession {
  type: string; minutes: number | null; when: string; restToday: boolean;
  /** The plan's date of the session; null in free mode (the suggestion has no date until it is ridden). */
  date: string | null;
}

const SESSION_NAMES: Record<string, string> = {
  LongRide: 'Long Ride', VO2Max: 'VO2 Max', Threshold: 'Threshold', Tempo: 'Tempo', Sprint: 'Sprint'
};

const sessionMinutes = (structure: WorkoutStructure | null | undefined): number | null => {
  if (!structure) return null;
  if (structure.totalMinutes > 0) return structure.totalMinutes;
  const sec = (structure.steps ?? []).reduce((sum, s) => sum + (Number(s.durationSec) || 0), 0);
  return sec > 0 ? Math.round(sec / 60) : null;
};

/** How far ahead the plan is read: the first week is the one with workouts in it. */
const FIT_LOOKAHEAD_DAYS = 7;

/**
 * The coach's next session that a ride could be: today's when it is still to ride, else the
 * first one this week; in free mode the open suggestion. Null without a plan or while paused.
 * Read here, never written: a route does not change the plan, and the plan only informs this.
 */
const nextSession = (onDate?: string | null): NextSession | null => {
  if (getSetting('training_paused') === '1') return null;
  if (getSetting('free_training_mode') === '1') {
    const s = getCurrentFreeSuggestion();
    if (!s || (s.status !== 'open' && s.status !== 'synced') || !SESSION_NAMES[s.workoutType]) return null;
    return { type: s.workoutType, minutes: sessionMinutes(s.structure) ?? fallbackMinutes(s.workoutType), when: 'your suggested', restToday: false, date: null };
  }
  const plan: any[] = getStoredRecommendation()?.weeklyPlan ?? [];
  const today = localDate();
  // Calendar days on the date itself: 24 hours from now is another day on a clock change.
  const addDays = (date: string, n: number) => {
    const d = new Date(`${date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const last = addDays(today, FIT_LOOKAHEAD_DAYS);
  const todayEntry = plan.find(e => e?.date === today);
  // A ride today means today's session is done, also before a sync has marked it completed:
  // the planner never syncs, and planning tomorrow's ride against this morning's would mislead.
  const rodeToday = getStoredActivities().some(a => String(a.startTime ?? '').slice(0, 10) === today && Number(a.durationMinutes) >= 10);
  // A day asked for (the plan card's "Find a route"): that day's session while it is still to ride.
  // Today's is done once there is a ride today, as without a day asked for.
  const next = onDate
    ? plan.find(e => e?.date === onDate && e?.date >= today && !(rodeToday && onDate === today) && e?.status === 'planned' && SESSION_NAMES[e?.type])
    : plan.find(e => e?.date >= (rodeToday ? addDays(today, 1) : today) && e?.date < last && e?.status === 'planned' && SESSION_NAMES[e?.type]);
  if (!next) return null;
  const tomorrow = addDays(today, 1);
  const when = next.date === today ? "today's"
    : next.date === tomorrow ? "tomorrow's"
    : `${new Date(`${next.date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long' })}'s`;
  // A day without a structure of its own is synced as the built-in session, so that is its length.
  return { type: next.type, minutes: sessionMinutes(next.structure) ?? fallbackMinutes(next.type), when, restToday: todayEntry?.type === 'Rest' && todayEntry?.status === 'planned', date: next.date };
};

const clock = (min: number): string => `${Math.floor(min / 60)}h${String(Math.round(min % 60)).padStart(2, '0')}`;

/**
 * The route's riding time against the session's length. A Long Ride may run long (its main
 * block is open-ended, ended with Lap); an interval session that runs long means riding the
 * rest easy, which is still a fit of sorts. Too short is too short for both.
 */
const trainingFit = (minutes: number | null, session: NextSession | null): RouteTrainingFit | undefined => {
  if (!session || minutes == null) return undefined;
  const name = `${session.when} ${SESSION_NAMES[session.type]}`;
  const prefix = session.restToday ? 'Today is a rest day. ' : '';
  if (session.minutes == null) return { level: null, text: `${prefix}Next up: ${name}.` };
  const r = minutes / session.minutes;
  const long = session.type === 'LongRide';
  const goodHigh = long ? 1.35 : 1.3;
  const planned = `${clock(session.minutes)} planned, this route ${clock(minutes)}`;
  if (r >= 0.85 && r <= goodHigh) return { level: 'good', text: `${prefix}Fits ${name}: ${planned}.` };
  if (r < 0.85) return { level: r >= 0.7 ? 'close' : 'poor', text: `${prefix}Shorter than ${name}: ${planned}.` };
  return {
    level: r <= 1.7 ? 'close' : 'poor',
    text: long
      ? `${prefix}Longer than ${name}: ${planned}.`
      : `${prefix}Longer than ${name}: ${planned}. Ride the intervals, the rest easy.`
  };
};

// ── Matching the training: a route made for the next session ─────────────────

/**
 * Sessions whose efforts want a road that flows: steady stretches without stops, junctions and
 * sand. For these the planner discovers less (fewer turn-offs, no rougher second try, an unpaved
 * kilometre worth half) and the ranking leans less on highlights. A Long Ride, a Sprint session
 * and a ride without a session are what the planner is for: discovering.
 */
const FLOW_SESSIONS = new Set(['Threshold', 'VO2Max', 'Tempo']);
const isFlowSession = (req: RouteRequest): boolean => !!req.training && FLOW_SESSIONS.has(req.training.session.type);

/** The generation's knobs for the session the route is for. */
const trainingTilt = (req: RouteRequest): Tilt => {
  const base = baseTilt(req.type);
  if (!isFlowSession(req)) return base;
  // The base loop carries nearly the whole distance (fitAim), so only a couple of short turn-offs remain.
  return { ...base, unpavedKm: base.unpavedKm > 0 ? base.unpavedKm / 2 : base.unpavedKm, detourMax: 2, detourReachM: 800, fitAim: Math.max(base.fitAim, 0.95), flow: true };
};

/** How far down a route moves when its riding time only partly fits / does not fit the session. */
const TRAINING_CLOSE_RANK = 0.75;
const TRAINING_POOR_RANK = 0.45;
/**
 * A Long Ride is aimed a little over its planned time: its main block is open-ended (ended with
 * Lap), and the fit counts it good up to 135%. Interval sessions are aimed at their own length.
 */
const LONG_RIDE_AIM = 1.1;

export interface TrainingTarget {
  session: NextSession;
  /** "tomorrow's Threshold". */
  label: string;
  minutes: number;
  /** The distance that takes that long at the athlete's pace for the bike type. */
  km: number;
}

/** Minutes per km at the athlete's pace for a bike type (typical surface, 2 m climbing per km). */
const minutesPerKm = (type: RouteType, activities: StoredRides = getStoredActivities()): number =>
  ridingMinutes(type, 10, null, 10 * PLANNING_CLIMB_M_PER_KM, pavedSpeedKmh(type, activities).kmh) / 10;

/** The coach's next session as a route distance, or null without one (no plan, paused, no length). */
export const trainingTarget = (type: RouteType, activities: StoredRides = getStoredActivities(), session = nextSession()): TrainingTarget | null => {
  if (!session || session.minutes == null || session.minutes <= 0) return null;
  const aim = session.minutes * (session.type === 'LongRide' ? LONG_RIDE_AIM : 1);
  const km = Math.max(MIN_DISTANCE_KM, Math.min(MAX_DISTANCE_KM, Math.round(aim / minutesPerKm(type, activities))));
  return { session, label: `${session.when} ${SESSION_NAMES[session.type]}`, minutes: session.minutes, km };
};

/** What the form shows for "Match my training": the session and its distance per bike type. */
export const trainingTargets = (onDate?: string | null): { label: string; type: string; minutes: number; restToday: boolean; free: boolean; date: string | null; kmByType: Record<RouteType, number> } | null => {
  const activities = getStoredActivities();
  const session = nextSession(onDate);
  const targets = (Object.keys(ROUTE_TYPES) as RouteType[]).map(t => [t, trainingTarget(t, activities, session)] as const);
  const first = targets[0][1];
  if (!first) return null;
  return {
    label: first.label, type: first.session.type, minutes: first.minutes, restToday: first.session.restToday,
    free: getSetting('free_training_mode') === '1',
    date: first.session.date,
    kmByType: Object.fromEntries(targets.map(([t, target]) => [t, target?.km ?? first.km])) as Record<RouteType, number>
  };
};

/**
 * The session in words for the select prompt. Only what the choice of highlights can serve: an
 * interval session wants a loop that flows, with a long stretch free of towns and stops for the
 * efforts; a long ride an even loop. The distance is already in TARGET DISTANCE.
 */
const TRAINING_BRIEFS: Record<string, string> = {
  LongRide: 'a steady Long Ride: an even, flowing loop at an easy pace',
  Tempo: 'a Tempo session, long blocks at a steady sweet-spot effort: a loop with long, quiet stretches where the pace can be held for many minutes without stopping',
  Threshold: 'a Threshold session, intervals of several minutes at threshold: a loop with at least one long stretch free of towns, junctions and stops where the efforts can be ridden',
  VO2Max: 'a VO2 Max session, hard efforts of a few minutes: a loop with a few stretches of 2 km or more without stops for the efforts',
  Sprint: 'a Sprint session, short all-out sprints with long easy recoveries in between: a flowing loop with some open, straight stretches; stops between sprints do no harm'
};

const trainingBrief = (t: TrainingTarget): string =>
  `the ride is for ${TRAINING_BRIEFS[t.session.type] ?? `a ${SESSION_NAMES[t.session.type]} session`}, about ${clock(t.minutes)} in all.`;

/**
 * What the read of a list needs once: the rides, the next session, the sessions routes were made
 * for, the recognised rides and the coach's scores per day / per ride.
 */
interface EstimateContext {
  activities: StoredRides;
  session: NextSession | null;
  sessionOn: (date: string) => NextSession | null;
  rides: Map<number, RouteRideLink[]>;
  /**
   * The coach's session this ride completed, with its score: the plan entry it completed (the ride
   * bestRidePerDate() picks for that date), or the free suggestion it completed. Null for any other ride.
   */
  sessionOf: (activityId: string, date: string) => { type: string; score: number | null; note: string | null } | null;
}

const estimateContext = (): EstimateContext => {
  const activities = getStoredActivities();
  const byDay = new Map<string, NextSession | null>();
  const rides = new Map<number, RouteRideLink[]>();
  for (const l of getRouteRides()) rides.set(l.routeId, [...(rides.get(l.routeId) ?? []), l]);
  const plan: any[] = getStoredRecommendation()?.weeklyPlan ?? [];
  const free = getFreeSuggestionHistory(50);
  // The ride that completed a plan day: the same choice classifyCompletedEntries() makes (a ride
  // named "Velomate" wins, else the longest of that day).
  const completerOf = (date: string): string | null => {
    const day = activities.filter(a => String(a.startTime ?? '').slice(0, 10) === date);
    if (day.length === 0) return null;
    const named = day.find(a => String(a.name ?? '').includes('Velomate'));
    const best = named ?? day.reduce((a, b) => ((Number(b.durationMinutes) || 0) > (Number(a.durationMinutes) || 0) ? b : a));
    return String(best.activityId);
  };
  return {
    activities,
    session: nextSession(),
    sessionOn: date => {
      if (!byDay.has(date)) byDay.set(date, nextSession(date));
      return byDay.get(date) ?? null;
    },
    rides,
    sessionOf: (activityId, date) => {
      const s = free.find(f => f.completedActivityId === activityId);
      if (s) return { type: s.workoutType, score: s.executionScore ?? null, note: s.executionNote ?? null };
      const e = plan.find(p => p?.date === date && p?.status === 'completed');
      if (!e || completerOf(date) !== activityId) return null;
      return { type: e.type, score: e.executionScore ?? null, note: e.executionNote ?? null };
    }
  };
};

/** A recognised ride as the card shows it. */
const rideOf = (route: PlannedRoute, link: RouteRideLink, ctx: EstimateContext): RouteRide | null => {
  const a = ctx.activities.find(x => String(x.activityId) === link.activityId);
  if (!a) return null;
  // Score, note and "as <session>" only when this ride completed a session of the coach.
  const session = ctx.sessionOf(link.activityId, link.rideDate);
  return {
    activityId: link.activityId, date: link.rideDate,
    minutes: Number(a.durationMinutes) || 0, distanceKm: Math.round((Number(a.distanceKm) || 0) * 10) / 10,
    rpe: a.perceivedExertion != null ? toRpe(a.perceivedExertion) : null,
    feeling: a.feelingAfterExercise != null ? toFeeling(a.feelingAfterExercise) : null,
    score: session?.score ?? null, note: session?.note ?? null,
    asSession: session ? SESSION_NAMES[session.type] ?? session.type : null
  };
};

/**
 * A stored route with its riding time and effort as they stand today. Every route that leaves
 * the API goes through this: the time model and the athlete's rides change, the stored row
 * does not have to.
 */
const estimate = (route: PlannedRoute, ctx: EstimateContext): PlannedRoute => {
  const { activities } = ctx;
  const speed = pavedSpeedKmh(route.type, activities);
  const durationMin = ridingMinutes(route.type, route.distanceKm, route.surfaces as PlannedRoute['surfaces'], route.elevationUp, speed.kmh);
  // A route made for a day's session is held against that session while it is still to ride.
  const own = route.forDate ? ctx.sessionOn(route.forDate) : null;
  const session = own && own.type === route.forSession ? own : ctx.session;
  const rides = (ctx.rides.get(route.id) ?? []).map(l => rideOf(route, l, ctx)).filter((r): r is RouteRide => r !== null);
  return {
    ...route, durationMin, durationSource: speed.source, effort: routeEffort(durationMin, activities),
    trainingFit: trainingFit(durationMin, session),
    rides,
    // Only a saved route can be edited, so only a saved one needs its handles.
    waypoints: route.status === 'saved' ? routeWaypoints(route) : route.waypoints
  };
};

// ── Via points: what a route hangs on ────────────────────────────────────────

/** Two via points closer than this along the line are one (metres). */
const VIA_MIN_GAP_M = 300;
/**
 * Where via points lie further apart than this, a point on the line is added between them
 * (metres). At 6 km, moving one point in the browser rerouted 9.2 km and the route lost six of
 * its highlights: a drag should change a few kilometres, not a fifth of the loop.
 */
const VIA_MAX_GAP_M = 3000;

/** A point the line passes this much further than the closest pass still counts as the first pass (metres). */
const VIA_PASS_SLACK_M = 25;

const roundPoint = (p: LatLng): [number, number] => [Math.round(p.lat * 1e6) / 1e6, Math.round(p.lng * 1e6) / 1e6];

/**
 * Via points placed along the line in the order given, each searched for from where the one
 * before it lies: a point on the way home along the road out is found on the way home, not on
 * the way out. Long gaps (start, points, finish) get a point of the line itself.
 */
/** Each point's place along the line, in the order given, each searched for from the one before. */
const locateVias = (line: LineIndex, points: LatLng[]): Array<{ p: LatLng; at: number }> => {
  const placed: Array<{ p: LatLng; at: number }> = [];
  let from = 0;
  for (const p of points) {
    const at = line.nearestFrom(p, from, VIA_PASS_SLACK_M).at;
    placed.push({ p, at });
    from = at;
  }
  return placed;
};

const placeVias = (line: LineIndex, points: LatLng[]): Array<{ p: LatLng; at: number }> => {
  const total = line.along[line.along.length - 1];
  const placed = locateVias(line, points);
  const out: Array<{ p: LatLng; at: number }> = [];
  let prev = 0;
  for (const v of [...placed, { p: line.pointAt(total), at: total, end: true }]) {
    const gap = v.at - prev;
    const extra = Math.floor(gap / VIA_MAX_GAP_M);
    for (let k = 1; k <= extra; k++) {
      const at = prev + (gap * k) / (extra + 1);
      out.push({ p: line.pointAt(at), at });
    }
    if (!('end' in v)) out.push(v);
    prev = v.at;
  }
  return out;
};

/**
 * Via points for a newly routed line, from the stops it was routed through: on the line where
 * it passes them, in riding order, near ones merged, ends left out (they are the start and
 * finish), long gaps filled.
 */
const viaPointsOn = (coords: LatLng[], through: LatLng[]): Array<[number, number]> => {
  if (coords.length < 2) return [];
  const line = indexLine(coords);
  const total = line.along[line.along.length - 1];
  const ats = through.map(p => line.nearest(p).at).filter(at => at > VIA_MIN_GAP_M && at < total - VIA_MIN_GAP_M).sort((a, b) => a - b);
  const kept: number[] = [];
  for (const at of ats) if (kept.length === 0 || at - kept[kept.length - 1] >= VIA_MIN_GAP_M) kept.push(at);
  return placeVias(line, kept.map(at => line.pointAt(at))).map(v => roundPoint(line.pointAt(v.at)));
};

/** Via points computed per route, until its line or its points change. */
const waypointCache = new Map<number, { key: string; value: Array<[number, number]> }>();

/**
 * A route's via points as they are used. Stored ones are the route's own and the athlete's
 * drops: kept exactly, in their order, never merged or filtered (a merge once swallowed a
 * point just dropped, and the next drag rerouted straight across it), and not filled either:
 * new routes get their gaps filled when made (viaPointsOn()), and a gap the athlete made by
 * removing a point stays open, as in Garmin's editor (filled on read, the removed point came
 * straight back). A route stored without them gets them from its chosen highlights.
 */
const routeWaypoints = (route: PlannedRoute): Array<[number, number]> => {
  const g = route.geometry;
  const key = `${g.length}:${g[0]}:${g[g.length >> 1]}:${g[g.length - 1]}:${JSON.stringify(route.waypoints ?? null)}`;
  const cached = waypointCache.get(route.id);
  if (cached?.key === key) return cached.value;
  const coords = g.map(([lat, lng]) => ({ lat, lng }));
  const value = coords.length < 2 ? []
    : route.waypoints?.length
      ? (() => {
        // Where the line passes each point: a handle always sits on the line, also for a point
        // stored beside it (a drop before drops were put on the road).
        const line = indexLine(coords);
        return locateVias(line, route.waypoints.map(([lat, lng]) => ({ lat, lng }))).map(v => roundPoint(line.pointAt(v.at)));
      })()
      : viaPointsOn(coords, route.highlights.filter(h => h.chosen));
  waypointCache.set(route.id, { key, value });
  return value;
};

export const withEstimates = (route: PlannedRoute): PlannedRoute => estimate(route, estimateContext());

/** A whole list at once: the stored rides and the plan are read once, not per route. */
export const withEstimatesAll = (routes: PlannedRoute[]): PlannedRoute[] => {
  const ctx = estimateContext();
  return routes.map(r => estimate(r, ctx));
};

// ── Preferences ──────────────────────────────────────────────────────────────

/** How many AI routes the form offers before the athlete has chosen (they asked for five). */
export const DEFAULT_ROUTE_COUNT = 5;

/** The form's choices, remembered as they are made, not only when routes are generated. */
/** `effort`: the level asked for in the form, or null when the athlete leaves it to the distance. */
export interface RouteForm {
  type: RouteType; distanceKm: number; count: number; adventure: boolean; effort: RouteEffort['level'] | null;
  /** "Match my training": the distance follows the coach's next session. */
  matchTraining: boolean;
  /** "Spread over directions": variety comes before the wishes (see RouteRequest.spread). */
  spread: boolean;
  /** Which router's line is preferred (see RoutingPreference). */
  routing: RoutingPreference;
  /** Months without a new tip or photo after which a highlight is marked as possibly outdated. */
  staleMonths: number;
  /** Outdated highlights are left out: no route is built through them and the map does not show them. */
  hideStale: boolean;
  /** The request form folded to one line (the planner's own state, kept between visits). */
  folded: boolean;
}

/** The default for `staleMonths`, and its bounds. */
export const DEFAULT_STALE_MONTHS = 18;
const STALE_MONTHS_MIN = 1;
const STALE_MONTHS_MAX = 60;

const EFFORT_LEVELS: ReadonlyArray<RouteEffort['level']> = ['easy', 'moderate', 'hard', 'very-hard'];

export interface RoutePrefs {
  home: RouteStart | null;
  last: { start: RouteStart; distanceKm: number; type: RouteType; count: number; adventure: boolean } | null;
  form: RouteForm | null;
  map: RouteMapLayers;
}

/** The map's layer choices as the athlete left them: base map, Garmin's popularity, km marks, highlights. */
export interface RouteMapLayers { base: 'standard' | 'cycling'; heatmap: boolean; kmMarks: boolean; highlights: boolean }

/** Anything unknown falls back to the defaults: standard map, no popularity, km marks and highlights on. */
export const sanitizeMapLayers = (raw: any): RouteMapLayers => ({
  base: raw?.base === 'cycling' ? 'cycling' : 'standard',
  heatmap: raw?.heatmap === true,
  kmMarks: raw?.kmMarks !== false,
  highlights: raw?.highlights !== false
});

/** A stored or posted routing preference; anything else is the default. */
const sanitizeRouting = (raw: unknown): RoutingPreference =>
  ROUTING_PREFERENCES.includes(raw as RoutingPreference) ? raw as RoutingPreference : DEFAULT_ROUTING;

const isCoord = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' && typeof lng === 'number' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

export const sanitizeStart = (raw: any): RouteStart | null => {
  if (!raw || !isCoord(raw.lat, raw.lng)) return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 120) : null;
  return { lat: raw.lat, lng: raw.lng, label };
};

export const isRouteType = (v: unknown): v is RouteType => typeof v === 'string' && v in ROUTE_TYPES;

/** The form's choices from a request body or the stored setting, or null when they do not make sense. */
export const sanitizeForm = (raw: any): RouteForm | null => {
  const km = Number(raw?.distanceKm);
  const count = Math.round(Number(raw?.count));
  if (!isRouteType(raw?.type) || !Number.isFinite(km) || km < MIN_DISTANCE_KM || km > MAX_DISTANCE_KM) return null;
  return {
    type: raw.type,
    distanceKm: Math.round(km),
    count: Number.isFinite(count) ? Math.max(1, Math.min(MAX_ROUTE_COUNT, count)) : DEFAULT_ROUTE_COUNT,
    adventure: raw?.adventure === true,
    effort: EFFORT_LEVELS.includes(raw?.effort) ? raw.effort : null,
    matchTraining: raw?.matchTraining === true,
    spread: raw?.spread === true,
    routing: sanitizeRouting(raw?.routing),
    staleMonths: Number.isInteger(raw?.staleMonths) ? Math.max(STALE_MONTHS_MIN, Math.min(STALE_MONTHS_MAX, raw.staleMonths)) : DEFAULT_STALE_MONTHS,
    hideStale: raw?.hideStale === true,
    folded: raw?.folded === true
  };
};

export const getRoutePrefs = (): RoutePrefs => {
  let raw: any = null;
  try { raw = JSON.parse(getSetting('route_prefs') ?? 'null'); } catch { /* treated as unset */ }
  const lastStart = sanitizeStart(raw?.last?.start);
  return {
    home: sanitizeStart(raw?.home),
    last: lastStart && isRouteType(raw.last.type) && Number.isFinite(raw.last.distanceKm)
      ? { start: lastStart, distanceKm: raw.last.distanceKm, type: raw.last.type, count: Number(raw.last.count) || DEFAULT_ROUTE_COUNT, adventure: raw.last.adventure === true }
      : null,
    form: sanitizeForm(raw?.form),
    map: sanitizeMapLayers(raw?.map)
  };
};

const saveRoutePrefs = (prefs: RoutePrefs): void => setSetting('route_prefs', JSON.stringify(prefs));

/** The routing preference as last saved, for the paths that carry no form: rework, edits, reverse. */
const routingPref = (): RoutingPreference => getRoutePrefs().form?.routing ?? DEFAULT_ROUTING;

/** The outdated-highlights settings as last saved: after how many quiet months, and whether to leave them out. */
const staleSetting = (): { months: number; hide: boolean } => {
  const form = getRoutePrefs().form;
  return { months: form?.staleMonths ?? DEFAULT_STALE_MONTHS, hide: form?.hideStale === true };
};

/** Remember the form as the athlete left it: bike type, distance, number of routes, adventure. */
export const setRouteForm = (form: RouteForm): RoutePrefs => {
  const prefs = { ...getRoutePrefs(), form };
  saveRoutePrefs(prefs);
  return prefs;
};

export const setRouteMap = (map: RouteMapLayers): RoutePrefs => {
  const prefs = { ...getRoutePrefs(), map };
  saveRoutePrefs(prefs);
  return prefs;
};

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
  const count = Math.round(Number(body?.count ?? DEFAULT_ROUTE_COUNT));
  const wishes = typeof body?.wishes === 'string' && body.wishes.trim() ? body.wishes.trim().slice(0, MAX_WISHES_CHARS) : null;
  // Matching the training: the distance is the session's, worked out here (the form only shows it).
  let training: TrainingTarget | null = null;
  if (body?.matchTraining === true) {
    const onDate = typeof body?.sessionDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.sessionDate) ? body.sessionDate : null;
    training = trainingTarget(body.type, getStoredActivities(), nextSession(onDate));
    if (!training) throw new RouteError(400, onDate
      ? 'That session is no longer in your plan to ride. Turn "Match my training" off, or check your plan.'
      : 'There is no upcoming session to match. Turn "Match my training" off, or check your plan.');
  }
  return {
    start, type: body.type, distanceKm: training ? training.km : Math.round(km),
    count: Math.max(1, Math.min(MAX_ROUTE_COUNT, count || DEFAULT_ROUTE_COUNT)), wishes, adventure: body?.adventure === true, training,
    spread: body?.spread === true,
    routing: ROUTING_PREFERENCES.includes(body?.routing) ? body.routing : routingPref(),
    // From the request: the form is saved a moment after it changes, and Generate may come first.
    stale: {
      months: Number.isInteger(body?.staleMonths) ? Math.max(STALE_MONTHS_MIN, Math.min(STALE_MONTHS_MAX, body.staleMonths)) : staleSetting().months,
      hide: typeof body?.hideStale === 'boolean' ? body.hideStale : staleSetting().hide
    }
  };
};

// ── Generation ───────────────────────────────────────────────────────────────

export interface RouteProgress {
  step: 'highlights' | 'history' | 'age' | 'ai' | 'routing' | 'naming';
  done?: number;
  total?: number;
}

let progress: RouteProgress | null = null;
/**
 * Routes of the running generation that are already drawn, shown while the rest is still being
 * made, so the athlete can look at the first while waiting for the others. Provisional: named
 * in code (the AI names the batch at the end), negative ids, not stored. The final batch
 * replaces them; the spare route built to drop the weakest can disappear then.
 */
let partials: PlannedRoute[] = [];
export const getRoutePartials = (): PlannedRoute[] => partials;
let inFlight: Promise<PlannedRoute[]> | null = null;

/** Something the athlete should know about the last generation that is not an error, or null. */
/**
 * What the athlete should know about the last generation: a service that did not answer (and
 * so drew the routes alone), adventure mode with nothing to go by. Shown under the form.
 */
let notices: string[] = [];
export const getRouteNotice = (): string | null => (notices.length ? notices.join(' ') : null);
/**
 * The notice of the last finished generation (a rework does not touch it), for a planner that
 * was reloaded while the batch was made and so never saw the generate answer. Gone on restart.
 */
let lastGenerationNotice: string | null = null;
export const getGenerationNotice = (): string | null => lastGenerationNotice;
const addNotice = (text: string) => { if (!notices.includes(text)) notices.push(text); };

/** What a running generation is doing right now, or null when none is running. */
export const getRouteProgress = (): RouteProgress | null => progress;

const SELECT_SYSTEM_INSTRUCTION = loadPrompt('routes/system');
const REWORK_SYSTEM_INSTRUCTION = loadPrompt('routes/rework-system');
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
  /** The highlights passed, each weighted by how many others lie around it (densityWeight()), per 10 km. */
  quality: number;
  /** Share of the loop the athlete has never ridden, or null when no ridden tracks are known. */
  newShare: number | null;
  /** What the line was routed through (stops and turn-offs), for the route's via points. */
  via?: LatLng[];
  /** Set when the highlights were not picked by the athlete's chosen model (see PlannedRoute.aiFallback). */
  aiFallback?: AiFallback | null;
}

const makeDraft = (source: Draft['source'], tour: RoutedTour, pool: Highlight[], chosenIds: Set<number>, ownSport: string, known: RiddenIndex | null): Draft => {
  const line = indexLine(tour.coords);
  const highlights = highlightsAlong(line, pool, chosenIds, ownSport);
  const km = tour.distanceM / 1000;
  const twiceKm = doubledKm(tour.coords);
  const weighted = highlights.reduce((sum, h) => sum + densityWeight(h), 0);
  return {
    source, tour, line, highlights, km, per10Km: Math.round((highlights.length / Math.max(km, 1)) * 100) / 10, twiceKm,
    quality: (weighted / Math.max(km, 1)) * 10,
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
    shares[shareGroupOf(tour.surfaceAt[i] ?? 'unknown')] += km;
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
 * The AI is asked for one route more than the athlete wants, and the weakest by the ranking is
 * left out: routes from one batch differ a lot (16% and 50% unpaved side by side), and a spare
 * makes a weak one less likely to be shown. It costs one more loop of routing, not an AI call.
 */
const EXTRA_ROUTES = 1;

/**
 * How many loops are fitted at the same time. Each costs up to nine rounds of routing calls,
 * one after the other; three loops in a row took over a minute. Three at a time (one more
 * loop is built than asked, see EXTRA_ROUTES) keeps the wait down; each routing round sends
 * Garmin and Komoot a request or two, so that is still a handful at once per service.
 */
const FIT_CONCURRENCY = 3;

/**
 * How long each model in the chain may take over choosing highlights: someone is watching.
 * Gemini 4 Hydrogen thinks 3-4k tokens on this prompt and took 21-29s (Dec 2026), so 30s made
 * it fall back to the fast model about one run in three; at 45s it still missed twice in a row
 * on 12 Dec 2026, and the fast model then all but ignored the rider's wishes. Every second here
 * is a second the whole generation waits, as routing starts only once the highlights are chosen.
 */
const SELECT_STEP_MS = 60_000;

/** At most this many wish highlights are taken from an answer: a direction can name a whole sector. */
const MAX_WISH_IDS = 12;

/** Compass sectors apart (0-4): neighbours are 1, opposite directions 4. */
const sectorGap = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 8;
  return Math.min(d, 8 - d);
};

/**
 * The AI's wishIds as candidates, held in its sets. Without spread every set goes there; with it,
 * at least one. A set without a wished place gets the one nearest its own stops (the one with
 * most highlights around it on a tie), in place of its last stop when it is full: every set, or
 * with spread only the set lying closest to them when none has one.
 * A set with a wished place keeps only stops within two compass sectors of it (90 degrees): the
 * fast model put a Kampina stop (east) in sets heading north, south and north-west, which makes
 * a star through the start. With spread, a set that mostly heads elsewhere loses the wished
 * place instead, since another set already goes there. Changes `picks` in place (and drops sets
 * left empty); returns how many sets it changed.
 */
const holdWishes = (picks: Candidate[][], wish: Candidate[], spread: boolean): number => {
  if (wish.length === 0 || picks.length === 0) return 0;
  const isWish = (c: Candidate) => wish.some(w => w.id === c.id);
  const has = (set: Candidate[]) => set.some(isWish);
  const gapToWish = (set: Candidate[]) => Math.min(...set.flatMap(c => wish.map(w => sectorGap(c.sector, w.sector))));
  const changed = new Set<Candidate[]>();
  const targets = !spread ? picks.filter(set => !has(set))
    : picks.some(has) ? [] : [[...picks].sort((a, b) => gapToWish(a) - gapToWish(b))[0]];
  for (const set of targets) {
    const near = (w: Candidate) => Math.min(...set.map(c => distanceKm(c, w)));
    const best = [...wish].sort((a, b) => near(a) - near(b) || b.nearby - a.nearby)[0];
    if (set.length >= MAX_STOPS) set[set.length - 1] = best; else set.push(best);
    changed.add(set);
  }
  for (const set of picks) {
    const wished = set.filter(isWish);
    if (wished.length === 0) continue;
    const far = set.filter(c => !isWish(c) && wished.every(w => sectorGap(c.sector, w.sector) > 2));
    if (far.length === 0) continue;
    const others = set.length - wished.length - far.length;
    const strayWish = spread && far.length > others && picks.some(o => o !== set && o.some(isWish));
    const gone = new Set((strayWish ? wished : far).map(c => c.id));
    set.splice(0, set.length, ...set.filter(c => !gone.has(c.id)));
    changed.add(set);
  }
  for (let i = picks.length - 1; i >= 0; i--) if (picks[i].length === 0) picks.splice(i, 1);
  return changed.size;
};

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
const collectGarminLoops = async (req: RouteRequest, pool: Highlight[], ownSport: string, known: RiddenIndex | null, signal?: AbortSignal): Promise<Draft[]> => {
  const results = await Promise.allSettled(
    ROUND_TRIP_DIRECTIONS.map(d => garminRoundTrips(req.type, req.start, req.distanceKm * 1000, d))
  );
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length > 0) {
    const reason = failed[0].reason;
    logger.warn(`[Routes] Garmin round trips: ${failed.length}/4 directions failed (${reason?.response?.status ?? reason?.message})`);
    // A stopped run's loops arrive after the next run may have begun: its notices are that run's.
    if (failed.length === results.length && !signal?.aborted) addNotice('Garmin\'s own popular loops could not be loaded.');
  }
  const drafts: Draft[] = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const raw of r.value) {
      const tour = cutStubs(raw);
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
const nameDrafts = async (drafts: Draft[], req: RouteRequest, signal?: AbortSignal): Promise<Naming[]> => {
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
    const answer = await generateJson('Route names', DESCRIBE_SYSTEM_INSTRUCTION, prompt, { temperature: 0.4, maxOutputTokens: 4096, quickMs: NAMING_BUDGET_MS, signal });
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

/**
 * Everything a line is built from: the highlights around the start with their density, where
 * the athlete has ridden, the candidates, and the router that draws and cross-references a
 * loop. Shared by a full generation and by reworking one route.
 */
const prepare = async (req: RouteRequest, tilt: Tilt, reworkOf: number | null = null, signal?: AbortSignal) => {
  const config = ROUTE_TYPES[req.type];
  const ownSport = config.highlightSports[0];
  progress = { step: 'highlights' };
  const reachM = Math.round(req.distanceKm * REACH_SHARE * 1000);
  let pool: Highlight[];
  let missingSports: string[] = [];
  try {
    pool = await fetchHighlights(req.start, reachM, config.highlightSports, HIGHLIGHTS_PER_SPORT, m => { missingSports = m; });
  } catch {
    throw new RouteError(502, 'Komoot could not be reached for highlights. Try again in a moment.');
  }
  markDensity(pool);
  const lone = pool.filter(h => (h.around ?? 0) === 0).length;
  const clustered = pool.filter(h => (h.close ?? 0) >= 2).length;
  logger.info(`[Routes] Highlight density: ${lone} alone within 1.5 km, ${clustered} with 2 or more others within 500 m, of ${pool.length}`);

  // Where the athlete has been: their recorded rides and their saved routes. `known` is for
  // telling how much of a route is new; `avoid` is the same thing, and only set in adventure
  // mode, where it steers. Tracks are fetched after every Garmin sync (linkRiddenRoutes(), a few
  // per sync); adventure mode fetches the rest here, more at a time, since it steers by them.
  notices = [];
  if (missingSports.length > 0) {
    addNotice('Komoot sent only part of the highlights around here, so these routes were chosen from fewer highlights than usual.');
  }
  if (req.adventure) {
    progress = { step: 'history' };
    await syncActivityTracks().catch((err: any) => logger.warn(`[Routes] Ride tracks could not be synced: ${err.message}`));
  }
  // A saved route being reworked is not ground the athlete knows: its new version follows its
  // line on purpose, and would otherwise read as "already ridden" and be steered off it.
  const savedLines = getPlannedRoutes('saved')
    .filter(r => r.id !== reworkOf)
    .map(r => r.geometry.map(([lat, lng]): [number, number] => [lat, lng]));
  const known = buildRiddenIndex(req.start, req.distanceKm * REACH_SHARE + 5, savedLines);
  const avoid = req.adventure ? known : null;
  // "New to you" is only a fact once ride tracks are stored. From the saved routes alone,
  // every road the athlete has ridden for years would be called new.
  const measured = getTrackedActivityIds().size > 0 ? known : null;
  if (req.adventure && !known) {
    addNotice('Adventure mode had nothing to go by: no ridden or saved routes are known around this start, so these are ordinary routes.');
    logger.info('[Routes] Adventure mode without any ridden line near the start');
  } else if (known) {
    logger.info(`[Routes] ${known.lines} ridden or saved line(s) near the start${avoid ? ', steering away from them' : ''}`);
  }

  let candidates = pickCandidates(pool, req.start, req.distanceKm, req.type, avoid);

  // Outdated highlights (the planner's settings): left out altogether when the athlete asked for
  // that, else marked "quiet" for the AI. Komoot's list carries no dates, so the candidates' are
  // looked up (three requests each, stored a month) within a time budget; a highlight whose dates
  // are not known counts as fresh. Leaving out starts from every stored date in the pool, then
  // checks the candidates that take the dropped ones' places, a few rounds at most.
  const age = req.stale ?? staleSetting();
  const ageUntil = Date.now() + STALE_LOOKUP_MS;
  if (candidates.length > 0) progress = { step: 'age' };
  if (age.hide) {
    const dropped = staleKnown(pool, age.months);
    for (let round = 0; ; round++) {
      if (dropped.size > 0) {
        pool = pool.filter(h => !dropped.has(h.id));
        candidates = pickCandidates(pool, req.start, req.distanceKm, req.type, avoid);
      }
      if (round >= STALE_ROUNDS || Date.now() >= ageUntil || signal?.aborted) break;
      const stale = await staleAmong(candidates, age.months, ageUntil - Date.now(), signal);
      if (stale.size === 0) break;
      stale.forEach(id => dropped.add(id));
    }
    if (dropped.size > 0) {
      // Density is a quality measure: a cluster of closed paths is no cluster.
      markDensity(pool);
      candidates = pickCandidates(pool, req.start, req.distanceKm, req.type, avoid);
      logger.info(`[Routes] Left out ${dropped.size} outdated highlight(s) (quiet for ${age.months}+ months)`);
    }
  } else if (candidates.length > 0) {
    const stale = await staleAmong(candidates, age.months, STALE_LOOKUP_MS, signal);
    for (const c of candidates) c.quiet = stale.has(c.id);
    if (stale.size > 0) logger.info(`[Routes] ${stale.size} candidate(s) marked quiet (no sign of life for ${age.months}+ months)`);
  }
  logger.info(`[Routes] ${config.label} ${req.distanceKm} km: ${pool.length} highlights within ${(reachM / 1000).toFixed(0)} km, ${candidates.length} offered to the AI`);

  // Every loop is routed by both engines at once and cross-referenced stretch by stretch.
  // Without a Garmin session, or from its first failure on, Komoot draws the lines alone;
  // when it is Komoot that fails, Garmin does.
  const garminAtStart = await garminRoutingAvailable();
  let garmin = garminAtStart;
  if (!garmin) {
    logger.info('[Routes] No Garmin session: routing on Komoot alone');
    addNotice('Garmin could not be reached, so these routes are drawn by Komoot alone, without Garmin\'s popular roads and loops.');
  }
  // Komoot is given up on for this generation after two service failures in a row, not one:
  // a single hiccup must not cost the cross-referencing, but an outage retried on every round
  // (three attempts of 25 s each) would stretch one generation to many minutes.
  let komootUp = true;
  let komootFailures = 0;
  /** A router with these knobs. All of them share what the generation learned about the services. */
  const routerFor = (tilt: Tilt): Router => async points => {
    const [popular, komoot, rough] = await Promise.allSettled([
      // With its surface, so the bike type can weigh Garmin's stretches like Komoot's.
      garmin ? garminRouteThrough(tilt.garminType, points).then(withGarminSurface) : Promise.reject(new Error('no Garmin session')),
      komootUp ? routeThrough(tilt.komootSport, points) : Promise.reject(new Error('Komoot routing is not answering')),
      komootUp && tilt.komootRough ? routeThrough(tilt.komootRough, points) : Promise.reject(new Error('no rough profile'))
    ]);
    const roughLine = rough.status === 'fulfilled' ? [cutStubs({ ...rough.value, profile: tilt.komootRough! })] : [];
    if (komoot.status === 'fulfilled') {
      komootFailures = 0;
    } else if (komootUp) {
      const status = komoot.reason?.response?.status;
      // No status is a timeout or a dropped connection; 4xx other than 429 is about these points.
      if ((status === undefined || status === 429 || status >= 500) && ++komootFailures >= 2 && garmin) {
        komootUp = false;
        logger.warn(`[Routes] Komoot routing failed twice in a row (${status ?? komoot.reason?.message}); Garmin draws the rest of this generation alone`);
        addNotice('Komoot\'s routing stopped answering, so part of these routes is drawn by Garmin alone, without the comparison for highlights and surface.');
      }
    }
    if (garmin && popular.status === 'rejected') {
      if (popular.reason?.noRoute) {
        // These points, not the service: Komoot draws this one, Garmin stays in for the next.
        logger.info('[Routes] Garmin has no route through these stops for this bike type; Komoot draws this round alone');
      } else {
        garmin = false;
        logger.warn(`[Routes] Garmin popularity routing failed (${popular.reason?.response?.status ?? popular.reason?.message}), routing on Komoot alone`);
        addNotice('Garmin\'s routing stopped answering, so part of these routes is drawn by Komoot alone.');
      }
    }
    // Both lines lose their stubs before they are compared (see cutStubs()).
    const komootLines = [
      ...(komoot.status === 'fulfilled' ? [cutStubs({ ...komoot.value, profile: tilt.komootSport })] : []),
      ...roughLine
    ];
    const garminLine = popular.status === 'fulfilled' ? cutStubs(popular.value) : null;
    if (garminLine && komootLines.length === 0) {
      logger.warn(`[Routes] Komoot routing failed (${(komoot as PromiseRejectedResult).reason?.message}), using Garmin's line as it is`);
      return withIssue({ ...garminLine, garminShare: 1 }, 'komoot-down');
    }
    if (komootLines.length === 0) throw (komoot as PromiseRejectedResult).reason;
    if (!garminLine && komootLines.length === 1) return { ...komootLines[0], garminShare: 0 };
    return crossReference(garminLine, komootLines, points, pool, req.type, avoid, tilt.unpavedKm, ROUTER_BONUS[req.routing ?? DEFAULT_ROUTING]);
  };
  const route = routerFor(tilt);
  // Altitude and surface for a line Garmin drew all or part of. A mixed line that Garmin
  // cannot finish would be flat on Garmin's stretches only, so Komoot's own route through
  // the same points takes its place.
  const finish = async (raw: RoutedTour): Promise<RoutedTour> => {
    // Last pass: a dead end the joins of a detour round made is cut too.
    const tour = cutStubs(raw);
    if (tour.router === 'komoot') return tour.surfaceAt && tour.surfaces.unknown >= 1 ? { ...tour, surfaces: surfaceShares(tour) } : tour;
    const finished = await finishGarminTour(tour);
    if (tour.router !== 'mixed') return finished;
    const noAltitude = finished.issues?.includes('no-elevation') && !tour.issues?.includes('no-elevation');
    if (noAltitude && tour.komootVariant) {
      return withIssue({ ...cutStubs(tour.komootVariant), garminShare: 0, issues: tour.issues }, 'garmin-altitude');
    }
    return { ...finished, surfaces: surfaceShares(finished) };
  };

  /** Whether Komoot is still worth asking in this generation (checkSurface() skips it otherwise). */
  const komootOk = () => komootUp;
  return { config, ownSport, reachM, pool, known, avoid, measured, candidates, garminAtStart, route, routerFor, finish, komootOk };
};

/** A measured, named loop as the row that stores it. */
const toNewRoute = (d: Draft, naming: Naming, req: RouteRequest, speed: { kmh: number; source: 'athlete' | 'typical' }): NewPlannedRoute => {
  const { geometry, surfaceLine } = simplifyWithSurface(d.tour);
  return {
  waypoints: viaPointsOn(d.tour.coords, d.via ?? []),
  name: naming.name,
  description: naming.description,
  type: req.type,
  source: d.source,
  router: d.tour.router,
  garminShare: d.tour.garminShare ?? (d.tour.router === 'garmin' ? 1 : 0),
  newShare: d.newShare,
  targetKm: req.distanceKm,
  distanceKm: Math.round(d.km * 10) / 10,
  elevationUp: Math.round(d.tour.elevationUp),
  elevationDown: Math.round(d.tour.elevationDown),
  durationMin: ridingMinutes(req.type, d.km, d.tour.surfaces.unknown > 0.5 ? null : d.tour.surfaces, d.tour.elevationUp, speed.kmh),
  durationSource: speed.source,
  start: req.start,
  geometry,
  surfaceLine,
  surfaceChecked: !!d.tour.surfaceChecked && !!surfaceLine,
  trailsChecked: !!d.tour.trailsChecked && !!surfaceLine,
  highlights: d.highlights,
  surfaces: d.tour.surfaces.unknown > 0.5 ? null : d.tour.surfaces,
  highlightCount: d.highlights.length,
  highlightsPer10Km: d.per10Km,
  forSession: req.training?.session.type ?? null,
  forDate: req.training?.session.date ?? null,
  aiFallback: d.aiFallback ?? null,
  issues: d.tour.issues ?? []
  };
};

const runGeneration = async (req: RouteRequest, signal: AbortSignal): Promise<PlannedRoute[]> => {
  const startedAt = Date.now();
  const { config, ownSport, reachM: _reachM, pool, avoid, measured, candidates, garminAtStart, route, routerFor, finish, komootOk } =
    await prepare(req, trainingTilt(req), null, signal);
  stopIfCancelled(signal);

  // Started now, so Garmin's loops arrive while the AI is still thinking.
  const garminLoops = garminAtStart ? collectGarminLoops(req, pool, ownSport, measured, signal) : Promise.resolve<Draft[]>([]);
  // A stopped generation never awaits it: a late failure must not become an unhandled rejection.
  garminLoops.catch(() => undefined);

  const aiDrafts: Draft[] = [];
  /** Highlight routes that could not be routed at all (said when fewer come back than asked). */
  let unroutable = 0;
  // The highlights the AI read the rider's wishes as (empty without wishes or an AI answer).
  let wishIds = new Set<number>();
  if (candidates.length >= 3) {
    progress = { step: 'ai' };
    const used = alreadyUsedIds(candidates);
    const prompt = renderPrompt('routes/request', {
      TYPE: config.label,
      DISTANCE_KM: req.distanceKm,
      TURNAROUND_KM: Math.round(req.distanceKm * TURNAROUND_SHARE),
      COUNT: req.count + EXTRA_ROUTES,
      WISHES: req.wishes ? `WISHES (the rider's own words): ${req.wishes.replace(/\s+/g, ' ')}\n` : '',
      SPREAD: req.wishes && req.spread ? 'SPREAD: yes\n' : '',
      ADVENTURE: avoid ? 'ADVENTURE: yes\n' : '',
      TRAINING: req.training ? `TRAINING: ${trainingBrief(req.training)}\n` : '',
      ALREADY_USED: used.length > 0 ? `ALREADY USED: ${used.join(', ')}\n` : '',
      HIGHLIGHT_COUNT: candidates.length,
      HIGHLIGHTS: formatCandidates(candidates, avoid !== null, req.type !== 'road')
    });
    logger.info(`[Routes] Prompt (${prompt.length} chars):\n${prompt}`);

    // The model whose answer the picks come from, and every attempt that failed on the way: the
    // card says so when it is not the chosen model, or when code had to pick.
    let pickedBy: string | null = null;
    const failed: AiFailure[] = [];
    // The highlights the AI read the wishes as (its wishIds): held in the sets and the fitting.
    const byId = new Map(candidates.map(c => [c.id, c]));
    let wish: Candidate[] = [];
    // Warmer than the plan's 0.2: the athlete presses this to see something new.
    const ask = async (limits: { stepMs?: number; quickMs?: number }): Promise<Candidate[][]> => {
      const answer = await generateJson('Route suggestions', SELECT_SYSTEM_INSTRUCTION, prompt, {
        signal,
        temperature: 0.7, maxOutputTokens: 4096, ...limits, onModel: (m, before) => { pickedBy = m; failed.push(...before); },
        // Ids dressed up as "[id 123]" or "id 123": seen from the smallest model.
        repair: raw => raw.replace(/\[\s*id\s*(\d+)\s*\]/gi, '$1').replace(/\bid\s+(\d+)/gi, '$1')
      });
      logger.info(`[Routes] AI answer: ${JSON.stringify(answer)}`);
      const parsed = parsePicks(answer, byId, req.count + EXTRA_ROUTES);
      wish = !req.wishes || !Array.isArray(answer?.wishIds) ? []
        : [...new Set(answer.wishIds.map((v: any) => Number(v)))].map(id => byId.get(id as number)).filter((c): c is Candidate => !!c).slice(0, MAX_WISH_IDS);
      if (parsed.length === 0 && pickedBy) failed.push({ model: pickedBy, reason: 'unusable' });
      return parsed;
    };
    const noteFailure = (err: any) => failed.push(...(err?.aiFailures ?? [{ model: '', reason: aiFailReason(err) }]));
    let picks: Candidate[][] = [];
    let source: Draft['source'] = 'ai';
    // The fastest model the athlete's settings allow: where a quick retry goes (generateJson's quickMs).
    const fastest = getModelChain().slice(-1)[0];
    let retry = false;
    try {
      picks = await ask({ stepMs: SELECT_STEP_MS });
      // An answer without one usable id is worth the same one more try as an unreadable one,
      // unless it came from the fastest model already: asking it again is not another opinion.
      const answeredBy = pickedBy as string | null;
      if (picks.length === 0 && answeredBy !== fastest) {
        retry = true;
        logger.warn(`[Routes] AI answer from ${answeredBy ?? 'the model'} had no usable highlight ids, asking ${fastest} once more`);
      }
    } catch (err: any) {
      if (isGenerationCancelled(err)) stopIfCancelled(signal, true);
      noteFailure(err);
      logger.warn(`[Routes] AI call failed: ${err.response?.data?.error?.message ?? err.message}`);
      // An unreadable answer is worth one more try on the fastest model; a used-up quota is not.
      retry = err.response?.status !== 429;
    }
    if (retry) {
      picks = await ask({ quickMs: SELECT_STEP_MS }).catch((again: any) => {
        if (isGenerationCancelled(again)) stopIfCancelled(signal, true);
        noteFailure(again);
        logger.warn(`[Routes] AI call failed again: ${again.response?.data?.error?.message ?? again.message}`);
        return [];
      });
    }
    stopIfCancelled(signal);
    if (picks.length === 0) {
      picks = fallbackPicks(candidates, req.count, req.distanceKm);
      source = 'highlights';
      logger.warn(`[Routes] No usable AI answer: ${picks.length} set(s) chosen by code instead`);
      wish = [];
    }
    wishIds = new Set(wish.map(c => c.id));
    if (wish.length > 0) {
      const changedSets = holdWishes(picks, wish, req.spread === true);
      logger.info(`[Routes] Wishes read as ${wish.map(c => c.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')}${req.spread ? ' (spread over directions)' : ''}${changedSets > 0 ? `; added to ${changedSets} set(s)` : ''}`);
    }
    // No AI answer at all is recorded as used: 'none' (the card says the planner picked them itself).
    const aiFallback: AiFallback | null = source === 'ai'
      ? aiFallbackOf(pickedBy, failed)
      : { used: 'none', wanted: getGeminiModel(), failed: uniqueFailures(failed) };

    // Fitted side by side, then kept in the AI's own order so the first choice wins a tie.
    let done = 0;
    const pace = pavedSpeedKmh(req.type);
    // The athlete sees the routes they asked for; the spare is built among them but not counted.
    const shown = Math.min(picks.length, req.count);
    progress = { step: 'routing', done, total: shown };
    const built: Array<{ draft: Draft; tour: RoutedTour; fitted: FittedLoop } | null> = new Array(picks.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < picks.length && !signal.aborted) {
        const i = next++;
        try {
          const tilt = trainingTilt(req);
          const loop = await fitLoop(req.start, picks[i], candidates, req.distanceKm * tilt.fitAim, route, wishIds);
          const detoured = await addDetours(req.start, loop, pool, req.distanceKm, req.type, route, avoid, tilt);
          const settled = await settleDistance(req.start, detoured, pool, req.distanceKm, ownSport, route, req.type, avoid, tilt);
          // A session that wants flowing road is not sent looking for sand.
          const fitted = isFlowSession(req)
            ? settled
            : await offTheAsphalt(req.start,
              await roughen(req.start, settled, pool, req.distanceKm, req.type, ownSport, routerFor(tiltFor(req.type, 'unpaved'))),
              pool, req.distanceKm, req.type, ownSport, route, avoid, tilt);
          // Komoot's surface for the whole line before it is shown, so it arrives with its singletrack.
          const tour = await checkSurface(req.type, await finish(fitted.tour), komootOk);
          if (signal.aborted) return;
          built[i] = { draft: { ...makeDraft(source, tour, pool, new Set([...fitted.stops, ...fitted.detours].map(s => s.id)), ownSport, measured), via: [...fitted.stops, ...fitted.detours], aiFallback }, tour, fitted };
          // Shown straight away, with a name written in code until the AI names the batch.
          const draft = built[i]!.draft;
          const provisional: PlannedRoute = {
            ...toNewRoute(draft, fallbackNaming(draft, req.start), req, pace),
            id: -(i + 1), status: 'suggested', generatedAt: new Date().toISOString(), savedAt: null, garminCourseId: null, garminSyncedAt: null
          };
          partials = [...partials, withEstimates(provisional)];
        } catch (err: any) {
          unroutable++;
          logger.warn(`[Routes] Route ${i + 1} could not be routed: ${err.message}`);
        }
        progress = { step: 'routing', done: Math.min(++done, shown), total: shown };
      }
    };
    await Promise.all(Array.from({ length: Math.min(FIT_CONCURRENCY, picks.length) }, worker));
    stopIfCancelled(signal);

    built.forEach((b, i) => {
      if (!b) return;
      const { draft, tour, fitted } = b;
      // Two sets can route onto the same roads.
      if (aiDrafts.some(d => overlapShare(draft.tour, d.line) > SAME_ROUTE_OVERLAP)) {
        logger.info(`[Routes] Route ${i + 1} dropped: same roads as an earlier one`);
        return;
      }
      aiDrafts.push(draft);
      logger.info(`[Routes] Route ${i + 1} (${source}): ${draft.km.toFixed(1)} km (target ${req.distanceKm}) on ${tour.router}${tour.router === 'mixed' ? ` (${Math.round((tour.garminShare ?? 0) * 100)}% Garmin)` : ''}, ${fitted.stops.length} stops + ${fitted.detours.length} detours, ${draft.highlights.length} highlights passed (quality ${draft.quality.toFixed(1)}), ${draft.twiceKm.toFixed(1)} km ridden twice${draft.newShare !== null ? `, ${Math.round(draft.newShare * 100)}% new` : ''}`);
    });
  }

  // Best first: the most highlights per kilometre, each weighed by the highlights around it (a
  // lone one counts a quarter), marked down for missing the asked distance, for a surface that
  // is not what the bike type is for, and for road ridden twice (beyond the first kilometre,
  // which is the way out of the start and back in).
  // For a session that wants flowing road, highlights count for less (square root): fitting the
  // session and not riding road twice weigh more.
  const rank = (d: Draft) => (isFlowSession(req) ? Math.sqrt(Math.max(0, d.quality)) : d.quality)
    * (1 - Math.min(0.5, Math.abs(d.km - req.distanceKm) / req.distanceKm))
    * surfaceFit(d.tour, req.type)
    * (1 - Math.min(0.6, (3 * d.twiceKm) / d.km))
    // Adventure mode: a route that is all known road counts for half.
    * (avoid && d.newShare !== null ? 0.5 + 0.5 * d.newShare : 1)
    // Matching the training: a route that does not fit the session's length moves down.
    * trainingRank(d);
  const pace = pavedSpeedKmh(req.type).kmh;
  function trainingRank(d: Draft): number {
    if (!req.training) return 1;
    const minutes = ridingMinutes(req.type, d.km, d.tour.surfaces.unknown > 0.5 ? null : d.tour.surfaces, d.tour.elevationUp, pace);
    const level = trainingFit(minutes, req.training.session)?.level;
    return level === 'good' ? 1 : level === 'close' ? TRAINING_CLOSE_RANK : TRAINING_POOR_RANK;
  }
  // One more was built than asked for; the weakest highlight route goes now, before Garmin's
  // loops are compared against the kept ones: a loop must not be left out for repeating a
  // route that is not shown.
  // Wishes first: a route that passes none of the wished places goes before any that does.
  // Spread: at least one route that does stays, even when it ranks last.
  const followsWish = (d: Draft) => d.highlights.some(h => wishIds.has(h.id));
  aiDrafts.sort((a, b) => (wishIds.size > 0 && !req.spread ? Number(followsWish(b)) - Number(followsWish(a)) : 0) || rank(b) - rank(a));
  const spare = aiDrafts.splice(req.count);
  if (unroutable > 0 && aiDrafts.length < req.count) {
    const missing = req.count - aiDrafts.length;
    addNotice(`${missing === 1 ? 'One route' : `${missing} routes`} could not be drawn by the routing services, so fewer came back than you asked for.`);
  }
  if (wishIds.size > 0 && req.spread && aiDrafts.length > 0 && !aiDrafts.some(followsWish)) {
    const kept = spare.find(followsWish);
    if (kept) aiDrafts[aiDrafts.length - 1] = kept;
  }

  // Garmin's best loops by highlights, leaving out any that repeat a route already kept and,
  // for gravel and mountain bike, any that is mostly asphalt: Garmin's loops follow where
  // riders of the type ride, and in a flat country that is often the road.
  const drafts: Draft[] = [...aiDrafts];
  const loops = (await garminLoops).sort((a, b) => b.per10Km - a.per10Km);
  stopIfCancelled(signal);
  let shown = 0;
  let checked = 0;
  for (const loop of loops) {
    if (shown >= GARMIN_LOOPS_SHOWN || checked >= GARMIN_LOOPS_CHECKED) break;
    if (drafts.some(d => overlapShare(loop.tour, d.line) > SAME_ROUTE_OVERLAP)) continue;
    // Garmin's loops go where they go: with wishes that come first, only one that passes a
    // wished place is shown.
    if (wishIds.size > 0 && !req.spread && !followsWish(loop)) continue;
    // The round-trip answer carries altitude but no surface; that takes one more call.
    let tour = await finishGarminTour(loop.tour);
    checked++;
    // A gravel or mtb loop whose surface Garmin could not tell is left out too: popular with
    // gravel riders is often asphalt, and nothing here could show it is not. Tested on Garmin's
    // surface first (no Komoot call for a loop that fails it anyway), then again on Komoot's,
    // which is what the card shows: Komoot may see less unpaved than Garmin does.
    const tooPaved = (t: RoutedTour, by: string): boolean => {
      const unpaved = unpavedShare(t);
      if (MIN_UNPAVED_SHARE[req.type] <= 0 || (unpaved !== null && unpaved >= MIN_UNPAVED_SHARE[req.type])) return false;
      logger.info(`[Routes] Garmin loop of ${loop.km.toFixed(1)} km left out: ${unpaved === null ? 'surface unknown' : `${Math.round(unpaved * 100)}% unpaved by ${by} is too little`} for ${config.label}`);
      return true;
    };
    if (tooPaved(tour, 'Garmin')) continue;
    tour = await checkSurface(req.type, tour, komootOk);
    if (tour.surfaceChecked && tooPaved(tour, 'Komoot')) continue;
    drafts.push({ ...loop, tour: { ...tour, garminShare: 1 } });
    shown++;
  }
  logger.info(`[Routes] ${aiDrafts.length} highlight route(s), ${shown} of ${loops.length} Garmin loop(s) kept`);
  if (candidates.length < 3 && drafts.length > 0) {
    addNotice('There are too few Komoot highlights around this start for routes built around them, so only Garmin\'s own loops are shown.');
  }

  if (drafts.length === 0) {
    throw new RouteError(candidates.length < 3 ? 422 : 502, candidates.length < 3
      ? 'There are too few Komoot highlights around this start for that bike type. Try another type, a longer distance or a different start.'
      : 'No route could be built this time. Try again in a moment.');
  }

  drafts.sort((a, b) => rank(b) - rank(a));

  progress = { step: 'naming' };
  const names = await nameDrafts(drafts, req, signal);
  // The last moment to stop: after this the batch replaces the suggestions on screen.
  stopIfCancelled(signal);
  const speed = pavedSpeedKmh(req.type);
  const taken = new Set<string>();
  const routes: NewPlannedRoute[] = drafts.map((d, i) => {
    let name = names[i].name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${names[i].name} ${n}`;
    taken.add(name.toLowerCase());
    return toNewRoute(d, { ...names[i], name }, req, speed);
  });

  // A suggestion being sent to Garmin right now is kept next to the new batch: deleted with the
  // old one, the new course would have no route. The send saves it when the upload succeeds.
  replaceSuggestedRoutes(routes, sendingIds());
  saveRoutePrefs({ ...getRoutePrefs(), last: { start: req.start, distanceKm: req.distanceKm, type: req.type, count: req.count, adventure: req.adventure } });
  // `form` is left alone: the planner saves it as it changes, and the athlete may have changed it
  // while this ran. Writing the request's values here put the old ones back.
  logger.info(`[Routes] ${routes.length} route(s) stored in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${routes.map(r => `"${r.name}" ${r.distanceKm} km, ${r.highlightCount} highlights (${r.source}/${r.router})`).join(' | ')}`);
  return withEstimatesAll(getPlannedRoutes('suggested'));
};

/** A finished loop outside this band around the asked distance is stretched or pulled in (settleDistance()). */
const SETTLE_LOW = 0.95;
const SETTLE_HIGH = 1.08;
const SETTLE_TOLERANCE = 0.05;

/**
 * The last word on distance. The base loop is fitted short on purpose (FIT_AIM) and the
 * turn-offs fill the rest, but when they cannot (too few highlights beside the line, or ones
 * that would bring the rider back over the same road), a quality test came back with 44.6 km
 * for 50 and 48.2 for 60. This holds the finished line with anchors (anchorsOn()), keeps every
 * highlight stop it was built through, and scales the anchors about the start until it fits.
 * The new line is only taken when it is closer to the distance, rides no more road twice and
 * keeps most of the highlights.
 */
const settleDistance = async (
  start: LatLng, fitted: FittedLoop, pool: Highlight[], targetKm: number, ownSport: string, route: Router,
  type: RouteType, avoid: RiddenIndex | null, tilt: Tilt = baseTilt(type)
): Promise<FittedLoop> => {
  const km = fitted.tour.distanceM / 1000;
  if (km >= targetKm * SETTLE_LOW && km <= targetKm * SETTLE_HIGH) return fitted;
  const coords = fitted.tour.coords;
  const anchors = anchorsOn(coords.map(c => [c.lat, c.lng, c.alt] as [number, number, number]), start);
  const along = indexLine(coords);
  const highlightStops = [...fitted.stops.filter(c => c.id > 0), ...fitted.detours.map(h => asCandidate(h, start, ownSport, null))];
  const stops = [...anchors, ...highlightStops]
    .map(c => ({ c, at: along.nearest(c).at }))
    .sort((a, b) => a.at - b.at)
    .map(x => x.c);
  let settled: FittedLoop;
  try {
    // Within 5%, not the fitting's 10%: stopping at the first round inside 10% left a quality
    // test's road routes at 51-58 km for 60, all on the short side.
    settled = await fitAnchors(start, stops, targetKm, Math.max(0.6, Math.min(1.6, targetKm / km)), route, SETTLE_TOLERANCE);
  } catch {
    return fitted;
  }
  const newKm = settled.tour.distanceM / 1000;
  const before = passedHighlights(along, pool, new Set(), ownSport).length;
  const after = passedHighlights(indexLine(settled.tour.coords), pool, new Set(), ownSport).length;
  const better = Math.abs(newKm - targetKm) < Math.abs(km - targetKm)
    && doubledKm(settled.tour.coords) <= doubledKm(coords) + 0.2
    && after >= before * 0.85;
  logger.info(`[Routes] Distance settled: ${km.toFixed(1)} → ${newKm.toFixed(1)} km for ${targetKm}, ${before} → ${after} highlights, ${better ? 'kept' : 'not kept'}`);
  if (better) return { tour: settled.tour, stops: fitted.stops, detours: fitted.detours };
  // Still short and stretching would cost road twice or highlights: a second round of turn-offs
  // reaching further fills the distance instead, under the same rules as the first.
  if (km < targetKm * SETTLE_LOW) {
    // The caller's knobs, so a "more paved" rework does not fill up with turn-offs to sand.
    // A session that wants flowing road keeps its few short turn-offs here too.
    const more = await addDetours(start, fitted, pool, targetKm, type, route, avoid, tilt.flow
      ? { ...tilt, detourShare: 1.0 }
      : { ...tilt, detourShare: 1.0, detourMax: Math.max(10, tilt.detourMax), detourReachM: Math.max(2500, tilt.detourReachM) });
    if (more !== fitted) {
      logger.info(`[Routes] Distance filled with turn-offs: ${km.toFixed(1)} → ${(more.tour.distanceM / 1000).toFixed(1)} km`);
      // addDetours() keeps the earlier turn-offs and returns them with the new ones.
      return more;
    }
  }
  return fitted;
};

/** The unpaved share of a line by its surface per point, or null when it carries none. */
const lineUnpavedShare = (tour: RoutedTour): number | null => {
  if (!tour.surfaceAt) return null;
  const s = surfaceShares(tour);
  return s.unknown > 0.5 ? null : s.gravel + s.trail;
};

/** A gravel or mtb route under this share of the type's wanted unpaved share gets one go at a rougher line. */
const ROUGHEN_BELOW = 0.8;

/**
 * One more try for a gravel or mountain bike loop that came out mostly paved: the same loop,
 * held by anchors and its highlight stops (as in a rework), drawn with the "more unpaved"
 * knobs. A real batch had one of three gravel routes at 30% next to two at 51-56%: its stops
 * lay along a canal, and the base profile kept to the towpath. Taken only when it gains at
 * least 6 points of unpaved, rides no more road twice, keeps 75% of the highlights and stays
 * within the distance band (at 8 points and 80%, gains of 7 and 10 points were thrown away).
 */
const roughen = async (
  start: LatLng, fitted: FittedLoop, pool: Highlight[], targetKm: number, type: RouteType, ownSport: string, rough: Router
): Promise<FittedLoop> => {
  if (type === 'road') return fitted;
  const share = lineUnpavedShare(fitted.tour);
  if (share === null || share >= WANTED_UNPAVED_SHARE[type] * ROUGHEN_BELOW) return fitted;
  const coords = fitted.tour.coords;
  const along = indexLine(coords);
  const stops = [
    ...anchorsOn(coords.map(c => [c.lat, c.lng, c.alt] as [number, number, number]), start),
    ...fitted.stops.filter(c => c.id > 0),
    ...fitted.detours.map(h => asCandidate(h, start, ownSport, null))
  ].map(c => ({ c, at: along.nearest(c).at })).sort((a, b) => a.at - b.at).map(x => x.c);
  let tried: FittedLoop;
  try {
    tried = await fitAnchors(start, stops, targetKm, 1, rough);
  } catch {
    return fitted;
  }
  const newShare = lineUnpavedShare(tried.tour) ?? 0;
  const km = tried.tour.distanceM / 1000;
  const before = passedHighlights(along, pool, new Set(), ownSport).length;
  const after = passedHighlights(indexLine(tried.tour.coords), pool, new Set(), ownSport).length;
  const better = newShare >= share + 0.06
    && doubledKm(tried.tour.coords) <= doubledKm(coords) + 0.2
    && after >= before * 0.75
    && km >= targetKm * SETTLE_LOW && km <= targetKm * SETTLE_HIGH;
  logger.info(`[Routes] Rougher line: unpaved ${Math.round(share * 100)}% → ${Math.round(newShare * 100)}%, ${before} → ${after} highlights, ${km.toFixed(1)} km, ${better ? 'kept' : 'not kept'}`);
  return better ? { tour: tried.tour, stops: fitted.stops, detours: fitted.detours } : fitted;
};

/** Gravel and mtb: a paved stretch at least this long gets one go at an unpaved way around it (metres). */
const PAVED_RUN_MIN_M = 2000;
/** Something else shorter than this inside a paved stretch (a crossing, a bridge) does not end it (metres). */
const PAVED_RUN_GAP_M = 200;
/** At most this many paved stretches per route are tried, the longest first. */
const PAVED_RUNS_TRIED = 2;
/** A way around goes through at most this many unpaved highlights beside the stretch. */
const WAY_AROUND_STOPS = 3;
/** A way around is only taken when it adds at least this much unpaved riding (km). */
const UNPAVED_GAIN_MIN_KM = 0.5;

/** The stretches of a line paved for at least PAVED_RUN_MIN_M, as [fromM, toM], longest first. */
const pavedRuns = (tour: RoutedTour, line: LineIndex): Array<{ fromM: number; toM: number }> => {
  const runs: Array<{ fromM: number; toM: number }> = [];
  if (!tour.surfaceAt) return runs;
  let from = -1;
  let to = -1;
  for (let i = 0; i < tour.coords.length - 1; i++) {
    if (tour.surfaceAt[i] !== 'paved') continue;
    if (from >= 0 && line.along[i] - to > PAVED_RUN_GAP_M) {
      runs.push({ fromM: from, toM: to });
      from = -1;
    }
    if (from < 0) from = line.along[i];
    to = line.along[i + 1];
  }
  if (from >= 0) runs.push({ fromM: from, toM: to });
  return runs.filter(r => r.toM - r.fromM >= PAVED_RUN_MIN_M).sort((a, b) => (b.toM - b.fromM) - (a.toM - a.fromM));
};

/**
 * `tour` with its points iA..iB replaced by `stretch`, which was routed from point iA to point
 * iB. Distance, time and climbing change by what the line gained or lost, as in cutStubs(); a
 * line with any Garmin stretch is left to finish() for its altitude, as crossReference() does.
 */
const spliceTour = (tour: RoutedTour, iA: number, iB: number, stretch: RoutedTour): RoutedTour => {
  const surfacesOf = (t: RoutedTour): SurfaceGroup[] =>
    t.surfaceAt?.length === t.coords.length ? t.surfaceAt : new Array<SurfaceGroup>(t.coords.length).fill('unknown');
  const coords = [...tour.coords.slice(0, iA), ...stretch.coords, ...tour.coords.slice(iB + 1)];
  const own = surfacesOf(tour);
  // A surface belongs to the stretch that starts at its point: the routed piece's last point ends
  // on coords[iB], so the stretch from there on keeps its own surface.
  const surfaceAt = [...own.slice(0, iA), ...surfacesOf(stretch).slice(0, -1), ...own.slice(iB)];
  const oldKm = Math.max(lineKm(tour.coords), 0.001);
  const newKm = lineKm(coords);
  const stretchKm = lineKm(stretch.coords);
  const keptKm = Math.max(0, oldKm - lineKm(tour.coords.slice(iA, iB + 1)));
  const garminShareOf = (t: RoutedTour) => t.garminShare ?? (t.router === 'garmin' ? 1 : 0);
  const komootOnly = tour.router === 'komoot' && stretch.router === 'komoot';
  const before = climbOf(tour.coords);
  const after = climbOf(coords);
  const joined: RoutedTour = {
    ...tour,
    coords,
    surfaceAt,
    distanceM: tour.distanceM * (newKm / oldKm),
    durationS: tour.durationS * (newKm / oldKm),
    elevationUp: !komootOnly ? 0 : before.up > 0 ? tour.elevationUp * (after.up / before.up) : after.up,
    elevationDown: !komootOnly ? 0 : before.down > 0 ? tour.elevationDown * (after.down / before.down) : after.down,
    router: komootOnly ? 'komoot' : 'mixed',
    surfaceChecked: !!tour.surfaceChecked && !!stretch.surfaceChecked,
    trailsChecked: !!tour.trailsChecked && !!stretch.trailsChecked,
    garminShare: Math.round(((garminShareOf(tour) * keptKm + garminShareOf(stretch) * stretchKm) / Math.max(newKm, 0.001)) * 100) / 100,
    // What finish() falls back on when Garmin cannot give the mixed line its altitude: it must be
    // this line, or the route would quietly go back to the old one while listing the new stops.
    // Komoot's own line through the stretch spliced into a Komoot line is that; anything else has
    // none, and Garmin's stretches then stay without altitude.
    komootVariant: komootOnly ? undefined
      : tour.router === 'komoot' && stretch.komootVariant && endsMeet(stretch.komootVariant, tour.coords[iA], tour.coords[iB])
        ? spliceTour(tour, iA, iB, stretch.komootVariant) : undefined
  };
  joined.surfaces = surfaceShares(joined);
  // Where the new stretch leaves or rejoins the line, it can turn on the spot.
  return cutStubs(joined);
};

/**
 * A gravel or mountain bike loop that is unpaved enough on the whole can still ride kilometres
 * of straight asphalt in one go, with gravel a few hundred metres to the side. roughen() does not
 * look (it judges the whole loop), the AI never saw those highlights (too quiet to be offered),
 * and every router took the direct road between two stops. A real gravel loop rode 3.5 km of
 * asphalt out of Tilburg at 46% unpaved overall; the athlete moved it onto two gravel strips
 * beside it for 0.45 km more.
 *
 * So the longest paved stretches (PAVED_RUN_MIN_M and up) are routed once more, through the
 * unpaved-looking highlights (looksUnpaved()) within turn-off reach of them, keeping every stop
 * on the stretch. Only that stretch changes. Taken when it adds UNPAVED_GAIN_MIN_KM of unpaved
 * riding, every kilometre more buys at least one off the asphalt, the line is worth no less
 * (highlights, surface, known road as in addDetours()), rides no more road twice, and stays in
 * the distance band (or no further outside it than it was). With more than one highlight, the
 * best one alone is tried when all of them together are not taken.
 */
const offTheAsphalt = async (
  start: LatLng, fitted: FittedLoop, pool: Highlight[], targetKm: number, type: RouteType, ownSport: string, route: Router,
  avoid: RiddenIndex | null, tilt: Tilt
): Promise<FittedLoop> => {
  if (type === 'road' || tilt.unpavedKm <= 0 || !fitted.tour.surfaceAt) return fitted;
  const chosen: Highlight[] = [...fitted.stops.filter(c => c.id > 0), ...fitted.detours];
  const chosenIds = new Set(chosen.map(h => h.id));
  const worth = (tour: RoutedTour, line: LineIndex) =>
    passedHighlights(line, pool, chosenIds, ownSport).reduce((sum, h) => sum + highlightValue(h, ownSport), 0)
    + tilt.unpavedKm * unpavedKmOf(tour)
    - (avoid ? FAMILIAR_KM_COST * familiarKm(line, avoid) : 0);

  // Measured as finish() will leave it: a stub still in the line is cut there anyway, and must not
  // be credited to a way around because spliceTour() happened to cut it along with its joins.
  let tour = cutStubs(fitted.tour);
  let line = indexLine(tour.coords);
  const added: Highlight[] = [];
  /** The middle of every stretch tried, so it is not tried again after positions have moved. */
  const tried: LatLng[] = [];
  for (let round = 0; round < PAVED_RUNS_TRIED; round++) {
    // Found again on the current line each round: a way around taken moves the positions after
    // it, and the stubs cut at its joins can move those before it.
    const run = pavedRuns(tour, line).find(r => !tried.some(p => {
      const near = line.nearest(p);
      return near.metres <= 30 && near.at >= r.fromM && near.at <= r.toM;
    }));
    if (!run) break;
    tried.push(line.pointAt((run.fromM + run.toM) / 2));

    const passedIds = new Set(passedHighlights(line, pool, chosenIds, ownSport).map(h => h.id));
    const options = pool
      .filter(h => looksUnpaved(h) && !chosenIds.has(h.id) && !passedIds.has(h.id) && line.mayBeWithin(h, tilt.detourReachM))
      .filter(h => distanceKm(start, h) > 0.3 && h.lengthM / 1000 <= targetKm * 0.15)
      .map(h => ({ h, near: line.nearest(h) }))
      .filter(o => o.near.metres <= tilt.detourReachM && o.near.at >= run.fromM && o.near.at <= run.toM)
      .sort((a, b) => highlightValue(b.h, ownSport) / Math.max(0.3, b.near.metres / 1000) - highlightValue(a.h, ownSport) / Math.max(0.3, a.near.metres / 1000));
    const picked: typeof options = [];
    for (const option of options) {
      if (picked.length >= WAY_AROUND_STOPS) break;
      if (picked.some(p => distanceKm(p.h, option.h) <= 0.6)) continue;
      picked.push(option);
    }
    if (picked.length === 0) continue;

    let iA = 0;
    while (iA + 1 < tour.coords.length && line.along[iA + 1] <= run.fromM) iA++;
    let iB = tour.coords.length - 1;
    while (iB - 1 > iA && line.along[iB - 1] >= run.toM) iB--;
    // Each highlight's points stay together and in their own order (a segment end to end), placed
    // by the first of them, as addDetours() slots its turn-offs in.
    const placed = (points: LatLng[]) => ({ points, at: line.nearest(points[0]).at });
    // The stops on the stretch stay on it.
    const kept = chosen.map(h => throughPoints(h, line).filter(p => {
      const near = line.nearest(p);
      return near.metres <= 300 && near.at > line.along[iA] && near.at < line.along[iB];
    })).filter(points => points.length > 0).map(placed);
    const tries = picked.length > 1 ? [picked, picked.slice(0, 1)] : [picked];
    const baseWorth = worth(tour, line);
    const baseUnpaved = unpavedKmOf(tour);
    const baseDoubled = doubledKm(tour.coords);
    const baseKm = tour.distanceM / 1000;
    for (const through of tries) {
      const points = [...kept, ...through.map(o => placed(throughPoints(o.h, line)))]
        .sort((a, b) => a.at - b.at)
        .flatMap(g => g.points);
      let stretch: RoutedTour;
      try {
        stretch = await route([tour.coords[iA], ...points, tour.coords[iB]]);
      } catch (err: any) {
        logger.warn(`[Routes] Off the asphalt: could not be routed (${err.message})`);
        break;
      }
      // Spliced in between two points of the line, so it must start and end on them.
      if (!endsMeet(stretch, tour.coords[iA], tour.coords[iB])) {
        logger.info('[Routes] Off the asphalt: the way around does not start or end on the line, not kept');
        continue;
      }
      const next = spliceTour(tour, iA, iB, stretch);
      const nextLine = indexLine(next.coords);
      const km = next.distanceM / 1000;
      const gain = unpavedKmOf(next) - baseUnpaved;
      const extra = km - baseKm;
      const better = gain >= UNPAVED_GAIN_MIN_KM
        && extra <= gain
        && worth(next, nextLine) >= baseWorth
        && doubledKm(next.coords) <= baseDoubled + 0.2
        && (km <= targetKm * SETTLE_HIGH || km <= baseKm)
        && (km >= targetKm * SETTLE_LOW || km >= baseKm);
      logger.info(`[Routes] Off the asphalt: ${((run.toM - run.fromM) / 1000).toFixed(1)} km paved from km ${(run.fromM / 1000).toFixed(1)}, around via ${through.map(o => o.h.name.replace(/\s+/g, ' ').slice(0, 30)).join(', ')}: unpaved ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} km, ${extra >= 0 ? '+' : ''}${extra.toFixed(1)} km, ${better ? 'kept' : 'not kept'}`);
      if (!better) continue;
      tour = next;
      line = nextLine;
      added.push(...through.map(o => o.h));
      through.forEach(o => chosenIds.add(o.h.id));
      break;
    }
  }
  return added.length === 0 ? fitted : { tour, stops: fitted.stops, detours: [...fitted.detours, ...added] };
};

/** A rework holds the route's shape with a point on its line about this often (km). */
const ANCHOR_EVERY_KM = 7;

/**
 * Points on a stored line, evenly spread, as stops the router has to pass. They carry negative
 * ids: no highlight has one, so nothing counts them as a highlight passed.
 */
const anchorsOn = (geometry: PlannedRoute['geometry'], start: LatLng): Candidate[] => {
  const coords = geometry.map(([lat, lng]) => ({ lat, lng }));
  const line = indexLine(coords);
  const total = line.along[line.along.length - 1];
  const count = Math.max(3, Math.min(10, Math.round(total / 1000 / ANCHOR_EVERY_KM)));
  return Array.from({ length: count }, (_, i) => {
    const p = line.pointAt((total * (i + 1)) / (count + 1));
    return {
      id: -(i + 1), name: '', sport: '', kind: 'point' as const, lat: p.lat, lng: p.lng, start: p, end: p,
      lengthM: 0, rank: 0, imageUrl: null,
      distKm: distanceKm(start, p), sector: sectorOf(bearingDeg(start, p)), own: false, nearby: 0, ridden: 0, rough: false
    };
  });
};

/** An anchor moved towards (scale < 1) or away from (scale > 1) the start. Highlights stay put. */
const scaledStop = (start: LatLng, c: Candidate, scale: number): Candidate => {
  if (c.id > 0 || scale === 1) return c;
  const p = { lat: start.lat + (c.lat - start.lat) * scale, lng: start.lng + (c.lng - start.lng) * scale };
  return { ...c, ...p, start: p, end: p, distKm: distanceKm(start, p) };
};

/**
 * The route along its anchors, in their order (they are the old route's order, not a new
 * shortest loop), scaled about the start until the distance fits. A new profile takes other
 * roads between the same anchors, so the ride stays recognisably the same one.
 */
const fitAnchors = async (
  start: LatLng, stops: Candidate[], targetKm: number, initialScale: number, route: Router, tolerance = DISTANCE_TOLERANCE
): Promise<FittedLoop> => {
  let scale = initialScale;
  let current = [...stops];
  let best: (FittedLoop & { cost: number }) | null = null;
  for (let round = 0; round < 5; round++) {
    const placed = current.map(c => scaledStop(start, c, scale));
    const points = toWaypoints(start, placed);
    let tour: RoutedTour;
    try {
      tour = await route(points);
    } catch (err) {
      if (!best) throw err;
      break;
    }
    const km = tour.distanceM / 1000;
    const doubled = doubledKm(tour.coords);
    const cost = Math.abs(km - targetKm) + RETRACE_COST * doubled;
    if (!best || cost < best.cost) best = { tour, stops: placed, detours: [], cost };
    logger.info(`[Routes] Anchor round ${round + 1}: scale ${scale.toFixed(2)}, ${km.toFixed(1)} km (target ${targetKm.toFixed(1)}), ${doubled.toFixed(1)} km of the same road twice`);
    // Road ridden twice: the anchors on that stretch are what pins the line to it (a "more
    // unpaved" rework came back with 4.1 km twice). They go, and the rest is routed again.
    if (doubled > 0.2) {
      const line = indexLine(tour.coords);
      const at = waypointIndices(tour.coords, points).map(i => line.along[i]);
      const sticks = sticksOf(tour.coords).filter(st => st.toM - st.fromM >= SAME_ROAD_OK_M);
      const pinned = new Set<number>();
      points.forEach((p, i) => {
        if (p.stopId !== undefined && p.stopId < 0 && sticks.some(st => at[i] >= st.fromM - 100 && at[i] <= st.backToM + 100)) pinned.add(p.stopId);
      });
      const anchorsLeft = current.filter(c => c.id < 0 && !pinned.has(c.id)).length;
      if (pinned.size > 0 && anchorsLeft >= 3) {
        current = current.filter(c => !pinned.has(c.id));
        continue;
      }
    }
    if (Math.abs(km - targetKm) / targetKm <= tolerance) break;
    // A loop's length grows roughly with its radius.
    scale *= Math.max(0.6, Math.min(1.6, targetKm / km));
  }
  return { tour: best!.tour, stops: best!.stops, detours: [] };
};

/** What the AI made of a custom wish, already checked against what the planner can do. */
interface WishPlan {
  change: 'unpaved' | 'paved' | 'highlights' | 'none';
  distanceKm: number | null;
  include: number[];
  avoid: number[];
  summary: string;
}

/**
 * A custom rework's wish ("via the Regte Heide", "around 40 km, more forest"), turned into the
 * knobs a rework has: a change of profile, a distance, highlights to go through or leave out.
 * The AI reads the words and the names; code checks every id and number it returns and does the
 * rest, as everywhere in the planner. Without an answer the wish cannot be read, and the rework
 * says so instead of guessing.
 */
const interpretWish = async (original: PlannedRoute, wish: string, candidates: Candidate[]): Promise<WishPlan & { aiFallback: AiFallback | null }> => {
  const s = original.surfaces;
  const unpaved = s ? Math.round(((s.gravel ?? 0) + (s.trail ?? 0)) * 100) : null;
  const passed = original.highlights.map(h => `${h.id} | ${h.name.replace(/\s+/g, ' ')} | km ${h.atKm.toFixed(1)}`).join('\n');
  // Where the route goes, in the compass words the HIGHLIGHTS list is grouped by: the prompt
  // promises it, and a wish like "more to the north" cannot be read without it.
  let far = { lat: original.start.lat, lng: original.start.lng };
  let farKm = 0;
  for (const [lat, lng] of original.geometry) {
    const d = distanceKm(original.start, { lat, lng });
    if (d > farKm) { farKm = d; far = { lat, lng }; }
  }
  const heading = farKm > 0.5
    ? `, heads out to the ${SECTOR_NAMES[sectorOf(bearingDeg(original.start, far))].toLowerCase()} (farthest point ${farKm.toFixed(1)} km from the start)`
    : '';
  const routeText = [
    `${ROUTE_TYPES[original.type].label}, ${original.distanceKm.toFixed(1)} km${unpaved !== null ? `, ${unpaved}% unpaved` : ''}, ${original.elevationUp} m climbing${heading}`,
    `HIGHLIGHTS IT PASSES (${original.highlights.length}):`,
    passed || '- none'
  ].join('\n');
  const prompt = renderPrompt('routes/rework-request', {
    ROUTE: routeText,
    HIGHLIGHT_COUNT: candidates.length,
    HIGHLIGHTS: formatCandidates(candidates, false, original.type !== 'road'),
    WISH: wish.replace(/\s+/g, ' ')
  });
  logger.info(`[Routes] Rework wish prompt (${prompt.length} chars), wish: ${wish}`);
  let readBy: string | null = null;
  let failedBefore: AiFailure[] = [];
  const answer = await generateJson('Route rework', REWORK_SYSTEM_INSTRUCTION, prompt, {
    temperature: 0.3, maxOutputTokens: 2048, stepMs: SELECT_STEP_MS, onModel: (m, before) => { readBy = m; failedBefore = before; },
    repair: raw => raw.replace(/\[\s*id\s*(\d+)\s*\]/gi, '$1').replace(/\bid\s+(\d+)/gi, '$1')
  });
  logger.info(`[Routes] Rework wish answer: ${JSON.stringify(answer)}`);
  const known = new Set([...candidates.map(c => c.id), ...original.highlights.map(h => h.id)]);
  const ids = (v: unknown, max: number) => (Array.isArray(v) ? v : []).map(Number).filter(id => known.has(id)).slice(0, max);
  const change = ['unpaved', 'paved', 'highlights'].includes(answer?.change) ? answer.change : 'none';
  const km = Number(answer?.distanceKm);
  return {
    change,
    distanceKm: Number.isFinite(km) && km >= MIN_DISTANCE_KM && km <= MAX_DISTANCE_KM ? Math.round(km) : null,
    include: ids(answer?.include, 6),
    avoid: ids(answer?.avoid, 12),
    summary: typeof answer?.summary === 'string' && answer.summary.trim() ? answer.summary.trim().slice(0, 300) : 'Reworked as asked.',
    aiFallback: aiFallbackOf(readBy, failedBefore)
  };
};

/**
 * One route again, with one thing changed: more unpaved, more paved, more highlights, shorter
 * or longer. It holds the route's shape with anchors on its line (anchorsOn()) and lets the
 * adjusted knobs choose the roads between them: the cross-referencing and the detours run
 * again, then one naming call. For "more highlights" the stops the route was built around are
 * kept too. Shorter and longer move the anchors towards or away from the start.
 *
 * The first version rebuilt the route from its one or two chosen highlights alone. With a
 * rougher profile those turned into dead ends, were taken out one by one, and "more unpaved"
 * on a 52 km loop came back as a different 31 km one. A suggestion is replaced in place; a
 * saved route is kept and the new version comes in as a suggestion next to it.
 */
const runRework = async (
  id: number, adjust: RouteAdjustment, adventure: boolean, wish: string | null
): Promise<{ route: PlannedRoute; summary: string | null; unchanged?: boolean }> => {
  const original = getPlannedRoute(id);
  if (!original) throw new RouteError(404, 'Route not found.');
  if (adjust === 'custom' && !wish) throw new RouteError(400, 'Say what you would like different.');
  let tilt = tiltFor(original.type, adjust);
  const baseKm = original.targetKm ?? original.distanceKm;
  const req: RouteRequest = {
    start: { lat: original.start.lat, lng: original.start.lng, label: original.start.label },
    type: original.type,
    distanceKm: Math.round(Math.max(MIN_DISTANCE_KM, Math.min(MAX_DISTANCE_KM, baseKm * tilt.distanceScale))),
    count: 1, wishes: null, adventure, routing: routingPref()
  };
  // A route made for a session stays made for it. While that session is still to ride, the
  // rework is held against it (ranking, the AI's TRAINING line); the athlete's adjustment keeps
  // its own knobs, it is what they asked for.
  if (original.forSession) {
    const session = nextSession(original.forDate);
    if (session && session.type === original.forSession) req.training = trainingTarget(original.type, getStoredActivities(), session);
  }
  const startedAt = Date.now();
  const prepared = await prepare(req, tilt, id);
  const { ownSport, avoid, measured, routerFor, finish, komootOk } = prepared;
  let { pool, candidates, route } = prepared;

  // Custom: the AI reads the wish and picks the knobs; from here on it is an ordinary rework.
  let plan: (WishPlan & { aiFallback: AiFallback | null }) | null = null;
  if (adjust === 'custom' && wish) {
    progress = { step: 'ai' };
    try {
      plan = await interpretWish(original, wish, candidates);
    } catch (err: any) {
      logger.warn(`[Routes] Rework wish not read: ${err.response?.data?.error?.message ?? err.message}`);
      throw new RouteError(502, err.response?.status === 429
        ? 'The AI quota is used up for now, so the wish could not be read. The other rework options still work.'
        : 'The AI did not answer, so the wish could not be read. Try again in a moment.');
    }
    // A wish the planner cannot act on ("avoid busy roads") changes nothing: the route stays as
    // it is and the AI's sentence says why. It used to be drawn again anyway.
    if (plan.change === 'none' && plan.distanceKm == null && plan.include.length === 0 && plan.avoid.length === 0) {
      logger.info(`[Routes] Rework wish changes nothing: ${plan.summary}`);
      return { route: withEstimates(original), summary: plan.summary, unchanged: true };
    }
    if (plan.change !== 'none') tilt = tiltFor(original.type, plan.change);
    if (plan.distanceKm) req.distanceKm = plan.distanceKm;
    if (plan.avoid.length > 0) {
      const gone = new Set(plan.avoid);
      pool = pool.filter(h => !gone.has(h.id));
      candidates = candidates.filter(c => !gone.has(c.id));
    }
    route = routerFor(tilt);
  }

  const anchors = anchorsOn(original.geometry, req.start);
  // "More highlights" and "Longer" keep what the route was built around; the others are free to
  // leave a highlight that no longer suits them (a gravel path, for "more paved").
  const byId = new Map(pool.map(h => [h.id, h]));
  // Longer keeps them too: anchors scaled outward alone left the highlight areas behind (31 → 17).
  // A custom wish keeps them unless it named them to avoid, and adds what it asked to include.
  const kept = adjust === 'highlights' || adjust === 'longer' || adjust === 'shorter' || adjust === 'custom'
    ? original.highlights.filter(h => h.chosen && byId.has(h.id)).map(h => ({ c: asCandidate(byId.get(h.id)!, req.start, ownSport, avoid), at: h.atKm }))
    : [];
  const included = (plan?.include ?? []).filter(i => !kept.some(k => k.c.id === i)).map(i => byId.get(i)).filter((h): h is Highlight => !!h);
  // Anchors near a highlight to avoid would pin the line to it.
  const avoided = (plan?.avoid ?? []).map(i => original.highlights.find(h => h.id === i)).filter((h): h is RouteHighlight => !!h);
  const anchorsKept = anchors.filter(a => !avoided.some(h => distanceKm(a, h) < 0.8));
  const along = indexLine(original.geometry.map(([lat, lng]) => ({ lat, lng })));
  // Over the stop limit, anchors and kept highlights are both thinned evenly along the line:
  // cutting the sorted list short would drop the last part of the route's shape and leave it
  // free to wander. "Chosen" includes every turn-off, so a rich route can hold more highlights
  // than the limit on its own; at least three anchors always stay to hold the shape.
  const stopLimit = MAX_STOPS + 4;
  const evenly = <T>(list: T[], n: number): T[] =>
    n >= list.length ? list : Array.from({ length: Math.max(0, n) }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / n)]);
  const thinned = evenly(anchorsKept, Math.min(anchorsKept.length, Math.max(3, stopLimit - kept.length)));
  const keptThinned = evenly([...kept].sort((a, b) => a.at - b.at), stopLimit - thinned.length);
  const stops = [
    ...thinned.map(c => ({ c, at: along.nearest(c).at / 1000 })),
    ...keptThinned
  ].sort((a, b) => a.at - b.at).map(x => x.c);
  logger.info(`[Routes] Rework of "${original.name}" (${adjust}): ${anchors.length} anchors + ${kept.length} highlights, Komoot ${tilt.komootSport}, Garmin ${tilt.garminType}, unpaved km worth ${tilt.unpavedKm}, ${req.distanceKm} km`);

  progress = { step: 'routing', done: 0, total: 1 };
  // Longer and shorter: the generation's own fitting, from the stops the route was built around,
  // adding or dropping highlights until the new distance fits. Scaling anchors outward made a
  // "longer" 55 km for 63 and left the highlight areas behind.
  // A custom wish that adds places or changes the distance is a reshape, not a redraw: fitted
  // like a generated loop from the kept stops plus the ones it asked for.
  const reshape = adjust === 'custom' && (included.length > 0 || (plan?.distanceKm != null && Math.abs(plan.distanceKm - baseKm) / baseKm > 0.08));
  const resize = ((adjust === 'longer' || adjust === 'shorter') && kept.length >= 2) || reshape;
  const resizeStops = [...kept.map(k => k.c), ...included.map(h => asCandidate(h, req.start, ownSport, avoid))];
  let loop = resize && resizeStops.length >= 2
    ? await fitLoop(req.start, resizeStops, candidates, req.distanceKm * tilt.fitAim, route)
    : await fitAnchors(req.start, stops, req.distanceKm * tilt.fitAim, tilt.distanceScale, route);
  // A refitted loop that rides the same road twice gets the anchor path as a second opinion,
  // with the wish's places added as stops; the cleaner one goes on. A "40 km, more forest"
  // wish came back with 5.9 km twice on the rough profile's dead-end tracks.
  if (resize && doubledKm(loop.tour.coords) > 1) {
    const withIncluded = [...stops, ...included.map(h => asCandidate(h, req.start, ownSport, avoid))]
      .map(c => ({ c, at: along.nearest(c).at })).sort((a, b) => a.at - b.at).map(x => x.c);
    const second = await fitAnchors(req.start, withIncluded, req.distanceKm * tilt.fitAim, tilt.distanceScale, route).catch(() => null);
    if (second && doubledKm(second.tour.coords) < doubledKm(loop.tour.coords)) {
      logger.info(`[Routes] Rework: the anchor path rides less road twice (${doubledKm(second.tour.coords).toFixed(1)} against ${doubledKm(loop.tour.coords).toFixed(1)} km), taken`);
      loop = second;
    }
  }
  const detoured = await addDetours(req.start, loop, pool, req.distanceKm, req.type, route, avoid, tilt);
  // More highlights: a second round of turn-offs on the first. One round added two to a loop
  // of 28; each round stops where the next turn-off would bring the rider back over a road.
  // addDetours() keeps the first round's turn-offs as stops and returns them with the new ones.
  const widened = adjust === 'highlights'
    ? await addDetours(req.start, detoured, pool, req.distanceKm, req.type, route, avoid, { ...tilt, detourShare: tilt.detourShare + 0.04 })
    : detoured;
  const settled = await settleDistance(req.start, widened, pool, req.distanceKm, ownSport, route, req.type, avoid, tilt);
  // A gravel or mtb route the athlete did not ask to make more paved gets the same second
  // chance at a rougher line as a generated one: a "shorter" loop pulled in towards town
  // dropped from 41% to 26% unpaved.
  const fitted = adjust === 'paved' || plan?.change === 'paved' ? settled
    : await offTheAsphalt(req.start,
      await roughen(req.start, settled, pool, req.distanceKm, req.type, ownSport, routerFor(tiltFor(req.type, 'unpaved'))),
      pool, req.distanceKm, req.type, ownSport, route, avoid, tilt);
  const tour = await checkSurface(req.type, await finish(fitted.tour), komootOk);
  // The new line is the planner's own, whoever drew the original: a Garmin loop or an imported
  // route reworked is a highlight route (stops chosen in code), not Garmin's loop or "Imported
  // from Garmin / a GPX file", which the card would say. An AI route stays one: its stops were the AI's.
  const draft = {
    ...makeDraft(original.source === 'garmin' || original.source === 'import' ? 'highlights' : original.source, tour, pool,
      new Set([...fitted.stops, ...fitted.detours].map(s => s.id)), ownSport, measured),
    via: [...fitted.stops, ...fitted.detours],
    // A wish read by a fallback model says so; otherwise the route keeps what its highlights were picked by.
    aiFallback: plan?.aiFallback ?? original.aiFallback ?? null
  };
  logger.info(`[Routes] Rework done: ${draft.km.toFixed(1)} km on ${tour.router}, ${draft.highlights.length} highlights (quality ${draft.quality.toFixed(1)}), unpaved ${Math.round(((tour.surfaces.gravel + tour.surfaces.trail) || 0) * 100)}% (was ${Math.round(((original.surfaces?.gravel ?? 0) + (original.surfaces?.trail ?? 0)) * 100)}%)`);

  progress = { step: 'naming' };
  const [naming] = await nameDrafts([draft], req);
  // The session link stays even when that session has gone meanwhile (the card says what it was made for).
  const next = { ...toNewRoute(draft, naming, req, pavedSpeedKmh(req.type)), forSession: original.forSession ?? null, forDate: original.forDate ?? null };
  let resultId = id;
  if (original.status !== 'suggested' || !rewriteSuggestedRoute(id, next)) resultId = addSuggestedRoute(next);
  logger.info(`[Routes] Rework stored in ${((Date.now() - startedAt) / 1000).toFixed(1)}s as route ${resultId}`);
  const stored = getPlannedRoute(resultId);
  if (!stored) throw new RouteError(500, 'The reworked route could not be stored.');
  return { route: withEstimates(stored), summary: plan?.summary ?? null };
};

// ── Editing a route by hand ──────────────────────────────────────────────────

/**
 * Every version of a route's line this session, for undo and redo: `undo` holds the versions
 * before the current one (newest last), `redo` the ones undone since. A new edit clears `redo`,
 * as in any editor. In memory, lost on restart.
 */
interface EditHistory { undo: LineVersion[]; redo: LineVersion[] }
const editHistory = new Map<number, EditHistory>();
/** At most this many steps back per route. */
const EDIT_HISTORY_MAX = 50;

const historyOf = (id: number): EditHistory => {
  let h = editHistory.get(id);
  if (!h) { h = { undo: [], redo: [] }; editHistory.set(id, h); }
  return h;
};

/**
 * A line version as undo and redo hold it. `start` goes along: a reversed one-way route starts at
 * its other end, and undoing the reverse must put the start back too. Stored by updateRouteLine()
 * when it is given; an update without it keeps the stored start.
 */
type LineVersion = RouteLineUpdate;

const lineOf = (route: PlannedRoute): LineVersion => ({
  start: { lat: route.start.lat, lng: route.start.lng, label: route.start.label ?? null },
  geometry: route.geometry, distanceKm: route.distanceKm, elevationUp: route.elevationUp, elevationDown: route.elevationDown,
  surfaces: route.surfaces, highlights: route.highlights, highlightCount: route.highlightCount,
  highlightsPer10Km: route.highlightsPer10Km, garminCourseId: route.garminCourseId, garminSyncedAt: route.garminSyncedAt,
  newShare: route.newShare, waypoints: route.waypoints ?? [], surfaceLine: route.surfaceLine,
  surfaceChecked: route.surfaceChecked, trailsChecked: route.trailsChecked, router: route.router, garminShare: route.garminShare
});

/**
 * "New to you" for an edited line: measured again against the ridden tracks and the other saved
 * routes, as a generated route is. Kept as it was when no tracks are stored (the figure is only
 * a fact once they are).
 */
const editedNewShare = (route: PlannedRoute, coords: LatLng[]): number | null => {
  if (getTrackedActivityIds().size === 0) return route.newShare;
  const others = getPlannedRoutes('saved').filter(r => r.id !== route.id)
    .map(r => r.geometry.map(([lat, lng]): [number, number] => [lat, lng]));
  const known = buildRiddenIndex(route.start, Math.max(route.distanceKm, route.targetKm ?? 0) * REACH_SHARE + 5, others);
  return known ? newShareOf(indexLine(coords), known) : route.newShare;
};

/** What can be undone and redone for a route. */
export const editState = (id: number): { canUndo: boolean; canRedo: boolean } => {
  const h = editHistory.get(id);
  return { canUndo: !!h?.undo.length, canRedo: !!h?.redo.length };
};

/**
 * Drop a route's history: once the edited line is sent to Garmin (an undo would put back the
 * old course link and orphan the new course) or the route is deleted.
 */
export const forgetRouteEdit = (id: number): void => { editHistory.delete(id); waypointCache.delete(id); setRouteEditBase(id, null); };

/**
 * An edit session: changes are written as they are made (each one is routed against the line
 * as it is), but count only once confirmed. The first change of a session keeps the line as it
 * was (`editBase`, stored, so a restart mid-edit loses nothing); Done drops it, Cancel writes it
 * back. Sending the route to Garmin confirms the edit (forgetRouteEdit()).
 */
const beginRouteEdit = (route: PlannedRoute): void => {
  if (getRouteEditBase(route.id) === null) setRouteEditBase(route.id, JSON.stringify(lineOf(route)));
};

/** Done: the edited line is the route now. */
export const finishRouteEdit = (id: number): void => setRouteEditBase(id, null);

/** Saved routes whose edit was neither confirmed nor cancelled (a reload or restart mid-edit). */
export const pendingRouteEdits = (): number[] => routesBeingEdited();

/**
 * Cancel: the line as it was before the session's first change, its Garmin course link included
 * (the course is still that line). The session's undo steps go with it.
 */
/**
 * `putBack` false: nothing was kept to put back (no change made, or the edit was already
 * confirmed, e.g. by sending the route to Garmin), so the line stays as it is.
 */
export const cancelRouteEdit = (id: number): { route: PlannedRoute; putBack: boolean } => {
  if (reshaping === id) throw new RouteError(409, 'A change is still being routed.');
  if (sending.has(id)) throw new RouteError(409, 'This route is being sent to Garmin.');
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(404, 'Route not found.');
  const base = getRouteEditBase(id);
  let putBack = false;
  if (base !== null) {
    let version: LineVersion | null = null;
    try { version = JSON.parse(base); } catch { /* unreadable: nothing to put back */ }
    if (version?.geometry?.length) {
      updateRouteLine(id, version);
      putBack = true;
      logger.info(`[Routes] Edit of "${route.name}" cancelled: line put back as it was`);
    }
  }
  editHistory.delete(id);
  waypointCache.delete(id);
  setRouteEditBase(id, null);
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(404, 'Route not found.');
  return { route: withEstimates(stored), putBack };
};

/**
 * One router's line for the bike type through the points, the other's when the first fails:
 * Garmin's popularity routing first when Garmin is preferred (the default), Komoot's first
 * otherwise ("both" too: that is how edits always worked). With `fixedEnds` the line is spliced between two points of a kept line, so
 * it must start and end on them (endsMeet()): a router that snapped either end to another road
 * would leave a straight jump between the kept line and the new stretch. The other router is
 * then asked too (one may run where the other will not go), and a RouteError says so when
 * neither meets. Without a Garmin session Komoot draws it alone.
 */
const routeStretch = async (type: RouteType, points: LatLng[], fixedEnds = false, routing = routingPref()): Promise<RoutedTour> => {
  const first = points[0];
  const last = points[points.length - 1];
  const garminUp = await garminRoutingAvailable();
  const komoot = { name: 'Komoot', draw: () => routeThrough(ROUTE_TYPES[type].komootSport, points) };
  const garmin = { name: 'Garmin', draw: async () => finishGarminTour(await garminRouteThrough(type, points)) };
  const order = !garminUp ? [komoot] : routing === 'garmin' ? [garmin, komoot] : [komoot, garmin];
  let firstErr: any = null;
  let missed = false;
  for (const [i, router] of order.entries()) {
    const next = order[i + 1] ? `, trying ${order[i + 1].name}` : '';
    try {
      const tour = await router.draw();
      // Komoot's surface for a stretch Garmin drew, so the edited line keeps its singletrack.
      if (!fixedEnds || endsMeet(tour, first, last)) return checkSurface(type, tour);
      missed = true;
      logger.warn(`[Routes] Edit: ${router.name}'s stretch does not start or end on the line${next}`);
    } catch (err: any) {
      firstErr ??= err;
      logger.warn(`[Routes] Edit: ${router.name} did not route (${err.message})${next}`);
    }
  }
  // Every router failed outright: the first one's error says why. One that routed but missed the
  // line: the athlete can place the point differently.
  if (!missed) throw firstErr;
  throw new RouteError(422, 'The new stretch could not be joined to the route on a road you can ride here. Try placing the point a little differently.');
};

/** A new stretch spliced between two points of a kept line may start and end this far from them (metres). */
const SPLICE_GAP_M = 25;

/** Whether a routed stretch starts at `from` and ends at `to`, within SPLICE_GAP_M. */
const endsMeet = (stretch: RoutedTour, from: LatLng, to: LatLng): boolean =>
  stretch.coords.length > 1
  && distanceKm(stretch.coords[0], from) * 1000 <= SPLICE_GAP_M
  && distanceKm(stretch.coords[stretch.coords.length - 1], to) * 1000 <= SPLICE_GAP_M;

/**
 * A hand edit: the line grabbed at `from` and dropped at `to` (a new via point between the two
 * around it), via point `moveIndex` moved to `to`, or via point `removeIndex` taken out (the
 * line then goes the router's way from the point before it to the point after it, as Garmin's
 * course editor does on delete). Only the stretch between the neighbouring
 * via points is routed again; the rest of the line stays exactly as it was. The dropped point
 * is the athlete's choice and no rule is applied to it. Distance, climbing, surface and the
 * highlights passed are measured again; the name and description stay. A course in Garmin is
 * now the old version, so the link to it is dropped and the route can be sent again.
 */
export interface RouteEditChange { from?: LatLng; moveIndex?: number; removeIndex?: number; to?: LatLng; insertAt?: LatLng }

/** A new point closer than this to an existing one is refused: two handles on one spot (metres). */
const VIA_INSERT_MIN_M = 25;

/** A U-turn this close to a via point where the new stretch joins the old line is cut (metres). */
const JOIN_TURN_M = 150;
/** A cut span passing this close to a via point holds it, and is not cut (metres; the line is thinned to 4 m). */
const PIN_ON_LINE_M = 20;
/** Step along a span when looking for a via point on it (metres). */
const PIN_SCAN_STEP_M = 10;

const runReshape = async (id: number, change: RouteEditChange): Promise<PlannedRoute> => {
  const original = getPlannedRoute(id);
  if (!original) throw new RouteError(404, 'Route not found.');
  beginRouteEdit(original);
  const coords = original.geometry.map(([lat, lng, alt]) => ({ lat, lng, alt }));
  const line = indexLine(coords);
  const total = line.along[line.along.length - 1];
  // No point to route through when one is removed.
  const to = change.removeIndex != null ? null : change.to ?? null;

  // The route hangs on its via points, as in Garmin's course editor: only the stretch between
  // the two around the change is routed again, and those two stay exactly where they are. The
  // first version cut the line 1.5 km either side of the grab instead, mid-road, and a drop
  // "behind" such a cut sent the new stretch back up the road it had come along.
  // Placed exactly as the handles were (same order, same forward search), so `moveIndex` is
  // the handle the athlete grabbed, also on a road ridden out and back.
  // Located, not filled again: a gap that crossed VIA_MAX_GAP_M by rounding would add a point
  // and shift every index after it.
  const via = locateVias(line, routeWaypoints(original).map(([lat, lng]) => ({ lat, lng })))
    .map(v => ({ lat: v.p.lat, lng: v.p.lng, at: v.at }));
  // A point added on the line by a click: the line stays exactly as it is, it only gets one more
  // handle to steer the stretch between its neighbours with (Garmin's editor does the same).
  // The course in Garmin is still this line, so its link stays.
  if (change.insertAt) {
    const hit = line.nearestFrom(change.insertAt, 0, VIA_PASS_SLACK_M);
    if (hit.metres > 300) throw new RouteError(400, 'Click on the line itself to add a point.');
    const point = line.pointAt(hit.at);
    if (via.some(v => Math.abs(v.at - hit.at) < VIA_INSERT_MIN_M)) throw new RouteError(400, 'There is already a point here.');
    const waypoints = [...via.filter(v => v.at <= hit.at), point, ...via.filter(v => v.at > hit.at)].map(v => roundPoint(v));
    const history = historyOf(id);
    history.undo.push(lineOf(original));
    if (history.undo.length > EDIT_HISTORY_MAX) history.undo.shift();
    history.redo = [];
    updateRouteLine(id, { ...lineOf(original), waypoints });
    logger.info(`[Routes] Edit of "${original.name}": point added at ${(hit.at / 1000).toFixed(1)} km (${via.length} → ${waypoints.length} points)`);
    const stored = getPlannedRoute(id);
    if (!stored) throw new RouteError(500, 'The edited route could not be stored.');
    return withEstimates(stored);
  }
  let prevAt: number;
  let nextAt: number;
  let newVia: LatLng[];
  if (change.removeIndex != null) {
    const i = change.removeIndex;
    if (!Number.isInteger(i) || i < 0 || i >= via.length) throw new RouteError(400, 'That point is not on this route.');
    // A route without stored points gets them back from its highlights (routeWaypoints()).
    if (via.length <= 1) throw new RouteError(400, 'This is the last point the route hangs on. Move it instead.');
    prevAt = i > 0 ? via[i - 1].at : 0;
    nextAt = i < via.length - 1 ? via[i + 1].at : total;
    newVia = via.filter((_, k) => k !== i);
  } else if (!to) {
    throw new RouteError(400, 'Invalid coordinates.');
  } else if (change.moveIndex != null) {
    const i = change.moveIndex;
    if (!Number.isInteger(i) || i < 0 || i >= via.length) throw new RouteError(400, 'That point is not on this route.');
    prevAt = i > 0 ? via[i - 1].at : 0;
    nextAt = i < via.length - 1 ? via[i + 1].at : total;
    newVia = via.map((v, k) => (k === i ? to : v));
  } else {
    if (!change.from) throw new RouteError(400, 'Grab the line itself to move it.');
    // The first pass within the slack of the closest, as the map's preview places it: on a road
    // ridden out and back the two must agree on which pass changes.
    const grab = line.nearestFrom(change.from, 0, VIA_PASS_SLACK_M);
    if (grab.metres > 300) throw new RouteError(400, 'Grab the line itself to move it.');
    const before = via.filter(v => v.at <= grab.at);
    const after = via.filter(v => v.at > grab.at);
    prevAt = before.length ? before[before.length - 1].at : 0;
    nextAt = after.length ? after[0].at : total;
    newVia = [...before, to, ...after];
  }
  let iA = 0;
  while (iA + 1 < coords.length && line.along[iA + 1] <= prevAt) iA++;
  let iB = coords.length - 1;
  while (iB - 1 > iA && line.along[iB - 1] >= nextAt) iB--;

  // Removing the only point between two ends that meet (a loop's start and finish, or both
  // sides of a dead end) would leave nothing to ride.
  if (!to && distanceKm(coords[iA], coords[iB]) * 1000 < LOOP_ENDS_M && (line.along[iB] - line.along[iA]) > 2 * LOOP_ENDS_M) {
    throw new RouteError(400, 'Without this point there is nothing left to ride between its neighbours. Move it instead.');
  }
  // No `progress` here: it is what a reloaded planner reads as "a generation is running".
  const stretch = await routeStretch(original.type, to ? [coords[iA], to, coords[iB]] : [coords[iA], coords[iB]], true);
  let newCoords = [...coords.slice(0, iA), ...stretch.coords, ...coords.slice(iB + 1)];
  // The surface per point goes along: the kept parts as stored, the new stretch as its router said.
  const oldSurface = surfacesOfLine(original.surfaceLine, coords.length);
  const stretchSurface = stretch.surfaceAt?.length === stretch.coords.length ? stretch.surfaceAt : new Array<SurfaceGroup>(stretch.coords.length).fill('unknown');
  let newSurface: SurfaceGroup[] = [...oldSurface.slice(0, iA), ...stretchSurface, ...oldSurface.slice(iB + 1)];
  // Riding direction: where the new stretch leaves or rejoins the old line, a router can come
  // back up the road the rider just rode (a U-turn at the via point). Those turns are cut. Not
  // cut: a turn at the dropped point itself, and one the line already had (a dead end the
  // athlete dropped a point on earlier looks the same at its join, and is their choice too).
  // Never cut: a turn with a via point (or the start) on it. The joins are the neighbouring via
  // points, and they stay exactly where they are: cutting the in-and-back to one took the point
  // off the line, and it was moved onto the line elsewhere (Dec 2026: dragging a point dragged
  // the one before it along). A U-turn at a point is what Garmin's editor rides too.
  const joins = [coords[iA], coords[iB]];
  const tipOf = (l: LineIndex, st: { fromM: number; toM: number }) => l.pointAt((st.fromM + st.toM) / 2);
  const oldTips = stubsOf(line).map(st => tipOf(line, st));
  const newLine = indexLine(newCoords);
  const holdsJoin = (st: { fromM: number; toM: number }): boolean => {
    for (let m = st.fromM; m <= st.toM; m += PIN_SCAN_STEP_M) {
      const p = newLine.pointAt(m);
      if (joins.some(j => distanceKm(j, p) * 1000 <= PIN_ON_LINE_M)) return true;
    }
    return false;
  };
  const turns = stubsOf(newLine).filter(st => {
    const tip = tipOf(newLine, st);
    return joins.some(j => distanceKm(j, tip) * 1000 <= JOIN_TURN_M)
      && (!to || distanceKm(to, tip) * 1000 > JOIN_TURN_M)
      && !oldTips.some(t => distanceKm(t, tip) * 1000 <= JOIN_TURN_M)
      && !holdsJoin(st);
  });
  if (turns.length > 0) {
    const cut = withoutSpans(newCoords, newSurface, newLine, turns);
    newCoords = cut.coords;
    newSurface = cut.surfaceAt!;
    logger.info(`[Routes] Edit: ${turns.length} U-turn(s) at a join cut`);
  }

  const removedKm = (line.along[iB] - line.along[iA]) / 1000;
  const keptKm = Math.max(0, original.distanceKm - removedKm);
  // The stretch as it ended up in the line (joins cut), measured on the line itself.
  const stretchKm = Math.max(0, lineKm(newCoords) - lineKm(coords) + removedKm);
  const distance = keptKm + stretchKm;
  // Surface: what was kept at the route's old mix, plus the new stretch at its own. The stored
  // route has shares, not a surface per point, so the removed part counts at the average. A
  // stretch of unknown surface counts as unknown: one short edit must not wipe the whole route's
  // mix. The result is dropped only when unknown dominates, as for a generated route.
  let surfaces: RouteLineUpdate['surfaces'] = null;
  if (original.surfaces) {
    const groups = ['paved', 'cobbles', 'gravel', 'trail', 'unknown'] as const;
    const mixed: Record<string, number> = {};
    for (const g of groups) {
      mixed[g] = Math.round((((original.surfaces[g] ?? 0) * keptKm + (stretch.surfaces?.[g] ?? (g === 'unknown' ? 1 : 0)) * stretchKm) / Math.max(distance, 0.001)) * 1000) / 1000;
    }
    surfaces = mixed.unknown > 0.5 ? null : mixed;
  }
  // Climbing: the old line and the new one measured the same way, as they are stored (thinned),
  // and the difference applied. Komoot's own smoothed figure against a raw sum drifted with
  // every edit, and measuring only the new stretch missed what the U-turn cut took off.
  const { geometry, surfaceLine } = simplifyWithSurface({ ...stretch, coords: newCoords, surfaceAt: newSurface });
  const removed = climbOf(coords);
  const added = climbOf(geometry.map(([lat, lng, alt]) => ({ lat, lng, alt })));

  const stretchLine = stretch.coords.length > 1 ? indexLine(stretch.coords) : null;
  const droppedOnLine = to && stretchLine ? stretchLine.pointAt(stretchLine.nearest(to).at) : to;

  const config = ROUTE_TYPES[original.type];
  const pool = await fetchHighlights(original.start, Math.round(Math.max(distance, original.targetKm ?? distance) * REACH_SHARE * 1000), config.highlightSports, HIGHLIGHTS_PER_SPORT)
    .catch(() => [] as Highlight[]).then(withoutStale);
  markDensity(pool);
  const chosen = new Set(original.highlights.filter(h => h.chosen).map(h => h.id));
  // Without Komoot's pool the stored highlights are measured on the new line instead: kept as
  // they were, a highlight the edit rode away from stayed listed at its old kilometre.
  const highlights = pool.length > 0
    ? highlightsAlong(indexLine(newCoords), pool, chosen, config.highlightSports[0])
    : storedHighlightsAlong(indexLine(newCoords), original.highlights);

  const update: RouteLineUpdate = {
    geometry,
    distanceKm: Math.round(distance * 10) / 10,
    elevationUp: Math.max(0, Math.round(original.elevationUp - removed.up + added.up)),
    elevationDown: Math.max(0, Math.round(original.elevationDown - removed.down + added.down)),
    surfaces,
    highlights,
    highlightCount: highlights.length,
    highlightsPer10Km: Math.round((highlights.length / Math.max(distance, 1)) * 100) / 10,
    garminCourseId: null,
    garminSyncedAt: null,
    newShare: editedNewShare(original, newCoords),
    // The dropped point as the line passes it: off the road it would hang beside the line as
    // a handle, as Garmin's editor never shows one.
    waypoints: newVia.map(v => roundPoint(to && v === to ? droppedOnLine! : v)),
    surfaceLine,
    // Still Komoot's throughout only when it was and Komoot drew the new stretch too.
    surfaceChecked: !!original.surfaceChecked && !!stretch.surfaceChecked,
    trailsChecked: !!original.trailsChecked && !!stretch.trailsChecked
  };
  const history = historyOf(id);
  history.undo.push(lineOf(original));
  if (history.undo.length > EDIT_HISTORY_MAX) history.undo.shift();
  history.redo = [];
  updateRouteLine(id, update);
  logger.info(`[Routes] Edit of "${original.name}"${to ? '' : ' (point removed)'}: ${(removedKm).toFixed(1)} km of ${(total / 1000).toFixed(1)} rerouted, ${original.distanceKm} → ${update.distanceKm} km, ${original.highlightCount} → ${update.highlightCount} highlights`);
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(500, 'The edited route could not be stored.');
  return withEstimates(stored);
};

/** The route a hand edit is being routed for, or null. */
let reshaping: number | null = null;
/** Routes being sent to Garmin: not changed meanwhile, or the course and the stored line differ. */
const sending = new Set<number>();
/**
 * Claim a route for one upload. False when another request is already sending it: two sends at
 * once would both find no course yet and create two in Garmin. Only the request that got true
 * may call endSend(), so the claim holds for its whole upload.
 */
export const beginSend = (id: number): boolean => {
  if (sending.has(id)) return false;
  sending.add(id);
  return true;
};
export const endSend = (id: number): void => { sending.delete(id); };
/** Ids being sent right now, so a new batch of suggestions does not delete one mid-upload. */
export const sendingIds = (): number[] => [...sending];

/**
 * Whether this route is busy right now: a hand edit being routed (it writes its line and its undo
 * step when it lands) or an upload to Garmin (the course must match the stored line, and a route
 * deleted meanwhile would leave the new course orphaned). Sending, deleting or editing it then
 * would race that.
 */
export const isRouteBusy = (id: number): 'reshaping' | 'sending' | null =>
  reshaping === id ? 'reshaping' : sending.has(id) ? 'sending' : null;

/** Within this distance of the old line a point of the reversed line is "the same road" (metres). */
const SAME_ROAD_M = 25;
/** A route whose ends lie this close together is a loop, and keeps its start when reversed (metres). */
const LOOP_ENDS_M = 300;

/**
 * The route ridden the other way round. Not the line turned back to front: a one-way street or a
 * turn that is only allowed one way would then be ridden against it. The line is routed again
 * from the start through its via points in reverse order, so the router keeps every road the
 * other way round where that is allowed and finds the legal way where it is not. `changedKm`
 * is how much of the new line leaves the old one, for the toast.
 */
const runReverse = async (id: number): Promise<{ route: PlannedRoute; changedKm: number }> => {
  const original = getPlannedRoute(id);
  if (!original) throw new RouteError(404, 'Route not found.');
  beginRouteEdit(original);
  const coords = original.geometry.map(([lat, lng, alt]) => ({ lat, lng, alt }));
  if (coords.length < 2) throw new RouteError(400, 'This route has no line to reverse.');
  const line = indexLine(coords);
  const vias = locateVias(line, routeWaypoints(original).map(([lat, lng]) => ({ lat, lng }))).map(v => v.p).reverse();
  const first = coords[0];
  const last = coords[coords.length - 1];
  const routed = await routeStretch(original.type, [last, ...vias, first]);
  // In-and-backs the reverse made are cut (a via point on a one-way path reached the legal way
  // can mean riding in to it and back out); one the route already had stays, it was the
  // athlete's own choice (the reshape's rule).
  const oldTips = stubsOf(line).map(st => line.pointAt((st.fromM + st.toM) / 2));
  const routedLine = indexLine(routed.coords);
  const made = stubsOf(routedLine).filter(st => {
    const tip = routedLine.pointAt((st.fromM + st.toM) / 2);
    return !oldTips.some(t => distanceKm(t, tip) * 1000 <= JOIN_TURN_M);
  });
  const tour: RoutedTour = made.length === 0 ? routed : { ...routed, ...withoutSpans(routed.coords, routed.surfaceAt, routedLine, made) };
  if (made.length > 0) logger.info(`[Routes] Reverse: ${made.length} in-and-back(s) the routing made cut`);
  const simplified = simplifyWithSurface(tour);
  let geometry = simplified.geometry;
  // Garmin's line comes without altitude when its elevation call fails: the old line's
  // altitude at the nearest place, or a hilly route would be stored flat.
  if (geometry.every(([, , alt]) => !alt) && coords.some(c => c.alt)) {
    const altAt = (m: number) => {
      let i = 1;
      while (i < coords.length - 1 && line.along[i] < m) i++;
      const span = line.along[i] - line.along[i - 1];
      const t = span > 0 ? Math.max(0, Math.min(1, (m - line.along[i - 1]) / span)) : 0;
      return coords[i - 1].alt + t * (coords[i].alt - coords[i - 1].alt);
    };
    geometry = geometry.map(([lat, lng]) => [lat, lng, Math.round(altAt(line.nearest({ lat, lng }).at) * 10) / 10] as [number, number, number]);
  }
  const newCoords = geometry.map(([lat, lng, alt]) => ({ lat, lng, alt }));

  // How much of it rides elsewhere than before, sampled every 50 m.
  const newLine = indexLine(newCoords);
  const total = newLine.along[newLine.along.length - 1];
  let elsewhereM = 0;
  for (let m = 25; m < total; m += 50) if (line.nearest(newLine.pointAt(m)).metres > SAME_ROAD_M) elsewhereM += 50;

  // Climbing turns round: what was descended is now climbed. The difference between the two
  // lines is measured the same way on both, as stored (the reshape's rule).
  const oldClimb = climbOf(coords);
  const newClimb = climbOf(newCoords);
  const distance = Math.round((original.distanceKm + lineKm(newCoords) - lineKm(coords)) * 10) / 10;

  const config = ROUTE_TYPES[original.type];
  const pool = await fetchHighlights(original.start, Math.round(Math.max(distance, original.targetKm ?? distance) * REACH_SHARE * 1000), config.highlightSports, HIGHLIGHTS_PER_SPORT)
    .catch(() => [] as Highlight[]).then(withoutStale);
  markDensity(pool);
  const chosen = new Set(original.highlights.filter(h => h.chosen).map(h => h.id));
  const highlights = pool.length > 0
    ? highlightsAlong(newLine, pool, chosen, config.highlightSports[0])
    : storedHighlightsAlong(newLine, original.highlights);

  // A loop keeps its start. A one-way route (an imported A to B) now starts at its other end, and
  // the start is what the map marks and what highlights and "new to you" are measured around.
  const isLoop = distanceKm(first, last) * 1000 <= LOOP_ENDS_M;
  const newFirst = newCoords[0];
  const start: RouteStart | undefined = isLoop ? undefined : {
    lat: Math.round(newFirst.lat * 1e6) / 1e6,
    lng: Math.round(newFirst.lng * 1e6) / 1e6,
    label: await reversePlace(newFirst).catch(() => null)
  };

  const update: LineVersion = {
    ...(start ? { start } : {}),
    geometry,
    distanceKm: distance,
    elevationUp: Math.max(0, Math.round(original.elevationDown - oldClimb.down + newClimb.up)),
    elevationDown: Math.max(0, Math.round(original.elevationUp - oldClimb.up + newClimb.down)),
    // The router's own mix for the whole new line; the old one when it gave none.
    surfaces: tour.surfaces && (tour.surfaces.unknown ?? 0) <= 0.5 ? tour.surfaces : original.surfaces,
    highlights,
    highlightCount: highlights.length,
    highlightsPer10Km: Math.round((highlights.length / Math.max(distance, 1)) * 100) / 10,
    garminCourseId: null,
    garminSyncedAt: null,
    newShare: editedNewShare(original, newCoords),
    waypoints: vias.map(roundPoint),
    surfaceLine: simplified.surfaceLine,
    surfaceChecked: !!tour.surfaceChecked,
    trailsChecked: !!tour.trailsChecked,
    // The whole line was drawn again, by whoever routed it now.
    router: tour.router,
    garminShare: tour.garminShare ?? (tour.router === 'garmin' ? 1 : 0)
  };
  const history = historyOf(id);
  history.undo.push(lineOf(original));
  if (history.undo.length > EDIT_HISTORY_MAX) history.undo.shift();
  history.redo = [];
  updateRouteLine(id, update);
  const changedKm = Math.round(elsewhereM / 100) / 10;
  logger.info(`[Routes] Reversed "${original.name}": ${original.distanceKm} → ${distance} km, ${changedKm} km on other roads`);
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(500, 'The reversed route could not be stored.');
  return { route: withEstimates(stored), changedKm };
};

/** Komoot is asked to follow a stored line through a point every this many metres. */
const SURFACE_SAMPLE_M = 500;
/** Points per Komoot request when following a line (a long route takes a few). */
const SURFACE_CHUNK_POINTS = 40;
/** A stored point counts as followed when Komoot's line passes within this many metres. */
const SURFACE_MATCH_M = 25;
/** How far along Komoot's line, beyond the last match, a stored point is looked for (metres). */
const SURFACE_LOOKAHEAD_M = 1500;
/**
 * Komoot's surfaces are only taken when its line follows this share of the stored one; the
 * points it passed by on other roads get Garmin's paved / unpaved.
 */
const SURFACE_MIN_COVERAGE = 0.6;

/**
 * Komoot's surface per point for a stored line: the line is routed again through a point every
 * 500 m with the bike type's profile, and each stored point takes the surface of the stretch
 * Komoot passes it on. 'off' when Komoot takes other roads for much of it (asking again gives
 * the same answer), null when Komoot failed (worth asking again later). Quick requests: one
 * attempt each, short timeout.
 */
const komootSurfaceFor = async (type: RouteType, coords: RoutePoint[]): Promise<SurfaceGroup[] | 'off' | null> => {
  const line = indexLine(coords);
  const total = line.along[line.along.length - 1];
  const samples: LatLng[] = [];
  for (let m = 0; m < total; m += SURFACE_SAMPLE_M) samples.push(line.pointAt(m));
  samples.push(coords[coords.length - 1]);
  const pieces: RoutedTour[] = [];
  for (let i = 0; i < samples.length - 1; i += SURFACE_CHUNK_POINTS - 1) {
    const chunk = samples.slice(i, i + SURFACE_CHUNK_POINTS);
    if (chunk.length < 2) break;
    const piece = await routeThrough(ROUTE_TYPES[type].komootSport, chunk, { quick: true }).catch(() => null);
    if (!piece?.surfaceAt) return null;
    pieces.push(piece);
  }
  const komootCoords = pieces.flatMap(p => p.coords);
  const komootSurface = pieces.flatMap(p => p.surfaceAt!);
  if (komootCoords.length < 2) return null;
  // Both lines run the same way, so each stored point is looked for a little ahead of the last
  // match only. A loop that crosses itself (out through a village, back through it 30 km later)
  // would otherwise match a point to the later pass and lose everything in between.
  const project = projector(komootCoords[0]);
  const kxy = komootCoords.map(project);
  const kAlong: number[] = [0];
  for (let i = 1; i < kxy.length; i++) kAlong.push(kAlong[i - 1] + Math.hypot(kxy[i][0] - kxy[i - 1][0], kxy[i][1] - kxy[i - 1][1]));
  const storedLine = indexLine(coords);
  const out: SurfaceGroup[] = [];
  let seg = 1;            // the Komoot segment the last match lay on
  let lastAlong = 0;      // where along the stored line that match was
  let matched = 0;
  coords.forEach((p, k) => {
    const [px, py] = project(p);
    // How far ahead to look: the stored distance since the last match, with room to spare.
    const ahead = SURFACE_LOOKAHEAD_M + 1.5 * (storedLine.along[k] - lastAlong);
    const limit = kAlong[seg - 1] + ahead;
    let best = Infinity, bestSeg = -1;
    for (let i = seg; i < kxy.length && kAlong[i - 1] <= limit; i++) {
      const [ax, ay] = kxy[i - 1];
      const dx = kxy[i][0] - ax, dy = kxy[i][1] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d < best) { best = d; bestSeg = i; }
    }
    if (bestSeg > 0 && best <= SURFACE_MATCH_M) {
      matched++;
      seg = bestSeg;
      lastAlong = storedLine.along[k];
      out.push(komootSurface[bestSeg - 1] ?? 'unknown');
    } else {
      out.push('unknown');
    }
  });
  const coverage = matched / coords.length;
  logger.info(`[Routes] Surface: Komoot followed ${Math.round(coverage * 100)}% of the line${coverage < SURFACE_MIN_COVERAGE ? ', not used' : ''}`);
  if (coverage < SURFACE_MIN_COVERAGE) return 'off';
  return out;
};

/** Shares per surface group of a stored line, by length. */
const sharesOfLine = (coords: LatLng[], groups: SurfaceGroup[]): SurfaceShares => {
  const shares: SurfaceShares = { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 0 };
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const km = distanceKm(coords[i], coords[i + 1]);
    shares[shareGroupOf(groups[i] ?? 'unknown')] += km;
    total += km;
  }
  (Object.keys(shares) as ShareGroup[]).forEach(k => { shares[k] = total > 0 ? Math.round((shares[k] / total) * 1000) / 1000 : 0; });
  return shares;
};

// ── MTB trails ───────────────────────────────────────────────────────────────

/** A stretch lies on an MTB trail when its middle is this close to the trail's line... */
const TRAIL_MATCH_M = 12;
/** ...and runs along it, not across it (degrees, either direction). */
const TRAIL_MATCH_DEG = 35;
/** Komoot's highlights are asked around a grid point this coarse, so routes nearby share the answer. */
const TRAIL_QUERY_SNAP_DEG = 0.05;
const TRAIL_QUERY_MAX = 400;

/**
 * Komoot's MTB trails laid over a line's surface: where a stretch runs along a highlight Komoot
 * files under `mtb_park` and its surface is unpaved or unknown, it becomes singletrack. Komoot's
 * way types call many of these trails a path (the MTB route through the Loonse en Drunense Duinen
 * is "path, sand" in every Komoot profile), so `wt#trail` alone missed kilometres of them. Paved,
 * cobbled and gravel stretches stay what they are. Throws when Komoot's highlights or a trail's
 * line cannot be read (the line is then not marked checked, and asked again later).
 */
const markMtbTrails = async (coords: LatLng[], groups: SurfaceGroup[]): Promise<SurfaceGroup[]> => {
  if (coords.length < 2 || !groups.some(g => g === 'trail' || g === 'unknown')) return groups;
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const p of coords) {
    minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng);
  }
  const snap = (v: number) => Math.round(v / TRAIL_QUERY_SNAP_DEG) * TRAIL_QUERY_SNAP_DEG;
  const center = { lat: snap((minLat + maxLat) / 2), lng: snap((minLng + maxLng) / 2) };
  const corners = [{ lat: minLat, lng: minLng }, { lat: minLat, lng: maxLng }, { lat: maxLat, lng: minLng }, { lat: maxLat, lng: maxLng }];
  // Komoot answers highlights whose point lies within the radius: reach every corner, plus room
  // for a trail that starts outside the line's box. Rounded up to 5 km so the answer is shared.
  const radiusKm = Math.ceil((Math.max(...corners.map(c => distanceKm(center, c))) + 3) / 5) * 5;
  const pool = await fetchHighlights(center, radiusKm * 1000, ['mtb'], TRAIL_QUERY_MAX);
  const project = projector(center);
  const line = coords.map(project);
  const [bx0, by0] = project({ lat: minLat, lng: minLng });
  const [bx1, by1] = project({ lat: maxLat, lng: maxLng });
  const outsideBox = (p: LatLng, slackM: number) => {
    const [x, y] = project(p);
    return x < bx0 - slackM || x > bx1 + slackM || y < by0 - slackM || y > by1 + slackM;
  };
  // A trail can only touch the line when one of its points lies within half its length of the box.
  const trails = pool.filter(h => h.mtbTrail && h.kind === 'segment' &&
    [h.start, { lat: h.lat, lng: h.lng }, h.end].some(p => !outsideBox(p, h.lengthM / 2 + 200)));
  if (trails.length === 0) return groups;

  // The trails' stretches in a grid of CELL_M squares, so each stretch of the line looks at a few.
  const CELL_M = 50;
  const cells = new Map<string, Array<[number, number, number, number]>>();
  for (const h of trails) {
    const pts = (await fetchHighlightLine(h.id)).map(project);
    for (let k = 1; k < pts.length; k++) {
      const [ax, ay] = pts[k - 1], [cx, cy] = pts[k];
      const x0 = Math.floor((Math.min(ax, cx) - TRAIL_MATCH_M) / CELL_M), x1 = Math.floor((Math.max(ax, cx) + TRAIL_MATCH_M) / CELL_M);
      const y0 = Math.floor((Math.min(ay, cy) - TRAIL_MATCH_M) / CELL_M), y1 = Math.floor((Math.max(ay, cy) + TRAIL_MATCH_M) / CELL_M);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) continue; // a jump in the data, not a trail
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const key = `${x},${y}`;
        const list = cells.get(key);
        if (list) list.push([ax, ay, cx, cy]); else cells.set(key, [[ax, ay, cx, cy]]);
      }
    }
  }
  const angle = (dx: number, dy: number) => Math.atan2(dy, dx) * 180 / Math.PI;
  const out = [...groups];
  let marked = 0;
  for (let i = 0; i < line.length - 1; i++) {
    if (out[i] !== 'trail' && out[i] !== 'unknown') continue;
    const [ax, ay] = line[i], [cx, cy] = line[i + 1];
    const mx = (ax + cx) / 2, my = (ay + cy) / 2;
    const own = angle(cx - ax, cy - ay);
    const near = cells.get(`${Math.floor(mx / CELL_M)},${Math.floor(my / CELL_M)}`) ?? [];
    const onTrail = near.some(([px, py, qx, qy]) => {
      const dx = qx - px, dy = qy - py, len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((mx - px) * dx + (my - py) * dy) / len2)) : 0;
      if (Math.hypot(px + t * dx - mx, py + t * dy - my) > TRAIL_MATCH_M) return false;
      const diff = Math.abs(((own - angle(dx, dy)) % 180 + 180) % 180);
      return Math.min(diff, 180 - diff) <= TRAIL_MATCH_DEG;
    });
    if (onTrail) { out[i] = 'single'; marked++; }
  }
  if (marked > 0) logger.info(`[Routes] Surface: ${marked} stretch(es) on Komoot MTB trails marked singletrack`);
  return out;
};

/** A line with Komoot's MTB trails laid over its surface (markMtbTrails()); as it was when that fails. */
const withMtbTrails = async (tour: RoutedTour): Promise<RoutedTour> => {
  if (tour.trailsChecked || tour.surfaceAt?.length !== tour.coords.length) return tour;
  const at = await markMtbTrails(tour.coords, tour.surfaceAt).catch((err: any) => {
    logger.warn(`[Routes] Surface: MTB trails not read: ${err.message}`);
    return null;
  });
  return at ? { ...tour, surfaceAt: at, trailsChecked: true } : tour;
};

/**
 * A line with Komoot's surface throughout, way types (singletrack) included: Komoot follows it
 * (komootSurfaceFor()) and its surface is taken wherever it passes; elsewhere the line keeps its
 * own (Garmin's paved / unpaved). Then Komoot's MTB trails are laid over it (markMtbTrails()).
 * Done before a line is shown or stored (generation, rework, an edit's stretch, reverse, import),
 * so the map never draws it coarse first and then changes. A line Komoot does not follow comes
 * back as it was, marked checked (asking again gives the same answer); when Komoot failed, or
 * `komootOk` says this generation has given up on it, it comes back unchecked and is filled later
 * (backfillSurfaces(), or when opened).
 */
const checkSurface = async (type: RouteType, tour: RoutedTour, komootOk: () => boolean = () => true): Promise<RoutedTour> => {
  if (!komootOk()) return tour;
  let out = tour;
  if (!out.surfaceChecked) {
    const komoot = await komootSurfaceFor(type, out.coords).catch(() => null);
    if (komoot === 'off') out = { ...out, surfaceChecked: true };
    else if (komoot) {
      const own = out.surfaceAt?.length === out.coords.length ? out.surfaceAt : null;
      out = { ...out, surfaceAt: komoot.map((g, i) => (g === 'unknown' ? own?.[i] ?? 'unknown' : g)), surfaceChecked: true };
      out = { ...out, surfaces: surfaceShares(out) };
    }
  }
  return komootOk() ? withMtbTrails(out) : out;
};

/**
 * Whether a route's surface per point is too coarse to show: it has none, or mostly unknown, or
 * only paved / unpaved while its shares (measured when it was made) know cobbles or gravel.
 */
const surfaceTooCoarse = (route: PlannedRoute): boolean => {
  const line = route.surfaceLine;
  if (!line) return true;
  const unknown = [...line].filter(ch => ch === 'u').length;
  if (unknown > line.length / 2) return true;
  const finer = (route.surfaces?.cobbles ?? 0) + (route.surfaces?.gravel ?? 0) > 0.01;
  return finer && !/[cg]/.test(line);
};

/**
 * Whether a route's surface per point is worth filling in: too coarse, or Komoot not yet asked
 * for the whole line (`surfaceChecked`), which is what tells singletrack: a line Garmin drew (part
 * of), an import, an edit Garmin routed, or a route made before singletrack was kept.
 */
const surfaceNeedsFill = (route: PlannedRoute): boolean => surfaceTooCoarse(route) || !route.surfaceChecked || !route.trailsChecked;

/** The same line, point for point: what a fill read is still what is stored. */
const sameGeometry = (a: PlannedRoute['geometry'], b: PlannedRoute['geometry']): boolean =>
  a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);

/**
 * Fills in the surface per point of a stored route: Komoot following the line, the same detail
 * (way types, so singletrack, included) a line Komoot drew gets. Where Komoot passes a point by
 * on another road, the letter the route already had is kept, else Garmin's paved / unpaved; when
 * Komoot does not follow it at all, Garmin's for the line itself, but only for a route whose own
 * is too coarse to show (a better one is never replaced by Garmin's two kinds). The route's
 * surface shares are measured again from the result, so the card and the strip under the profile
 * always agree. Not an edit: no history, the Garmin course link stays. Written only when the
 * stored line is still the one that was followed (an edit or reverse may land during the calls).
 */
export const fillSurfaceLine = async (id: number): Promise<PlannedRoute> => {
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(404, 'Route not found.');
  if (!surfaceNeedsFill(route)) return withEstimates(route);
  const coords = route.geometry.map(([lat, lng, alt]) => ({ lat, lng, alt }));
  const own = surfacesOfLine(route.surfaceLine, coords.length);
  // Komoot is followed only when it has not been yet: a route that has Komoot's surface and
  // only lacks the MTB trails gets just those.
  const followed = route.surfaceChecked && !surfaceTooCoarse(route);
  const komoot = followed ? own : await komootSurfaceFor(route.type, coords);
  const garminFor = async (): Promise<SurfaceGroup[] | null> => {
    if (!(await garminRoutingAvailable())) return null;
    const garmin = await withGarminSurface({
      distanceM: route.distanceKm * 1000, durationS: 0, elevationUp: 0, elevationDown: 0,
      coords, surfaces: { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 1 }, router: route.router
    });
    return garmin.surfaceAt?.length === coords.length ? garmin.surfaceAt : null;
  };
  /** Still the line that was followed? Checked right before a write, with no await in between. */
  const unchanged = (): boolean => {
    const now = getPlannedRoute(id);
    if (now && sameGeometry(now.geometry, route.geometry)) return true;
    logger.info(`[Routes] Surface of route ${id} not written: the line changed meanwhile`);
    return false;
  };
  let groups: SurfaceGroup[];
  if (followed) {
    groups = own;
  } else if (Array.isArray(komoot)) {
    groups = komoot.map((g, i) => (g === 'unknown' ? own[i] : g));
    if (groups.some(g => g === 'unknown')) {
      // Komoot passed a few points by on another road the route had no surface for either.
      const garmin = await garminFor();
      if (garmin) groups = groups.map((g, i) => (g === 'unknown' ? garmin[i] : g));
    }
  } else if (!surfaceTooCoarse(route)) {
    // Komoot does not follow this line ('off': asking again gives the same answer, so it is
    // marked checked) or failed (asked again later). The route's own surface stays.
    groups = own;
  } else {
    if (!(await garminRoutingAvailable())) throw new RouteError(503, 'The surface could not be looked up right now.');
    const garmin = await garminFor();
    if (!garmin) throw new RouteError(502, 'The surface could not be looked up right now.');
    groups = garmin;
  }
  const trails = await markMtbTrails(coords, groups).catch((err: any) => {
    logger.warn(`[Routes] Surface of route ${id}: MTB trails not read: ${err.message}`);
    return null;
  });
  if (trails) groups = trails;
  // Checked: Komoot's surface (followed now or before, or 'off'); level 2 with the MTB trails.
  const level = komoot !== null ? (trails ? 2 : 1) : 0;
  const line = encodeSurfaceLine(groups);
  if (unchanged()) {
    if (line) setRouteSurfaceLine(id, line, sharesOfLine(coords, groups), level);
    else if (level > 0) markRouteSurfaceChecked(id, level);
  }
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(404, 'Route not found.');
  return withEstimates(stored);
};

let backfill: Promise<void> | null = null;
/** When the backfill last tried a route (ms), so a Komoot or Garmin failure is not retried on every open. */
const backfillTried = new Map<number, number>();
const BACKFILL_RETRY_MS = 6 * 60 * 60 * 1000;
/**
 * Fills in, one route at a time, the surface of every stored route that is not yet Komoot's
 * throughout (surfaceNeedsFill()): routes made before singletrack was kept, or whose check
 * failed. Started at startup and when the planner opens, so a route opened later is already
 * complete and its line does not change colour on screen. Single-flight; a route is tried at
 * most once per BACKFILL_RETRY_MS, and one being edited or sent is left for the next run.
 */
export const backfillSurfaces = (): Promise<void> => {
  if (backfill) return backfill;
  backfill = (async () => {
    const now = Date.now();
    const todo = [...getPlannedRoutes('saved'), ...getPlannedRoutes('suggested')]
      .filter(r => surfaceNeedsFill(r) && now - (backfillTried.get(r.id) ?? 0) > BACKFILL_RETRY_MS);
    if (todo.length === 0) return;
    logger.info(`[Routes] Surface: checking ${todo.length} stored route(s) for singletrack`);
    for (const route of todo) {
      // A generation or an edit owns the routes meanwhile; the next run picks the rest up.
      if (inFlight) break;
      if (isRouteBusy(route.id)) continue;
      backfillTried.set(route.id, Date.now());
      await fillSurfaceLine(route.id).catch((err: any) => logger.warn(`[Routes] Surface of route ${route.id} not filled: ${err.message}`));
    }
  })().finally(() => { backfill = null; });
  return backfill;
};

/** Dates of a highlight are asked again after this long. */
const HIGHLIGHT_DATES_MAX_AGE_DAYS = 30;
/** Komoot requests at a time when looking dates up (each highlight costs three). */
const HIGHLIGHT_DATES_CONCURRENCY = 4;
/**
 * How long a generation may spend looking up the candidates' dates. The first time around a
 * start that is up to ~90 highlights (about 10 s); after that they are stored for a month.
 */
const STALE_LOOKUP_MS = 20_000;
/** Leaving outdated highlights out: rounds of checking the candidates that take their places. */
const STALE_ROUNDS = 3;

/**
 * A highlight counts as ridden past when a ride's track comes within about this distance: the
 * grid below has cells of half of it and looks two cells around, so between this and 1.5x
 * (GPS drift, a 40 m thinned track, the point a little off the road).
 */
const HIGHLIGHT_RIDDEN_M = 60;
const RIDDEN_CELL_M = HIGHLIGHT_RIDDEN_M / 2;
/** Two points of a track further apart than this are a pause or a lost signal, not a road ridden. */
const RIDDEN_MAX_GAP_M = 500;

/**
 * Every stored ride track on one grid: cell -> date (YYYY-MM-DD) of the latest ride through it.
 * Rows are a fixed height in latitude; each row's cells are as wide in metres, scaled by that
 * row's own latitude, so the grid is square anywhere on earth. Built once and kept until a track
 * is stored (activityTracksVersion()): one pass over all points instead of one per highlight.
 */
const RIDDEN_ROW_DEG = RIDDEN_CELL_M / 111_320;
const riddenRow = (lat: number): number => Math.floor(lat / RIDDEN_ROW_DEG);
const riddenCol = (row: number, lng: number): number =>
  Math.floor(lng / (RIDDEN_ROW_DEG / Math.max(0.01, Math.cos(((row + 0.5) * RIDDEN_ROW_DEG * Math.PI) / 180))));
let riddenGrid: { version: string; cells: Map<string, string> } | null = null;
const riddenDateGrid = (): Map<string, string> => {
  const version = activityTracksVersion();
  if (riddenGrid?.version === version) return riddenGrid.cells;
  const cells = new Map<string, string>();
  const mark = (lat: number, lng: number, date: string) => {
    const row = riddenRow(lat);
    const key = `${row}:${riddenCol(row, lng)}`;
    const had = cells.get(key);
    if (!had || had < date) cells.set(key, date);
  };
  for (const { startTime, track } of getDatedActivityTracks()) {
    const date = String(startTime).slice(0, 10);
    for (let i = 0; i < track.length; i++) {
      mark(track[i][0], track[i][1], date);
      if (i === 0) continue;
      // The cells between two points too: a thinned track has a point every 40 m or more.
      const gap = distanceKm({ lat: track[i - 1][0], lng: track[i - 1][1] }, { lat: track[i][0], lng: track[i][1] }) * 1000;
      if (gap > RIDDEN_MAX_GAP_M) continue;
      for (let d = RIDDEN_CELL_M / 2; d < gap; d += RIDDEN_CELL_M / 2) {
        const t = d / gap;
        mark(track[i - 1][0] + t * (track[i][0] - track[i - 1][0]), track[i - 1][1] + t * (track[i][1] - track[i - 1][1]), date);
      }
    }
  }
  riddenGrid = { version, cells };
  return cells;
};

/**
 * The date (YYYY-MM-DD) of the athlete's latest ride past each of these highlights, from the
 * stored ride tracks; highlights never ridden past are left out. A ride confirms what Komoot's
 * quiet tips cannot: the path is still there.
 */
const lastRiddenPast = (highlights: Array<{ id: number; lat: number; lng: number }>): Map<number, string> => {
  const out = new Map<number, string>();
  if (highlights.length === 0) return out;
  const cells = riddenDateGrid();
  if (cells.size === 0) return out;
  for (const h of highlights) {
    let latest: string | null = null;
    const row = riddenRow(h.lat);
    for (let r = row - 2; r <= row + 2; r++) {
      const col = riddenCol(r, h.lng);
      for (let c = col - 2; c <= col + 2; c++) {
        const date = cells.get(`${r}:${c}`);
        if (date && (!latest || date > latest)) latest = date;
      }
    }
    if (latest) out.set(h.id, latest);
  }
  return out;
};

/**
 * Dates of these highlights: the stored ones (younger than a month), and the missing ones fetched
 * from Komoot, HIGHLIGHT_DATES_CONCURRENCY at a time, while `budgetMs` lasts. A highlight whose
 * dates cannot be fetched is left out.
 */
const datesOf = async (ids: number[], budgetMs = Infinity, signal?: AbortSignal): Promise<Map<number, HighlightDates>> => {
  const until = Date.now() + budgetMs;
  const since = new Date(Date.now() - HIGHLIGHT_DATES_MAX_AGE_DAYS * 24 * 3600 * 1000).toISOString();
  const found = getHighlightDates(ids, since);
  const missing = ids.filter(n => !found.has(n));
  // Each batch races the time left and a Stop: a slow Komoot (every request to its own timeout)
  // ran the 'age' step far past its budget. A batch left behind still stores what it finds.
  let open = true;
  for (let i = 0; i < missing.length && Date.now() < until && !signal?.aborted; i += HIGHLIGHT_DATES_CONCURRENCY) {
    const batch = missing.slice(i, i + HIGHLIGHT_DATES_CONCURRENCY);
    const done = Promise.allSettled(batch.map(n => fetchHighlightDates(n))).then(results => {
      results.forEach((r, k) => {
        if (r.status !== 'fulfilled') return;
        saveHighlightDates(batch[k], r.value);
        if (open) found.set(batch[k], r.value);
      });
      return true;
    });
    if (!(await raceBudget(done, until - Date.now(), signal))) break;
  }
  open = false;
  return found;
};

/** The work, or false once `ms` have passed or the signal aborts, whichever comes first. */
const raceBudget = <T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | false> => {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (value: T | false) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value); };
    const onAbort = () => finish(false);
    const timer = Number.isFinite(ms) ? setTimeout(() => finish(false), Math.max(0, ms)) : undefined;
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(finish, () => finish(false));
  });
};

const highlightIds = (highlights: Array<{ id: number }>): number[] =>
  [...new Set(highlights.map(h => h.id).filter(n => Number.isInteger(n) && n > 0))];

/** The outdated ones among these highlights, by the dates found and the athlete's rides past them. */
const staleOf = (highlights: Array<{ id: number; lat: number; lng: number }>, dates: Map<number, HighlightDates>, months: number): Set<number> => {
  const ridden = lastRiddenPast(highlights.filter(h => dates.has(h.id)));
  const now = Date.now();
  return new Set([...dates].filter(([n, d]) => isStaleHighlight({ ...d, riddenAt: ridden.get(n) ?? null }, months, now)).map(([n]) => n));
};

/** Outdated by what is stored: no Komoot request, so cheap enough for a whole pool. */
const staleKnown = (highlights: Array<{ id: number; lat: number; lng: number }>, months: number): Set<number> => {
  const since = new Date(Date.now() - HIGHLIGHT_DATES_MAX_AGE_DAYS * 24 * 3600 * 1000).toISOString();
  return staleOf(highlights, getHighlightDates(highlightIds(highlights), since), months);
};

/** Outdated, with the missing dates fetched within `budgetMs`. */
const staleAmong = async (highlights: Array<{ id: number; lat: number; lng: number }>, months: number, budgetMs: number, signal?: AbortSignal): Promise<Set<number>> =>
  staleOf(highlights, await datesOf(highlightIds(highlights), budgetMs, signal), months);

/**
 * The pool without the highlights known to be outdated, when the athlete chose to leave them out
 * (the planner's settings), else the pool as it is. Only stored dates: for the edits, the import
 * and the rings on the map, which cannot wait for Komoot.
 */
const withoutStale = <T extends { id: number; lat: number; lng: number }>(pool: T[]): T[] => {
  const age = staleSetting();
  if (!age.hide || pool.length === 0) return pool;
  const stale = staleKnown(pool, age.months);
  return stale.size > 0 ? pool.filter(h => !stale.has(h.id)) : pool;
};

/**
 * When each highlight of a route was created and last had a tip or photo added, stored for a
 * month, plus `riddenAt`: the athlete's latest ride past it (from the ride tracks every Garmin
 * sync fetches, computed on every call). A highlight whose dates cannot be fetched is left out.
 */
export const highlightDates = async (id: number): Promise<Record<number, HighlightDates & { riddenAt: string | null }>> => {
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(404, 'Route not found.');
  const found = await datesOf(highlightIds(route.highlights));
  const ridden = lastRiddenPast(route.highlights.filter(h => found.has(h.id)));
  return Object.fromEntries([...found].map(([n, d]) => [n, { ...d, riddenAt: ridden.get(n) ?? null }]));
};

// ── Importing a route (a Garmin course or a GPX file) ─────────────────────────

/** A GPX file bigger than this is refused (a 250 km track with a point per second is ~6 MB). */
export const MAX_GPX_BYTES = 20 * 1024 * 1024;

/** The bike type a Garmin activity type key stands for. */
const typeFromGarmin = (key: string | null): RouteType =>
  key && /gravel/i.test(key) ? 'gravel' : key && /mountain|mtb/i.test(key) ? 'mtb' : 'road';

const decodeXml = (s: string): string =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .trim();

/**
 * The line and name of a GPX file: its track points, else its route points. Read with a plain
 * scan, no XML library: GPX from Garmin, Komoot, Strava and RideWithGPS all write `lat`/`lon`
 * attributes and an optional `<ele>`.
 */
export const parseGpx = (xml: string): { name: string | null; points: RoutePoint[] } => {
  const read = (tag: 'trkpt' | 'rtept'): RoutePoint[] => {
    const out: RoutePoint[] = [];
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const lat = Number(/\blat\s*=\s*["']([^"']+)["']/.exec(m[1])?.[1]);
      const lng = Number(/\blon\s*=\s*["']([^"']+)["']/.exec(m[1])?.[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
      const ele = Number(/<ele>\s*([^<]+)<\/ele>/.exec(m[2] ?? '')?.[1]);
      out.push({ lat, lng, alt: Number.isFinite(ele) ? ele : 0 });
    }
    return out;
  };
  const track = read('trkpt');
  const points = track.length >= 2 ? track : read('rtept');
  const nameMatch = /<(?:trk|rte)\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/.exec(xml) ?? /<metadata\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/.exec(xml);
  const name = nameMatch ? decodeXml(nameMatch[1]).slice(0, MAX_ROUTE_NAME_CHARS) || null : null;
  return { name, points };
};

/**
 * A line from elsewhere stored as a saved route, measured the way a generated one is: distance,
 * climbing, the highlights it passes, its surface (Garmin's paved / unpaved, when Garmin answers)
 * and how much of it is new. Name and description are the athlete's or the file's; the AI is not
 * asked. Effort and training fit follow on read, like every route.
 */
const importLine = async (
  points: RoutePoint[], meta: { name: string; type: RouteType; description: string; garminCourseId: string | null; typeGuessed?: boolean }
): Promise<PlannedRoute> => {
  // Duplicates (a recorder standing still) carry no shape and would break the line index.
  const coords = points.filter((p, i) => i === 0 || p.lat !== points[i - 1].lat || p.lng !== points[i - 1].lng);
  if (coords.length < 2) throw new RouteError(400, 'There is no line in it to import.');
  const km = lineKm(coords);
  if (km < 0.5) throw new RouteError(400, 'The line is too short to import.');
  if (km > 1000) throw new RouteError(400, 'The line is too long to import.');

  let tour: RoutedTour = {
    distanceM: km * 1000, durationS: 0, elevationUp: 0, elevationDown: 0, coords,
    surfaces: { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 1 }, router: 'komoot'
  };
  if (await garminRoutingAvailable()) tour = await withGarminSurface(tour);
  tour = await checkSurface(meta.type, tour);
  const { geometry, surfaceLine } = simplifyWithSurface(tour);
  const stored = geometry.map(([lat, lng, alt]) => ({ lat, lng, alt }));
  const climb = climbOf(stored);

  const start = { lat: coords[0].lat, lng: coords[0].lng };
  const line = indexLine(stored);
  const reachKm = Math.max(...stored.map(p => distanceKm(start, p))) + 1.5;
  const config = ROUTE_TYPES[meta.type];
  let highlightsFailed = false;
  const pool = await fetchHighlights(start, Math.round(reachKm * 1000), config.highlightSports, HIGHLIGHTS_PER_SPORT)
    .catch((err: any) => {
      highlightsFailed = true;
      logger.warn(`[Routes] Import: Komoot highlights failed (${err.message}), stored without highlights`);
      return [] as Highlight[];
    })
    .then(withoutStale);
  markDensity(pool);
  const highlights = pool.length > 0 ? highlightsAlong(line, pool, new Set(), config.highlightSports[0]) : [];
  const issues: RouteIssue[] = [
    ...(highlightsFailed ? ['no-highlights' as const] : []),
    ...(meta.typeGuessed ? ['type-guessed' as const] : []),
    // A file or course without altitude: its climbing and riding time would read as flat.
    ...(stored.every(p => !p.alt) ? ['no-elevation' as const] : []),
  ];

  const others = getPlannedRoutes('saved').map(r => r.geometry.map(([lat, lng]): [number, number] => [lat, lng]));
  const known = getTrackedActivityIds().size > 0 ? buildRiddenIndex(start, reachKm + 5, others) : null;
  const label = await reversePlace(start).catch(() => null);
  const distance = Math.round(km * 10) / 10;
  const id = addImportedRoute({
    name: meta.name,
    description: meta.description,
    type: meta.type,
    source: 'import',
    router: 'komoot',
    garminShare: 0,
    newShare: known ? newShareOf(line, known) : null,
    targetKm: null,
    distanceKm: distance,
    elevationUp: Math.round(climb.up),
    elevationDown: Math.round(climb.down),
    durationMin: null,
    durationSource: null,
    start: { ...start, label },
    geometry,
    surfaceLine,
    surfaceChecked: !!tour.surfaceChecked,
    trailsChecked: !!tour.trailsChecked,
    highlights,
    surfaces: tour.surfaces.unknown > 0.5 ? null : tour.surfaces,
    highlightCount: highlights.length,
    highlightsPer10Km: Math.round((highlights.length / Math.max(distance, 1)) * 100) / 10,
    waypoints: viaPointsOn(stored, []),
    issues
  }, meta.garminCourseId);
  logger.info(`[Routes] Imported "${meta.name}" (${distance} km, ${highlights.length} highlights${meta.garminCourseId ? `, Garmin course ${meta.garminCourseId}` : ', GPX'})`);
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(500, 'The imported route could not be stored.');
  return withEstimates(route);
};

/** The athlete's Garmin courses, each marked when it is already among the saved routes. */
export const garminCoursesForImport = async (): Promise<Array<GarminCourseSummary & { imported: boolean }>> => {
  const imported = getImportedCourseIds();
  return (await listGarminCourses()).map(c => ({ ...c, imported: imported.has(c.courseId) }));
};

/** A Garmin course as a saved route. The bike type follows the course's activity type unless given. */
/**
 * Garmin courses being imported right now. The "already saved" check comes before several
 * awaits, so without this two quick clicks would both pass it and store the course twice.
 */
const importingCourses = new Set<string>();

export const importGarminCourse = async (courseId: string, type?: RouteType): Promise<PlannedRoute> => {
  if (importingCourses.has(courseId)) throw new RouteError(409, 'That course is already being imported.');
  if (getImportedCourseIds().has(courseId)) throw new RouteError(409, 'That course is already among your saved routes.');
  importingCourses.add(courseId);
  try {
    const course = await fetchGarminCourse(courseId);
    // The single course carries its type as a number only; the list has the key.
    const typeKey = course.typeKey ?? (type ? null : (await listGarminCourses().catch(() => [])).find(c => c.courseId === courseId)?.typeKey ?? null);
    return await importLine(course.points, {
      name: course.name.slice(0, MAX_ROUTE_NAME_CHARS),
      type: type ?? typeFromGarmin(typeKey),
      description: 'Imported from Garmin Connect.',
      garminCourseId: courseId,
      typeGuessed: !type && !typeKey
    });
  } finally {
    importingCourses.delete(courseId);
  }
};

/** A GPX file as a saved route. */
export const importGpx = async (xml: string, type: RouteType, fileName?: string): Promise<PlannedRoute> => {
  const { name, points } = parseGpx(xml);
  if (points.length < 2) throw new RouteError(400, 'No track or route points found in that file.');
  const fallback = (fileName ?? '').replace(/\.gpx$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, MAX_ROUTE_NAME_CHARS);
  return importLine(points, {
    name: name || fallback || 'Imported route',
    type,
    description: 'Imported from a GPX file.',
    garminCourseId: null
  });
};

// ── Recognising a ridden route ───────────────────────────────────────────────

/** Rides this recent are checked against the saved routes. */
const RIDDEN_CHECK_DAYS = 30;
/** Ride tracks fetched per sync (one Garmin call each, once per ride)... */
const RIDDEN_TRACKS_PER_RUN = 15;
/** ...and at most this long fetching them; the rest comes on the next sync. */
const RIDDEN_FETCH_BUDGET_MS = 45_000;
/** A route counts as ridden when this share of it lies on the ride's track... */
const RIDDEN_MIN_COVERAGE = 0.8;
/** ...within this many metres (GPS and a thinned line) ... */
const RIDDEN_NEAR_M = 50;
/** ...and the ride was at least this share of the route's length (not a commute along part of it). */
const RIDDEN_MIN_LENGTH = 0.7;

/**
 * Fetches the GPS tracks of rides not stored yet (syncActivityTracks(), every outdoor ride,
 * newest first), then links recent rides to the saved routes they followed, so a ride that
 * followed a route reaches the route card and the coach's ride list. Runs after a Garmin sync
 * that succeeded. Never throws.
 */
let linking: Promise<number> | null = null;
export const linkRiddenRoutes = (): Promise<number> => {
  if (!linking) linking = runLinkRiddenRoutes().finally(() => { linking = null; });
  return linking;
};

const runLinkRiddenRoutes = async (): Promise<number> => {
  try {
    // Every outdoor ride's track, newest first, whether or not there are saved routes: where the
    // athlete has been is also what confirms a quiet highlight (highlightDates()). A few per sync,
    // one at a time and within a time budget: the training sync shares Garmin with this, and a
    // history of hundreds of rides fills in over a day of hourly syncs instead of in one burst.
    await syncActivityTracks({ limit: RIDDEN_TRACKS_PER_RUN, concurrency: 1, budgetMs: RIDDEN_FETCH_BUDGET_MS });

    const routes = getPlannedRoutes('saved');
    if (routes.length === 0) return 0;
    const since = localDate(new Date(Date.now() - RIDDEN_CHECK_DAYS * 24 * 3600 * 1000));
    const rides = getStoredActivities().filter(a =>
      String(a.startTime ?? '').slice(0, 10) >= since && !/virtual|indoor/i.test(String(a.type ?? '')) && Number(a.distanceKm) >= 5);
    if (rides.length === 0) return 0;

    const linked = new Set(getRouteRides().map(l => `${l.routeId}:${l.activityId}`));
    let found = 0;
    for (const a of rides) {
      const track = getActivityTrack(String(a.activityId));
      if (!track) continue;
      // A grid of the track: a route point is on it when a cell near it holds a track point.
      const cell = RIDDEN_NEAR_M / 2;
      const origin = { lat: track[0][0], lng: track[0][1] };
      const project = projector(origin);
      const cells = new Set<string>();
      for (const [lat, lng] of track) {
        const [x, y] = project({ lat, lng });
        cells.add(`${Math.floor(x / cell)}:${Math.floor(y / cell)}`);
      }
      const near = (p: LatLng): boolean => {
        const [x, y] = project(p);
        const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
        for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) if (cells.has(`${cx + dx}:${cy + dy}`)) return true;
        return false;
      };
      for (const route of routes) {
        if (linked.has(`${route.id}:${a.activityId}`)) continue;
        if (Number(a.distanceKm) < route.distanceKm * RIDDEN_MIN_LENGTH) continue;
        const line = indexLine(route.geometry.map(([lat, lng]) => ({ lat, lng })));
        const total = line.along[line.along.length - 1];
        let on = 0, all = 0;
        for (let m = 0; m <= total; m += 100) { all++; if (near(line.pointAt(m))) on++; }
        const coverage = all > 0 ? on / all : 0;
        if (coverage < RIDDEN_MIN_COVERAGE) continue;
        saveRouteRide({ routeId: route.id, activityId: String(a.activityId), rideDate: String(a.startTime).slice(0, 10), overlap: Math.round(coverage * 100) / 100 });
        found++;
        logger.info(`[Routes] Ride ${a.activityId} (${String(a.startTime).slice(0, 10)}) followed "${route.name}" (${Math.round(coverage * 100)}% of it)`);
      }
    }
    return found;
  } catch (err: any) {
    logger.warn(`[Routes] Ridden routes not checked: ${err.message}`);
    return 0;
  }
};

/** Longest name a route can be given by hand (Garmin shows about this much in its course list). */
export const MAX_ROUTE_NAME_CHARS = 80;

/** A route renamed by the athlete. Its Garmin course, if any, keeps the name it was sent with. */
export const renameRoute = (id: number, raw: unknown): PlannedRoute => {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new RouteError(400, 'Give the route a name.');
  if (name.length > MAX_ROUTE_NAME_CHARS) throw new RouteError(400, `Keep the name under ${MAX_ROUTE_NAME_CHARS} characters.`);
  if (!getPlannedRoute(id)) throw new RouteError(404, 'Route not found.');
  renamePlannedRoute(id, name);
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(404, 'Route not found.');
  return withEstimates(stored);
};

/** Reverse a saved route. The same lock and the same history as a hand edit. */
export const reverseRoute = (id: number): Promise<{ route: PlannedRoute; changedKm: number }> => {
  if (inFlight) return Promise.reject(new RouteError(409, 'Wait until the routes being made are ready.'));
  if (sending.has(id)) return Promise.reject(new RouteError(409, 'This route is being sent to Garmin.'));
  reshaping = id;
  const run = runReverse(id);
  inFlight = run.then(() => [] as PlannedRoute[], () => [] as PlannedRoute[]).finally(() => { inFlight = null; progress = null; reshaping = null; });
  return run;
};

/** Reshape a route by hand. Shares the single-flight lock: one change to the routes at a time. */
export const reshapeRoute = (id: number, change: RouteEditChange): Promise<PlannedRoute> => {
  if (inFlight) return Promise.reject(new RouteError(409, 'Wait until the routes being made are ready.'));
  if (sending.has(id)) return Promise.reject(new RouteError(409, 'This route is being sent to Garmin.'));
  reshaping = id;
  const run = runReshape(id, change);
  inFlight = run.then(() => [] as PlannedRoute[], () => [] as PlannedRoute[]).finally(() => { inFlight = null; progress = null; reshaping = null; });
  return run;
};

/** How far from the line highlights are shown while editing (metres), and at most how many. */
const NEARBY_REACH_M = 2500;
const NEARBY_MAX = 150;

/**
 * The Komoot highlights near a route that it does not pass: the athlete's landmarks for
 * dragging the line ("dat zijn mijn visuele stuurpunten"). The densest first, so a cap keeps
 * the clusters.
 */
export const nearbyHighlights = async (id: number): Promise<RouteHighlight[]> => {
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(404, 'Route not found.');
  const config = ROUTE_TYPES[route.type];
  const coords = route.geometry.map(([lat, lng]) => ({ lat, lng }));
  const line = indexLine(coords);
  const reachM = Math.round(Math.max(route.distanceKm, route.targetKm ?? 0) * REACH_SHARE * 1000) + NEARBY_REACH_M;
  const pool = withoutStale(await fetchHighlights(route.start, reachM, config.highlightSports, HIGHLIGHTS_PER_SPORT));
  markDensity(pool);
  const passed = new Set(route.highlights.map(h => h.id));
  return pool
    .filter(h => !passed.has(h.id) && line.mayBeWithin(h, NEARBY_REACH_M) && line.nearest(h).metres <= NEARBY_REACH_M)
    .sort((a, b) => densityWeight(b) - densityWeight(a))
    .slice(0, NEARBY_MAX)
    .map(h => ({
      id: h.id, name: h.name, kind: h.kind, sport: h.sport, lat: h.lat, lng: h.lng, atKm: 0,
      lengthKm: Math.round(h.lengthM / 100) / 10, imageUrl: h.imageUrl, chosen: false,
      close: h.close ?? 0, around: h.around ?? 0
    }));
};

/** The largest view highlights are fetched for while editing (radius, metres): Komoot answers per point and radius. */
const VIEW_MAX_RADIUS_M = 15000;

/**
 * The Komoot highlights in the part of the map the athlete is looking at while editing (a circle
 * around the view's centre), minus what the route passes. Dragging the line far from where it
 * was leaves the 2.5 km band of `nearbyHighlights()`; the athlete still steers by the rings.
 */
export const highlightsInView = async (id: number, center: LatLng, radiusM: number): Promise<RouteHighlight[]> => {
  const route = getPlannedRoute(id);
  if (!route) throw new RouteError(404, 'Route not found.');
  const config = ROUTE_TYPES[route.type];
  const reach = Math.max(1000, Math.min(VIEW_MAX_RADIUS_M, Math.round(radiusM)));
  const pool = withoutStale(await fetchHighlights(center, reach, config.highlightSports, HIGHLIGHTS_PER_SPORT));
  markDensity(pool);
  const passed = new Set(route.highlights.map(h => h.id));
  return pool
    .filter(h => !passed.has(h.id) && distanceKm(center, h) * 1000 <= reach)
    .sort((a, b) => densityWeight(b) - densityWeight(a))
    .slice(0, NEARBY_MAX)
    .map(h => ({
      id: h.id, name: h.name, kind: h.kind, sport: h.sport, lat: h.lat, lng: h.lng, atKm: 0,
      lengthKm: Math.round(h.lengthM / 100) / 10, imageUrl: h.imageUrl, chosen: false,
      close: h.close ?? 0, around: h.around ?? 0
    }));
};

/**
 * Step through a route's edits: `undo` puts back the version before the current one, `redo`
 * the one undone last. The current version moves onto the other stack, so the two mirror.
 * Refused while a change is being routed: it would land on top of the version undone.
 */
export const stepRouteEdit = (id: number, direction: 'undo' | 'redo'): PlannedRoute => {
  if (inFlight) throw new RouteError(409, reshaping === id ? 'A change is still being routed.' : 'Wait until the routes being made are ready.');
  if (sending.has(id)) throw new RouteError(409, 'This route is being sent to Garmin.');
  const current = getPlannedRoute(id);
  if (!current) throw new RouteError(404, 'Route not found.');
  beginRouteEdit(current);
  const history = editHistory.get(id);
  const from = direction === 'undo' ? history?.undo : history?.redo;
  const to = direction === 'undo' ? history?.redo : history?.undo;
  const version = from?.pop();
  if (!version || !to) throw new RouteError(404, direction === 'undo' ? 'There is no change to undo.' : 'There is no change to redo.');
  to.push(lineOf(current));
  updateRouteLine(id, version);
  const stored = getPlannedRoute(id);
  if (!stored) throw new RouteError(404, 'Route not found.');
  return withEstimates(stored);
};

/** Rework one route. Shares the single-flight lock with a full generation. */
export const reworkRoute = (
  id: number, adjust: RouteAdjustment, adventure: boolean, wish: string | null = null
): Promise<{ route: PlannedRoute; summary: string | null; unchanged?: boolean; notice: string | null }> => {
  if (inFlight) return Promise.reject(new RouteError(409, 'Routes are already being generated.'));
  // The notices are the rework's own: it runs prepare(), which starts them afresh, under the lock.
  const run = runRework(id, adjust, adventure, wish).then(r => ({ ...r, notice: getRouteNotice() }));
  // The lock only waits for the run; its failure is the caller's (and handled there). Without
  // the rejection handler this copy of a failed run would be an unhandled rejection.
  inFlight = run.then(() => [] as PlannedRoute[], () => [] as PlannedRoute[]).finally(() => { inFlight = null; progress = null; });
  return run;
};

/**
 * Generate a batch of suggestions. One at a time: a second request while one runs is refused
 * rather than joined, because it may ask for something else entirely.
 */
export const generateRoutes = (req: RouteRequest): Promise<PlannedRoute[]> => {
  if (inFlight) return Promise.reject(new RouteError(409, 'Routes are already being generated.'));
  partials = [];
  lastGenerationNotice = null;
  const abort = new AbortController();
  generationAbort = abort;
  inFlight = runGeneration(req, abort.signal)
    .then(routes => { lastGenerationNotice = getRouteNotice(); return routes; })
    .finally(() => { inFlight = null; progress = null; partials = []; if (generationAbort === abort) generationAbort = null; });
  return inFlight;
};

/**
 * Stop the running generation: the AI call is aborted at once, routing stops between routes (a
 * Komoot or Garmin call already on its way is let finish), and nothing is stored: the
 * suggestions stay the batch before. False when no generation is running.
 */
export const cancelGeneration = (): boolean => {
  if (!generationAbort || generationAbort.signal.aborted) return false;
  generationAbort.abort();
  logger.info('[Routes] Generation stopped by the athlete');
  return true;
};

/** The running generation's stop switch (cancelGeneration()). */
let generationAbort: AbortController | null = null;

/** Thrown where a stopped generation notices it; `always` when the AI call already said so. */
const stopIfCancelled = (signal: AbortSignal | undefined, always = false): void => {
  if (always || signal?.aborted) throw new RouteError(409, 'Route generation stopped.');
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
