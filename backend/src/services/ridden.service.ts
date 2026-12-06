import { getStoredActivities, getTrackedActivityIds, getActivityTracks, saveActivityTrack } from './database.service';
import { garminActivityTrack, garminRoutingAvailable } from './garmin-routes.service';
import { LatLng } from './komoot.service';
import logger from '../logger';

/**
 * Where the athlete has already ridden, for the route planner's adventure mode: the GPS
 * tracks of their outdoor rides, fetched from Garmin once per ride and kept, plus whatever
 * lines the caller adds (the saved routes).
 *
 * The tracks are only ever used as "has this road (or this highlight) been ridden". They never
 * reach the AI as coordinates and never leave the machine.
 */

/** Rides shorter than this are a test of the bike computer, not a road ridden (km). */
const MIN_RIDE_KM = 2;
/** At most this many tracks are fetched in one go; the rest follow on the next generation. */
const TRACKS_PER_RUN = 60;
const FETCH_CONCURRENCY = 4;
/** Stored tracks keep one point per this many metres: enough to know the road, a tenth of the size. */
const TRACK_SPACING_M = 40;

/** Garmin's types for rides that have no road under them. */
const isIndoor = (type: unknown): boolean => /virtual|indoor/i.test(String(type ?? ''));

const metres = (a: [number, number], b: [number, number]): number => {
  const rad = Math.PI / 180;
  const x = (b[1] - a[1]) * rad * Math.cos(((a[0] + b[0]) / 2) * rad);
  const y = (b[0] - a[0]) * rad;
  return 6_371_000 * Math.hypot(x, y);
};

const thin = (track: Array<[number, number]>): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (const p of track) {
    if (out.length === 0 || metres(out[out.length - 1], p) >= TRACK_SPACING_M) out.push([Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]);
  }
  return out;
};

/**
 * Fetch the tracks of outdoor rides that have none stored yet, newest first. Runs after every
 * Garmin sync that succeeded (via linkRiddenRoutes()) and before an adventure generation, so
 * where the athlete has been is in the database for whatever reads it (adventure mode, ridden
 * routes, highlights confirmed by a ride). A ride without a track (no GPS), or whose track
 * could not be read, is stored empty and asked again after a week (getTrackedActivityIds()).
 * Options: `limit` tracks per run, `concurrency` at a time, and `budgetMs` after which no new
 * fetch starts; the rest follow on the next run. The sync path asks for a few, one at a time:
 * it shares Garmin with the training sync, and a burst there risks a 429 for both.
 *
 * Single-flight: a second caller joins the running fetch, so the sync and an adventure
 * generation never fetch (and write) the same ride twice. A caller that wants more than the
 * running fetch does (an adventure generation's bulk run arriving during the sync's small one)
 * gets its own run right after it, not just the small run's result; callers wanting more that
 * arrive meanwhile share that one. Never throws: without Garmin the tracks already stored are used.
 */
type TrackRunOpts = { limit: number; concurrency: number; budgetMs: number };
type TrackRunResult = { fetched: number; waiting: number };
let tracksInFlight: { promise: Promise<TrackRunResult>; opts: TrackRunOpts } | null = null;
let tracksFollowUp: Promise<TrackRunResult> | null = null;

export const syncActivityTracks = (
  opts: { limit?: number; concurrency?: number; budgetMs?: number } = {}
): Promise<TrackRunResult> => {
  const want: TrackRunOpts = {
    limit: opts.limit ?? TRACKS_PER_RUN, concurrency: opts.concurrency ?? FETCH_CONCURRENCY, budgetMs: opts.budgetMs ?? Infinity
  };
  if (!tracksInFlight) {
    const promise = runSyncActivityTracks(want).finally(() => { tracksInFlight = null; });
    tracksInFlight = { promise, opts: want };
    return promise;
  }
  const running = tracksInFlight.opts;
  if (want.limit <= running.limit && want.budgetMs <= running.budgetMs) return tracksInFlight.promise;
  // Handlers on the running promise run after its finally() has cleared tracksInFlight, so the
  // call below starts a new run (or joins one started in between, or chains once more).
  if (!tracksFollowUp) {
    tracksFollowUp = tracksInFlight.promise
      .catch(() => undefined)
      .then(() => { tracksFollowUp = null; return syncActivityTracks(want); });
  }
  return tracksFollowUp;
};

