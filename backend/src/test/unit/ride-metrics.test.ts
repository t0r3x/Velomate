import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDailySeries, formLabel, hrGapMinutes, parseZones } from '../../services/ride-metrics';
import * as card from '../../../../frontend/src/utils/trainingLoad';

/**
 * ride-metrics.ts MIRRORS the Trend card's utils/trainingLoad.ts: the coach speaks about the
 * numbers the athlete sees. These tests run both on the same rides.
 */

const MAX_HR = 190;
const FTP = 250;
const z = (...min: number[]) => min.map(m => m * 60);

/** Seventy days of mixed riding, ending 2027-03-01: every branch the load takes. */
const rides = (() => {
  const out: any[] = [];
  const day = (n: number) => {
    const d = new Date('2027-01-01T12:00:00');
    d.setDate(d.getDate() + n);
    return d.toLocaleDateString('sv-SE');
  };
  for (let n = 0; n < 60; n += 2) {
    const kind = n % 10;
    const base = { activityId: String(n), startTime: `${day(n)} 09:00:00`, durationMinutes: 60 + (n % 7) * 10 };
    if (kind === 0) out.push({ ...base, timeInZones: z(10, 30, 10, 8, 2), averageHr: 140 });                    // full HR split
    if (kind === 2) out.push({ ...base, timeInZones: z(5, 10, 5, 0, 0), averageHr: 150, durationMinutes: 120 }); // strap dropped out
    if (kind === 4) out.push({ ...base, timeInZones: z(0, 0, 0, 0, 0), averagePower: 210, normPower: 230 });      // power, no HR
    if (kind === 6) out.push({ ...base, averageHr: 165 });                                                        // HR average only
    if (kind === 8) out.push({ ...base, timeInZones: z(5, 10, 0, 0, 0), averagePower: 200, normPower: 240, durationMinutes: 90 }); // dropout with power
  }
  out.push({ activityId: 'nothing', startTime: `${day(61)} 09:00:00`, durationMinutes: 45 });                   // no HR, no power
  out.push({ activityId: 'same-day', startTime: `${day(61)} 17:00:00`, durationMinutes: 30, averageHr: 120 });
  return out;
})();

test('fitness, fatigue and form agree with the Trend card, day by day', () => {
  for (const ftp of [FTP, null]) {
    const back = buildDailySeries(rides, MAX_HR, ftp, '2027-03-12');
    const front = card.buildDailySeries(rides, MAX_HR, ftp, '2027-03-12');
    assert.ok(back.length > 60, `only ${back.length} days`);
    assert.equal(back.length, front.length);
    back.forEach((p, i) => {
      const q = front[i];
      assert.equal(p.date, q.date);
      for (const k of ['fitness', 'fatigue', 'form', 'ridesPerWeek'] as const) {
        assert.ok(Math.abs(p[k] - q[k]) < 1e-9, `${p.date} ${k}: ${p[k]} vs ${q[k]} (ftp ${ftp})`);
      }
      assert.equal(p.historyDays, q.historyDays);
    });
  }
});

test('the form word agrees with the card on every day', () => {
  const back = buildDailySeries(rides, MAX_HR, FTP, '2027-03-12');
  const front = card.buildDailySeries(rides, MAX_HR, FTP, '2027-03-12');
  back.forEach((p, i) => {
    const q = front[i];
    assert.equal(formLabel(p), card.formLabel(q.form, q.fitness, q.ridesPerWeek, q.historyDays), p.date);
  });
});

test('heart rate dropout is measured the same way', () => {
  for (const a of rides) assert.equal(hrGapMinutes(a), card.hrGapMinutes(a), a.activityId);
});

test('an all-zero zone split is no data, not zero load', () => {
  assert.equal(parseZones([0, 0, 0, 0, 0]), null);
  assert.equal(parseZones(null), null);
  assert.equal(parseZones([1, 2, 3]), null);
  assert.deepEqual(parseZones([60, 0, 0, 0, 0]), [60, 0, 0, 0, 0]);
});
