/**
 * get_project_leave_balances / get_user_leave_balance against an in-memory Supabase stand-in:
 * permissions, sorting, the grantYear filter, and that every number is the one
 * get_leave_balance (getLeaveBalanceForUser) reports for the same person.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolTier } from '../src/lib/bot/user-context';
import { MCP_TOOL_SPECS, runToolSafely, specsForTiers } from '../src/lib/mcp/catalog';
import { SERVER_INSTRUCTIONS } from '../src/lib/mcp/protocol';
import { getLeaveBalanceForUser } from '../src/lib/read/leave-balance';
import {
  getProjectLeaveBalances,
  getProjectMemberLeaveBalance,
  type MemberLeaveBalance,
} from '../src/lib/read/team-leave-balances';
import type { AppSupabase } from '../src/lib/supabase/app-client';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string } | null };

/** Embedded selects we use: `users(...)` and `projects(...)` on rows that carry user_id / project_id. */
const RELATIONS: Record<string, string> = { users: 'user_id', projects: 'project_id' };
/** Supabase's default `max-rows`: a response never has more rows than this. */
const MAX_ROWS = 1000;

function splitTopLevel(columns: string) {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of columns) {
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** The slice of the PostgREST query builder the balance code uses. */
class FakeQuery implements PromiseLike<Result> {
  private filters: Array<(row: Row) => boolean> = [];
  private orders: Array<{ column: string; ascending: boolean }> = [];
  private columns: string[] = [];
  private embeds: Array<{ name: string; columns: string[] }> = [];
  private window: [number, number] | null = null;
  private single = false;

  constructor(private db: FakeDb, private table: string) {}

  select(columns: string) {
    for (const part of splitTopLevel(columns)) {
      const embed = part.match(/^(\w+)\((.*)\)$/);
      if (embed) this.embeds.push({ name: embed[1], columns: splitTopLevel(embed[2]) });
      else this.columns.push(part);
    }
    return this;
  }
  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
    return this;
  }
  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  order(column: string, options: { ascending?: boolean } = {}) {
    this.orders.push({ column, ascending: options.ascending !== false });
    return this;
  }
  range(from: number, to: number) {
    this.window = [from, to];
    return this;
  }
  maybeSingle() {
    this.single = true;
    return this;
  }
  then<A = Result, B = never>(
    onfulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve(this.run()).then(onfulfilled, onrejected);
  }

  private run(): Result {
    this.db.queries.push(this.table);
    const all = this.db.tables[this.table] ?? [];
    // Like PostgREST: selecting or ordering by a column the table doesn't have is an error.
    const known = new Set(all.flatMap((row) => Object.keys(row)));
    const used = [...this.columns, ...this.orders.map((o) => o.column)];
    const unknown = all.length ? used.find((column) => !known.has(column)) : undefined;
    if (unknown) return { data: null, error: { message: `column ${this.table}.${unknown} does not exist` } };

    let rows = all.filter((row) => this.filters.every((filter) => filter(row)));
    for (const { column, ascending } of [...this.orders].reverse()) {
      rows = [...rows].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1));
    }
    if (this.window) rows = rows.slice(this.window[0], this.window[1] + 1);
    rows = rows.slice(0, MAX_ROWS);

    const out = rows.map((row) => {
      const picked: Row = Object.fromEntries(this.columns.map((column) => [column, row[column]]));
      for (const embed of this.embeds) {
        const related = (this.db.tables[embed.name] ?? []).find((other) => other.id === row[RELATIONS[embed.name]]);
        picked[embed.name] = related
          ? Object.fromEntries(embed.columns.map((column) => [column, related[column]]))
          : null;
      }
      return picked;
    });

    if (this.single) {
      if (out.length > 1) return { data: null, error: { message: 'multiple rows returned' } };
      return { data: out[0] ?? null, error: null };
    }
    return { data: out, error: null };
  }
}

class FakeDb {
  queries: string[] = [];
  constructor(public tables: Record<string, Row[]>) {}
  from(table: string) {
    return new FakeQuery(this, table);
  }
  client() {
    return this as unknown as AppSupabase;
  }
}

