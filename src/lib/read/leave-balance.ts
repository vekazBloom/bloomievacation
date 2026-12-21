import { getUserLeaveBalance } from '@/lib/leave/global-balance';
import type { ProjectFirstUsePolicy } from '@/lib/leave/entitlement-grants';
import {
  summarizeAnnualFunds,
  totalsFromFunds,
  usageFromRequests,
  type AnnualFundBalance,
} from '@/lib/leave/leave-balance-summary';
import type { UserGrantRow } from '@/lib/leave/user-annual-funds-shared';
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

/**
 * The signed-in person's leave balance, used by the dashboard, the chat bot and MCP.
 *
 * "Used" comes from the leave requests themselves (annual: per fund via allocations),
 * not from the `user_leave_balances` *_used counters: those are only ever incremented by
 * triggers, never reset at year end, and drift from the real requests over time.
 */
export async function getMyLeaveBalance(supabase: AppSupabase, userId: string) {
  const [{ data: balance }, grantsResult, requestsResult] = await Promise.all([
    getUserLeaveBalance(supabase, userId),
    supabase
      .from('annual_entitlement_grants')
      .select('id, project_id, user_id, grant_year, label, days_allocated, valid_from, valid_to, source, definition_id')
      .eq('user_id', userId),
    supabase
      .from('leave_requests')
      .select('id, user_id, type, status, start_date, working_days_count')
      .eq('user_id', userId)
      .in('status', ['pending', 'approved']),
  ]);

  if (requestsResult.error) {
    return { ok: false as const, error: requestsResult.error.message, status: 500 };
  }

  const grants: UserGrantRow[] = (grantsResult.data || []).map((row) => ({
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

  if (!balance && grants.length === 0) {
    return { ok: false as const, error: 'Nema konfigurisanog stanja godišnjeg odmora.', status: 404 };
  }

  const requests = requestsResult.data || [];
  const usage = usageFromRequests(
    requests.map((row) => ({
      type: row.type as string,
      status: row.status as string,
      working_days_count: row.working_days_count as number | null,
    }))
  );

  let annualFunds: AnnualFundBalance[] = [];
  if (grants.length > 0) {
    const grantIds = grants.map((grant) => grant.id);
    const definitionIds = [...new Set(grants.map((g) => g.definition_id).filter(Boolean))] as string[];
    const projectIds = [...new Set(grants.map((g) => g.project_id).filter(Boolean))] as string[];

    const [allocationsResult, definitionsResult, projectsResult] = await Promise.all([
      supabase
        .from('leave_request_grant_allocations')
        .select('leave_request_id, grant_id, working_days')
        .in('grant_id', grantIds),
      definitionIds.length > 0
        ? supabase.from('annual_fund_definitions').select('id, label').in('id', definitionIds)
        : Promise.resolve({ data: [] as Array<{ id: string; label: string }> }),
      projectIds.length > 0
        ? supabase
            .from('projects')
            .select('id, annual_first_use_by_month, annual_first_use_by_day')
            .in('id', projectIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    ]);

    if ('error' in allocationsResult && allocationsResult.error) {
      return { ok: false as const, error: allocationsResult.error.message, status: 500 };
    }

    const policyByProject = new Map<string, ProjectFirstUsePolicy>(
      (projectsResult.data || []).map((row) => [
        row.id as string,
        {
          firstUseMonth: (row.annual_first_use_by_month as number | null) ?? null,
          firstUseDay: (row.annual_first_use_by_day as number | null) ?? null,
        },
      ])
    );

    annualFunds = summarizeAnnualFunds({
      userId,
      grants,
      definitionLabels: new Map(
        (definitionsResult.data || []).map((row) => [row.id as string, row.label as string])
      ),
      requests: requests
        .filter((row) => row.type === 'annual')
        .map((row) => ({
          id: row.id as string,
          user_id: row.user_id as string,
          status: row.status as string,
          start_date: row.start_date as string,
          working_days_count: Number(row.working_days_count ?? 0),
        })),
      storedAllocations: (allocationsResult.data || []).map((row) => ({
        leave_request_id: row.leave_request_id as string,
        grant_id: row.grant_id as string,
        working_days: Number(row.working_days ?? 0),
      })),
      policyByProject,
      today: new Date().toISOString().slice(0, 10),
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
    const { data: memberships } = await supabase
      .from('project_members')
      .select('sick_leave_total, religious_leave_total')
      .eq('user_id', userId);
    for (const row of memberships || []) {
      sickTotal = Math.max(sickTotal, Number(row.sick_leave_total ?? 0));
      religiousTotal = Math.max(religiousTotal, Number(row.religious_leave_total ?? 0));
    }
  }

  const summary: LeaveBalanceSummary = {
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

  return { ok: true as const, balance: summary };
}
