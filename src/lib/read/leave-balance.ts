import type { ProjectFirstUsePolicy } from '@/lib/leave/entitlement-grants';
import {
  summarizeAnnualFunds,
  totalsFromFunds,
  usageFromRequests,
  type AnnualFundBalance,
} from '@/lib/leave/leave-balance-summary';
import type { UserGrantRow } from '@/lib/leave/user-annual-funds-shared';
import type { StoredRequestAllocation } from '@/lib/projects/overview-fund-stats';
import type { AppSupabase } from '@/lib/supabase/app-client';

export type LeaveBalanceSummary = {
  /** Annual days left in funds that can still be booked (total − used). */
  annualRemaining: number;
  annualTotal: number;
  annualUsed: number;
  /** Annual days in requests waiting for approval. */
  annualPending: number;
  /** Annual days a new request can still take (remaining − pending). */
  annualAvailable: number;
  /** Per-fund breakdown, oldest first; expired funds are listed but not counted in the totals. */
  annualFunds: AnnualFundBalance[];
  sickRemaining: number;
  sickTotal: number;
  sickUsed: number;
  religiousRemaining: number;
  religiousTotal: number;
  religiousUsed: number;
};

type BalanceRow = {
  user_id: string;
  annual_leave_total: number | null;
  annual_leave_carried_over: number | null;
  sick_leave_total: number | null;
  religious_leave_total: number | null;
};

type RequestRow = {
  id: string;
  user_id: string;
  type: string;
  status: string;
  start_date: string;
  working_days_count: number | null;
};

type MemberTotalsRow = {
  user_id: string;
  sick_leave_total: number | null;
  religious_leave_total: number | null;
};

/** Everything the balance calculation reads, for one or more people. */
export type LeaveBalanceSources = {
  balances: BalanceRow[];
  grants: UserGrantRow[];
  /** Pending and approved requests. */
  requests: RequestRow[];
  allocations: StoredRequestAllocation[];
  definitionLabels: Map<string, string>;
  policyByProject: Map<string, ProjectFirstUsePolicy>;
  /** Per-project sick/religious totals, used only for people with no `user_leave_balances` row. */
  memberTotals: MemberTotalsRow[];
};

/**
 * One person's leave balance from already loaded rows — the single calculation behind
 * get_leave_balance, the dashboard and the team balance tools. Returns null when the
 * person has neither a balance row nor any annual fund.
 *
 * "Used" comes from the leave requests themselves, not from the `user_leave_balances` *_used
 * counters: those are only ever incremented by triggers, never reset at year end, and drift
 * from the real requests over time. Annual days count per fund through the stored allocations
 * (new requests are allocated oldest fund first); a legacy request without one counts against
 * the fund of its start year.
 */
