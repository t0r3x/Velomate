import axios from 'axios';
import { getGarminClient, trySessionAuth } from './garmin.service';
import { PlannedRoute, RouteType } from './database.service';
import { LatLng, RoutePoint, RoutedTour, SurfaceGroup, SurfaceShares, withIssue } from './komoot.service';
import logger from '../logger';

/**
 * Garmin's course service: Trendline popularity routing, round-trip suggestions, and saving
 * a course to the athlete's account.
 *
 * These are the calls Garmin Connect's own Course Creator makes. They were read from the web
 * app on 2026-11-28 (connect.garmin.com/gc-api/course-service/...). Velomate calls the same
 * paths on connectapi.garmin.com with the session it already holds, which is how every other
 * Garmin call in the app works; routing, round trips, elevation and unpaved sections were
 * confirmed there the same day, saving a course was not. Every caller still treats a failure
 * here as "Garmin routing is not available" and carries on without it (see route.service.ts),
 * and GET /api/debug/garmin-routing reports what each path answers.
 *
 * Nothing here is a documented API: shapes are read defensively.
 */

const BASE = 'https://connectapi.garmin.com/course-service/course';

/** Garmin's course types, as the Course Creator sends them. GRAVEL_CYCLING does not exist (404). */
const COURSE_TYPES: Record<RouteType, string> = {
  road: 'ROAD_CYCLING',
  gravel: 'GRAVEL_BIKING',
  mtb: 'MOUNTAIN_BIKING'
};

/** The only directions the round-trip endpoint accepts; anything else is a 400. */
export const ROUND_TRIP_DIRECTIONS = ['north', 'east', 'south', 'west'] as const;
export type RoundTripDirection = typeof ROUND_TRIP_DIRECTIONS[number];

const bearer = (): string => {
  const token = (getGarminClient().client as any).oauth2Token?.access_token;
  if (!token) throw new Error('No active Garmin session.');
  return token;
};

const headers = () => ({ Authorization: `Bearer ${bearer()}`, 'Content-Type': 'application/json', Accept: 'application/json' });

/** True when there is a Garmin session to route with. */
export const garminRoutingAvailable = (): Promise<boolean> => trySessionAuth().catch(() => false);

// ── Geometry ─────────────────────────────────────────────────────────────────

const metresBetween = (a: LatLng, b: LatLng): number => {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
};

const lineMetres = (coords: LatLng[]): number => {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += metresBetween(coords[i - 1], coords[i]);
  return m;
};

/** Metres climbed and descended along a line. Garmin's elevations arrive smoothed already. */
const climb = (coords: RoutePoint[]): { up: number; down: number } => {
  let up = 0, down = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = coords[i].alt - coords[i - 1].alt;
    if (d > 0) up += d; else down -= d;
  }
  return { up, down };
};

/** Garmin only tells paved from unpaved. */
const surfacesFromUnpaved = (unpavedShare: number | null): SurfaceShares =>
  unpavedShare == null
    ? { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 1 }
    : { paved: Math.round((1 - unpavedShare) * 1000) / 1000, cobbles: 0, gravel: 0, trail: Math.round(unpavedShare * 1000) / 1000, unknown: 0 };

// ── Popularity routing through points ────────────────────────────────────────

/**
 * A route through the given points, in order, on Garmin's popularity routing for one bike
 * type: between the points it follows the roads and trails riders of that type actually use.
 * Returns the line only (no altitude, no surface): callers that keep the result finish it with
 * finishGarminTour(), so the distance-fitting loop does not pay for detail it throws away.
 */
