import assert from 'node:assert/strict';
import test from 'node:test';
import {
  carryOverRemainingFromBalance,
  getAnnualRemaining,
  getCarryOverRemaining,
} from '../src/lib/carry-over/remaining';
import type { AnnualFundBalance } from '../src/lib/leave/leave-balance-summary';
import { computeLeaveBalance, type LeaveBalanceSources } from '../src/lib/read/leave-balance';
import type { AppSupabase } from '../src/lib/supabase/app-client';

test('annual remaining never goes below zero', () => {
  const remaining = getAnnualRemaining({
    annual_leave_total: 20,
    annual_leave_used: 25,
    annual_leave_carried_over: 0,
  });

  assert.equal(remaining, 0);
});

test('annual remaining includes carried-over days', () => {
  const remaining = getAnnualRemaining({
    annual_leave_total: 20,
    annual_leave_used: 5,
    annual_leave_carried_over: 3,
  });

  assert.equal(remaining, 18);
});

// ── Carry-over from the year's fund ──────────────────────────────────────────

const USER = 'user-1';
const PROJECT = 'proj-gc';

/**
 * A 2025 fund of 1 day and a 2026 fund of 27 days. Of the 20 annual days taken in 2026, one was
 * paid from the 2025 fund, so the 2026 fund has 8 left while the project counter says 27 − 20 = 7.
 */
function sourcesWithLeftoverFromLastYear(): LeaveBalanceSources {
  const grant = (id: string, year: number, days: number, source: string) => ({
    id,
    user_id: USER,
    project_id: PROJECT,
    definition_id: `def-${year}`,
    days_allocated: days,
    valid_from: `${year}-01-01`,
    valid_to: `${year}-12-31`,
    grant_year: year,
    source,
    label: `Godisnji ${year}`,
  });
  const approved = (id: string, start_date: string, days: number) => ({
    id,
    user_id: USER,
    type: 'annual',
    status: 'approved',
    start_date,
    working_days_count: days,
  });

  return {
    balances: [
      {
        user_id: USER,
        annual_leave_total: 27,
        annual_leave_carried_over: 0,
        sick_leave_total: 2,
        religious_leave_total: 2,
      },
    ],
    grants: [grant('g-2025', 2025, 1, 'grant'), grant('g-2026', 2026, 27, 'legacy_migration')],
    requests: [
      approved('r-may', '2026-05-28', 2),
      approved('r-jun', '2026-06-26', 1),
      approved('r-aug', '2026-08-24', 12),
      approved('r-oct', '2026-10-12', 5),
    ],
    allocations: [
      { leave_request_id: 'r-may', grant_id: 'g-2025', working_days: 1 },
      { leave_request_id: 'r-may', grant_id: 'g-2026', working_days: 1 },
      { leave_request_id: 'r-jun', grant_id: 'g-2026', working_days: 1 },
      { leave_request_id: 'r-aug', grant_id: 'g-2026', working_days: 12 },
      { leave_request_id: 'r-oct', grant_id: 'g-2026', working_days: 5 },
    ],
    definitionLabels: new Map([
      ['def-2025', 'Godisnji 2025'],
      ['def-2026', 'Godisnji 2026'],
    ]),
    policyByProject: new Map(),
    memberTotals: [],
  };
}

test('carry-over is what is left in the year\'s fund, not allowance minus the project counter', () => {
  const balance = computeLeaveBalance(USER, sourcesWithLeftoverFromLastYear(), '2026-12-22');
  assert.ok(balance);

  const fund2026 = balance.annualFunds.find((fund) => fund.grantYear === 2026);
  assert.deepEqual(
    { total: fund2026?.total, used: fund2026?.used, remaining: fund2026?.remaining },
    { total: 27, used: 19, remaining: 8 }
  );
  assert.equal(carryOverRemainingFromBalance(balance, 2026), 8);

  // The old calculation charged the day paid from the 2025 fund against 2026 as well.
  assert.equal(
    getAnnualRemaining({ annual_leave_total: 27, annual_leave_used: 20, annual_leave_carried_over: 0 }),
    7
  );
});

test('carry-over for an earlier year is that year\'s fund, even after it expired', () => {
  const balance = computeLeaveBalance(USER, sourcesWithLeftoverFromLastYear(), '2026-12-22');
  assert.ok(balance);
  assert.equal(carryOverRemainingFromBalance(balance, 2025), 0);
});

const fund = (overrides: Partial<AnnualFundBalance>): AnnualFundBalance => ({
  label: 'Fund',
  grantYear: 2026,
  validFrom: '2026-01-01',
  bookableUntil: '2026-12-31',
  total: 20,
  used: 0,
  pending: 0,
  remaining: 20,
  available: 20,
  expired: false,
  ...overrides,
});

test('carry-over adds up every fund granted for the year', () => {
  const funds = [
    fund({ label: 'Godisnji 2026', remaining: 8 }),
    fund({ label: 'Bonus 2026', remaining: 2.5 }),
    fund({ label: 'Godisnji 2025', grantYear: 2025, remaining: 4, expired: true }),
  ];
  assert.equal(carryOverRemainingFromBalance({ annualFunds: funds, annualRemaining: 10.5 }, 2026), 10.5);
});

test('without a fund for the year, carry-over uses open-ended legacy funds', () => {
  const funds = [
    fund({ label: 'Legacy', grantYear: null, bookableUntil: null, total: 8, used: 3, remaining: 5 }),
    fund({ label: 'Legacy old', grantYear: null, remaining: 9, expired: true }),
  ];
  assert.equal(carryOverRemainingFromBalance({ annualFunds: funds, annualRemaining: 5 }, 2026), 5);
});

test('with funds only for other years, nothing carries over from this one', () => {
  const funds = [fund({ grantYear: 2025, remaining: 3, expired: true }), fund({ grantYear: 2027, remaining: 20 })];
  assert.equal(carryOverRemainingFromBalance({ annualFunds: funds, annualRemaining: 20 }, 2026), 0);
});

test('with no funds at all, carry-over is the scalar remaining balance', () => {
  assert.equal(carryOverRemainingFromBalance({ annualFunds: [], annualRemaining: 13 }, 2026), 13);
});

/** Every query resolves to `result`, whatever the table or filters. */
function fakeDb(result: { data: unknown[] | null; error: { message: string } | null }) {
  const query: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'eq', 'order', 'range']) query[method] = () => query;
  query.then = (resolve: (value: typeof result) => unknown) => resolve(result);
  return { from: () => query } as unknown as AppSupabase;
}

test('people with no leave balance set up fall back to the project counters', async () => {
  const result = await getCarryOverRemaining(fakeDb({ data: [], error: null }), 2026, {
    user_id: USER,
    annual_leave_total: 20,
    annual_leave_used: 5,
    annual_leave_carried_over: 0,
  });
  assert.deepEqual(result, { ok: true, remainingDays: 15 });
});

test('a failed balance read is reported, not replaced by the counters', async () => {
  const result = await getCarryOverRemaining(fakeDb({ data: null, error: { message: 'boom' } }), 2026, {
    user_id: USER,
    annual_leave_total: 20,
    annual_leave_used: 5,
    annual_leave_carried_over: 0,
  });
  assert.equal(result.ok, false);
});