export function computeLeaveBalance(
  userId: string,
  sources: LeaveBalanceSources,
  today: string
): LeaveBalanceSummary | null {
  const balance = sources.balances.find((row) => row.user_id === userId) ?? null;
  const grants = sources.grants.filter((grant) => grant.user_id === userId);
  if (!balance && grants.length === 0) return null;

  const requests = sources.requests.filter((row) => row.user_id === userId);
  const usage = usageFromRequests(requests);

  let annualFunds: AnnualFundBalance[] = [];
  if (grants.length > 0) {
    const grantIds = new Set(grants.map((grant) => grant.id));
    annualFunds = summarizeAnnualFunds({
      userId,
      grants,
      definitionLabels: sources.definitionLabels,
      requests: requests
        .filter((row) => row.type === 'annual')
        .map((row) => ({
          id: row.id,
          user_id: row.user_id,
          status: row.status,
          start_date: row.start_date,
          working_days_count: Number(row.working_days_count ?? 0),
        })),
      storedAllocations: sources.allocations.filter((row) => grantIds.has(row.grant_id)),
      policyByProject: sources.policyByProject,
      today,
    });
  }

  let annual: { total: number; used: number; pending: number; remaining: number; available: number };
  if (annualFunds.length > 0) {
    annual = totalsFromFunds(annualFunds);
  } else {
    // No entitlement funds (pre-grants setup): fall back to the scalar allowance.
    const total =
      Number(balance?.annual_leave_total ?? 0) + Number(balance?.annual_leave_carried_over ?? 0);
    const used = usage.annual.approved;
    const remaining = Math.max(0, total - used);
    annual = {
      total,
      used,
      pending: usage.annual.pending,
      remaining,
      available: Math.max(0, remaining - usage.annual.pending),
    };
  }

  let sickTotal = Number(balance?.sick_leave_total ?? 0);
  let religiousTotal = Number(balance?.religious_leave_total ?? 0);
  if (!balance) {
    for (const row of sources.memberTotals) {
      if (row.user_id !== userId) continue;
      sickTotal = Math.max(sickTotal, Number(row.sick_leave_total ?? 0));
      religiousTotal = Math.max(religiousTotal, Number(row.religious_leave_total ?? 0));
    }
  }

  return {
    annualRemaining: annual.remaining,
    annualTotal: annual.total,
    annualUsed: annual.used,
    annualPending: annual.pending,
    annualAvailable: annual.available,
    annualFunds,
    sickRemaining: Math.max(0, sickTotal - usage.sick.approved),
    sickTotal,
    sickUsed: usage.sick.approved,
    religiousRemaining: Math.max(0, religiousTotal - usage.religious.approved),
    religiousTotal,
    religiousUsed: usage.religious.approved,
  };
}

/** Ids per `.in()` filter, so the request URL stays short for big teams. */
const IN_CHUNK = 100;
/** Supabase's default max rows per response. */
const PAGE_SIZE = 1000;

type Page = { data: unknown[] | null; error: { message: string } | null };

/** Runs `query` for every chunk of ids and every page of each chunk, and returns all rows. */
async function selectByIds<T>(
  ids: string[],
  query: (chunk: string[], from: number, to: number) => PromiseLike<Page>
): Promise<{ rows: T[]; error: string | null }> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) chunks.push(ids.slice(i, i + IN_CHUNK));

  const results = await Promise.all(
    chunks.map(async (chunk) => {
      const rows: T[] = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await query(chunk, from, from + PAGE_SIZE - 1);
        if (error) return { rows, error: error.message };
        rows.push(...((data ?? []) as T[]));
        if ((data?.length ?? 0) < PAGE_SIZE) return { rows, error: null };
      }
    })
  );

  const failed = results.find((result) => result.error);
  return { rows: results.flatMap((result) => result.rows), error: failed?.error ?? null };
}

