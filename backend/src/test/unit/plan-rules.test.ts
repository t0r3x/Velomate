import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRuleViolations, RuleDay } from '../../services/plan-rules';

/** Fourteen days from 2027-01-04 (a Monday) with these types; nothing locked unless listed. */
const plan = (types: string[], locked: number[] = [], event?: number): RuleDay[] =>
  types.map((type, i) => ({
    date: `2027-01-${String(4 + i).padStart(2, '0')}`,
    type,
    locked: locked.includes(i),
    event: i === event,
  }));

const WEEK = ['Threshold', 'LongRide', 'Rest', 'VO2Max', 'Rest', 'LongRide', 'Rest'];

test('a plan that keeps the rules passes', () => {
  assert.deepEqual(planRuleViolations(plan([...WEEK, ...WEEK]), { ridesToPlan: 4, belowAllowed: false }), []);
});

test('SPACING: two quality days in a row, Tempo included', () => {
  const v = planRuleViolations(plan(['Threshold', 'Tempo', 'Rest', 'LongRide', 'Rest', 'LongRide', 'Rest', ...WEEK]), { ridesToPlan: 4, belowAllowed: false });
  assert.equal(v.length, 1);
  assert.match(v[0], /^SPACING: 2027-01-04 \(Mon\) Threshold and 2027-01-05 \(Tue\) Tempo/);
});

test('SPACING across the two weeks counts too', () => {
  const week1 = ['LongRide', 'Rest', 'Threshold', 'Rest', 'LongRide', 'Rest', 'Sprint'];
  const week2 = ['VO2Max', 'Rest', 'LongRide', 'Rest', 'Tempo', 'Rest', 'LongRide'];
  const v = planRuleViolations(plan([...week1, ...week2]), { ridesToPlan: 4, belowAllowed: false });
  assert.equal(v.filter(x => x.startsWith('SPACING')).length, 1);
});

test('SPACING between two days the model did not choose is nobody\'s fault now', () => {
  const types = ['Threshold', 'VO2Max', 'Rest', 'LongRide', 'Rest', 'LongRide', 'Rest', ...WEEK];
  assert.deepEqual(planRuleViolations(plan(types, [0, 1]), { ridesToPlan: 4, belowAllowed: false }), []);
  // One of them the model's: that one could have been different.
  assert.equal(planRuleViolations(plan(types, [0]), { ridesToPlan: 4, belowAllowed: false }).length, 1);
});

test('FREQUENCY: at most one ride above RIDES PER WEEK', () => {
  const six = ['LongRide', 'Threshold', 'LongRide', 'Rest', 'VO2Max', 'LongRide', 'LongRide'];
  const v = planRuleViolations(plan([...six, ...WEEK]), { ridesToPlan: 4, belowAllowed: false });
  assert.deepEqual(v, ['FREQUENCY: weeklyPlan[0..6] has 6 rides; RIDES PER WEEK to plan is 4, so at most 5.']);
});

test('FREQUENCY: below only when the athlete may be NOT READY', () => {
  const two = ['Threshold', 'Rest', 'Rest', 'Rest', 'LongRide', 'Rest', 'Rest'];
  const types = [...WEEK, ...two];
  assert.equal(planRuleViolations(plan(types), { ridesToPlan: 4, belowAllowed: false }).length, 1);
  assert.deepEqual(planRuleViolations(plan(types), { ridesToPlan: 4, belowAllowed: true }), []);
});

test('FREQUENCY: the goal event day counts as a ride', () => {
  const week2 = ['LongRide', 'Rest', 'Tempo', 'Rest', 'LongRide', 'Rest', 'Rest'];
  const types = [...WEEK, ...week2];
  assert.equal(planRuleViolations(plan(types), { ridesToPlan: 4, belowAllowed: false }).length, 1);
  assert.deepEqual(planRuleViolations(plan(types, [13], 13), { ridesToPlan: 4, belowAllowed: false }), []);
});

test('FREQUENCY is skipped without a figure to hold the plan to', () => {
  assert.deepEqual(planRuleViolations(plan(Array(14).fill('LongRide')), { ridesToPlan: null, belowAllowed: false }), []);
});

test('FREQUENCY does not blame a week whose rides were all decided already', () => {
  const six = ['LongRide', 'Threshold', 'LongRide', 'Rest', 'VO2Max', 'LongRide', 'LongRide'];
  const lockedRides = [0, 1, 2, 4, 5, 6];
  assert.deepEqual(planRuleViolations(plan([...six, ...WEEK], lockedRides), { ridesToPlan: 4, belowAllowed: false }), []);
});

test('a skipped session is not ridden: no SPACING against it, and not "below" for it', () => {
  const days = plan(['Threshold', 'Tempo', 'Rest', 'LongRide', 'Rest', 'LongRide', 'Rest', ...WEEK], [0]);
  days[0].skipped = true;
  assert.deepEqual(planRuleViolations(days, { ridesToPlan: 4, belowAllowed: false }), []);
  // Without the skip the same days break SPACING.
  days[0].skipped = false;
  assert.equal(planRuleViolations(days, { ridesToPlan: 4, belowAllowed: false }).length, 1);
});