export const garminRouteThrough = async (type: RouteType, points: LatLng[]): Promise<RoutedTour> => {
  if (points.length < 2) throw new Error('A route needs at least two points.');
  const [start, end] = [points[0], points[points.length - 1]];
  const { data } = await axios.post(
    `${BASE}/route/v2`,
    {
      startLat: start.lat, startLon: start.lng, endLat: end.lat, endLon: end.lng,
      deviceType: 'WEB',
      // The zoom a click was made at: Garmin snaps a point to the road network within a
      // distance that depends on it. 13 is an ordinary planning zoom.
      cleanCourseViaPoints: points.slice(1, -1).map(p => ({ clickedZoomLevel: 13, clickedLat: p.lat, clickedLon: p.lng }))
    },
    { params: { routeType: 'POPULARITY', courseType: COURSE_TYPES[type] }, headers: headers(), timeout: 40_000 }
  );

  const legs: any[] = Array.isArray(data?.route) ? data.route : [];
  const coords: RoutePoint[] = legs.flat()
    .filter((p: any) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map((p: number[]) => ({ lat: p[0], lng: p[1], alt: 0 }));
  // An answer without a line: Garmin has no way through these points for this bike type (a
  // stop on a sand track, for a road bike). That says something about the points, not about
  // the service, so callers can tell it from a failure.
  if (coords.length < 2) throw Object.assign(new Error('Garmin found no route through these points.'), { noRoute: true });

  return {
    distanceM: lineMetres(coords), durationS: 0, elevationUp: 0, elevationDown: 0,
    coords, surfaces: surfacesFromUnpaved(null), router: 'garmin'
  };
};

/**
 * Which parts of a line are unpaved, by Garmin: the answer lists the unpaved sections as
 * { startDistance, endDistance } in metres along the line. Returned on the tour as one surface
 * per point ('paved', or 'trail' for unpaved: Garmin tells no more than that) plus the shares.
 * Works for any line, not only one Garmin routed. The tour comes back unchanged when Garmin
 * does not answer.
 */
export const withGarminSurface = async (tour: RoutedTour): Promise<RoutedTour> => {
  try {
    const at: number[] = [0];
    for (let i = 1; i < tour.coords.length; i++) at.push(at[i - 1] + metresBetween(tour.coords[i - 1], tour.coords[i]));
    const geoPoints = tour.coords.map((c, i) => ({ latitude: c.lat, longitude: c.lng, elevation: c.alt, distance: at[i], timestamp: null }));
    const { data } = await axios.post(`${BASE}/onroute-features`, geoPoints, {
      params: { fetchClimbs: false, fetchHazards: false, fetchUnpavedSections: true, hazardType: false },
      headers: headers(), timeout: 40_000, maxBodyLength: Infinity
    });
    const unpaved = data?.unpavedSections;
    const sections: Array<[number, number]> = (Array.isArray(unpaved?.unpavedCourseSections) ? unpaved.unpavedCourseSections : [])
      .map((s: any): [number, number] => [Number(s?.startDistance), Number(s?.endDistance)])
      .filter(([from, to]: [number, number]) => Number.isFinite(from) && Number.isFinite(to) && to > from);
    const percentage = Number(unpaved?.unpavedPercentage);
    // No sections is "all paved" only when Garmin says 0% too. With a share above zero the sections
    // were there but in a shape this code cannot read: unknown, not a line marked paved throughout.
    if (sections.length === 0 && !(Number.isFinite(percentage) && percentage === 0)) {
      if (Number.isFinite(percentage)) logger.warn(`[Garmin routes] Surface answer says ${percentage}% unpaved but has no readable sections: surface left unknown`);
      return tour;
    }

    const total = at[at.length - 1];
    let unpavedM = 0;
    const surfaceAt: SurfaceGroup[] = tour.coords.map((_, i) => {
      if (i === tour.coords.length - 1) return 'paved';
      const middle = (at[i] + at[i + 1]) / 2;
      const isUnpaved = sections.some(([from, to]) => middle >= from && middle < to);
      if (isUnpaved) unpavedM += at[i + 1] - at[i];
      return isUnpaved ? 'trail' : 'paved';
    });
    return { ...tour, surfaceAt, surfaces: surfacesFromUnpaved(total > 0 ? unpavedM / total : 0) };
  } catch (err: any) {
    logger.warn(`[Garmin routes] Surface lookup failed: ${err.message}`);
    return tour;
  }
};

/**
 * Altitude and the unpaved share for a Garmin-routed line. The two calls are independent: when
 * the altitude fails the line stays flat but is still asked for its surface (a gravel loop of
 * unknown surface would skip the minimum-unpaved check), and when the surface fails it stays
 * unknown. A tour that already carries its surface per point (withGarminSurface, or a line
 * mixed with Komoot's) keeps it.
 */
export const finishGarminTour = async (tour: RoutedTour): Promise<RoutedTour> => {
  let coords = tour.coords;
  try {
    const { data } = await axios.post(
      `${BASE}/elevation`,
      coords.map(c => [c.lat, c.lng, null]),
      { params: { smoothingEnabled: true }, headers: headers(), timeout: 40_000, maxBodyLength: Infinity }
    );
    if (!Array.isArray(data) || data.length !== coords.length) {
      throw new Error(`answer has ${Array.isArray(data) ? data.length : 'no'} points for ${coords.length}`);
    }
    coords = coords.map((c, i) => ({ ...c, alt: Number.isFinite(data[i]?.[2]) ? data[i][2] : 0 }));
  } catch (err: any) {
    logger.warn(`[Garmin routes] Elevation lookup failed: ${err.message}`);
    // Noted on the line when it is flat: its climbing and riding time would be wrong without a
    // word. A line that came with altitude of its own (Garmin's round trips) keeps it, unflagged.
    const hasAltitude = tour.elevationUp > 0 || tour.coords.some(c => !!c.alt);
    const flat = hasAltitude ? tour : withIssue(tour, 'no-elevation');
    return tour.surfaceAt ? flat : withGarminSurface(flat);
  }

  const { up, down } = climb(coords);
  const withAltitude: RoutedTour = { ...tour, coords, elevationUp: up, elevationDown: down };
  return tour.surfaceAt ? withAltitude : withGarminSurface(withAltitude);
};

// ── The track of a ride ──────────────────────────────────────────────────────

/**
 * Where one recorded ride went, as [lat, lng] points: the polyline Garmin Connect draws on the
 * activity's map. Empty for a ride without GPS (a trainer session). Lives here, not with the
 * activity sync, because only the route planner wants it (see ridden.service.ts).
 */
export const garminActivityTrack = async (activityId: string): Promise<Array<[number, number]>> => {
  const { data } = await axios.get(`https://connectapi.garmin.com/activity-service/activity/${encodeURIComponent(activityId)}/details`, {
    params: { maxChartSize: 1, maxPolylineSize: 4000 },
    headers: headers(), timeout: 30_000
  });
  const polyline: any[] = Array.isArray(data?.geoPolylineDTO?.polyline) ? data.geoPolylineDTO.polyline : [];
  return polyline
    .map((p: any): [number, number] => [Number(p?.lat ?? p?.latitude), Number(p?.lon ?? p?.lng ?? p?.longitude)])
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0));
};

