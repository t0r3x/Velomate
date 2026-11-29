/**
 * Route planner checks for one test athlete, run after the plan is generated (run-athlete.ts).
 *
 * Only what can be checked without Garmin, Komoot or an AI call: the parts of the planner that
 * read the athlete and the coach's plan. Making a real route needs a Garmin session and live
 * Komoot data, which the isolated test databases do not have. What is checked:
 *   - "Match my training" finds a session and turns it into a distance per bike type;
 *   - a route of exactly that distance counts as a good fit for that session;
 *   - every planned session this week can be matched ("Find a route" on the plan card);
 *   - the effort scale has levels, and a route at each level's distance reads as that level.
 */

import { effortScale, trainingTargets, withEstimates, MIN_DISTANCE_KM, MAX_DISTANCE_KM } from '../services/route.service';
import { getStoredRecommendation, type PlanEntry, type PlannedRoute, type RouteType } from '../services/database.service';
import { localDate } from '../utils';

export interface RouteCheck { label: string; status: 'ok' | 'warn' | 'fail'; detail: string }

export interface RoutePlannerResult {
  session: { label: string; type: string; minutes: number; kmByType: Record<RouteType, number> } | null;
  /** Per bike type: the effort levels as distances. */
  effort: Record<RouteType, Array<{ level: string; targetKm: number; maxKm: number | null }>>;
  checks: RouteCheck[];
}

const TYPES: RouteType[] = ['road', 'gravel', 'mtb'];
/** Sessions the planner builds flowing loops for (route.service.ts FLOW_SESSIONS). */
const FLOW = new Set(['Threshold', 'VO2Max', 'Tempo']);

/** A route that exists only to be measured: the distance is what matters, 2 m of climbing per km. */
const probe = (type: RouteType, km: number, session?: { type: string; date: string }): PlannedRoute => ({
  id: -1, name: 'probe', description: null, type, status: 'suggested', source: 'ai', router: 'komoot', garminShare: 0,
  newShare: null, targetKm: km, distanceKm: km, elevationUp: Math.round(km * 2), elevationDown: Math.round(km * 2),
  durationMin: null, durationSource: null, start: { lat: 51.55, lng: 5.0, label: null },
  geometry: [[51.55, 5.0, 0], [51.56, 5.01, 0]], highlights: [], surfaces: null, highlightCount: 0, highlightsPer10Km: 0,
  generatedAt: null, savedAt: null, garminCourseId: null, garminSyncedAt: null, waypoints: [], surfaceLine: null,
  forSession: session?.type ?? null, forDate: session?.date ?? null
});

export const checkRoutePlanner = (): RoutePlannerResult => {
  const checks: RouteCheck[] = [];
  const training = trainingTargets();

  // 1. The next session as a distance.
  if (!training) {
    checks.push({ label: 'Match my training: next session', status: 'warn', detail: 'no planned session with a length this week' });
  } else {
    checks.push({
      label: 'Match my training: next session', status: 'ok',
      detail: `${training.label}, ${training.minutes} min (${FLOW.has(training.type) ? 'flowing loop' : 'discovering loop'})`
    });
    for (const type of TYPES) {
      const km = training.kmByType[type];
      const inRange = km >= MIN_DISTANCE_KM && km <= MAX_DISTANCE_KM;
      const fit = withEstimates(probe(type, km)).trainingFit;
      checks.push({
        label: `${type}: distance for the session`,
        status: !inRange ? 'fail' : fit?.level === 'good' ? 'ok' : 'fail',
        detail: `${km} km, ${fit?.level ?? 'no fit'}${fit?.text ? `: ${fit.text}` : ''}`
      });
    }
  }

  // 2. Every planned session this week can be matched, and a route of its distance fits it.
  const today = localDate();
  const end = localDate(new Date(Date.now() + 6 * 864e5));
  const days = (getStoredRecommendation()?.weeklyPlan ?? [])
    .filter((e: PlanEntry) => e.date >= today && e.date <= end && e.status === 'planned' && e.type !== 'Rest');
  const misses: string[] = [];
  for (const day of days) {
    const target = trainingTargets(day.date);
    if (!target) { misses.push(`${day.date} ${day.type}: no target`); continue; }
    const fit = withEstimates(probe('road', target.kmByType.road, { type: day.type, date: day.date })).trainingFit;
    if (fit?.level !== 'good') misses.push(`${day.date} ${day.type}: ${fit?.level ?? 'no fit'}`);
  }
  checks.push({
    label: 'Find a route: every session this week',
    status: days.length === 0 ? 'warn' : misses.length === 0 ? 'ok' : 'fail',
    detail: days.length === 0 ? 'no planned sessions this week' : misses.length === 0 ? `${days.length} session(s), all matched and fitting` : misses.join('; ')
  });

  // 3. The effort scale: levels exist, and a route at a level's distance reads as that level.
  const scale = effortScale({ minKm: MIN_DISTANCE_KM, maxKm: MAX_DISTANCE_KM });
  const effort = {} as RoutePlannerResult['effort'];
  for (const type of TYPES) {
    const levels = scale[type]?.levels ?? [];
    effort[type] = levels.map(l => ({ level: l.level, targetKm: l.targetKm, maxKm: l.maxKm }));
    const wrong = levels.filter(l => withEstimates(probe(type, l.targetKm)).effort?.level !== l.level).map(l => l.level);
    checks.push({
      label: `${type}: effort levels`,
      status: levels.length < 3 ? 'warn' : wrong.length === 0 ? 'ok' : 'warn',
      detail: `${levels.map(l => `${l.level} ${l.targetKm} km`).join(', ')}${wrong.length ? ` (reads otherwise: ${wrong.join(', ')})` : ''}`
    });
  }

  return {
    session: training ? { label: training.label, type: training.type, minutes: training.minutes, kmByType: training.kmByType } : null,
    effort,
    checks
  };
};
