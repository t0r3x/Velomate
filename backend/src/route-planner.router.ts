import express, { Router, Request, Response } from 'express';
import {
  getPlannedRoutes, getPlannedRoute, savePlannedRoute, deletePlannedRoute,
  markPlannedRouteSynced
} from './services/database.service';
import {
  generateRoutes, cancelGeneration, parseRouteRequest, getRouteProgress, getRoutePartials, getGenerationNotice, getRoutePrefs, setRouteHome, sanitizeStart, isRouteType,
  sanitizeForm, setRouteForm, sanitizeMapLayers, setRouteMap,
  buildGpx, gpxFileName, RouteError, reworkRoute, ROUTE_ADJUSTMENTS, RouteAdjustment, withEstimates, MAX_REWORK_NOTE_CHARS,
  trainingTargets, reshapeRoute, reverseRoute, stepRouteEdit, editState, forgetRouteEdit, finishRouteEdit, cancelRouteEdit, pendingRouteEdits, isRouteBusy, beginSend, endSend, highlightsInView, effortScale, nearbyHighlights, withEstimatesAll,
  fillSurfaceLine, backfillSurfaces, highlightDates, renameRoute, garminCoursesForImport, importGarminCourse, importGpx, MAX_GPX_BYTES,
  MIN_DISTANCE_KM, MAX_DISTANCE_KM, MAX_ROUTE_COUNT, MAX_WISHES_CHARS
} from './services/route.service';
import { searchPlaces, reversePlace } from './services/komoot.service';
import { createGarminCourse, garminRoutingAvailable, probeGarminRouting, garminActivityTrack, withGarminSurface } from './services/garmin-routes.service';
import {
  getStoredActivities, getActivityTrack, getSetting, getCurrentFreeSuggestion, getStoredRecommendation, markFreeSuggestionSynced
} from './services/database.service';
import { syncAndScheduleWorkouts, syncFreeWorkout } from './services/workout.service';
import { localDate } from './utils';
import { getGeminiKey, isGenerationInFlight } from './services/gemini.service';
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

/** 409 with the reason when the route is being edited or sent right now; true when it answered. */
const refuseBusy = (res: Response, id: number): boolean => {
  const busy = isRouteBusy(id);
  if (!busy) return false;
  res.status(409).json({
    error: busy === 'reshaping' ? 'A change to this route is still being routed.' : 'This route is being sent to Garmin right now.'
  });
  return true;
};

/** Everything the planner view needs to draw itself: both lists, the preferences, and whether a generation is running. */
routePlannerRouter.get('/api/routes', (_req: Request, res: Response) => {
  // Stored routes whose surface is not yet complete are finished in the background (not awaited).
  void backfillSurfaces();
  const saved = withEstimatesAll(getPlannedRoutes('saved'));
  res.json({
    suggestions: withEstimatesAll(getPlannedRoutes('suggested')),
    saved,
    // What can be undone and redone per saved route, so a reloaded planner shows it right.
    editHistory: Object.fromEntries(saved.map(r => [r.id, editState(r.id)])),
    // Saved routes left mid-edit (neither Done nor Cancel): the planner opens them in edit mode again.
    editing: pendingRouteEdits(),
    prefs: getRoutePrefs(),
    progress: getRouteProgress(),
    limits: { minKm: MIN_DISTANCE_KM, maxKm: MAX_DISTANCE_KM, maxCount: MAX_ROUTE_COUNT, maxWishes: MAX_WISHES_CHARS },
    // Effort as a choice in the form: the distance per level for each bike type, at the athlete's pace.
    effortScale: effortScale({ minKm: MIN_DISTANCE_KM, maxKm: MAX_DISTANCE_KM }),
    // "Match my training": the coach's next session and its distance per bike type, or null.
    training: trainingTargets()
  });
});

/** The running generation's step, and the routes of it that are already drawn (provisional). */
routePlannerRouter.get('/api/routes/progress', (_req: Request, res: Response) => {
  const progress = getRouteProgress();
  // Once it is done: what the athlete should know about it (shown under the form, as after Generate).
  res.json({ progress, partial: getRoutePartials(), notice: progress ? null : getGenerationNotice() });
});

/**
 * Generate a batch. Answers when the batch is stored, which takes from ten seconds to a few
 * minutes depending on the AI model; the view polls /progress meanwhile for the step.
 */
routePlannerRouter.post('/api/routes/generate', async (req: Request, res: Response) => {
  try {
    if (!getGeminiKey()) throw new RouteError(400, 'Add an AI API key first.');
    const suggestions = await generateRoutes(parseRouteRequest(req.body));
    res.json({ suggestions, prefs: getRoutePrefs(), notice: getGenerationNotice() });
  } catch (err: any) {
    fail(res, err, 'Routes could not be generated.');
  }
});

