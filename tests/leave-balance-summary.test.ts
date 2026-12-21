import assert from 'node:assert/strict';
import test from 'node:test';
import {
  summarizeAnnualFunds,
  totalsFromFunds,
  usageFromRequests,
} from '../src/lib/leave/leave-balance-summary';

const USER = 'user-1';

// Same fund template on two projects (one row per project), like a person on two teams.
const grants = [
  { id: 'g25-a', user_id: USER, project_id: 'proj-a', definition_id: 'def-2025', days_allocated: 22, valid_from: '2025-01-01', valid_to: '2025-12-31', grant_year: 2025, source: 'grant', label: 'Godisnji 2025' },
  { id: 'g25-b', user_id: USER, project_id: 'proj-b', definition_id: 'def-2025', days_allocated: 22, valid_from: '2025-01-01', valid_to: '2025-12-31', grant_year: 2025, source: 'grant', label: 'Godisnji 2025' },
  { id: 'g26-a', user_id: USER, project_id: 'proj-a', definition_id: 'def-2026', days_allocated: 22, valid_from: '2026-01-01', valid_to: '2026-12-31', grant_year: 2026, source: 'grant', label: 'Godisnji 2026' },
  { id: 'g26-b', user_id: USER, project_id: 'proj-b', definition_id: 'def-2026', days_allocated: 22, valid_from: '2026-01-01', valid_to: '2026-12-31', grant_year: 2026, source: 'grant', label: 'Godisnji 2026' },
];

const requests = [
  { id: 'r-jun', user_id: USER, status: 'approved', start_date: '2026-06-10', working_days_count: 7 },
  { id: 'r-sep', user_id: USER, status: 'approved', start_date: '2026-09-14', working_days_count: 12 },
  { id: 'r-nov', user_id: USER, status: 'approved', start_date: '2026-11-12', working_days_count: 2 },
  { id: 'r-dec', user_id: USER, status: 'pending', start_date: '2026-12-28', working_days_count: 3 },
];

const allocations = [
  { leave_request_id: 'r-jun', grant_id: 'g26-a', working_days: 7 },
  { leave_request_id: 'r-sep', grant_id: 'g26-a', working_days: 12 },
  { leave_request_id: 'r-nov', grant_id: 'g26-b', working_days: 2 },
  { leave_request_id: 'r-dec', grant_id: 'g26-b', working_days: 3 },
];

const base = {
  userId: USER,
  grants,
  definitionLabels: new Map([
    ['def-2025', 'Godišnji 2025'],
    ['def-2026', 'Godišnji 2026'],
  ]),
  requests,
  storedAllocations: allocations,
  policyByProject: new Map(),
  today: '2026-12-21',
};

test('annual balance is per fund, merged across projects, from allocations', () => {
  const funds = summarizeAnnualFunds(base);

  assert.equal(funds.length, 2);
  const [f2025, f2026] = funds;

  assert.equal(f2025.label, 'Godišnji 2025');
  assert.equal(f2025.expired, true);
  assert.equal(f2025.used, 0);

  assert.equal(f2026.label, 'Godišnji 2026');
  assert.equal(f2026.expired, false);
  assert.equal(f2026.total, 22, 'shared pool is not doubled across projects');
  assert.equal(f2026.used, 21);
  assert.equal(f2026.pending, 3);
  assert.equal(f2026.remaining, 1);
  assert.equal(f2026.available, 0, 'never negative');
  assert.equal(f2026.bookableUntil, '2026-12-31');
});

test('totals only count funds that can still be booked', () => {
  const totals = totalsFromFunds(summarizeAnnualFunds(base));
  assert.deepEqual(totals, { total: 22, used: 21, pending: 3, remaining: 1, available: 0 });
});

test('first-use policy keeps last year fund open into the next year', () => {
  const funds = summarizeAnnualFunds({
    ...base,
    today: '2026-03-01',
    policyByProject: new Map([['proj-a', { firstUseMonth: 7, firstUseDay: 1 }]]),
  });
  const f2025 = funds.find((fund) => fund.grantYear === 2025)!;
  assert.equal(f2025.bookableUntil, '2026-07-01');
  assert.equal(f2025.expired, false);
  assert.equal(totalsFromFunds(funds).total, 44);
});

test('requests without stored allocations are attributed by start date', () => {
  const funds = summarizeAnnualFunds({ ...base, storedAllocations: [] });
  const f2026 = funds.find((fund) => fund.grantYear === 2026)!;
  assert.equal(f2026.used, 21);
  assert.equal(f2026.pending, 3);
});

test('ignores other people and returns nothing without funds', () => {
  const other = grants.map((grant) => ({ ...grant, user_id: 'someone-else' }));
  assert.deepEqual(summarizeAnnualFunds({ ...base, grants: other }), []);
  assert.deepEqual(totalsFromFunds([]), { total: 0, used: 0, pending: 0, remaining: 0, available: 0 });
});

test('usageFromRequests sums approved and pending per type', () => {
  const usage = usageFromRequests([
    { type: 'annual', status: 'approved', working_days_count: 7 },
    { type: 'annual', status: 'pending', working_days_count: '2.5' },
    { type: 'annual', status: 'rejected', working_days_count: 7 },
    { type: 'sick', status: 'approved', working_days_count: 1 },
    { type: 'religious', status: 'approved', working_days_count: 1 },
    { type: 'religious', status: 'cancelled', working_days_count: 6 },
    { type: 'unknown', status: 'approved', working_days_count: 4 },
  ]);
  assert.deepEqual(usage, {
    annual: { approved: 7, pending: 2.5 },
    sick: { approved: 1, pending: 0 },
    religious: { approved: 1, pending: 0 },
  });
});
