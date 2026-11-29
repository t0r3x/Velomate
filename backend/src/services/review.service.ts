import {
  getStoredActivities, getStoredProfile, getStoredAnalysis, getStoredRecommendation,
  getFreeSuggestionHistory, getCheckinsSince, getSetting, setSetting
} from './database.service';
import {
  generateJson, getGeminiKey, formatActivityLines, shapeRidesForPrompt, parseZones, hrGapMinutes,
  bestRidePerDate, buildHrCalibrationLines, buildPowerProfileLines, buildAgeLine, isFreeTrainingMode
} from './gemini.service';
import { getFtp, intensityFactor } from './power.service';
import { localDate, toRpe, toFeeling } from '../utils';
import { loadPrompt, renderPrompt } from '../prompts/loader';
import logger from '../logger';

/**
 * The coach's view on the Trend card: where the athlete's form is, which way it is heading and what
 * is going well, in a few warm, motivating sentences.
 *
 * Asked for by the athlete (Trend card → Coach's view), never automatic, and it changes nothing: not
 * the plan, not the free suggestion, and nothing it says reaches either prompt.
 *
 * The Trend card's fitness / fatigue / form are computed client-side (utils/trainingLoad.ts) and are
 * otherwise never sent to the AI. Here they are, on purpose: the coach has to speak about the form the
 * athlete sees, so the card sends its own numbers and band words (parseTrendSnapshot() checks them).
 * The ride figures are computed here (the AI decides, code computes) and returned with the review,
 * behind "Show the figures", so every sentence can be checked.
 *
 * One review is kept (settings key `ride_review`), so reopening the panel costs no AI quota.
 */

/** The recent period: the six weeks fitness is measured over. */
export const RECENT_DAYS = 42;
/** Fewer rides than this and there is nothing to review. */
export const MIN_REVIEW_RIDES = 3;
/** How far before the recent period the comparison reaches. */
const BASELINE_DAYS = 182;
/** Below this many rides the baseline is said to be too small to compare against. */
const MIN_BASELINE_RIDES = 3;
/** Check-in lines in the prompt, newest first. */
const MAX_CHECKIN_LINES = 30;
/** Someone is watching: each model with a successor gets this long. */
const REVIEW_STEP_MS = 60_000;

const SETTING_KEY = 'ride_review';

/** Groups of figures, in the order the comparison lists them. */
type FigureGroup = 'volume' | 'intensity' | 'consistency' | 'execution' | 'feel' | 'power';

/** `trend`: the card's numbers, today against six weeks ago. `rides`: the last six weeks against the months before. */
export interface ReviewFigure { label: string; recent: string; baseline: string; group?: 'trend' | 'rides' }
export interface ReviewPeriod { from: string; to: string; days: number; rides: number }

/** The Trend card's numbers on the days the coach looks at: today, 1, 2, 4 and 6 weeks, 3 and 6 months back. */
export const TREND_DAYS_AGO = [0, 7, 14, 28, 42, 91, 182] as const;
export interface TrendPoint { daysAgo: number; fitness: number; fatigue: number; form: number; label: string }
export interface TrendSnapshot {
  points: TrendPoint[];
  /** The card's own explanation of today's form word (formExplanation()). */
  meaning: string;
  ridesPerWeek: number;
  /** Highest fitness of the last year, and how long ago: "the fittest you have been since…". */
  peak: { fitness: number; daysAgo: number } | null;
}
/** Every word formLabel() can give: FORM_BANDS, LOW_VOLUME_LABELS, EARLY_DAYS and "No base yet". */
const FORM_WORDS = ['Transition', 'Fresh', 'Neutral', 'Building', 'Overreaching', 'Recovering', 'Rested', 'Early days', 'No base yet'];