// ── Fixture ────────────────────────────────────────────────────────────────────────────────
// Funds end in 2099 (or 2020 for the expired one) so the test doesn't depend on today's date.

const ALPHA = 'proj-alpha';
const BETA = 'proj-beta';
const OLD = 'proj-old';

const LEAD = 'u-lejla';
const EMP = 'u-emir';
const FARAH = 'u-farah';
const GORAN = 'u-goran';
const SYSADMIN = 'u-sysadmin';
const OUTSIDER = 'u-outsider';

const user = (id: string, name: string, admin = false) => ({
  id,
  name,
  email: `${id}@example.test`,
  is_system_admin: admin,
});

const member = (project_id: string, user_id: string, role: string, joined_at: string) => ({
  id: `${project_id}:${user_id}`,
  project_id,
  user_id,
  role,
  joined_at,
  sick_leave_total: 12,
  religious_leave_total: 2,
});

const grant = (id: string, user_id: string, year: number, days: number, valid_to: string) => ({
  id,
  project_id: ALPHA,
  user_id,
  grant_year: year,
  label: `Annual ${year}`,
  days_allocated: days,
  valid_from: `${year}-01-01`,
  valid_to,
  source: 'grant',
  definition_id: `def-${year}`,
});

const request = (id: string, user_id: string, type: string, status: string, start_date: string, days: number) => ({
  id,
  user_id,
  type,
  status,
  start_date,
  working_days_count: days,
});