// ── Round-trip suggestions ───────────────────────────────────────────────────

/**
 * Garmin's own loop suggestions from a start point: up to three per direction, each built by
 * the same popularity routing. They arrive complete, with altitude.
 */
export const garminRoundTrips = async (
  type: RouteType, start: LatLng, distanceM: number, direction: RoundTripDirection
): Promise<RoutedTour[]> => {
  const { data } = await axios.get(`${BASE}/roundTripRoutes/multiple`, {
    params: {
      courseType: COURSE_TYPES[type], direction, distance: Math.round(distanceM),
      routeType: 'POPULARITY', startLat: start.lat, startLon: start.lng
    },
    headers: headers(), timeout: 40_000
  });
  const courses: any[] = Array.isArray(data?.roundTripRouteCourses) ? data.roundTripRouteCourses : [];
  const tours: RoutedTour[] = [];
  for (const c of courses) {
    const coords: RoutePoint[] = (Array.isArray(c?.geoPoints) ? c.geoPoints : [])
      .filter((p: any) => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude))
      .map((p: any) => ({ lat: p.latitude, lng: p.longitude, alt: Number.isFinite(p.elevation) ? p.elevation : 0 }));
    if (coords.length < 2) continue;
    const measured = climb(coords);
    tours.push({
      distanceM: Number.isFinite(c.distanceMeter) ? c.distanceMeter : lineMetres(coords),
      durationS: 0,
      elevationUp: Number.isFinite(c.elevationGainMeter) ? c.elevationGainMeter : measured.up,
      elevationDown: Number.isFinite(c.elevationLossMeter) ? c.elevationLossMeter : measured.down,
      coords,
      surfaces: surfacesFromUnpaved(null),
      router: 'garmin'
    });
  }
  return tours;
};