/** The card's snapshot, checked: numbers in range, words from the card's own list. Null when unusable. */
export const parseTrendSnapshot = (raw: any): TrendSnapshot | null => {
  const num = (v: any, min: number, max: number): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.round(v * 10) / 10 : null;
  if (!raw || !Array.isArray(raw.points)) return null;
  const points: TrendPoint[] = [];
  for (const p of raw.points) {
    const daysAgo = num(p?.daysAgo, 0, 400);
    const fitness = num(p?.fitness, 0, 2000);
    const fatigue = num(p?.fatigue, 0, 2000);
    const form = num(p?.form, -2000, 2000);
    if (daysAgo == null || fitness == null || fatigue == null || form == null || !FORM_WORDS.includes(p?.label)) return null;
    if (!(TREND_DAYS_AGO as readonly number[]).includes(daysAgo)) return null;
    points.push({ daysAgo, fitness, fatigue, form, label: p.label });
  }
  if (!points.some(p => p.daysAgo === 0)) return null;
  const ridesPerWeek = num(raw.ridesPerWeek, 0, 50);
  if (ridesPerWeek == null) return null;
  const meaning = typeof raw.meaning === 'string' ? raw.meaning.replace(/[\r\n"]+/g, ' ').trim().slice(0, 240) : '';
  const peakFitness = num(raw.peak?.fitness, 0, 2000);
  const peakAgo = num(raw.peak?.daysAgo, 0, 400);
  const peak = peakFitness != null && peakAgo != null ? { fitness: peakFitness, daysAgo: Math.round(peakAgo) } : null;
  return { points: points.sort((a, b) => a.daysAgo - b.daysAgo), meaning, ridesPerWeek, peak };
};

/** A headline and three short paragraphs; the figures behind them are code's, shown when asked for. */
export interface RideReview {
  generatedAt: string;
  model: string | null;
  /** Start of the newest ride the review saw, to count the rides since. */
  newestRideStart: string;
  recent: ReviewPeriod;
  baseline: ReviewPeriod | null;
  headline: string;
  /** How the athlete is developing: fitter, stronger, against their own past. */
  progress: string;
  goingWell: string;
  /** Looking ahead: encouragement and the one thing that would help most. */
  ahead: string;
  figures: ReviewFigure[];
}

export class ReviewError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ── Dates ────────────────────────────────────────────────────────────────────

const addDays = (date: string, n: number): string => {
  const d = new Date(date + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return localDate(d);
};
const daysBetween = (from: string, to: string): number =>
  Math.round((new Date(to + 'T12:00:00').getTime() - new Date(from + 'T12:00:00').getTime()) / 86_400_000);
const dateOf = (a: any): string => String(a.startTime).slice(0, 10);

// ── Figures ──────────────────────────────────────────────────────────────────

interface PeriodStats {
  period: ReviewPeriod;
  ridesPerWeek: number;
  minutesPerWeek: number;
  kmPerWeek: number;
  avgRideMin: number | null;
  avgSpeed: number | null;      // km/h over all rides
  avgHr: number | null;         // bpm, rides with heart rate
  longest: { min: number; date: string } | null;
  longestGapDays: number | null;
  zoneRides: number;
  z3plusShare: number | null;   // % of HR zone time
  z45PerRide: number | null;    // minutes, over rides with zones
  rpe: { avg: number; n: number } | null;
  feeling: { avg: number; n: number } | null;
  checkin: { avg: number; n: number } | null;
  score: { avg: number; n: number } | null;
  power: { n: number; np: number | null; if: number | null } | null;
}

const avgOf = (xs: number[]): { avg: number; n: number } | null =>
  xs.length ? { avg: Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10, n: xs.length } : null;

const periodStats = (
  rides: any[], from: string, to: string, scoreOf: (a: any) => number | null, checkins: { date: string; feeling: number }[],
  gapToDate: string | null
): PeriodStats => {
  const days = Math.max(1, daysBetween(from, to) + 1);
  const weeks = Math.max(1, days / 7);
  const minutes = rides.reduce((s, a) => s + (Number(a.durationMinutes) || 0), 0);
  const km = rides.reduce((s, a) => s + (Number(a.distanceKm) || 0), 0);

  const longestRide = rides.reduce<any>((best, a) => (!best || (a.durationMinutes ?? 0) > (best.durationMinutes ?? 0) ? a : best), null);

  // Gaps between consecutive ride days, plus (for the recent period) the gap up to today: a month
  // without riding after the last ride is part of how regular the period was.
  const rideDays = [...new Set(rides.map(dateOf))].sort();
  let longestGap: number | null = null;
  for (let i = 1; i < rideDays.length; i++) longestGap = Math.max(longestGap ?? 0, daysBetween(rideDays[i - 1], rideDays[i]));
  if (gapToDate && rideDays.length) longestGap = Math.max(longestGap ?? 0, daysBetween(rideDays[rideDays.length - 1], gapToDate));

  // Zone figures only over rides whose split is complete: a strap that dropped out undercounts.
  const zoned = rides.filter(a => parseZones(a.timeInZones) && hrGapMinutes(a) === 0);
  const zoneTotals = zoned.reduce((t: number[], a) => {
    const z = parseZones(a.timeInZones)!;
    return t.map((v, i) => v + (Number(z[i]) || 0));
  }, [0, 0, 0, 0, 0]);
  const zoneSum = zoneTotals.reduce((s, v) => s + v, 0);

  const { ftp } = getFtp();
  const powered = rides.filter(a => (a.averagePower ?? 0) > 0);
  const nps = powered.map(a => Number(a.normPower) || 0).filter(v => v > 0);
  const ifs = powered.map(a => intensityFactor(a.normPower, ftp)).filter((v): v is number => v != null);

  return {
    period: { from, to, days, rides: rides.length },
    ridesPerWeek: Math.round((rides.length / weeks) * 10) / 10,
    minutesPerWeek: Math.round(minutes / weeks),
    kmPerWeek: Math.round(km / weeks),
    avgRideMin: rides.length ? Math.round(minutes / rides.length) : null,
    avgSpeed: minutes > 0 ? Math.round((km / (minutes / 60)) * 10) / 10 : null,
    avgHr: (() => {
      const hrs = rides.map(a => Number(a.averageHr) || 0).filter(v => v > 0);
      return hrs.length ? Math.round(hrs.reduce((t, v) => t + v, 0) / hrs.length) : null;
    })(),
    longest: longestRide ? { min: longestRide.durationMinutes ?? 0, date: dateOf(longestRide) } : null,
    longestGapDays: longestGap,
    zoneRides: zoned.length,
    z3plusShare: zoneSum > 0 ? Math.round(((zoneTotals[2] + zoneTotals[3] + zoneTotals[4]) / zoneSum) * 100) : null,
    z45PerRide: zoned.length ? Math.round((zoneTotals[3] + zoneTotals[4]) / 60 / zoned.length) : null,
    rpe: avgOf(rides.filter(a => a.perceivedExertion != null).map(a => toRpe(a.perceivedExertion))),
    feeling: avgOf(rides.filter(a => a.feelingAfterExercise != null).map(a => toFeeling(a.feelingAfterExercise))),
    checkin: avgOf(checkins.filter(c => c.date >= from && c.date <= to).map(c => c.feeling)),
    score: avgOf(rides.map(scoreOf).filter((s): s is number => s != null)),
    power: powered.length
      ? {
          n: powered.length,
          np: nps.length ? Math.round(nps.reduce((s, v) => s + v, 0) / nps.length) : null,
          if: ifs.length ? Math.round((ifs.reduce((s, v) => s + v, 0) / ifs.length) * 100) / 100 : null
        }
      : null
  };
};

const hm = (min: number): string => `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
const or = (v: string | null, none = 'n/a'): string => v ?? none;
const rated = (x: { avg: number; n: number } | null, whole = false): string | null =>
  x ? `${whole ? Math.round(x.avg) : x.avg.toFixed(1)} (${x.n} ${x.n === 1 ? 'ride' : 'rides'})` : null;

/** The figures of one group: what the prompt's table says and what "Show the figures" lists.
 *  A row with nothing on either side (no check-ins at all, say) is left out. */
const figuresFor = (key: FigureGroup, r: PeriodStats, b: PeriodStats | null): ReviewFigure[] =>
  figureRows(key, r, b).filter(f => f.recent !== 'n/a' || f.baseline !== 'n/a');

const figureRows = (key: FigureGroup, r: PeriodStats, b: PeriodStats | null): ReviewFigure[] => {
  const row = (label: string, f: (s: PeriodStats) => string | null): ReviewFigure =>
    ({ label, recent: or(f(r)), baseline: b ? or(f(b)) : 'n/a' });
  switch (key) {
    case 'volume': return [
      row('Riding time per week', s => hm(s.minutesPerWeek)),
      row('Distance per week', s => `${s.kmPerWeek} km`),
      row('Average ride', s => (s.avgRideMin != null ? `${s.avgRideMin} min` : null)),
      row('Average speed', s => (s.avgSpeed != null ? `${s.avgSpeed.toFixed(1)} km/h` : null)),
      row('Longest ride', s => (s.longest ? `${s.longest.min} min` : null)),
    ];
    case 'intensity': return [
      row('Average heart rate', s => (s.avgHr != null ? `${s.avgHr} bpm` : null)),
      row('Heart rate time in Z3+', s => (s.z3plusShare != null ? `${s.z3plusShare}%` : null)),
      row('Z4+Z5 minutes per ride', s => (s.z45PerRide != null ? `${s.z45PerRide} min` : null)),
      row('Rides with full zone data', s => `${s.zoneRides} of ${s.period.rides}`),
    ];
    case 'consistency': return [
      row('Rides per week', s => s.ridesPerWeek.toFixed(1)),
      row('Longest gap between rides', s => (s.longestGapDays != null ? `${s.longestGapDays} days` : null)),
    ];
    case 'execution': return [
      row('Coach score', s => rated(s.score, true)),
    ];
    case 'feel': return [
      row('rpe (1-10)', s => rated(s.rpe)),
      row('Feeling after rides (1-5)', s => rated(s.feeling)),
      row('Daily check-ins (1-5)', s => (s.checkin ? `${s.checkin.avg.toFixed(1)} (${s.checkin.n} days)` : null)),
    ];
    case 'power': return [
      row('Rides with power', s => (s.power ? `${s.power.n}` : '0')),
      row('Average NP', s => (s.power?.np ? `${s.power.np} W` : null)),
      row('Average IF', s => (s.power?.if ? s.power.if.toFixed(2) : null)),
    ];
  }
};

/** Groups with something to say: one the recent period has no data for is left out, not guessed at. */
const groupsFor = (r: PeriodStats, b: PeriodStats | null): FigureGroup[] => {
  const keys: FigureGroup[] = ['volume'];
  if (r.zoneRides > 0 || r.power) keys.push('intensity');
  keys.push('consistency');
  if (r.score) keys.push('execution');
  if (r.rpe || r.feeling || r.checkin || b?.rpe || b?.feeling || b?.checkin) keys.push('feel');
  if (r.power) keys.push('power');
  return keys;
};

// ── Prompt ───────────────────────────────────────────────────────────────────

const REVIEW_SYSTEM_INSTRUCTION = renderPrompt('review/system', {
  ACTIVITY_DATA_NOTES: loadPrompt('shared/activity-data-notes'),
});

const FEELING_WORDS: Record<number, string> = { 1: 'exhausted', 2: 'tired', 3: 'normal', 4: 'good', 5: 'strong' };

const periodLabel = (p: ReviewPeriod, what: string): string =>
  `${what}: ${p.rides} ride${p.rides === 1 ? '' : 's'} from ${p.from} to ${p.to} (${p.days} days)`;

/** Plan days (or free suggestions) in the recent period and what became of them. Empty when none. */
const followThroughBlock = (from: string, today: string): string => {
  if (isFreeTrainingMode()) {
    const counts: Record<string, number> = {};
    for (const s of getFreeSuggestionHistory(50)) {
      if (s.generatedAt.slice(0, 10) < from || s.status === 'open' || s.status === 'synced') continue;
      counts[s.status] = (counts[s.status] ?? 0) + 1;
    }
    const parts = Object.entries(counts).map(([k, v]) => `${v} ${k}`);
    return parts.length
      ? `FOLLOW-THROUGH (free training suggestions made in the recent period: completed = ridden, dismissed = rejected or synced and never ridden, superseded = the athlete asked for another, expired = replaced automatically): ${parts.join(', ')}\n\n`
      : '';
  }
  const plan: any[] = getStoredRecommendation()?.weeklyPlan ?? [];
  const past = plan.filter(e => e?.date >= from && e.date < today && e.type !== 'Rest');
  if (past.length === 0) return '';
  const counts: Record<string, number> = {};
  for (const e of past) counts[e.status] = (counts[e.status] ?? 0) + 1;
  const first = past.map(e => e.date).sort()[0];
  return `FOLLOW-THROUGH (planned training days from ${first} to yesterday, Rest days left out; the stored plan keeps only the last 14 days; auto-skipped = no ride that day, skipped = the athlete skipped it): ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}\n\n`;
};

const checkinBlock = (from: string, checkins: { date: string; feeling: number; note: string | null }[]): string => {
  const recent = checkins.filter(c => c.date >= from).sort((a, b) => b.date.localeCompare(a.date)).slice(0, MAX_CHECKIN_LINES);
  if (recent.length === 0) return '';
  const lines = recent.map(c => `- ${c.date}: ${c.feeling}/5 ${FEELING_WORDS[c.feeling] ?? ''}${c.note ? ` "${c.note.replace(/"/g, "'")}"` : ''}`);
  return `DAILY CHECK-INS in the recent period (self-reported, independent of any ride, newest first):\n${lines.join('\n')}\n\n`;
};

// ── Generation ───────────────────────────────────────────────────────────────

let inFlight: Promise<RideReview> | null = null;

export const isReviewInFlight = (): boolean => inFlight !== null;

export const getStoredReview = (): RideReview | null => {
  const raw = getSetting(SETTING_KEY);
  if (!raw) return null;
  try {
    const review = JSON.parse(raw);
    // A review in an earlier format (per ride count, bullets) is not shown: asking again replaces it.
    return typeof review?.progress === 'string' ? review as RideReview : null;
  } catch { return null; }
};

/** Rides stored after the newest ride the review saw. */
export const ridesSinceReview = (review: RideReview | null): number =>
  review ? getStoredActivities().filter(a => a.startTime && String(a.startTime) > review.newestRideStart).length : 0;

/** Single-flight: a second request joins the running one. */
export const generateReview = (trend: TrendSnapshot): Promise<RideReview> => {
  if (inFlight) return inFlight;
  inFlight = runReview(trend).finally(() => { inFlight = null; });
  return inFlight;
};

const signed = (n: number): string => (n > 0 ? `+${Math.round(n)}` : `${Math.round(n)}`);

/**
 * The Trend card as prompt lines, in percentages and words only. The card's index numbers (48, -50)
 * mean nothing to the athlete in a sentence, and a number the model never sees is one it cannot
 * quote: every attempt to have it put them in brackets still left "to reach 48" in the text.
 */
const trendBlock = (t: TrendSnapshot): string => {
  const when = (d: number) => (d >= 91 ? `${Math.round(d / 30.4)} months ago` : `${d / 7} week${d === 7 ? '' : 's'} ago`);
  const today = t.points[0];
  const pct = (then: number): string => {
    if (then < 1) return 'no base yet then';
    const p = Math.round(((today.fitness - then) / then) * 100);
    return p === 0 ? 'the same base as then' : `${Math.abs(p)}% ${p > 0 ? 'more' : 'less'} base than then`;
  };
  const at = (d: number) => t.points.find(p => p.daysAgo === d);
  const month = at(28);
  return [
    month ? `- CHANGE IN BASE OVER THE LAST MONTH: ${pct(month.fitness)}` : null,
    ...[91, 182].map(at).filter((p): p is TrendPoint => !!p).map(p => `- ${when(p.daysAgo)}: ${pct(p.fitness)}`),
    t.peak ? `- Best base of the last year: ${t.peak.daysAgo === 0 ? 'today' : `${t.peak.daysAgo} days ago`}; today's base is ${Math.round((today.fitness / Math.max(1, t.peak.fitness)) * 100)}% of that best` : null,
    `- Form today: ${today.label}${t.meaning ? ` (the card explains it as: "${t.meaning}")` : ''}`,
    `- Rides per week over the last 4 weeks: ${t.ridesPerWeek.toFixed(1)}`,
  ].filter(Boolean).join('\n');
};

