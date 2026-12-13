/**
 * The plan's hard rules, checked in code after the model answered.
 *
 * FREQUENCY and SPACING are STRICT RULES in prompts/plan/system.md, and the model still broke
 * them for athletes who train a lot (test report 12 Dec 2026: two quality days in a row for the
 * 5- and 6-ride athletes). Like dates and a pinned day, they are now enforced in code: a plan
 * that breaks them is asked for once more with the broken rules named (the generation then
 * stores the second answer, see _generatePlan()).
 *
 * Pure (no database), so it is unit-tested on its own (plan-rules.test.ts).
 */

/** The structured-intensity types SPACING keeps apart. Keep in step with the SPACING rule. */
export const QUALITY_TYPES: ReadonlySet<string> = new Set(['Tempo', 'Threshold', 'VO2Max', 'Sprint']);

export interface RuleDay {
  date: string;   // YYYY-MM-DD
  type: string;   // normalised workout type
  /** Not the model's choice: done, skipped, moved by the athlete during the call, pinned, or the event day. */
  locked: boolean;
  /** The goal event: a Rest entry that still counts as a ride. */
  event?: boolean;
  /** Skipped (by the athlete or auto-skipped): not ridden, so neither a quality day nor a ride. */
  skipped?: boolean;
}

export interface RuleContext {
  /** RIDES PER WEEK to plan from the TRAINING LOAD block; null skips FREQUENCY. */
  ridesToPlan: number | null;
  /**
   * May the plan go below ridesToPlan? The prompt allows that only when NOT READY, a judgement
   * the model makes; the code only calls it wrong when nothing could have made the athlete NOT
   * READY: no pause context, no low check-in or hard rating in the last 3 days, and the model's
   * own loadAssessment says fatigue "low".
   */
  belowAllowed: boolean;
}

const dayName = (date: string): string =>
  new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });

const label = (d: RuleDay): string => `${d.date} (${dayName(d.date)}) ${d.type}`;

/**
 * Every broken rule, as one line each that the model can act on. Empty when the plan is fine.
 * Only what the model could have done differently counts: two quality days that are both
 * locked (done, pinned) are nobody's choice now.
 */
export const planRuleViolations = (days: RuleDay[], ctx: RuleContext): string[] => {
  const out: string[] = [];

  const quality = (d: RuleDay) => !d.skipped && QUALITY_TYPES.has(d.type);
  for (let i = 1; i < days.length; i++) {
    const a = days[i - 1], b = days[i];
    if (quality(a) && quality(b) && !(a.locked && b.locked)) {
      out.push(`SPACING: ${label(a)} and ${label(b)} are quality sessions on consecutive days.`);
    }
  }

  if (ctx.ridesToPlan != null) {
    for (let w = 0; w * 7 < days.length; w++) {
      const week = days.slice(w * 7, w * 7 + 7);
      if (week.length < 7) break;
      const rides = week.filter(d => !d.skipped && (d.type !== 'Rest' || d.event)).length;
      // A skipped session was meant as a ride: the plan is not "below" for it, and a ride to make
      // up for it is the model's call (PLAN STABILITY (b)), never one this check asks for.
      const meant = rides + week.filter(d => d.skipped && d.type !== 'Rest').length;
      const which = w === 0 ? 'weeklyPlan[0..6]' : `weeklyPlan[${w * 7}..${w * 7 + 6}]`;
      // Locked days are already decided; the model can only be held to what it could change.
      const free = week.filter(d => !d.locked).length;
      if (rides > ctx.ridesToPlan + 1 && week.some(d => !d.locked && !d.skipped && d.type !== 'Rest')) {
        out.push(`FREQUENCY: ${which} has ${rides} rides; RIDES PER WEEK to plan is ${ctx.ridesToPlan}, so at most ${ctx.ridesToPlan + 1}.`);
      } else if (meant < ctx.ridesToPlan && !ctx.belowAllowed && free > 0) {
        out.push(`FREQUENCY: ${which} has ${meant} rides; RIDES PER WEEK to plan is ${ctx.ridesToPlan}, and nothing in the data makes the athlete NOT READY.`);
      }
    }
  }

  return out;
};
