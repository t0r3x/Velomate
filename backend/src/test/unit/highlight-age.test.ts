import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietMonths, isStaleHighlight, HighlightLife } from '../../services/highlight-age';
import * as front from '../../../../frontend/src/utils/routes';

/**
 * highlight-age.ts MIRRORS quietMonths() / isStaleHighlight() in the frontend's utils/routes.ts:
 * what the planner leaves out must be what the map marks as outdated.
 */

const NOW = Date.parse('2026-12-15T12:00:00Z');

const cases: Array<HighlightLife | null> = [
  null,
  { createdAt: null, lastActivityAt: null },
  { createdAt: '2020-01-01T10:00:00Z', lastActivityAt: null },
  { createdAt: '2020-01-01T10:00:00Z', lastActivityAt: '2025-08-01T10:00:00Z' },
  { createdAt: '2019-03-01T10:00:00Z', lastActivityAt: '2024-06-15T10:00:00Z' },
  { createdAt: '2019-03-01T10:00:00Z', lastActivityAt: '2021-06-15T10:00:00Z', riddenAt: '2026-11-30' },
  { createdAt: '2019-03-01T10:00:00Z', lastActivityAt: '2025-06-15T10:00:00Z', riddenAt: '2020-01-01' },
  { createdAt: '2026-12-01T10:00:00Z', lastActivityAt: null, riddenAt: null }
];

test('quietMonths and isStaleHighlight match the frontend', () => {
  for (const d of cases) {
    assert.equal(quietMonths(d, NOW), front.quietMonths(d, NOW), JSON.stringify(d));
    for (const months of [1, 6, 18, 60]) {
      assert.equal(isStaleHighlight(d, months, NOW), front.isStaleHighlight(d, months, NOW), `${months} ${JSON.stringify(d)}`);
    }
  }
});

test('unknown is never outdated', () => {
  assert.equal(isStaleHighlight(null, 1, NOW), false);
  assert.equal(isStaleHighlight({ createdAt: null, lastActivityAt: null }, 1, NOW), false);
});

test('a ride of the athlete\'s own resets the clock, an old one does not', () => {
  const quiet = { createdAt: '2019-03-01T10:00:00Z', lastActivityAt: '2021-06-15T10:00:00Z' };
  assert.equal(isStaleHighlight(quiet, 18, NOW), true);
  assert.equal(isStaleHighlight({ ...quiet, riddenAt: '2026-11-30' }, 18, NOW), false);
  assert.equal(isStaleHighlight({ ...quiet, riddenAt: '2020-01-01' }, 18, NOW), true);
});
