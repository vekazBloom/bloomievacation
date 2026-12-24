import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { runYearReset } from '../src/lib/carry-over/year-reset';
import { computeLeaveBalance, type LeaveBalanceSources } from '../src/lib/read/leave-balance';
import type { AppSupabase } from '../src/lib/supabase/app-client';
import { startTestDatabase, type TestDatabase } from './helpers/postgres';

/**
 * The year reset against a real Postgres with every migration applied. Skipped when Postgres is not
 * installed (PG_BIN can point at its bin directory).
 */
const started = startTestDatabase();
const db = started as TestDatabase;
const dbTest = (name: string, run: () => Promise<void> | void) =>
  test(name, { skip: started ? false : 'Postgres is not installed' }, run);
after(() => started?.stop());

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B] = [id(1), id(2)];
const [ANA, BORIS, CICA] = [id(11), id(12), id(13)];
const [DEF_2026, DEF_2027] = [id(26), id(27)];
let nextId = 1000;

before(() => {
  if (!started) return;
  db.sql(`
    INSERT INTO auth.users (id, email) VALUES ('${ANA}','ana@x.test'), ('${BORIS}','boris@x.test'), ('${CICA}','cica@x.test');
    INSERT INTO public.users (id, email, name) VALUES ('${ANA}','ana@x.test','Ana'), ('${BORIS}','boris@x.test','Boris'), ('${CICA}','cica@x.test','Cica')
    ON CONFLICT (id) DO NOTHING;
  `);
});

beforeEach(() => {
  if (!started) return;
  db.sql(`
    DELETE FROM public.leave_requests; DELETE FROM public.projects; DELETE FROM public.annual_fund_definitions;
    DELETE FROM public.annual_year_closings; DELETE FROM public.user_leave_balances; DELETE FROM public.carry_over_decisions;
    INSERT INTO public.projects (id, name, slug, year_reset_month, year_reset_day, carry_over_policy)
      VALUES ('${A}','A','a',7,1,'ask'), ('${B}','B','b',7,1,'ask');
    INSERT INTO public.annual_fund_definitions (id, label, grant_year, valid_from, valid_to, sort_order)
      VALUES ('${DEF_2026}','Godisnji 2026',2026,'2026-01-01','2026-12-31',0);
  `);
});

/** A member whose current fund is Godisnji 2026, as set up on Manage members. */
function member(user: string, projects: string[], total: number, { dated = true } = {}) {
  for (const project of projects) {
    db.sql(`
      INSERT INTO public.project_members (project_id, user_id, annual_leave_total, joined_at)
        VALUES ('${project}','${user}',${total},'2025-03-01');
      ${dated ? `UPDATE public.annual_entitlement_grants SET definition_id='${DEF_2026}', grant_year=2026, label='Godisnji 2026',
        valid_from='2026-01-01', valid_to='2026-12-31' WHERE user_id='${user}' AND project_id='${project}';` : ''}
      INSERT INTO public.user_leave_balances (user_id, annual_leave_total) VALUES ('${user}',${total})
        ON CONFLICT (user_id) DO UPDATE SET annual_leave_total = EXCLUDED.annual_leave_total;
    `);
  }
}

function leave(user: string, project: string, start: string, days: number, status = 'approved', year: number | null = 2026) {
  const request = id(nextId++);
  db.sql(`
    INSERT INTO public.leave_requests (id, user_id, project_id, type, status, start_date, end_date, working_days_count)
      VALUES ('${request}','${user}','${project}','annual','${status}','${start}','${start}',${days});
    INSERT INTO public.leave_request_grant_allocations (leave_request_id, grant_id, working_days)
      SELECT '${request}', id, ${days} FROM public.annual_entitlement_grants
      WHERE user_id='${user}' AND project_id='${project}' AND grant_year IS NOT DISTINCT FROM ${year ?? 'NULL'};
  `);
  return request;
}