/** Stop the running generation; the suggestions stay as they were. `cancelled` false when none was running. */
routePlannerRouter.post('/api/routes/cancel', (_req: Request, res: Response) => {
  res.json({ cancelled: cancelGeneration() });
});

/** One route again with one thing changed (see reworkRoute()). Answers with the new version. */
routePlannerRouter.post('/api/routes/:id/rework', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const adjust = req.body?.adjust;
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Route not found.' });
  if (!ROUTE_ADJUSTMENTS.includes(adjust)) return res.status(400).json({ error: 'Unknown adjustment.' });
  const wish = typeof req.body?.wish === 'string' && req.body.wish.trim() ? req.body.wish.trim().slice(0, MAX_REWORK_NOTE_CHARS) : null;
  try {
    const { route, summary, unchanged, notice } = await reworkRoute(id, adjust as RouteAdjustment, req.body?.adventure === true, wish);
    res.json({ route, summary, unchanged: unchanged === true, notice });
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
 * route as it is now and what can be undone and redone.
 */
routePlannerRouter.post('/api/routes/:id/reshape', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (route.status !== 'saved') return res.status(400).json({ error: 'Save the route first, then edit it.' });
  // Either the line grabbed at `from`, or via point `moveIndex` moved; both dropped at `to`.
  // Or via point `removeIndex` taken out, which needs no `to`.
  const from = req.body?.from ? parseCoord(req.body.from.lat, req.body.from.lng) : null;
  const moveIndex = Number.isInteger(req.body?.moveIndex) ? req.body.moveIndex : undefined;
  const removeIndex = Number.isInteger(req.body?.removeIndex) ? req.body.removeIndex : undefined;
  const to = parseCoord(req.body?.to?.lat, req.body?.to?.lng);
  // Or a point added on the line at `insertAt`: the line itself stays, so does its Garmin course.
  const insertAt = req.body?.insertAt ? parseCoord(req.body.insertAt.lat, req.body.insertAt.lng) : null;
  if (req.body?.insertAt && !insertAt) return res.status(400).json({ error: 'Invalid coordinates.' });
  if (!insertAt && removeIndex === undefined && (!to || (!from && moveIndex === undefined))) return res.status(400).json({ error: 'Invalid coordinates.' });
  try {
    const edited = await reshapeRoute(route.id, insertAt ? { insertAt } : removeIndex !== undefined ? { removeIndex } : { from: from ?? undefined, moveIndex, to: to! });
    res.json({ route: edited, ...editState(route.id), wasInGarmin: !!route.garminCourseId && !insertAt });
  } catch (err: any) {
    fail(res, err, 'The route could not be changed.');
  }
});

/** A saved route the other way round, as an edit: undo puts it back. */
routePlannerRouter.post('/api/routes/:id/reverse', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (route.status !== 'saved') return res.status(400).json({ error: 'Save the route first, then edit it.' });
  try {
    const { route: reversed, changedKm } = await reverseRoute(route.id);
    res.json({ route: reversed, changedKm, ...editState(route.id), wasInGarmin: !!route.garminCourseId });
  } catch (err: any) {
    fail(res, err, 'The route could not be reversed.');
  }
});

/**
 * Highlights a route does not pass, shown while editing it: along the route, or with `lat`,
 * `lng` and `radiusKm` in the part of the map being looked at.
 */
routePlannerRouter.get('/api/routes/:id/nearby', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Route not found.' });
  const center = req.query.lat != null ? parseCoord(req.query.lat, req.query.lng) : null;
  const radiusKm = Number(req.query.radiusKm);
  try {
    if (center && Number.isFinite(radiusKm) && radiusKm > 0) {
      return res.json({ highlights: await highlightsInView(id, center, radiusKm * 1000) });
    }
    res.json({ highlights: await nearbyHighlights(id) });
  } catch (err: any) {
    fail(res, err, 'Highlights nearby could not be loaded.');
  }
});

/** "Match my training" as it stands now: read again right before a generation, the plan may have changed. */
routePlannerRouter.get('/api/routes/training', (req: Request, res: Response) => {
  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
  res.json({ training: trainingTargets(date) });
});

/** The surface per point for a route stored without one (Garmin's paved / unpaved for its line). */
routePlannerRouter.post('/api/routes/:id/surface-line', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  try {
    res.json({ route: await fillSurfaceLine(route.id) });
  } catch (err: any) {
    fail(res, err, 'The surface could not be looked up.');
  }
});

/** When each highlight of a route was created and last had a tip or photo: { dates: { [id]: … } }. */
routePlannerRouter.get('/api/routes/:id/highlight-dates', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  try {
    res.json({ dates: await highlightDates(route.id) });
  } catch (err: any) {
    fail(res, err, 'The highlight dates could not be loaded.');
  }
});