// ── Saving a course ──────────────────────────────────────────────────────────

/** Garmin activity type ids for a course, used when the lookup below cannot be made. */
const ACTIVITY_TYPE_FALLBACK: Record<RouteType, { key: string; id: number }> = {
  road:   { key: 'road_biking',     id: 10 },
  gravel: { key: 'gravel_cycling',  id: 143 },
  mtb:    { key: 'mountain_biking', id: 5 }
};

const activityTypePk = async (type: RouteType): Promise<number> => {
  const wanted = ACTIVITY_TYPE_FALLBACK[type];
  try {
    const { data } = await axios.get('https://connectapi.garmin.com/activity-service/activity/activityTypes', { headers: headers(), timeout: 15_000 });
    const match = (Array.isArray(data) ? data : []).find((t: any) => t?.typeKey === wanted.key);
    if (Number.isFinite(match?.typeId)) return match.typeId;
  } catch (err: any) {
    logger.warn(`[Garmin routes] Activity type lookup failed (${err.message}), using ${wanted.id} for ${wanted.key}`);
  }
  return wanted.id;
};

/**
 * Answers to the direct course create that mean "this endpoint did not take that body", after
 * which Garmin's own GPX import is tried. Anything else (5xx, a timeout, no answer) may come after
 * the course was stored, so it is not retried another way.
 */
const GPX_FALLBACK_STATUSES = new Set([400, 404, 405, 415, 422]);

const garminError = (err: any): string =>
  `${err.response?.status ?? 'no response'}: ${JSON.stringify(err.response?.data ?? err.message).slice(0, 300)}`;

/**
 * The course object, in the shape the Course Creator holds one (read from a round-trip
 * suggestion, which the web app saves as it is after filling in name, type and privacy).
 * rulePK 2 is private: a route sent from Velomate is the athlete's own business.
 */
const buildCourse = (route: PlannedRoute, typePk: number) => {
  let distance = 0;
  const geoPoints = route.geometry.map(([lat, lng, alt], i) => {
    if (i > 0) {
      const [pLat, pLng] = route.geometry[i - 1];
      distance += metresBetween({ lat: pLat, lng: pLng }, { lat, lng });
    }
    return { latitude: lat, longitude: lng, elevation: alt, distance: Math.round(distance * 1000) / 1000, timestamp: null };
  });
  const lats = route.geometry.map(p => p[0]);
  const lngs = route.geometry.map(p => p[1]);
  return {
    courseName: route.name.slice(0, 60),
    description: route.description?.slice(0, 500) ?? null,
    activityTypePk: typePk,
    rulePK: 2,
    sourceTypeId: 3,
    coordinateSystem: 'WGS84',
    openStreetMap: false,
    matchedToSegments: false,
    hasTurnDetectionDisabled: false,
    includeLaps: false,
    hasPaceBand: false,
    hasPowerGuide: false,
    favorite: false,
    elapsedSeconds: null,
    speedMeterPerSecond: null,
    distanceMeter: distance,
    elevationGainMeter: route.elevationUp,
    elevationLossMeter: route.elevationDown,
    startPoint: { ...geoPoints[0], distance: 0 },
    boundingBox: {
      center: null,
      lowerLeft: { latitude: Math.min(...lats), longitude: Math.min(...lngs) },
      upperRight: { latitude: Math.max(...lats), longitude: Math.max(...lngs) }
    },
    courseLines: [{
      points: null, distanceInMeters: distance, courseId: null, sortOrder: 1,
      numberOfPoints: geoPoints.length, bearing: 0, coordinateSystem: 'WGS84'
    }],
    coursePoints: [],
    geoPoints
  };
};