const template2027 = () =>
  db.sql(`INSERT INTO public.annual_fund_definitions (id, label, grant_year, valid_from, valid_to, sort_order)
    VALUES ('${DEF_2027}','Godisnji 2027',2027,'2027-01-01','2027-12-31',2);`);

const decide = (user: string, project: string, decision: string, at = '2026-12-20') =>
  db.sql(`INSERT INTO public.carry_over_decisions (user_id, project_id, year, annual_days_remaining, decision, decided_at)
    VALUES ('${user}','${project}',2026,99,'${decision}','${at}');`);

/** The two queries and RPCs runYearReset makes, against the test database. */
const service = {
  from: () => {
    const query = {
      select: () => query,
      eq: () => query,
      order: async () => ({ data: db.rows('SELECT * FROM public.projects WHERE NOT is_archived ORDER BY id'), error: null }),
    };
    return query;
  },
  rpc: async (fn: string, args: Record<string, unknown>) => {
    const list = Object.entries(args)
      .map(([key, value]) => `${key} => ${typeof value === 'string' ? `'${value}'` : value}`)
      .join(', ');
    try {
      return { data: JSON.parse(db.sql(`SET LOCAL ROLE service_role; SELECT public.${fn}(${list});`)), error: null };
    } catch (error) {
      return { data: null, error: { message: String((error as { stderr?: string }).stderr) } };
    }
  },
} as unknown as AppSupabase;

const reset = (today: string, dryRun = false) => runYearReset(service, { today, dryRun });

function outcomes(result: Awaited<ReturnType<typeof reset>>, step: 'open' | 'close', project = 'A') {
  const found = result.steps.find((s) => s.step === step && s.project === project);
  assert.equal(found?.error, undefined);
  return Object.fromEntries((found?.report?.members || []).map((m) => [m.userId, [m.status, m.days]]));
}

/** What the app shows the person: get_leave_balance's calculation over the real rows. */
function funds(user: string, today = '2027-07-02') {
  const sources: LeaveBalanceSources = {
    balances: db.rows('SELECT * FROM public.user_leave_balances'),
    grants: db.rows('SELECT * FROM public.annual_entitlement_grants'),
    requests: db.rows(`SELECT * FROM public.leave_requests WHERE status IN ('pending','approved')`),
    allocations: db.rows('SELECT leave_request_id, grant_id, working_days FROM public.leave_request_grant_allocations'),
    definitionLabels: new Map(
      db.rows<{ id: string; label: string }>('SELECT id, label FROM public.annual_fund_definitions').map((d) => [d.id, d.label])
    ),
    policyByProject: new Map(),
    memberTotals: [],
  };
  const balance = computeLeaveBalance(user, sources, today);
  return Object.fromEntries((balance?.annualFunds || []).map((f) => [f.label, [f.total, f.used, f.remaining]]));
}

const snapshot = () =>
  ['annual_entitlement_grants', 'project_members', 'user_leave_balances', 'annual_fund_definitions', 'annual_year_closings', 'user_annual_fund_definition_assignments']
    .map((table) => JSON.stringify(db.rows(`SELECT to_jsonb(x) - 'updated_at' AS r FROM public.${table} x ORDER BY 1`)))
    .join('\n');

dbTest('a year on two projects: one new fund, and leftovers move exactly once', async () => {
  member(ANA, [A, B], 22);
  template2027();
  leave(ANA, A, '2026-08-03', 10);
  leave(ANA, B, '2026-09-07', 4);
  decide(ANA, A, 'transferred');

  const january = await reset('2027-01-01');
  assert.equal(january.ok, true);
  assert.deepEqual(outcomes(january, 'open', 'A')[ANA], ['opened', 22]);
  assert.deepEqual(outcomes(january, 'open', 'B')[ANA], ['already_open', null]);
  assert.deepEqual(funds(ANA, '2027-01-02'), { 'Godisnji 2026': [22, 14, 8], 'Godisnji 2027': [22, 0, 22] });

  const july = await reset('2027-07-01');
  assert.deepEqual(outcomes(july, 'close', 'A')[ANA], ['transferred', 8]);
  assert.deepEqual(outcomes(july, 'close', 'B')[ANA], ['already_closed', null]);
  assert.deepEqual(funds(ANA), { 'Godisnji 2026': [14, 14, 0], 'Godisnji 2027': [30, 0, 30] });
});

