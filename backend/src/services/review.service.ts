import {
  getStoredActivities, getStoredProfile, getStoredAnalysis, getCheckinsSince, getSetting, setSetting
} from './database.service';
import { parseZones, hrGapMinutes, buildDailySeries, formLabel, DayPoint } from './ride-metrics';
import { getFtp, intensityFactor } from './power.service';
import { loadProfile } from './profile.service';
import { localDate, toRpe, toFeeling } from '../utils';
import { renderPrompt } from '../prompts/loader';
import logger from '../logger';

/**
 * The Coach's view on the Trend card: how the athlete is doing as a rider, written by the coach in
 * the SAME call that makes the plan (or the free suggestion), as its last output key `coachView`.
 * No extra AI request, and it follows every regeneration: daily, after a ride, a rating or a check-in.
 *
 * This module builds the COACH'S VIEW DATA block for that call and stores the answer:
 * - FITNESS OVER TIME: the Trend card's fitness, computed here (ride-metrics.ts mirrors the card),
 *   sent as percentages only (no form word, see trendLines()). The index numbers themselves never reach the model:
 *   with them in the prompt it kept writing "to reach 48", which tells the athlete nothing.
 * - COMPARISON: the last six weeks (fitness's own window) against the 182 days before, computed
 *   here (the AI decides, code computes) and stored with the view for "Show the figures".
 *
 * One view is kept (settings key `ride_review`). A generation whose answer has no usable coachView
 * leaves the previous one in place.
 */

/** The recent period: the six weeks fitness is measured over. */
export const RECENT_DAYS = 42;
/** Fewer rides than this and there is nothing to look back on. */
export const MIN_REVIEW_RIDES = 3;
/** How far before the recent period the comparison reaches. */
const BASELINE_DAYS = 182;
/** Below this many rides the comparison is said to be too small. */
const MIN_BASELINE_RIDES = 3;

const SETTING_KEY = 'ride_review';

/** Groups of figures, in the order the comparison lists them. */
type FigureGroup = 'volume' | 'intensity' | 'consistency' | 'execution' | 'feel' | 'power';

/** The last six weeks against the months before; `group` is always 'rides' now (older views had 'trend' rows). */
export interface ReviewFigure { label: string; recent: string; baseline: string; group?: 'trend' | 'rides' }
export interface ReviewPeriod { from: string; to: string; days: number; rides: number }

