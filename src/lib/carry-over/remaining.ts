import { getAnnualAllowance } from '@/lib/leave/balance';
import type { AnnualFundBalance } from '@/lib/leave/leave-balance-summary';
import { getLeaveBalancesForUsers, type LeaveBalanceSummary } from '@/lib/read/leave-balance';
import type { AppSupabase } from '@/lib/supabase/app-client';

type AnnualBalanceRow = {
  annual_leave_total: number | null;
  annual_leave_used: number | null;
  annual_leave_carried_over: number | null;
};

type MemberRow = AnnualBalanceRow & { user_id: string };

type Failure = { ok: false; error: string; status: number };

/**
 * Allowance minus the project's `annual_leave_used` counter. That counter counts every approved
 * annual day in the project, whichever fund paid for it, and is only reset by the year-reset job,
 * so it is just the fallback for people with no leave balance set up.
 */
export function getAnnualRemaining(membership: AnnualBalanceRow) {
  return Math.max(
    0,
    getAnnualAllowance(membership) - Number(membership.annual_leave_used || 0)
  );
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const sumRemaining = (funds: AnnualFundBalance[]) =>
  round1(funds.reduce((acc, fund) => acc + fund.remaining, 0));

/**
 * Days a person can carry over from `year`: what is left in their annual fund for that year
 * (total − approved days charged to it), the number get_leave_balance shows for that fund.
 * Days paid from another fund, such as a leftover from the year before, don't count against it.
 *
 * Without a fund for that year: open-ended (legacy) funds that have not expired; with no funds
 * at all, the scalar remaining balance. Someone whose funds are all for other years has 0.
 */
export function carryOverRemainingFromBalance(
  balance: Pick<LeaveBalanceSummary, 'annualFunds' | 'annualRemaining'>,
  year: number
): number {
  const funds = balance.annualFunds;
  const forYear = funds.filter((fund) => fund.grantYear === year);
  if (forYear.length > 0) return sumRemaining(forYear);

  const openEnded = funds.filter((fund) => fund.grantYear == null && !fund.expired);
  if (openEnded.length > 0) return sumRemaining(openEnded);

  return funds.length === 0 ? balance.annualRemaining : 0;
}

/**
 * Carry-over days from `year` for several project members, from the same balance calculation as
 * get_leave_balance. People with no leave balance set up fall back to the project counters.
 */
export async function getCarryOverRemainingForMembers(
  db: AppSupabase,
  year: number,
  members: MemberRow[]
): Promise<{ ok: true; remaining: Map<string, number> } | Failure> {
  const result = await getLeaveBalancesForUsers(
    db,
    members.map((member) => member.user_id)
  );
  if (!result.ok) return result;

  const remaining = new Map<string, number>();
  for (const member of members) {
    const balance = result.balances.get(member.user_id);
    remaining.set(
      member.user_id,
      balance ? carryOverRemainingFromBalance(balance, year) : getAnnualRemaining(member)
    );
  }
  return { ok: true, remaining };
}

/** Carry-over days from `year` for one project member. */
export async function getCarryOverRemaining(
  db: AppSupabase,
  year: number,
  member: MemberRow
): Promise<{ ok: true; remainingDays: number } | Failure> {
  const result = await getCarryOverRemainingForMembers(db, year, [member]);
  if (!result.ok) return result;
  return { ok: true, remainingDays: result.remaining.get(member.user_id) ?? 0 };
}