/** Loads the balance inputs for several people with a fixed number of queries. */
export async function loadLeaveBalanceSources(
  supabase: AppSupabase,
  userIds: string[]
): Promise<{ ok: true; sources: LeaveBalanceSources } | { ok: false; error: string; status: number }> {
  const ids = [...new Set(userIds)];

  const [balancesResult, grantsResult, requestsResult] = await Promise.all([
    selectByIds<BalanceRow>(ids, (chunk, from, to) =>
      supabase
        .from('user_leave_balances')
        .select('user_id, annual_leave_total, annual_leave_carried_over, sick_leave_total, religious_leave_total')
        .in('user_id', chunk)
        .order('user_id')
        .range(from, to)
    ),
    selectByIds<Record<string, unknown>>(ids, (chunk, from, to) =>
      supabase
        .from('annual_entitlement_grants')
        .select('id, project_id, user_id, grant_year, label, days_allocated, valid_from, valid_to, source, definition_id')
        .in('user_id', chunk)
        .order('id')
        .range(from, to)
    ),
    selectByIds<RequestRow>(ids, (chunk, from, to) =>
      supabase
        .from('leave_requests')
        .select('id, user_id, type, status, start_date, working_days_count')
        .in('user_id', chunk)
        .in('status', ['pending', 'approved'])
        .order('id')
        .range(from, to)
    ),
  ]);

  if (requestsResult.error) {
    return { ok: false, error: requestsResult.error, status: 500 };
  }

  const grants: UserGrantRow[] = grantsResult.rows.map((row) => ({
    id: row.id as string,
    user_id: row.user_id as string,
    project_id: row.project_id as string,
    definition_id: (row.definition_id as string | null) ?? null,
    days_allocated: Number(row.days_allocated ?? 0),
    valid_from: row.valid_from as string,
    valid_to: (row.valid_to as string | null) ?? null,
    grant_year: (row.grant_year as number | null) ?? null,
    source: row.source as string,
    label: row.label as string,
  }));

  const grantIds = grants.map((grant) => grant.id);
  const definitionIds = [...new Set(grants.map((g) => g.definition_id).filter(Boolean))] as string[];
  const projectIds = [...new Set(grants.map((g) => g.project_id).filter(Boolean))] as string[];
  const withBalance = new Set(balancesResult.rows.map((row) => row.user_id));
  const withoutBalance = ids.filter((id) => !withBalance.has(id));

  const [allocationsResult, definitionsResult, projectsResult, memberTotalsResult] = await Promise.all([
    selectByIds<Record<string, unknown>>(grantIds, (chunk, from, to) =>
      supabase
        .from('leave_request_grant_allocations')
        .select('leave_request_id, grant_id, working_days')
        .in('grant_id', chunk)
        .order('leave_request_id')
        .order('grant_id')
        .range(from, to)
    ),
    selectByIds<{ id: string; label: string }>(definitionIds, (chunk, from, to) =>
      supabase.from('annual_fund_definitions').select('id, label').in('id', chunk).order('id').range(from, to)
    ),
    selectByIds<Record<string, unknown>>(projectIds, (chunk, from, to) =>
      supabase
        .from('projects')
        .select('id, annual_first_use_by_month, annual_first_use_by_day')
        .in('id', chunk)
        .order('id')
        .range(from, to)
    ),
    selectByIds<MemberTotalsRow>(withoutBalance, (chunk, from, to) =>
      supabase
        .from('project_members')
        .select('user_id, sick_leave_total, religious_leave_total')
        .in('user_id', chunk)
        .order('user_id')
        .order('project_id')
        .range(from, to)
    ),
  ]);

  if (allocationsResult.error) {
    return { ok: false, error: allocationsResult.error, status: 500 };
  }

  return {
    ok: true,
    sources: {
      balances: balancesResult.rows,
      grants,
      requests: requestsResult.rows,
      allocations: allocationsResult.rows.map((row) => ({
        leave_request_id: row.leave_request_id as string,
        grant_id: row.grant_id as string,
        working_days: Number(row.working_days ?? 0),
      })),
      definitionLabels: new Map(definitionsResult.rows.map((row) => [row.id, row.label])),
      policyByProject: new Map(
        projectsResult.rows.map((row) => [
          row.id as string,
          {
            firstUseMonth: (row.annual_first_use_by_month as number | null) ?? null,
            firstUseDay: (row.annual_first_use_by_day as number | null) ?? null,
          },
        ])
      ),
      memberTotals: memberTotalsResult.rows,
    },
  };
}

/**
 * Leave balances for several people (e.g. a project team). A person with no balance
 * configured maps to null.
 */
export async function getLeaveBalancesForUsers(supabase: AppSupabase, userIds: string[]) {
  const loaded = await loadLeaveBalanceSources(supabase, userIds);
  if (!loaded.ok) return loaded;

  const today = new Date().toISOString().slice(0, 10);
  const balances = new Map<string, LeaveBalanceSummary | null>();
  for (const userId of new Set(userIds)) {
    balances.set(userId, computeLeaveBalance(userId, loaded.sources, today));
  }
  return { ok: true as const, balances };
}

/**
 * One person's leave balance, used by the dashboard, the chat bot and MCP
 * (get_leave_balance for yourself, get_user_leave_balance for a teammate).
 */
export async function getLeaveBalanceForUser(supabase: AppSupabase, userId: string) {
  const result = await getLeaveBalancesForUsers(supabase, [userId]);
  if (!result.ok) return result;

  const balance = result.balances.get(userId);
  if (!balance) {
    return { ok: false as const, error: 'Nema konfigurisanog stanja godišnjeg odmora.', status: 404 };
  }
  return { ok: true as const, balance };
}