/**
 * Save the route as a course in the athlete's Garmin account. Tried two ways, in order:
 * the course object posted directly, and (when Garmin refuses that) Garmin's own GPX import,
 * which parses the file into a course object that is then posted. The second is the route
 * other open-source clients take; the first avoids a round trip and keeps the altitude.
 * Returns the new course id. A thrown error carries `courseMayExist` when Garmin may have stored
 * the course anyway (a server error, a timeout, an answer without an id).
 */
export const createGarminCourse = async (route: PlannedRoute, gpx: string): Promise<string> => {
  if (!(await trySessionAuth())) throw new Error('Not authenticated.');
  const typePk = await activityTypePk(route.type);

  const post = async (body: any): Promise<string> => {
    const { data } = await axios.post(BASE, body, { headers: headers(), timeout: 60_000, maxBodyLength: Infinity });
    if (data?.courseId == null) throw new Error('Garmin did not return a course id.');
    return String(data.courseId);
  };

  try {
    const id = await post(buildCourse(route, typePk));
    logger.info(`[Garmin routes] Course ${id} created for "${route.name}"`);
    return id;
  } catch (err: any) {
    const status: number | undefined = err.response?.status;
    // Only an answer that says this endpoint did not take the body is worth the other way. A
    // server error or no answer at all may come after Garmin stored the course: a GPX import
    // then would leave two, and only the athlete can delete one. Those fail here instead.
    if (status === undefined || !GPX_FALLBACK_STATUSES.has(status)) {
      if (status === undefined || status >= 500) err.courseMayExist = true;
      throw err;
    }
    logger.warn(`[Garmin routes] Direct course create refused (${garminError(err)}), trying GPX import`);
  }

  const form = new FormData();
  form.append('file', new Blob([gpx], { type: 'application/gpx+xml' }), 'route.gpx');
  // With a timeout, like every other call here: fetch has none of its own, and a connection
  // Garmin holds open would leave the request (and the card's spinner) waiting for good.
  const imported = await fetch(`${BASE}/import`, {
    method: 'POST', headers: { Authorization: `Bearer ${bearer()}` }, body: form, signal: AbortSignal.timeout(60_000)
  });
  if (!imported.ok) throw new Error(`Garmin refused the route file (${imported.status}).`);
  const parsed: any = await imported.json();
  const id = await post({ ...parsed, courseName: route.name.slice(0, 60), activityTypePk: typePk, rulePK: 2, sourceTypeId: 3, coordinateSystem: 'WGS84' })
    .catch((err: any) => {
      const status: number | undefined = err.response?.status;
      if (status === undefined || status >= 500) err.courseMayExist = true;
      throw err;
    });
  logger.info(`[Garmin routes] Course ${id} created for "${route.name}" via GPX import`);
  return id;
};

// ── The athlete's own courses, for importing them ─────────────────────────────

export interface GarminCourseSummary {
  courseId: string;
  name: string;
  distanceKm: number;
  elevationUp: number;
  /** Garmin's activity type key, e.g. road_biking, gravel_cycling, mountain_biking. */
  typeKey: string | null;
  createdAt: string | null;
}

/**
 * The courses in the athlete's Garmin account, newest first. The list the Garmin Connect web app
 * shows (web-gateway/course/owner, confirmed on connectapi on 29 Nov 2026).
 */
