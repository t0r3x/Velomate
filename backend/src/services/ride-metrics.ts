import { localDate } from '../utils';

/**
 * Ride arithmetic that more than one service needs: Garmin's zone split, heart-rate dropout, and
 * the Trend card's fitness / fatigue / form.
 *
 * Its own module so gemini.service (the plan prompt) and review.service (the Coach's view) can
 * both use it without importing each other.
 *
 * The trend half MIRRORS frontend/src/utils/trainingLoad.ts: same load, same 42/7-day averages,
 * same form words. The card shows the athlete those numbers and the coach speaks about them, so
 * the two must agree; change both together.
 */

// An all-zero split is what a ride without a heart rate monitor can come back with: no data,
// not five minutes of nothing. Treating it as data would make that ride count as zero load.
export const parseZones = (raw: any): number[] | null =>
  Array.isArray(raw) && raw.length >= 5 && raw.slice(0, 5).some((s: any) => Number(s) > 0) ? raw : null;

/**
 * Minutes of a ride its heart rate split does not cover: the strap dropped out. A complete split
 * covers 92-100% of the ride (a few minutes below Z1 at stops); a real 178-minute ride came back
 * with 23 minutes, and every zone figure then read it as a short ride. 0 when complete or absent.
 * The frontend's hrGapMinutes() (utils/trainingLoad.ts) uses the same thresholds.
 */
export const hrGapMinutes = (act: any): number => {
  const zones = parseZones(act.timeInZones);
  const duration = act.durationMinutes ?? 0;
  if (!zones || !duration) return 0;
  const covered = zones.slice(0, 5).reduce((s: number, z: any) => s + (Number(z) || 0), 0) / 60;
  // Tested unrounded, as the card does (a 9.6-minute gap is no dropout on either side);
  // rounded only for the prompt's line.
  const gap = duration - covered;
  return covered < duration * 0.9 && gap >= 10 ? Math.round(gap) : 0;
};

// ── Fitness, fatigue and form (mirror of trainingLoad.ts) ────────────────────

export const FITNESS_DAYS = 42;
const FATIGUE_DAYS = 7;
const RIDE_RATE_DAYS = 28;

export interface DayPoint {
  date: string;
  fitness: number;
  fatigue: number;
  form: number;
  ridesPerWeek: number;
  historyDays: number;
}

const zoneFromIntensity = (normPower: number | null | undefined, ftp: number | null | undefined): number | null => {
  if (!normPower || !ftp) return null;
  const iF = normPower / ftp;
  return iF < 0.55 ? 0 : iF < 0.75 ? 1 : iF < 0.85 ? 2 : iF < 0.95 ? 3 : 4;
};

const zoneFromHr = (averageHr: number | null | undefined, maxHr: number): number | null => {
  if (!(maxHr > 0) || !averageHr) return null;
  const ratio = averageHr / maxHr;
  return ratio < 0.6 ? 0 : ratio < 0.7 ? 1 : ratio < 0.8 ? 2 : ratio < 0.9 ? 3 : 4;
};

/** Minutes per zone: Garmin's split (dropout filled in one zone), else the whole ride in one zone. */
const zoneMinutes = (a: any, maxHr: number, ftp: number | null): number[] => {
  const split = parseZones(a.timeInZones);
  if (split) {
    const measured = split.slice(0, 5).map((s: any) => (Number(s) || 0) / 60);
    // Unrounded, as the card computes it (hrGapMinutes() above rounds for the prompt's line).
    const duration = a.durationMinutes ?? 0;
    const covered = measured.reduce((s: number, m: number) => s + m, 0);
    const gap = duration - covered;
    if (duration && covered < duration * 0.9 && gap >= 10) {
      const byPower = (a.averagePower ?? 0) > 0 ? zoneFromIntensity(a.normPower, ftp) : null;
      measured[byPower ?? zoneFromHr(a.averageHr, maxHr) ?? 1] += gap;
    }
    return measured;
  }
  const minutes = a.durationMinutes ?? 0;
  const out = [0, 0, 0, 0, 0];
  if (!minutes) return out;
  out[zoneFromHr(a.averageHr, maxHr) ?? ((a.averagePower ?? 0) > 0 ? zoneFromIntensity(a.normPower, ftp) : null) ?? 1] = minutes;
  return out;
};

/** Edwards' zone TRIMP: minutes in zone N count N times. */
const rideLoad = (a: any, maxHr: number, ftp: number | null): number =>
  zoneMinutes(a, maxHr, ftp).reduce((sum, m, i) => sum + m * (i + 1), 0);

const addDays = (date: string, n: number): string => {
  const d = new Date(date + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return localDate(d);
};

/** One point per day from the first stored ride to today, as the Trend card builds it. */
export const buildDailySeries = (activities: any[], maxHr: number, ftp: number | null, today = localDate()): DayPoint[] => {
  const byDate = new Map<string, { load: number; rides: number }>();
  for (const a of activities) {
    const d = String(a.startTime ?? '').slice(0, 10);
    if (!d) continue;
    const cur = byDate.get(d) ?? { load: 0, rides: 0 };
    cur.load += rideLoad(a, maxHr, ftp);
    cur.rides += 1;
    byDate.set(d, cur);
  }
  if (byDate.size === 0) return [];

  const points: DayPoint[] = [];
  let fitness = 0;
  let fatigue = 0;
  const window: number[] = [];
  let historyDays = 0;
  for (let d = [...byDate.keys()].sort()[0]; d <= today; d = addDays(d, 1), historyDays++) {
    const day = byDate.get(d) ?? { load: 0, rides: 0 };
    const form = fitness - fatigue;   // yesterday's values: how fresh you start this day
    fitness += (day.load - fitness) / FITNESS_DAYS;
    fatigue += (day.load - fatigue) / FATIGUE_DAYS;
    window.push(day.rides);
    if (window.length > RIDE_RATE_DAYS) window.shift();
    points.push({ date: d, fitness, fatigue, form, ridesPerWeek: (window.reduce((s, r) => s + r, 0) / window.length) * 7, historyDays });
  }
  return points;
};

/**
 * FORM_BANDS, LOW_VOLUME_LABELS and EARLY_DAYS of trainingLoad.ts: the words the card shows. Only
 * the labels, for the log: the form word and the card's advice stay out of the plan prompt (see
 * trendLines() in review.service.ts).
 */
const FORM_BANDS: { label: string; min: number }[] = [
  { label: 'Transition',   min: 25 },
  { label: 'Fresh',        min: 5 },
  { label: 'Neutral',      min: -10 },
  { label: 'Building',     min: -30 },
  { label: 'Overreaching', min: -Infinity },
];
const LOW_VOLUME_RIDES_PER_WEEK = 2;
const LOW_VOLUME_LABELS: Record<string, string> = { Overreaching: 'Recovering', Transition: 'Rested' };
const EARLY_DAYS = 'Early days';

export const formLabel = (p: DayPoint): string => {
  if (p.historyDays < FITNESS_DAYS) return EARLY_DAYS;
  if (p.fitness < 1) return 'No base yet';
  const pct = (p.form / p.fitness) * 100;
  const band = FORM_BANDS.find(b => pct > b.min)?.label ?? 'Overreaching';
  return p.ridesPerWeek <= LOW_VOLUME_RIDES_PER_WEEK ? (LOW_VOLUME_LABELS[band] ?? band) : band;
};
