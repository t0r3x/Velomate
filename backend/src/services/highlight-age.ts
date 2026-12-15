/**
 * How long a Komoot highlight has been quiet: no new tip or photo on Komoot, and no ride of the
 * athlete's own past it. Mirrors `quietMonths()` / `isStaleHighlight()` in the frontend's
 * `utils/routes.ts` (the map's markers): change both together (unit-tested side by side).
 */

export interface HighlightLife {
  createdAt: string | null;
  lastActivityAt: string | null;
  /** The athlete's latest ride past it (YYYY-MM-DD), or null. */
  riddenAt?: string | null;
}

const MS_PER_MONTH = 30.44 * 24 * 3600 * 1000;

/**
 * Months since the newest sign of life: a tip or photo, its creation, or a ride of the athlete's
 * own past it (a ride confirms what Komoot's quiet tips cannot: the path is still there). Null
 * when nothing about it is known.
 */
export const quietMonths = (d: HighlightLife | undefined | null, now = Date.now()): number | null => {
  if (!d) return null;
  const last = d.lastActivityAt ?? d.createdAt;
  if (!last) return null;
  const rode = d.riddenAt ? `${d.riddenAt.slice(0, 10)}T12:00:00` : null;
  const newest = rode && Date.parse(rode) > Date.parse(last) ? rode : last;
  return (now - Date.parse(newest)) / MS_PER_MONTH;
};

/** Outdated: quiet for `staleMonths` or longer. Unknown is never outdated. */
export const isStaleHighlight = (d: HighlightLife | undefined | null, staleMonths: number, now = Date.now()): boolean => {
  const months = quietMonths(d, now);
  return months !== null && months >= staleMonths;
};
