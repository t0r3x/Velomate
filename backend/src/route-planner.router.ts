import { Router, Request, Response } from 'express';
import {
  getPlannedRoutes, getPlannedRoute, savePlannedRoute, deletePlannedRoute,
  markPlannedRouteSynced
} from './services/database.service';
import {
  generateRoutes, parseRouteRequest, getRouteProgress, getRouteNotice, getRoutePrefs, setRouteHome, sanitizeStart, isRouteType,
  sanitizeForm, setRouteForm,
  buildGpx, gpxFileName, RouteError, reworkRoute, ROUTE_ADJUSTMENTS, RouteAdjustment, withEstimates, MAX_REWORK_NOTE_CHARS,
  reshapeRoute, undoRouteEdit, canUndoEdit, forgetRouteEdit, nearbyHighlights, withEstimatesAll,
  MIN_DISTANCE_KM, MAX_DISTANCE_KM, MAX_ROUTE_COUNT, MAX_WISHES_CHARS
} from './services/route.service';
import { searchPlaces, reversePlace } from './services/komoot.service';
import { createGarminCourse, garminRoutingAvailable, probeGarminRouting, garminActivityTrack, withGarminSurface } from './services/garmin-routes.service';
import { getStoredActivities, getActivityTrack } from './services/database.service';
import { getGeminiKey } from './services/gemini.service';
import logger from './logger';

/**
 * The route planner's API. Its own router, mounted by server.ts: the planner is a separate
 * view that shares nothing with the training plan beyond the Garmin session and the AI key,
 * and its routes should not have to be found among the plan's.
 */
export const routePlannerRouter = Router();

const fail = (res: Response, err: any, fallback: string) => {
  if (err instanceof RouteError) return res.status(err.status).json({ error: err.message });
  logger.error(`[Routes] ${fallback}: ${err?.message ?? err}`);
  return res.status(500).json({ error: fallback });
};

const routeFromParam = (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const route = Number.isInteger(id) ? getPlannedRoute(id) : null;
  if (!route) res.status(404).json({ error: 'Route not found.' });
  return route;
};

const parseCoord = (lat: unknown, lng: unknown) => sanitizeStart({ lat: Number(lat), lng: Number(lng) });

/** Everything the planner view needs to draw itself: both lists, the preferences, and whether a generation is running. */
routePlannerRouter.get('/api/routes', (_req: Request, res: Response) => {
  res.json({
    suggestions: withEstimatesAll(getPlannedRoutes('suggested')),
    saved: withEstimatesAll(getPlannedRoutes('saved')),
    prefs: getRoutePrefs(),
    progress: getRouteProgress(),
    limits: { minKm: MIN_DISTANCE_KM, maxKm: MAX_DISTANCE_KM, maxCount: MAX_ROUTE_COUNT, maxWishes: MAX_WISHES_CHARS }
  });
});

routePlannerRouter.get('/api/routes/progress', (_req: Request, res: Response) => {
  res.json({ progress: getRouteProgress() });
});

/**
 * Generate a batch. Answers when the batch is stored, which takes from ten seconds to a few
 * minutes depending on the AI model; the view polls /progress meanwhile for the step.
 */
routePlannerRouter.post('/api/routes/generate', async (req: Request, res: Response) => {
  try {
    if (!getGeminiKey()) throw new RouteError(400, 'Add an AI API key first.');
    const suggestions = await generateRoutes(parseRouteRequest(req.body));
    res.json({ suggestions, prefs: getRoutePrefs(), notice: getRouteNotice() });
  } catch (err: any) {
    fail(res, err, 'Routes could not be generated.');
  }
});

