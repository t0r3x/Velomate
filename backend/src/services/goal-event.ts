/**
 * The athlete's goal event: a name and a date, stored as the `goal_event` setting.
 *
 * The plan is a rolling 14 days and is regenerated daily, so without this the model had to work
 * out "four weeks to my race" from free text every single day, and the arc towards an event
 * existed only when it happened to think of it. The phase is computed here from the calendar and
 * handed to the model as a fact (rule 14: everything a rule uses must be in the data).
 *
 * Pure (no database): unit-tested, and MIRRORED by frontend/src/utils/goalEvent.ts, which shows
 * the same phase on the training card. Change both together (goal-event.test.ts checks them).
 */

export type GoalPhase = 'base' | 'build' | 'peak' | 'taper' | 'event' | 'recovery';

export interface GoalEvent {
  name: string;
  date: string;   // YYYY-MM-DD, local
}

export const GOAL_NAME_MAX = 80;
/** Days after the event that it still shapes the plan (the RECOVERY phase). */
export const GOAL_RECOVERY_DAYS = 7;
/** How far ahead an event may be set. Further than this is almost certainly a typo. */
export const GOAL_MAX_DAYS_AHEAD = 730;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isRealDate = (s: string): boolean => {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD). */
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);

/**
 * A goal event as it may be stored, or null. The name lands in the prompt, so line breaks and
 * quotes are removed (it is quoted there) and it is cut to GOAL_NAME_MAX.
 */
export const sanitizeGoalEvent = (raw: any): GoalEvent | null => {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string'
    ? raw.name.replace(/[\r\n\t"]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, GOAL_NAME_MAX).trim()
    : '';
  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  if (!name || !isRealDate(date)) return null;
  return { name, date };
};

/** Reads the stored JSON; anything unreadable is "no goal event". */
export const parseGoalEvent = (stored: string | null | undefined): GoalEvent | null => {
  if (!stored) return null;
  try { return sanitizeGoalEvent(JSON.parse(stored)); } catch { return null; }
};

/**
 * The training phase for an event `daysToGo` days away, or null when it no longer shapes the plan.
 *   base      more than 12 weeks out
 *   build     22-84 days out
 *   peak      11-21 days out
 *   taper     1-10 days out
 *   event     the day itself
 *   recovery  up to GOAL_RECOVERY_DAYS after it
 * The same bands are described to the model in prompts/shared/goal-phases.md.
 */
export const goalPhase = (daysToGo: number): GoalPhase | null => {
  if (daysToGo < -GOAL_RECOVERY_DAYS) return null;
  if (daysToGo < 0)   return 'recovery';
  if (daysToGo === 0) return 'event';
  if (daysToGo <= 10) return 'taper';
  if (daysToGo <= 21) return 'peak';
  if (daysToGo <= 84) return 'build';
  return 'base';
};

export interface GoalStatus extends GoalEvent {
  daysToGo: number;
  phase: GoalPhase;
}

/** The event with its phase on `today`, or null when there is none or it is long past. */
export const goalStatus = (goal: GoalEvent | null, today: string): GoalStatus | null => {
  if (!goal) return null;
  const daysToGo = daysBetween(today, goal.date);
  const phase = goalPhase(daysToGo);
  return phase ? { ...goal, daysToGo, phase } : null;
};

/** "13 weeks and 2 days", "6 days", "today", "3 days ago": for the prompt. */
export const describeDistance = (daysToGo: number): string => {
  if (daysToGo === 0) return 'today';
  const n = Math.abs(daysToGo);
  const weeks = Math.floor(n / 7);
  const days  = n % 7;
  const parts: string[] = [];
  if (weeks > 0 && n >= 14) {
    parts.push(`${weeks} week${weeks === 1 ? '' : 's'}`);
    if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  } else {
    parts.push(`${n} day${n === 1 ? '' : 's'}`);
  }
  return parts.join(' and ') + (daysToGo < 0 ? ' ago' : ' from TODAY');
};

/**
 * The GOAL EVENT block of the athlete turn (data only; what the phases mean is in the static
 * goal-phases.md). `planWindowDays` is set in plan mode: when the event falls inside the plan,
 * the block names its index, because the code makes that day a Rest entry.
 */
export const goalEventBlock = (status: GoalStatus | null, planWindowDays?: number): string => {
  if (!status) return '';
  const weekday = new Date(status.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  const lines = [
    `GOAL EVENT (pre-computed from the calendar, see GOAL EVENT PHASES): "${status.name}" on ${status.date} (${weekday}), ${describeDistance(status.daysToGo)}.`,
    `- PHASE: ${status.phase.toUpperCase()}`,
  ];
  if (planWindowDays != null && status.daysToGo >= 0 && status.daysToGo < planWindowDays) {
    lines.push(`- The event day is weeklyPlan[${status.daysToGo}]: a Rest entry whose reason names the event (it counts as one of that week's rides for FREQUENCY).`);
  }
  return lines.join('\n') + '\n\n';
};
