import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toRpe, fromRpe, toFeeling, fromFeeling, normalizeStartTime } from '../../utils';

test('RPE and feeling survive the trip to Garmin and back', () => {
  for (let n = 1; n <= 10; n++) assert.equal(toRpe(fromRpe(n)), n);
  for (let n = 1; n <= 5; n++) assert.equal(toFeeling(fromFeeling(n)), n);
});

test('Garmin values outside the scale are clamped', () => {
  assert.equal(toRpe(0), 1);
  assert.equal(toRpe(140), 10);
  assert.equal(toFeeling(-10), 1);
  assert.equal(toFeeling(200), 5);
});

test('normalizeStartTime accepts both stored shapes', () => {
  assert.equal(normalizeStartTime('2027-01-04T09:15:00.000'), '2027-01-04 09:15:00');
  assert.equal(normalizeStartTime('2027-01-04 09:15:00'), '2027-01-04 09:15:00');
});