function fixture() {
  return new FakeDb({
    users: [
      user(LEAD, 'Lejla Lead'),
      user(EMP, 'Emir Employee'),
      user(FARAH, 'Farah Employee'),
      user(GORAN, 'Goran New'),
      user(SYSADMIN, 'Sara Sysadmin', true),
      user(OUTSIDER, 'Omar Outsider'),
    ],
    projects: [
      { id: ALPHA, name: 'Alpha', is_archived: false, annual_first_use_by_month: null, annual_first_use_by_day: null },
      { id: BETA, name: 'Beta', is_archived: false, annual_first_use_by_month: null, annual_first_use_by_day: null },
      { id: OLD, name: 'Old', is_archived: true, annual_first_use_by_month: null, annual_first_use_by_day: null },
    ],
    project_members: [
      member(ALPHA, LEAD, 'lead', '2024-01-01'),
      member(ALPHA, EMP, 'employee', '2024-02-01'),
      member(ALPHA, FARAH, 'employee', '2024-03-01'),
      member(ALPHA, GORAN, 'employee', '2026-12-01'),
      member(BETA, OUTSIDER, 'lead', '2024-01-01'),
      member(OLD, LEAD, 'lead', '2020-01-01'),
    ],
    user_leave_balances: [LEAD, EMP, FARAH].map((user_id) => ({
      user_id,
      annual_leave_total: 20,
      annual_leave_used: 99, // drifted trigger counters: never read
      annual_leave_carried_over: 0,
      sick_leave_total: 10,
      sick_leave_used: 99,
      religious_leave_total: 3,
      religious_leave_used: 99,
    })),
    annual_fund_definitions: [
      { id: 'def-2020', label: 'Godišnji 2020' },
      { id: 'def-2025', label: 'Godišnji 2025' },
      { id: 'def-2026', label: 'Godišnji 2026' },
    ],
    annual_entitlement_grants: [
      grant('g-lejla-2020', LEAD, 2020, 10, '2020-12-31'),
      grant('g-lejla-2025', LEAD, 2025, 20, '2099-06-30'),
      grant('g-lejla-2026', LEAD, 2026, 22, '2099-12-31'),
      grant('g-emir-2025', EMP, 2025, 20, '2099-06-30'),
      grant('g-emir-2026', EMP, 2026, 22, '2099-12-31'),
      grant('g-farah-2025', FARAH, 2025, 21, '2099-06-30'),
      grant('g-farah-2026', FARAH, 2026, 24, '2099-12-31'),
    ],
    leave_requests: [
      request('r-lejla-1', LEAD, 'annual', 'approved', '2026-03-02', 5),
      request('r-lejla-2', LEAD, 'annual', 'pending', '2026-12-28', 2),
      request('r-lejla-sick', LEAD, 'sick', 'approved', '2026-04-06', 3),
      request('r-emir-1', EMP, 'annual', 'approved', '2026-07-06', 10),
      request('r-emir-rel', EMP, 'religious', 'approved', '2026-04-10', 1),
      // Legacy request with no stored allocation: counted against the fund of its start year.
      request('r-farah-1', FARAH, 'annual', 'approved', '2026-05-04', 6),
      request('r-emir-cancelled', EMP, 'annual', 'cancelled', '2026-08-03', 9),
    ],
    leave_request_grant_allocations: [
      { leave_request_id: 'r-lejla-1', grant_id: 'g-lejla-2025', working_days: 5 },
      { leave_request_id: 'r-lejla-2', grant_id: 'g-lejla-2026', working_days: 2 },
      { leave_request_id: 'r-emir-1', grant_id: 'g-emir-2026', working_days: 10 },
    ],
  });
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

const byId = (members: MemberLeaveBalance[], id: string) => members.find((m) => m.userId === id)!;

// ── Tests ─────────────────────────────────────────────────────────────────────────────────

test('a lead sees every member of the project, sorted by annualRemaining', async () => {
  const db = fixture();
  const result = ok(await getProjectLeaveBalances(db.client(), LEAD, ALPHA));

  assert.deepEqual(result.project, { id: ALPHA, name: 'Alpha' });
  assert.equal(result.grantYear, null);
  assert.deepEqual(
    result.members.map((m) => [m.userId, m.annualRemaining]),
    [
      [FARAH, 39],
      [LEAD, 37],
      [EMP, 32],
      [GORAN, 0],
    ]
  );

  const emir = byId(result.members, EMP);
  assert.equal(emir.name, 'Emir Employee');
  assert.equal(emir.email, `${EMP}@example.test`);
  assert.equal(emir.role, 'employee');
  assert.equal(byId(result.members, LEAD).role, 'lead');

  const goran = byId(result.members, GORAN);
  assert.equal(goran.balanceConfigured, false, 'no balance row and no funds');
  assert.deepEqual(goran.annualFunds, []);

  // Balances for the whole team are loaded in one batch, not one round of queries per member.
  assert.equal(db.queries.filter((table) => table === 'leave_requests').length, 1);
  assert.equal(db.queries.filter((table) => table === 'leave_request_grant_allocations').length, 1);
});

test('a system admin sees the team without being a member', async () => {
  const result = ok(await getProjectLeaveBalances(fixture().client(), SYSADMIN, ALPHA));
  assert.equal(result.members.length, 4);
});

test('an employee is forbidden, and so is a lead of another project', async () => {
  for (const caller of [EMP, OUTSIDER]) {
    const db = fixture();
    const result = await getProjectLeaveBalances(db.client(), caller, ALPHA);
    assert.equal(result.ok, false);
    assert.equal((result as { status: number }).status, 403);
    assert.match((result as { error: string }).error, /^Forbidden/);
    assert.ok(!db.queries.includes('leave_requests'), 'nothing about the team is read');

    const single = await getProjectMemberLeaveBalance(db.client(), caller, ALPHA, LEAD);
    assert.equal((single as { status: number }).status, 403);
  }

  // Through the MCP tool wrapper the model gets a readable tool error.
  const spec = MCP_TOOL_SPECS.find((s) => s.name === 'get_project_leave_balances')!;
  const viaTool = await runToolSafely(
    spec,
    (args) => getProjectLeaveBalances(fixture().client(), EMP, String(args.projectId)),
    { projectId: ALPHA }
  );
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.content[0].text, /^Forbidden/);
});

test('people who are only employees are not offered the tools; leads are', () => {
  const tiers = (...names: ToolTier[]) => new Set<ToolTier>(names);
  const names = (list: Array<{ name: string }>) => list.map((t) => t.name);
  const employee = names(specsForTiers(tiers('base', 'team')));
  const lead = names(specsForTiers(tiers('base', 'team', 'lead')));
  for (const tool of ['get_project_leave_balances', 'get_user_leave_balance']) {
    assert.ok(!employee.includes(tool), tool);
    assert.ok(lead.includes(tool), tool);
    assert.equal(MCP_TOOL_SPECS.find((s) => s.name === tool)!.annotations?.readOnlyHint, true);
  }
});

