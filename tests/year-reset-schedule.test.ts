import assert from 'node:assert/strict';
import test from 'node:test';
import { dueClosing, dueOpening, nextReset } from '../src/lib/carry-over/schedule';

const project = (accrual: [number, number], reset: [number, number]) => ({
  annual_accrual_month: accrual[0],
  annual_accrual_day: accrual[1],
  year_reset_month: reset[0],
  year_reset_day: reset[1],
});
/** New fund on 1 January, leftovers settled on 1 July. */
const july = project([1, 1], [7, 1]);
/** Both on 1 January (the default). */
const january = project([1, 1], [1, 1]);

test('the fund opens on the accrual date, not on the reset date', () => {
  assert.equal(dueOpening(july, '2026-12-31'), null);
  assert.deepEqual(dueOpening(july, '2027-01-01'), { year: 2027, accrualDate: '2027-01-01' });
  assert.equal(dueOpening(july, '2027-07-01'), null);
});

test('a July reset closes the year before, a January reset the year that just ended', () => {
  assert.deepEqual(dueClosing(july, '2027-07-01'), { year: 2026, resetDate: '2027-07-01' });
  assert.deepEqual(dueClosing(january, '2027-01-01'), { year: 2026, resetDate: '2027-01-01' });
  assert.deepEqual(dueClosing(project([7, 1], [7, 1]), '2027-07-01'), { year: 2026, resetDate: '2027-07-01' });
});

test('a missed day is caught up for a month, not for ever', () => {
  assert.equal(dueClosing(july, '2027-06-30'), null);
  assert.equal(dueClosing(july, '2027-08-01')?.year, 2026);
  assert.equal(dueClosing(july, '2027-08-02'), null);
  assert.equal(dueOpening(july, '2027-02-01')?.year, 2027);
  assert.equal(dueOpening(july, '2027-02-02'), null);
  // Turning the job on in December 2026 does nothing about dates from earlier in the year.
  assert.equal(dueOpening(july, '2026-12-24'), null);
  assert.equal(dueClosing(july, '2026-12-24'), null);
});

test('catch-up crosses the year end', () => {
  const december = project([1, 1], [12, 20]);
  assert.deepEqual(dueClosing(december, '2027-01-05'), { year: 2025, resetDate: '2026-12-20' });
});

test('people are asked about the year the next reset closes', () => {
  assert.deepEqual(nextReset(july, '2026-12-24'), { resetDate: '2027-07-01', daysUntil: 189, closingYear: 2026 });
  assert.equal(nextReset(july, '2027-06-17').daysUntil, 14);
  assert.equal(nextReset(july, '2027-06-17').closingYear, 2026);
  assert.deepEqual(nextReset(july, '2027-07-01'), { resetDate: '2027-07-01', daysUntil: 0, closingYear: 2026 });
  assert.equal(nextReset(july, '2027-07-02').closingYear, 2027);
  assert.deepEqual(nextReset(january, '2026-12-18'), { resetDate: '2027-01-01', daysUntil: 14, closingYear: 2026 });
});

test('a day the month does not have is its last day', () => {
  assert.equal(nextReset(project([1, 1], [2, 31]), '2027-01-10').resetDate, '2027-02-28');
  assert.equal(nextReset(project([1, 1], [2, 31]), '2028-01-10').resetDate, '2028-02-29');
});