/** A saved route renamed by the athlete; a course already in Garmin keeps its old name. */
routePlannerRouter.post('/api/routes/:id/rename', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (route.status !== 'saved') return res.status(400).json({ error: 'Save the route first, then rename it.' });
  try {
    res.json({ route: renameRoute(route.id, req.body?.name), wasInGarmin: !!route.garminCourseId });
  } catch (err: any) {
    fail(res, err, 'The route could not be renamed.');
  }
});

/** The athlete's Garmin courses, to pick one to import. */
routePlannerRouter.get('/api/routes/import/garmin-courses', async (_req: Request, res: Response) => {
  try {
    res.json({ courses: await garminCoursesForImport() });
  } catch (err: any) {
    if (/Not authenticated/.test(err?.message ?? '')) return res.status(401).json({ error: 'Connect Garmin first.' });
    fail(res, err, 'Your Garmin courses could not be loaded.');
  }
});

/** A Garmin course imported as a saved route: { courseId, type? }. */
routePlannerRouter.post('/api/routes/import/garmin', async (req: Request, res: Response) => {
  const courseId = String(req.body?.courseId ?? '');
  if (!/^\d+$/.test(courseId)) return res.status(400).json({ error: 'That is not a Garmin course.' });
  try {
    res.json({ route: await importGarminCourse(courseId, isRouteType(req.body?.type) ? req.body.type : undefined) });
  } catch (err: any) {
    fail(res, err, 'The course could not be imported.');
  }
});

/** A GPX file imported as a saved route: the file as the raw body, ?type=&name= (the file name). */
routePlannerRouter.post(
  '/api/routes/import/gpx',
  express.text({ type: () => true, limit: MAX_GPX_BYTES }),
  async (req: Request, res: Response) => {
    const xml = typeof req.body === 'string' ? req.body : '';
    if (!/<gpx\b/i.test(xml)) return res.status(400).json({ error: 'That is not a GPX file.' });
    const type = isRouteType(req.query.type) ? req.query.type : 'road';
    try {
      res.json({ route: await importGpx(xml, type, typeof req.query.name === 'string' ? req.query.name : undefined) });
    } catch (err: any) {
      fail(res, err, 'The file could not be imported.');
    }
  }
);

/** Undo or redo a hand edit (this session's history, per route). */
for (const direction of ['undo', 'redo'] as const) {
  routePlannerRouter.post(`/api/routes/:id/${direction}-edit`, (req: Request, res: Response) => {
    const route = routeFromParam(req, res);
    if (!route) return;
    try {
      const stepped = stepRouteEdit(route.id, direction);
      res.json({ route: stepped, ...editState(route.id) });
    } catch (err: any) {
      fail(res, err, direction === 'undo' ? 'The change could not be undone.' : 'The change could not be redone.');
    }
  });
}

/** Done: the hand edit is the route now. */
routePlannerRouter.post('/api/routes/:id/edit-done', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  // Not refused while a change is being routed: that change began the session, and lands as part of it.
  finishRouteEdit(route.id);
  res.json({ route: withEstimates(route), ...editState(route.id) });
});

/** Cancel: the route as it was before the edit began. */
routePlannerRouter.post('/api/routes/:id/edit-cancel', (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  try {
    const { route: restored, putBack } = cancelRouteEdit(route.id);
    res.json({ route: restored, putBack, ...editState(route.id) });
  } catch (err: any) {
    fail(res, err, 'The edit could not be cancelled.');
  }
});

routePlannerRouter.post('/api/routes/map', (req: Request, res: Response) => {
  res.json({ prefs: setRouteMap(sanitizeMapLayers(req.body)) });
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
  // Suggestions are replaced by the next batch; only a saved route is deleted (the card offers
  // nothing else, and a removed suggestion would no longer count as "already used").
  if (route.status !== 'saved') return res.status(400).json({ error: 'Only a saved route can be deleted.' });
  if (refuseBusy(res, route.id)) return;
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
  if (refuseBusy(res, route.id)) return;
  // Held for the whole upload: an edit or undo meanwhile would leave the course and the stored
  // line different, and a second send would create a second course.
  if (!beginSend(route.id)) return res.status(409).json({ error: 'This route is being sent to Garmin right now.' });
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
    res.status(502).json({
      error: err?.courseMayExist
        ? 'Garmin did not confirm the course. Check your courses in Garmin Connect before sending it again, it may be there already.'
        : 'Garmin did not accept the route. You can still download it as GPX and import it in Garmin Connect.'
    });
  } finally {
    endSend(route.id);
  }
});

/**
 * A route made for a session, sent to Garmin together with that session's workout: one ride on
 * the day. The course is named like the workouts ("Velomate - Wed 3 Dec: <route>") so the two
 * sit side by side in Garmin; the workout goes the way the training card sends it (the plan's
 * week, or free mode's suggestion for today). The course is created first: a workout that then
 * fails is reported, the course stays.
 */