test("the numbers match get_leave_balance for the caller and for every member", async () => {
  const db = fixture();
  const team = ok(await getProjectLeaveBalances(db.client(), LEAD, ALPHA));

  for (const id of [LEAD, EMP, FARAH]) {
    const own = ok(await getLeaveBalanceForUser(db.client(), id)).balance;
    const entry = byId(team.members, id);
    assert.deepEqual(entry.annualFunds, own.annualFunds, id);
    assert.deepEqual(
      [entry.annualTotal, entry.annualUsed, entry.annualPending, entry.annualRemaining, entry.annualAvailable],
      [own.annualTotal, own.annualUsed, own.annualPending, own.annualRemaining, own.annualAvailable],
      id
    );
    assert.deepEqual(entry.sick, { total: own.sickTotal, used: own.sickUsed, remaining: own.sickRemaining }, id);
    assert.deepEqual(
      entry.religious,
      { total: own.religiousTotal, used: own.religiousUsed, remaining: own.religiousRemaining },
      id
    );
  }

  // And the numbers themselves: the expired 2020 fund is listed but not counted.
  const lejla = byId(team.members, LEAD);
  assert.deepEqual(
    lejla.annualFunds.map((f) => [f.grantYear, f.total, f.used, f.pending, f.remaining, f.expired]),
    [
      [2020, 10, 0, 0, 10, true],
      [2025, 20, 5, 0, 15, false],
      [2026, 22, 0, 2, 22, false],
    ]
  );
  assert.deepEqual(
    [lejla.annualTotal, lejla.annualUsed, lejla.annualPending, lejla.annualRemaining, lejla.annualAvailable],
    [42, 5, 2, 37, 35]
  );
  assert.deepEqual(lejla.sick, { total: 10, used: 3, remaining: 7 });
  assert.deepEqual(byId(team.members, EMP).religious, { total: 3, used: 1, remaining: 2 });

  // A person with no balance at all: get_leave_balance says so, the team list shows zeros.
  assert.equal((await getLeaveBalanceForUser(db.client(), GORAN)).ok, false);
});

test('days count against the fund they were allocated to, older fund first', async () => {
  const client = fixture().client();
  // New requests are allocated oldest fund first when they are created; the balance reads those
  // stored allocations, so Lejla's 2026 vacation is charged to her 2025 fund.
  const lejla = ok(await getLeaveBalanceForUser(client, LEAD)).balance;
  assert.deepEqual(
    lejla.annualFunds.filter((f) => !f.expired).map((f) => [f.grantYear, f.used, f.pending]),
    [
      [2025, 5, 0],
      [2026, 0, 2],
    ]
  );
  // A legacy request with no stored allocation counts against the fund of its start year.
  const farah = ok(await getLeaveBalanceForUser(client, FARAH)).balance;
  assert.deepEqual(
    farah.annualFunds.map((f) => [f.grantYear, f.used, f.remaining]),
    [
      [2025, 0, 21],
      [2026, 6, 18],
    ]
  );
});