dbTest('running again, or late, changes nothing more', async () => {
  member(ANA, [A, B], 22);
  template2027();
  leave(ANA, A, '2026-08-03', 10);
  decide(ANA, A, 'transferred');
  await reset('2027-01-03');
  await reset('2027-01-04');
  await reset('2027-07-05');
  const once = snapshot();
  await reset('2027-07-05');
  await reset('2027-07-20');
  assert.equal(snapshot(), once);
  assert.deepEqual(funds(ANA)['Godisnji 2027'], [34, 0, 34]);
});

dbTest('parallel runs do not double the days', async () => {
  member(ANA, [A, B], 22);
  template2027();
  decide(ANA, A, 'transferred');
  const parallel = (text: (project: string) => string) =>
    Promise.all([A, B, A, B].map((project) => db.background(text(project))));
  await parallel((p) => `SELECT public.open_annual_year('${p}', 2027, '2027-01-01', FALSE);`);
  await parallel((p) => `SELECT public.close_annual_year('${p}', 2026, FALSE);`);
  assert.deepEqual(funds(ANA), { 'Godisnji 2026': [0, 0, 0], 'Godisnji 2027': [44, 0, 44] });
});

dbTest('a dry run reports the same and writes nothing', async () => {
  member(ANA, [A], 22);
  member(BORIS, [A], 20);
  template2027();
  leave(ANA, A, '2026-08-03', 10);
  decide(ANA, A, 'transferred');
  const untouched = snapshot();
  const preview = [await reset('2027-01-01', true), await reset('2027-07-01', true)];
  assert.equal(snapshot(), untouched);

  const real = [await reset('2027-01-01'), await reset('2027-07-01')];
  assert.deepEqual(preview[0].steps, real[0].steps);
  assert.deepEqual(preview[1].steps, real[1].steps);
});

dbTest('days given up go away; without a decision nothing is touched', async () => {
  member(ANA, [A], 22);
  member(BORIS, [A], 20);
  template2027();
  decide(ANA, A, 'lost');
  await reset('2027-01-01');
  const july = outcomes(await reset('2027-07-01'), 'close');
  assert.deepEqual(july, { [ANA]: ['lost', 22], [BORIS]: ['undecided', 20] });
  assert.deepEqual(funds(ANA), { 'Godisnji 2026': [0, 0, 0], 'Godisnji 2027': [22, 0, 22] });
  assert.deepEqual(funds(BORIS), { 'Godisnji 2026': [20, 0, 20], 'Godisnji 2027': [20, 0, 20] });

  // A decision made a few days late still counts.
  decide(BORIS, A, 'transferred', '2027-07-03');
  assert.deepEqual(outcomes(await reset('2027-07-04'), 'close')[BORIS], ['transferred', 20]);
  assert.deepEqual(funds(BORIS)['Godisnji 2027'], [40, 0, 40]);
});

dbTest('the policy decides for people who did not, and the latest decision wins', async () => {
  db.sql(`UPDATE public.projects SET carry_over_policy = 'auto_transfer' WHERE id = '${A}';
          UPDATE public.projects SET carry_over_policy = 'auto_lose' WHERE id = '${B}';`);
  member(ANA, [A], 22);
  member(BORIS, [B], 20);
  member(CICA, [A, B], 20);
  template2027();
  decide(CICA, A, 'transferred', '2026-12-01');
  decide(CICA, B, 'lost', '2026-12-10');
  await reset('2027-01-01');
  const july = await reset('2027-07-01');
  assert.deepEqual(outcomes(july, 'close', 'A'), { [ANA]: ['transferred', 22], [CICA]: ['lost', 20] });
  assert.deepEqual(outcomes(july, 'close', 'B')[BORIS], ['lost', 20]);
});

