import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { renderPrompt, loadPrompt } from '../../prompts/loader';

const PROMPTS = path.join(__dirname, '..', '..', 'prompts');

test('renderPrompt fills every placeholder, once', () => {
  const text = renderPrompt('plan/rule-correction', { VIOLATIONS: '- SPACING: x', PREVIOUS_TYPES: '{{TODAY}}' });
  assert.match(text, /- SPACING: x/);
  // Single pass: text put into a placeholder is never expanded itself.
  assert.match(text, /\{\{TODAY\}\}/);
});

test('renderPrompt refuses a missing and an unused value', () => {
  assert.throws(() => renderPrompt('plan/rule-correction', { VIOLATIONS: 'x' }));
  assert.throws(() => renderPrompt('plan/rule-correction', { VIOLATIONS: 'x', PREVIOUS_TYPES: 'y', EXTRA: 'z' }));
});

test('every shared block a system instruction names exists', () => {
  for (const mode of ['plan', 'free']) {
    const system = loadPrompt(`${mode}/system`);
    for (const name of ['GOAL_PHASES', 'CALIBRATION_GUIDELINES', 'COACH_VIEW']) assert.match(system, new RegExp(`\\{\\{${name}\\}\\}`), `${mode}: ${name}`);
  }
  assert.ok(fs.existsSync(path.join(PROMPTS, 'shared', 'goal-phases.md')));
});

test('the goal phases the model reads match the bands the code computes', () => {
  // goal-event.ts: base > 84 days, build 22-84, peak 11-21, taper 1-10, recovery 7 days after.
  const text = loadPrompt('shared/goal-phases');
  assert.match(text, /BASE \(more than 12 weeks out\)/);
  assert.match(text, /BUILD \(3 to 12 weeks out\)/);
  assert.match(text, /PEAK \(11 to 21 days out\)/);
  assert.match(text, /TAPER \(1 to 10 days out\)/);
  assert.match(text, /RECOVERY \(up to 7 days after the event\)/);
});