test('grantYear lists only that fund and sorts by what is left in it', async () => {
  const client = fixture().client();
  const all = ok(await getProjectLeaveBalances(client, LEAD, ALPHA));

  const y2026 = ok(await getProjectLeaveBalances(client, LEAD, ALPHA, { grantYear: 2026 }));
  assert.equal(y2026.grantYear, 2026);
  assert.deepEqual(
    y2026.members.map((m) => [m.userId, m.annualFunds.map((f) => f.remaining)]),
    [
      [LEAD, [22]],
      [FARAH, [18]],
      [EMP, [12]],
      [GORAN, []],
    ]
  );
  for (const m of y2026.members) {
    assert.ok(m.annualFunds.every((f) => f.grantYear === 2026), m.userId);
    // The filter narrows annualFunds only; the annual totals are the person's real totals.
    assert.equal(m.annualRemaining, byId(all.members, m.userId).annualRemaining, m.userId);
  }

  const y2025 = ok(await getProjectLeaveBalances(client, LEAD, ALPHA, { grantYear: 2025 }));
  assert.deepEqual(
    y2025.members.map((m) => [m.userId, m.annualFunds.map((f) => f.remaining)]),
    [
      [FARAH, [21]],
      [EMP, [20]],
      [LEAD, [15]],
      [GORAN, []],
    ]
  );

  // Members without the requested fund go last.
  const y2020 = ok(await getProjectLeaveBalances(client, LEAD, ALPHA, { grantYear: 2020 }));
  assert.equal(y2020.members[0].userId, LEAD);
  assert.deepEqual(y2020.members[0].annualFunds.map((f) => f.expired), [true]);
});

test('grantYear must be a whole number', async () => {
  const spec = MCP_TOOL_SPECS.find((s) => s.name === 'get_project_leave_balances')!;
  let ran = false;
  const result = await runToolSafely(
    spec,
    async () => {
      ran = true;
    },
    { projectId: ALPHA, grantYear: '2026' }
  );
  assert.equal(ran, false);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /"grantYear" must be an integer/);
});

test('get_user_leave_balance returns one member, with the same permission check', async () => {
  const client = fixture().client();
  const team = ok(await getProjectLeaveBalances(client, LEAD, ALPHA));

  const single = ok(await getProjectMemberLeaveBalance(client, LEAD, ALPHA, EMP));
  assert.deepEqual(single.project, { id: ALPHA, name: 'Alpha' });
  assert.deepEqual(single.member, byId(team.members, EMP));

  const outsider = await getProjectMemberLeaveBalance(client, LEAD, ALPHA, OUTSIDER);
  assert.equal(outsider.ok, false);
  assert.equal((outsider as { status: number }).status, 404);
  assert.match((outsider as { error: string }).error, /not a member of this project/);

  const forbidden = await getProjectMemberLeaveBalance(client, EMP, ALPHA, LEAD);
  assert.equal((forbidden as { status: number }).status, 403);
});

test('archived projects are not served', async () => {
  const result = await getProjectLeaveBalances(fixture().client(), LEAD, OLD);
  assert.equal(result.ok, false);
  assert.equal((result as { status: number }).status, 404);
});

test('big teams: ids are sent in chunks and every page of rows is read', async () => {
  // 120 members × 11 one-day requests = 1320 request rows: more than one chunk of user ids
  // and more than one page (the fake caps a response at 1000 rows, like Supabase).
  const db = fixture();
  const ids = Array.from({ length: 120 }, (_, i) => `u-big-${String(i).padStart(3, '0')}`);
  for (const [i, id] of ids.entries()) {
    db.tables.users.push(user(id, `Member ${String(i).padStart(3, '0')}`));
    db.tables.project_members.push(member(ALPHA, id, 'employee', '2025-01-01'));
    db.tables.annual_entitlement_grants.push(grant(`g-${id}`, id, 2026, 22, '2099-12-31'));
    for (let day = 0; day < 11; day++) {
      const requestId = `r-${id}-${day}`;
      db.tables.leave_requests.push(request(requestId, id, 'annual', 'approved', '2026-02-02', 1));
      db.tables.leave_request_grant_allocations.push({ leave_request_id: requestId, grant_id: `g-${id}`, working_days: 1 });
    }
  }

  const result = ok(await getProjectLeaveBalances(db.client(), LEAD, ALPHA));
  assert.equal(result.members.length, 124);
  for (const id of ids) {
    const entry = byId(result.members, id);
    assert.deepEqual([entry.annualUsed, entry.annualRemaining], [11, 11], id);
  }
  assert.ok(db.queries.filter((table) => table === 'leave_requests').length >= 3, 'two id chunks, first one paged');
});

test('the server instructions mention the team balance tools', () => {
  assert.match(SERVER_INSTRUCTIONS, /get_project_leave_balances/);
  assert.match(SERVER_INSTRUCTIONS, /get_user_leave_balance/);
});