/** A headline and three short paragraphs; the figures behind them are code's, shown when asked for. */
export interface RideReview {
  generatedAt: string;
  model: string | null;
  /** Start of the newest ride the view saw, to count the rides since. */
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

// ── The block for the plan / free prompt ──────────────────────────────────────

const signed = (n: number): string => (n > 0 ? `+${Math.round(n)}` : `${Math.round(n)}`);

/** What generation needs from here: the prompt block, and what to store with the answer. */
export interface CoachViewContext {
  block: string;
  figures: ReviewFigure[];
  recent: ReviewPeriod;
  baseline: ReviewPeriod | null;
  newestRideStart: string;
  formToday: string;
}

/**
 * The trend as prompt lines: percentages only, never the card's index numbers. Today's form word
 * is left out on purpose: this block sits in the plan's own prompt, and the card's advice for a
 * form band ("Recovery comes first") would be a back-off signal outside READINESS. The view is
 * not meant to repeat it anyway.
 */
const trendLines = (series: DayPoint[]): string => {
  const today = series[series.length - 1];
  const at = (daysAgo: number): DayPoint | null => series[series.length - 1 - daysAgo] ?? null;
  const pct = (then: number): string => {
    if (then < 1) return 'no base yet then';
    const p = Math.round(((today.fitness - then) / then) * 100);
    return p === 0 ? 'the same base as then' : `${Math.abs(p)}% ${p > 0 ? 'more' : 'less'} base than then`;
  };
  const year = series.slice(-365);
  const best = year.reduce((b, p, i) => (p.fitness > b.fitness ? { fitness: p.fitness, i } : b), { fitness: -1, i: -1 });
  const month = at(28);
  return [
    month
      ? `- CHANGE IN BASE OVER THE LAST MONTH: ${pct(month.fitness)}`
      : '- CHANGE IN BASE OVER THE LAST MONTH: none yet, the stored rides do not reach a month back',
    ...[91, 182].map(d => ({ d, p: at(d) })).filter(x => x.p).map(x => `- ${Math.round(x.d / 30.4)} months ago: ${pct(x.p!.fitness)}`),
    best.i >= 0 && best.fitness >= 1
      ? `- Best base of the last year: ${best.i === year.length - 1 ? 'today' : year.length - 2 === best.i ? 'yesterday' : `${year.length - 1 - best.i} days ago`}; today's base is ${Math.round((today.fitness / best.fitness) * 100)}% of that best`
      : null,
    `- Rides per week over the last 4 weeks: ${today.ridesPerWeek.toFixed(1)}`,
  ].filter(Boolean).join('\n');
};

/**
 * The COACH'S VIEW DATA block and what goes with it. `scoreOf` is the coach's score for a ride
 * (the plan day or free suggestion it completed), passed in by gemini.service, which knows how a
 * ride is matched. Null with fewer than MIN_REVIEW_RIDES rides: the block then says so and the
 * model writes no view.
 */
export const buildCoachViewContext = (scoreOf: (a: any) => number | null): CoachViewContext | null => {
  const today = localDate();
  const all = getStoredActivities().filter(a => a.startTime);   // newest first
  if (all.length < MIN_REVIEW_RIDES) return null;

  const recentFrom = addDays(today, -(RECENT_DAYS - 1));
  const recentRides = all.filter(a => dateOf(a) >= recentFrom);
  const baselineEnd = addDays(recentFrom, -1);
  const baselineRides = all.filter(a => dateOf(a) < recentFrom && dateOf(a) >= addDays(recentFrom, -BASELINE_DAYS));
  // The baseline starts where the stored history does when that is less than BASELINE_DAYS back.
  const oldest = dateOf(all[all.length - 1]);
  const baselineFrom = [addDays(recentFrom, -BASELINE_DAYS), oldest].sort()[1];

  const checkins = getCheckinsSince(baselineFrom);
  const r = periodStats(recentRides, recentFrom, today, scoreOf, checkins, today);
  const hasBaseline = baselineRides.length > 0 && baselineFrom <= baselineEnd;
  const b = hasBaseline ? periodStats(baselineRides, baselineFrom, baselineEnd, scoreOf, checkins, null) : null;

  const rideFigures = groupsFor(r, b).flatMap(k => figuresFor(k, r, b));
  // "last 6 weeks" / "before", not RECENT / BASELINE: the model repeated "baseline" to the athlete.
  const table = rideFigures.map(f => `- ${f.label}: last 6 weeks ${f.recent} | before ${f.baseline}`);
  if (r.longest) table.push(`- Longest ride of the last 6 weeks: ${r.longest.date}${b?.longest ? `; longest before: ${b.longest.date}` : ''}`);
  table.push(`- Days since the last ride: ${daysBetween(dateOf(all[0]), today)}`);
  // Said outright: without this the model praised "strong power" on a first power meter.
  if (r.power && !b?.power) table.push('- Power: there are no rides with power before the last six weeks, so power cannot show any change: do not call it a gain or strong.');

  const baselineNote = !b
    ? 'BEFORE: there are no stored rides before the last six weeks, so there is no comparison: write coachView about the last six weeks on their own.'
    : b.period.rides < MIN_BASELINE_RIDES
    ? `BEFORE is too small to compare against (${b.period.rides} ride${b.period.rides === 1 ? '' : 's'}). Compare only where the last six weeks settle it on their own.`
    : b.period.days < 42
    ? `BEFORE covers only ${b.period.days} days of stored history: a short comparison, say so where it matters.`
    : '';

  // The same profile as the card's (getActiveProfile(): DB, else config.json).
  const profile = getStoredProfile() ?? loadProfile();
  const maxHr = Math.max(Number(profile?.maxHr) || 0, Number(getStoredAnalysis()?.maxRecordedHr) || 0) || 190;
  const series = buildDailySeries(all, maxHr, getFtp().ftp ?? null, today);

  const label = (p: ReviewPeriod, what: string): string =>
    `${what}: ${p.rides} ride${p.rides === 1 ? '' : 's'} from ${p.from} to ${p.to} (${p.days} days)`;

  const block = renderPrompt('shared/coach-view-data', {
    TREND:          series.length ? trendLines(series) : '- (no rides stored)',
    RECENT_LABEL:   label(r.period, 'LAST 6 WEEKS'),
    BASELINE_LABEL: b ? label(b.period, 'BEFORE') : 'BEFORE: none',
    COMPARISON:     table.join('\n'),
    BASELINE_NOTE:  baselineNote ? `\n${baselineNote}` : '',
  });

  return {
    block: `${block}\n\n`,
    figures: rideFigures.map(f => ({ ...f, group: 'rides' as const })),
    recent: r.period,
    baseline: b?.period ?? null,
    newestRideStart: String(all[0].startTime),
    formToday: series.length ? `${signed(series[series.length - 1].form)} ${formLabel(series[series.length - 1])}` : 'n/a',
  };
};

/** A block that tells the model to leave coachView out, and why. */
export const coachViewOffBlock = (why: string): string => `COACH'S VIEW DATA: none, ${why}. Set "coachView" to null.\n\n`;

/** The block for an athlete with too few rides. */
export const NO_COACH_VIEW_BLOCK = coachViewOffBlock(`fewer than ${MIN_REVIEW_RIDES} rides are stored, so there is nothing to look back on yet`);

/**
 * Store the coachView a generation returned. Anything unusable (missing, not an object, empty)
 * leaves the previous view in place: a plan is not worth failing over its side note.
 */
export const storeCoachView = (raw: any, ctx: CoachViewContext | null, model: string | null): void => {
  if (!ctx || !raw || typeof raw !== 'object') {
    if (ctx) logger.warn('[Coach view] the answer had no coachView, keeping the previous one');
    return;
  }
  const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const view: RideReview = {
    generatedAt: new Date().toISOString(),
    model,
    newestRideStart: ctx.newestRideStart,
    recent: ctx.recent,
    baseline: ctx.baseline,
    headline: text(raw.headline, 90),
    progress: text(raw.progress, 450),
    goingWell: text(raw.goingWell, 400),
    ahead: text(raw.ahead, 300),
    figures: ctx.figures,
  };
  if (!view.headline && !view.progress && !view.goingWell) {
    logger.warn('[Coach view] the coachView was empty, keeping the previous one');
    return;
  }
  setSetting(SETTING_KEY, JSON.stringify(view));
  logger.info(`[Coach view] ${ctx.recent.rides} rides in the last ${RECENT_DAYS} days (form ${ctx.formToday}): "${view.headline}"`);
};

export const getStoredReview = (): RideReview | null => {
  const raw = getSetting(SETTING_KEY);
  if (!raw) return null;
  try {
    const review = JSON.parse(raw);
    // A view in an earlier format (per ride count, bullets) is not shown: the next plan update replaces it.
    return typeof review?.progress === 'string' ? review as RideReview : null;
  } catch { return null; }
};