export const listGarminCourses = async (): Promise<GarminCourseSummary[]> => {
  if (!(await trySessionAuth())) throw new Error('Not authenticated.');
  const { data } = await axios.get('https://connectapi.garmin.com/web-gateway/course/owner/', { headers: headers(), timeout: 30_000 });
  const list: any[] = Array.isArray(data?.coursesForUser) ? data.coursesForUser : [];
  return list
    .filter(c => c?.courseId != null)
    .map(c => ({
      courseId: String(c.courseId),
      name: String(c.courseName ?? 'Garmin course'),
      distanceKm: Math.round((Number(c.distanceInMeters) || 0) / 100) / 10,
      elevationUp: Math.round(Number(c.elevationGainInMeters) || 0),
      typeKey: typeof c.activityType?.typeKey === 'string' ? c.activityType.typeKey : null,
      createdAt: typeof c.createdDate === 'string' ? c.createdDate : (Number.isFinite(c.createdDate) ? new Date(c.createdDate).toISOString() : null)
    }))
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
};

/** One course's line (geoPoints, with altitude), name and activity type. */
export const fetchGarminCourse = async (courseId: string): Promise<{ name: string; typeKey: string | null; points: RoutePoint[] }> => {
  if (!/^\d+$/.test(courseId)) throw new Error('Not a Garmin course id.');
  if (!(await trySessionAuth())) throw new Error('Not authenticated.');
  const { data } = await axios.get(`${BASE}/${courseId}`, { headers: headers(), timeout: 30_000 });
  const raw: any[] = Array.isArray(data?.geoPoints) ? data.geoPoints : [];
  const points: RoutePoint[] = raw
    .filter(p => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude))
    .map(p => ({ lat: p.latitude, lng: p.longitude, alt: Number.isFinite(p.elevation) ? p.elevation : 0 }));
  return {
    name: String(data?.courseName ?? 'Garmin course'),
    typeKey: typeof data?.activityType?.typeKey === 'string' ? data.activityType.typeKey : null,
    points
  };
};

// ── Debug probe ──────────────────────────────────────────────────────────────

/**
 * What each routing path answers on connectapi for the current session, without creating
 * anything. For GET /api/debug/garmin-routing: the way to confirm (or rule out) popularity
 * routing on a real account.
 */
export const probeGarminRouting = async (start: LatLng, type: RouteType = 'road'): Promise<Record<string, unknown>> => {
  const report: Record<string, unknown> = {};
  const attempt = async (name: string, run: () => Promise<unknown>) => {
    try { report[name] = await run(); } catch (err: any) { report[name] = { failed: garminError(err) }; }
  };
  const via = { lat: start.lat + 0.03, lng: start.lng + 0.03 };
  await attempt('routeThrough (POST /course-service/course/route/v2)', async () => {
    const tour = await garminRouteThrough(type, [start, via, start]);
    return { ok: true, points: tour.coords.length, km: Math.round(tour.distanceM / 100) / 10 };
  });
  await attempt('roundTrips (GET /course-service/course/roundTripRoutes/multiple)', async () => {
    const tours = await garminRoundTrips(type, start, 30_000, 'north');
    return { ok: true, routes: tours.length, km: tours.map(t => Math.round(t.distanceM / 100) / 10) };
  });
  await attempt('elevation + surface (POST /elevation, /onroute-features)', async () => {
    const tour = await finishGarminTour(await garminRouteThrough(type, [start, via]));
    return { ok: true, climb: Math.round(tour.elevationUp), surfaces: tour.surfaces };
  });
  await attempt('surface per stretch, before altitude (POST /onroute-features)', async () => {
    const tour = await withGarminSurface(await garminRouteThrough(type, [start, via]));
    return { ok: !!tour.surfaceAt, surfaces: tour.surfaces };
  });
  // Read-only: where the athlete's own courses can be listed, for importing them.
  await attempt('courses (GET /web-gateway/course/owner/)', async () => {
    const list = await listGarminCourses();
    return { ok: true, count: list.length, newest: list[0]?.name ?? null };
  });
  await attempt('activityTypes', async () => ({
    road: await activityTypePk('road'), gravel: await activityTypePk('gravel'), mtb: await activityTypePk('mtb')
  }));
  return report;
};