/** One route again with one thing changed (see reworkRoute()). Answers with the new version. */
routePlannerRouter.post('/api/routes/:id/rework', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const adjust = req.body?.adjust;
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Route not found.' });
  if (!ROUTE_ADJUSTMENTS.includes(adjust)) return res.status(400).json({ error: 'Unknown adjustment.' });
  const wish = typeof req.body?.wish === 'string' && req.body.wish.trim() ? req.body.wish.trim().slice(0, MAX_REWORK_NOTE_CHARS) : null;
  try {
    const { route, summary, unchanged } = await reworkRoute(id, adjust as RouteAdjustment, req.body?.adventure === true, wish);
    res.json({ route, summary, unchanged: unchanged === true });
  } catch (err: any) {
    fail(res, err, 'The route could not be reworked.');
  }
});

/** The form's choices as the athlete changes them, so the planner opens the way it was left. */
routePlannerRouter.post('/api/routes/form', (req: Request, res: Response) => {
  const form = sanitizeForm(req.body);
  if (!form) return res.status(400).json({ error: 'Those choices are not valid.' });
  res.json({ prefs: setRouteForm(form) });
});

/**
 * A hand edit of a saved route: the line grabbed at `from` and dropped at `to`. Answers with the
 * route as it is now and whether the edit can be undone.
 */
routePlannerRouter.post('/api/routes/:id/reshape', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (route.status !== 'saved') return res.status(400).json({ error: 'Save the route first, then edit it.' });
  const from = parseCoord(req.body?.from?.lat, req.body?.from?.lng);
  const to = parseCoord(req.body?.to?.lat, req.body?.to?.lng);
  if (!from || !to) return res.status(400).json({ error: 'Invalid coordinates.' });
  try {
    const edited = await reshapeRoute(route.id, from, to);
    res.json({ route: edited, canUndo: canUndoEdit(route.id), wasInGarmin: !!route.garminCourseId });
  } catch (err: any) {
    fail(res, err, 'The route could not be changed.');
  }
});

/** Highlights near a route that it does not pass, shown while editing it. */
routePlannerRouter.get('/api/routes/:id/nearby', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Route not found.' });
  try {
    res.json({ highlights: await nearbyHighlights(id) });
  } catch (err: any) {
    fail(res, err, 'Highlights nearby could not be loaded.');
  }
});

routePlannerRouter.post('/api/routes/:id/undo-edit', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  try {
    res.json({ route: undoRouteEdit(route.id), canUndo: false });
  } catch (err: any) {
    fail(res, err, 'The edit could not be undone.');
  }
});

routePlannerRouter.post('/api/routes/home', (req: Request, res: Response) => {
  const home = req.body?.home == null ? null : sanitizeStart(req.body.home);
  if (req.body?.home != null && !home) return res.status(400).json({ error: 'That is not a valid place.' });
  res.json({ prefs: setRouteHome(home) });
});

routePlannerRouter.get('/api/routes/places', async (req: Request, res: Response) => {
  const q = String(req.query.q ?? '').trim().slice(0, 120);
  if (q.length < 2) return res.json({ places: [] });
  try {
    res.json({ places: await searchPlaces(q, parseCoord(req.query.lat, req.query.lng) ?? undefined) });
  } catch {
    res.status(502).json({ error: 'Place search is not available right now.' });
  }
});

routePlannerRouter.get('/api/routes/place-name', async (req: Request, res: Response) => {
  const point = parseCoord(req.query.lat, req.query.lng);
  if (!point) return res.status(400).json({ error: 'Invalid coordinates.' });
  res.json({ label: await reversePlace(point) });
});

routePlannerRouter.post('/api/routes/:id/save', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  savePlannedRoute(route.id);
  const saved = getPlannedRoute(route.id);
  res.json({ route: saved && withEstimates(saved) });
});

routePlannerRouter.delete('/api/routes/:id', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  deletePlannedRoute(route.id);
  forgetRouteEdit(route.id);
  res.json({ success: true });
});

routePlannerRouter.get('/api/routes/:id/gpx', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${gpxFileName(route)}"`);
  res.send(buildGpx(route));
});

/**
 * Save the route as a private course in the athlete's Garmin account. A route sent once is
 * not sent again: Garmin would hold two identical courses, and only the athlete can delete one.
 */