dbTest('without a decision, days are only given up when all the person\'s projects say so', async () => {
  const policies = (a: string, b: string) =>
    db.sql(`UPDATE public.projects SET carry_over_policy = '${a}' WHERE id = '${A}';
            UPDATE public.projects SET carry_over_policy = '${b}' WHERE id = '${B}';`);
  member(ANA, [A, B], 22);
  template2027();
  await reset('2027-01-01');
  for (const [a, b, expected] of [
    ['auto_lose', 'ask', 'undecided'],
    ['ask', 'auto_lose', 'undecided'],
    ['auto_lose', 'auto_transfer', 'transferred'],
    ['auto_transfer', 'auto_lose', 'transferred'],
    ['auto_lose', 'auto_lose', 'lost'],
  ]) {
    policies(a, b);
    const preview = await reset('2027-07-01', true);
    assert.deepEqual(outcomes(preview, 'close', 'A')[ANA], [expected, 22], `${a} + ${b}`);
    assert.deepEqual(outcomes(preview, 'close', 'B')[ANA], [expected, 22], `${a} + ${b}`);
  }
});

dbTest('the new fund gets the total from Manage members, not the global balance row', async () => {
  member(ANA, [A], 8);
  member(BORIS, [A, B], 22);
  template2027();
  // The global row was created with the default before anyone set Ana's total.
  db.sql(`UPDATE public.user_leave_balances SET annual_leave_total = 20 WHERE user_id = '${ANA}';
          UPDATE public.project_members SET annual_leave_total = 24 WHERE user_id = '${BORIS}' AND project_id = '${B}';`);
  const january = outcomes(await reset('2027-01-01'), 'open');
  assert.deepEqual(january, { [ANA]: ['opened', 8], [BORIS]: ['opened', 24] });
  assert.deepEqual(funds(ANA, '2027-01-02')['Godisnji 2027'], [8, 0, 8]);
  assert.deepEqual(funds(BORIS, '2027-01-02')['Godisnji 2027'], [24, 0, 24]);
});

dbTest('an extra fund from an undated template stays open and is not closed with the year', async () => {
  const extra = id(99);
  member(ANA, [A], 22);
  template2027();
  db.sql(`INSERT INTO public.annual_fund_definitions (id, label, valid_from, sort_order) VALUES ('${extra}','Extra','2020-01-01',9);
    INSERT INTO public.annual_entitlement_grants (project_id, user_id, label, days_allocated, valid_from, source, definition_id)
      VALUES ('${A}','${ANA}','Extra',5,'2020-01-01','grant','${extra}');`);
  decide(ANA, A, 'lost');
  assert.deepEqual(outcomes(await reset('2027-07-01', true), 'close')[ANA], ['lost', 22]);
  await reset('2027-01-01');
  assert.deepEqual(outcomes(await reset('2027-07-01'), 'close')[ANA], ['lost', 22]);
  assert.deepEqual(funds(ANA), { Extra: [5, 0, 5], 'Godisnji 2026': [0, 0, 0], 'Godisnji 2027': [22, 0, 22] });
});

dbTest('days in pending requests stay with the old fund', async () => {
  member(ANA, [A], 22);
  template2027();
  leave(ANA, A, '2026-12-28', 3, 'pending');
  leave(ANA, A, '2027-02-01', 5);
  decide(ANA, A, 'transferred');
  await reset('2027-01-01');
  assert.deepEqual(outcomes(await reset('2027-07-01'), 'close')[ANA], ['transferred', 14]);
  assert.deepEqual(funds(ANA)['Godisnji 2027'], [36, 0, 36]);
});

dbTest('an undated Legacy fund becomes last year\'s and does not stay open next to the new one', async () => {
  member(ANA, [A], 20, { dated: false });
  template2027();
  leave(ANA, A, '2026-08-03', 7, 'approved', null);
  decide(ANA, A, 'transferred');
  await reset('2027-01-01');
  assert.deepEqual(funds(ANA), { Legacy: [20, 7, 13], 'Godisnji 2027': [20, 0, 20] });
  await reset('2027-07-01');
  assert.deepEqual(funds(ANA), { Legacy: [7, 7, 0], 'Godisnji 2027': [33, 0, 33] });
});