const runReview = async (trend: TrendSnapshot): Promise<RideReview> => {
  if (!getGeminiKey()) throw new ReviewError(400, 'Add an AI key first.');

  const today = localDate();
  const all = getStoredActivities().filter(a => a.startTime);   // newest first
  if (all.length < MIN_REVIEW_RIDES) throw new ReviewError(400, `There are only ${all.length} rides to look at; ${MIN_REVIEW_RIDES} is the least.`);

  const recentFrom = addDays(today, -(RECENT_DAYS - 1));
  const recentRides = all.filter(a => dateOf(a) >= recentFrom);
  const baselineEnd = addDays(recentFrom, -1);
  const baselineRides = all.filter(a => dateOf(a) < recentFrom && dateOf(a) >= addDays(recentFrom, -BASELINE_DAYS));
  // The baseline starts where the stored history does when that is less than BASELINE_DAYS back.
  const oldest = dateOf(all[all.length - 1]);
  const baselineFrom = [addDays(recentFrom, -BASELINE_DAYS), oldest].sort()[1];

  // The coach's score per ride: the free suggestion it completed, or the plan day it completed
  // (the ride bestRidePerDate() picks for that date, as classifyCompletedEntries() does).
  const scores = new Map<string, number>();
  for (const s of getFreeSuggestionHistory(50)) {
    if (s.completedActivityId && s.executionScore != null) scores.set(String(s.completedActivityId), s.executionScore);
  }
  const plan: any[] = getStoredRecommendation()?.weeklyPlan ?? [];
  const best = bestRidePerDate(all);
  const typeOf = new Map<string, string>();
  for (const e of plan) {
    if (e?.status !== 'completed' || e.executionScore == null) continue;
    const ride = best.get(e.date);
    if (!ride) continue;
    scores.set(String(ride.activityId), e.executionScore);
    typeOf.set(String(ride.activityId), e.type);
  }
  for (const s of getFreeSuggestionHistory(50)) {
    if (s.completedActivityId && s.executionScore != null) typeOf.set(String(s.completedActivityId), s.workoutType);
  }
  const scoreOf = (a: any): number | null => scores.get(String(a.activityId)) ?? null;

  const checkins = getCheckinsSince(baselineFrom);
  const r = periodStats(recentRides, recentFrom, today, scoreOf, checkins, today);
  const hasBaseline = baselineRides.length > 0 && baselineFrom <= baselineEnd;
  const b = hasBaseline ? periodStats(baselineRides, baselineFrom, baselineEnd, scoreOf, checkins, null) : null;

  const rideFigures = groupsFor(r, b).flatMap(k => figuresFor(k, r, b));
  // "last 6 weeks" / "before", not RECENT / BASELINE: the model repeated "baseline" to the athlete.
  const table = rideFigures.map(f => `- ${f.label}: last 6 weeks ${f.recent} | before ${f.baseline}`);
  if (r.longest) table.push(`- Longest recent ride: ${r.longest.date}${b?.longest ? `; longest baseline ride: ${b.longest.date}` : ''}`);
  table.push(`- Days since the last ride: ${daysBetween(dateOf(all[0]), today)}`);
  // Said outright: without this the model praised "strong power" on a first power meter.
  if (r.power && !b?.power) table.push('- Power: there are no rides with power before the last six weeks, so power cannot show any change: do not call it a gain or strong.');

  // "Show the figures": the ride figures only. The card's own numbers are already on screen.
  const now = trend.points[0];
  const figures: ReviewFigure[] = rideFigures.map(f => ({ ...f, group: 'rides' as const }));

  const baselineNote = !b
    ? 'BEFORE: there are no stored rides before the last six weeks, so nothing to compare against: look at the last six weeks on their own.'
    : b.period.rides < MIN_BASELINE_RIDES
    ? `BEFORE is too small to compare against (${b.period.rides} ride${b.period.rides === 1 ? '' : 's'}). Compare only where the last six weeks settle it on their own.`
    : b.period.days < 42
    ? `BEFORE covers only ${b.period.days} days of stored history: a short comparison, say so where it matters.`
    : '';

  const rideLines = recentRides.length === 0 ? '(no rides in the last six weeks)' : shapeRidesForPrompt(recentRides).map((shaped, i) => {
    const a = recentRides[i];
    const score = scoreOf(a);
    const type = typeOf.get(String(a.activityId));
    return formatActivityLines([shaped]) + (score != null ? ` | coach=${score}${type ? ` ${type}` : ''}` : '');
  }).join('\n');

  const goals = (getSetting('user_goals') || '').trim();
  const profile = getStoredProfile();
  const prompt = renderPrompt('review/request', {
    TODAY:          today,
    MODE:           isFreeTrainingMode() ? 'free training (one suggested workout at a time, no weekly plan)' : 'a rolling 14-day training plan',
    ATHLETE_AGE:    buildAgeLine(),
    GOALS:          goals ? `ATHLETE GOALS (their own words): "${goals.replace(/"/g, "'")}"\n\n` : '',
    MAX_HR:         profile?.maxHr ?? 'unknown',
    LTHR:           profile?.lthr ?? 'unknown',
    HR_CALIBRATION: buildHrCalibrationLines(profile, getStoredAnalysis()),
    POWER_PROFILE:  buildPowerProfileLines(),
    TREND:          trendBlock(trend),
    RECENT_LABEL:   periodLabel(r.period, 'LAST 6 WEEKS'),
    BASELINE_LABEL: b ? periodLabel(b.period, 'BEFORE') : 'BEFORE: none',
    COMPARISON:     table.join('\n'),
    BASELINE_NOTE:  baselineNote ? `${baselineNote}\n` : '',
    FOLLOW_THROUGH: followThroughBlock(recentFrom, today),
    CHECKINS:       checkinBlock(recentFrom, checkins),
    RIDES:          rideLines,
  });

  let model: string | null = null;
  let answer: any;
  try {
    answer = await generateJson('Ride review', REVIEW_SYSTEM_INSTRUCTION, prompt, {
      temperature: 0.4, maxOutputTokens: 8192, stepMs: REVIEW_STEP_MS, onModel: m => { model = m; }
    });
  } catch (err: any) {
    const status = err?.response?.status;
    logger.warn(`[Review] failed: ${status ?? ''} ${err?.message ?? err}`);
    if (status === 429) throw new ReviewError(429, 'The AI quota is used up for now. Try again later.');
    throw new ReviewError(502, 'The coach could not write a review just now. Try again in a moment.');
  }

  const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const headline = text(answer?.headline, 90);
  const progress = text(answer?.progress, 450);
  const goingWell = text(answer?.goingWell, 400);
  const ahead = text(answer?.ahead, 300);
  if (!headline && !progress && !goingWell) throw new ReviewError(502, "The coach's answer was empty. Try again in a moment.");

  const review: RideReview = {
    generatedAt: new Date().toISOString(),
    model,
    newestRideStart: String(all[0].startTime),
    recent: r.period,
    baseline: b?.period ?? null,
    headline,
    progress,
    goingWell,
    ahead,
    figures
  };
  setSetting(SETTING_KEY, JSON.stringify(review));
  logger.info(`[Review] ${r.period.rides} rides in the last ${RECENT_DAYS} days (form ${signed(now.form)} ${now.label}) vs ${b ? `${b.period.rides} rides from ${b.period.from}` : 'no baseline'}: "${headline}"`);
  return review;
};