routePlannerRouter.post('/api/routes/:id/send-to-garmin', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (route.garminCourseId) {
    return res.json({ route: withEstimates(route), alreadySent: true });
  }
  try {
    if (!(await garminRoutingAvailable())) return res.status(401).json({ error: 'Not connected to Garmin. Reconnect and try again.' });
    const courseId = await createGarminCourse(route, buildGpx(route));
    // A course in Garmin belongs to a route worth keeping: sending one saves it too.
    savePlannedRoute(route.id);
    markPlannedRouteSynced(route.id, courseId);
    // The course is this line now: undoing the edit would put back the old course link.
    forgetRouteEdit(route.id);
    const sent = getPlannedRoute(route.id);
    res.json({ route: sent && withEstimates(sent), alreadySent: false });
  } catch (err: any) {
    logger.error(`[Routes] Send to Garmin failed for route ${route.id}: ${err.response?.status ?? ''} ${JSON.stringify(err.response?.data ?? err.message).slice(0, 400)}`);
    res.status(502).json({ error: 'Garmin did not accept the route. You can still download it as GPX and import it in Garmin Connect.' });
  }
});

/**
 * Debug-only: what Garmin's routing paths answer for the current session. Popularity routing
 * was read from the Garmin Connect web app, not confirmed on the host Velomate calls; this is
 * how to confirm it. Creates nothing in the account.
 */
routePlannerRouter.get('/api/debug/garmin-routing', async (req: Request, res: Response) => {
  if (!(await garminRoutingAvailable())) return res.status(401).json({ error: 'Not authenticated.' });
  const start = parseCoord(req.query.lat, req.query.lng) ?? getRoutePrefs().home ?? getRoutePrefs().last?.start;
  if (!start) return res.status(400).json({ error: 'Pass ?lat=..&lng=.. (no home or earlier start is stored).' });
  const report = await probeGarminRouting(start, isRouteType(req.query.type) ? req.query.type : 'road');
  // Adventure mode reads where past rides went; this shows whether Garmin hands that over.
  const ride = getStoredActivities().find(a => !/virtual|indoor/i.test(String(a.type ?? '')) && Number(a.distanceKm) >= 10);
  if (ride) {
    try {
      const track = await garminActivityTrack(String(ride.activityId));
      report['activity track (GET /activity-service/activity/{id}/details)'] = { ok: track.length > 1, points: track.length, rideKm: ride.distanceKm };
    } catch (err: any) {
      report['activity track (GET /activity-service/activity/{id}/details)'] = { failed: err.response?.status ?? err.message };
    }
  }
  // How unpaved the athlete's own recent rides of this type are, by Garmin: the yardstick for
  // what a gravel or mountain bike route should come to.
  const wanted = req.query.type === 'mtb' ? /mountain/ : req.query.type === 'road' ? /road/ : /gravel/;
  const own = getStoredActivities().filter(a => wanted.test(String(a.type ?? ''))).slice(0, 5);
  const surfaces: unknown[] = [];
  for (const ride of own) {
    const track = getActivityTrack(String(ride.activityId));
    if (!track) { surfaces.push({ date: String(ride.startTime).slice(0, 10), km: ride.distanceKm, track: 'none stored' }); continue; }
    const coords = track.map(([lat, lng]) => ({ lat, lng, alt: 0 }));
    const tour = await withGarminSurface({ distanceM: 0, durationS: 0, elevationUp: 0, elevationDown: 0, coords, surfaces: { paved: 0, cobbles: 0, gravel: 0, trail: 0, unknown: 1 }, router: 'garmin' });
    surfaces.push({ date: String(ride.startTime).slice(0, 10), km: ride.distanceKm, unpavedShare: tour.surfaces.unknown > 0.5 ? null : Math.round(tour.surfaces.trail * 100) / 100 });
  }
  report['own rides: unpaved share by Garmin'] = surfaces;
  res.json(report);
});