dbTest('a fund an admin already filled for the new year keeps its days, half days included', async () => {
  member(ANA, [A, B], 36);
  template2027();
  db.sql(`INSERT INTO public.annual_entitlement_grants (project_id, user_id, grant_year, label, days_allocated, valid_from, valid_to, source, definition_id)
    VALUES ('${A}','${ANA}',2027,'Godisnji 2027',22.5,'2027-01-01','2027-12-31','grant','${DEF_2027}');`);
  leave(ANA, A, '2026-08-03', 26);
  decide(ANA, B, 'transferred');
  assert.deepEqual(outcomes(await reset('2027-01-01'), 'open')[ANA], ['kept_existing_days', 22.5]);
  assert.deepEqual(funds(ANA, '2027-01-02')['Godisnji 2027'], [22.5, 0, 22.5]);
  await reset('2027-07-01');
  assert.deepEqual(funds(ANA), { 'Godisnji 2026': [26, 26, 0], 'Godisnji 2027': [32.5, 0, 32.5] });
});

dbTest('without a template for the year nothing changes and the run is reported as failed', async () => {
  member(ANA, [A], 22);
  decide(ANA, A, 'transferred');
  const untouched = snapshot();
  const january = await reset('2027-01-01');
  assert.equal(january.ok, false);
  assert.equal(january.steps[0].report?.status, 'no_fund_template');
  assert.deepEqual(outcomes(await reset('2027-07-01'), 'close')[ANA], ['new_year_not_open', 22]);
  assert.equal(snapshot(), untouched);
});

dbTest('someone who joined this year, or has an unclear balance, is left for an admin', async () => {
  member(ANA, [A], 10, { dated: false });
  db.sql(`UPDATE public.project_members SET joined_at = '2027-01-04' WHERE user_id = '${ANA}';`);
  member(BORIS, [A], 20);
  template2027();
  const request = leave(BORIS, A, '2026-08-03', 5);
  db.sql(`DELETE FROM public.leave_request_grant_allocations WHERE leave_request_id = '${request}';`);
  decide(BORIS, A, 'transferred');
  assert.deepEqual(outcomes(await reset('2027-01-10'), 'open')[ANA], ['joined_this_year', null]);
  assert.deepEqual(outcomes(await reset('2027-07-01'), 'close')[BORIS], ['needs_review', null]);
});

dbTest('after the year opens, editing the yearly total changes the new fund, not the old one', async () => {
  member(ANA, [A], 22);
  template2027();
  leave(ANA, A, '2026-08-03', 10);
  await reset('2027-01-01');
  db.sql(`UPDATE public.project_members SET annual_leave_total = 25 WHERE user_id = '${ANA}';`);
  assert.deepEqual(funds(ANA, '2027-01-02'), { 'Godisnji 2026': [22, 10, 12], 'Godisnji 2027': [25, 0, 25] });

  // Manage members points the legacy row at the first template: it has to be the current year's.
  assert.equal(db.rows<{ id: string }>('SELECT id FROM public.annual_fund_definitions ORDER BY sort_order, label')[0].id, DEF_2027);
});

dbTest('signed-in users cannot call the reset or read its log', () => {
  for (const role of ['anon', 'authenticated']) {
    assert.throws(() => db.sql(`SET LOCAL ROLE ${role}; SELECT public.open_annual_year('${A}', 2027, '2027-01-01', TRUE);`), /permission denied/);
    assert.throws(() => db.sql(`SET LOCAL ROLE ${role}; SELECT public.close_annual_year('${A}', 2026, TRUE);`), /permission denied/);
    assert.throws(() => db.sql(`SET LOCAL ROLE ${role}; SELECT * FROM public.annual_year_closings;`), /permission denied/);
  }
});