const runSyncActivityTracks = async (
  { limit, concurrency, budgetMs }: TrackRunOpts
): Promise<TrackRunResult> => {
  const known = getTrackedActivityIds();
  const missing = getStoredActivities()
    .filter(a => !isIndoor(a.type) && Number(a.distanceKm) >= MIN_RIDE_KM && !known.has(String(a.activityId)))
    .map(a => String(a.activityId));
  if (missing.length === 0) return { fetched: 0, waiting: 0 };
  if (!(await garminRoutingAvailable())) return { fetched: 0, waiting: missing.length };

  const deadline = Date.now() + budgetMs;
  const batch = missing.slice(0, limit);
  let fetched = 0;
  let stop = false;
  let next = 0;
  const worker = async () => {
    while (!stop && next < batch.length && Date.now() < deadline) {
      const id = batch[next++];
      try {
        saveActivityTrack(id, thin(await garminActivityTrack(id)));
        fetched++;
      } catch (err: any) {
        const status: number | undefined = err.response?.status;
        logger.warn(`[Ridden] Track of activity ${id} could not be read (${status ?? err.message})`);
        // A clear "not this ride" (404 and the like): stored empty, asked again after a week.
        if (status !== undefined && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)) saveActivityTrack(id, []);
        // Refused, rate-limited, a server error or no answer at all: nothing is written (a
        // Garmin hiccup is not a ride without GPS), and the rest waits for the next run.
        else stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  logger.info(`[Ridden] ${fetched} of ${batch.length} track(s) fetched, ${missing.length - fetched} still to come`);
  return { fetched, waiting: missing.length - fetched };
};

/** "How often has the athlete been here": the ridden lines, laid on a grid around one place. */
export interface RiddenIndex {
  /** How many lines (rides, saved routes) the index holds near that place. */
  lines: number;
  /**
   * How many of them came past this point. `reach` is in grid cells of 40 m around it: 1 for
   * a point on a road (GPS drift, the cycle path beside it), 3 for a place beside one.
   */
  times: (p: LatLng, reach?: number) => number;
}

const CELL_M = 40;
/** Two points of a recorded track further apart than this are a pause or a lost signal, not a road. */
const MAX_GAP_M = 500;

/**
 * The stored tracks, plus `extra` lines, within `radiusKm` of `center`. Null when nothing
 * was ever ridden there: the caller then knows it has nothing to steer by.
 */
export const buildRiddenIndex = (center: LatLng, radiusKm: number, extra: Array<Array<[number, number]>> = []): RiddenIndex | null => {
  const kx = 111_320 * Math.cos((center.lat * Math.PI) / 180);
  const ky = 110_540;
  const limit = radiusKm * 1000;
  const cellOf = (lat: number, lng: number): [number, number] =>
    [Math.floor(((lng - center.lng) * kx) / CELL_M), Math.floor(((lat - center.lat) * ky) / CELL_M)];
  const key = (cx: number, cy: number) => cx * 100_003 + cy;

  const counts = new Map<number, number>();
  let lines = 0;
  // A recorded track has a point every 40 m, so a long gap in one is a pause or a lost signal.
  // An extra line (a saved route) is thinned to its shape: there a long gap is a straight road.
  const sources = [
    ...getActivityTracks().map(track => ({ track, recorded: true })),
    ...extra.map(track => ({ track, recorded: false }))
  ];
  for (const { track, recorded } of sources) {
    const seen = new Set<number>();
    const mark = (lat: number, lng: number) => {
      if (Math.abs((lng - center.lng) * kx) > limit || Math.abs((lat - center.lat) * ky) > limit) return;
      const [cx, cy] = cellOf(lat, lng);
      seen.add(key(cx, cy));
    };
    for (let i = 0; i < track.length; i++) {
      mark(track[i][0], track[i][1]);
      if (i === 0) continue;
      const gap = metres(track[i - 1], track[i]);
      if (recorded && gap > MAX_GAP_M) continue;
      // Every cell the stretch crosses, not only the two it ends in.
      for (let d = CELL_M / 2; d < gap; d += CELL_M / 2) {
        const t = d / gap;
        mark(track[i - 1][0] + t * (track[i][0] - track[i - 1][0]), track[i - 1][1] + t * (track[i][1] - track[i - 1][1]));
      }
    }
    if (seen.size === 0) continue;
    lines++;
    // Once per line: riding a road out and back is still one ride over it.
    for (const cell of seen) counts.set(cell, (counts.get(cell) ?? 0) + 1);
  }
  if (lines === 0) return null;

  return {
    lines,
    times: (p: LatLng, reach = 1) => {
      const [cx, cy] = cellOf(p.lat, p.lng);
      let most = 0;
      for (let dx = -reach; dx <= reach; dx++) {
        for (let dy = -reach; dy <= reach; dy++) {
          const n = counts.get(key(cx + dx, cy + dy));
          if (n !== undefined && n > most) most = n;
        }
      }
      return most;
    }
  };
};