routePlannerRouter.post('/api/routes/:id/send-with-workout', async (req: Request, res: Response) => {
  const route = routeFromParam(req, res);
  if (!route) return;
  if (!route.forSession) return res.status(400).json({ error: 'This route was not made for a training session.' });
  if (refuseBusy(res, route.id)) return;
  const free = getSetting('free_training_mode') === '1';
  const day = free ? localDate() : route.forDate;
  if (!day) return res.status(400).json({ error: 'This route has no day to go with.' });
  // Not while the coach is rewriting the plan or the suggestion: what is checked below could be
  // replaced during the upload, and the training card holds its sync back for the same reason.
  if (isGenerationInFlight()) return res.status(409).json({ error: 'Your training is being updated. Try again when it is ready.' });
  // The session must still be there as it was: a moved or skipped day would pair the route with another ride.
  // The suggestion checked here is the one synced below, never one read again after the upload.
  const suggestion = free ? getCurrentFreeSuggestion() : null;
  if (free) {
    const s = suggestion;
    if (!s || s.workoutType !== route.forSession || (s.status !== 'open' && s.status !== 'synced')) {
      return res.status(409).json({ error: 'Your current suggestion is no longer the session this route was made for.' });
    }
  } else {
    const entry = (getStoredRecommendation()?.weeklyPlan ?? []).find((e: any) => e?.date === day);
    if (!entry || entry.type !== route.forSession || entry.status !== 'planned' || day < localDate()) {
      return res.status(409).json({ error: 'That session is no longer planned for that day. Send the route on its own, or make a new one.' });
    }
  }
  if (!beginSend(route.id)) return res.status(409).json({ error: 'This route is being sent to Garmin right now.' });
  try {
    if (!(await garminRoutingAvailable())) return res.status(401).json({ error: 'Not connected to Garmin. Reconnect and try again.' });
    let courseId = route.garminCourseId;
    if (!courseId) {
      const label = new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      const named = { ...route, name: `Velomate - ${label}: ${route.name}`.slice(0, 80) };
      courseId = await createGarminCourse(named, buildGpx(named));
      savePlannedRoute(route.id);
      markPlannedRouteSynced(route.id, courseId);
      forgetRouteEdit(route.id);
    }
    let workoutError: string | null = null;
    // What the sync did not do as planned (it went through): a built-in structure, no calendar slot.
    const workoutWarnings: string[] = [];
    const noteSync = (result: { usingFallback?: string[]; scheduleErrors?: string[] }) => {
      for (const type of result.usingFallback ?? []) workoutWarnings.push(`The ${type} workout uses Velomate's standard structure, because the coach gave none for it.`);
      workoutWarnings.push(...(result.scheduleErrors ?? []));
    };
    try {
      // Checked again after the upload: a generation that started meanwhile writes a new plan or
      // suggestion, and syncing then would send what is about to be replaced.
      if (isGenerationInFlight()) throw new Error('your training is being updated, sync it from the training card when it is ready');
      if (free && suggestion) {
        const now = getCurrentFreeSuggestion();
        if (!now || now.id !== suggestion.id) throw new Error('your suggestion changed while the route was sent');
        noteSync(await syncFreeWorkout(suggestion.workoutType, suggestion.structure, day));
        markFreeSuggestionSynced(suggestion.id, day);
      } else {
        const entry = (getStoredRecommendation()?.weeklyPlan ?? []).find((e: any) => e?.date === day);
        if (!entry || entry.type !== route.forSession || entry.status !== 'planned') throw new Error('that day changed in your plan while the route was sent');
        noteSync(await syncAndScheduleWorkouts(getStoredRecommendation()?.weeklyPlan, day));
      }
    } catch (err: any) {
      workoutError = err.message;
      logger.warn(`[Routes] Route ${route.id} sent, but its workout could not be synced: ${err.message}`);
    }
    const sent = getPlannedRoute(route.id);
    logger.info(`[Routes] "${route.name}" sent with ${route.forSession} for ${day}${workoutError ? ' (workout failed)' : ''}`);
    res.json({ route: sent && withEstimates(sent), day, workoutError, workoutWarnings });
  } catch (err: any) {
    logger.error(`[Routes] Send with workout failed for route ${route.id}: ${err.response?.status ?? ''} ${JSON.stringify(err.response?.data ?? err.message).slice(0, 400)}`);
    res.status(502).json({
      error: err?.courseMayExist
        ? 'Garmin did not confirm the course, so the workout was not sent. Check your courses in Garmin Connect before trying again, it may be there already.'
        : 'Garmin did not accept the route. Nothing was sent.'
    });
  } finally {
    endSend(route.id);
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
