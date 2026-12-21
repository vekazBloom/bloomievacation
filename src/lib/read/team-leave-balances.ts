/**
 * Leave balances of a project's members, for project leads, project admins and system admins.
 * Every number comes from computeLeaveBalance, the same calculation as get_leave_balance.
 */
import type { AnnualFundBalance } from '@/lib/leave/leave-balance-summary';
import { isSystemAdmin } from '@/lib/projects/membership';
import type { AppSupabase } from '@/lib/supabase/app-client';
import type { ProjectRole } from '@/types/database';
import { getLeaveBalancesForUsers, type LeaveBalanceSummary } from './leave-balance';

export type MemberLeaveBalance = {
  userId: string;
  name: string;
  email: string;
  role: ProjectRole;
  /** False when the person has no leave balance set up yet (all numbers are then 0). */
  balanceConfigured: boolean;
  /** Oldest first. With a grantYear filter, only that year's fund. */
  annualFunds: AnnualFundBalance[];
  /** Annual totals over every fund that has not expired, exactly as get_leave_balance reports them. */
  annualTotal: number;
  annualUsed: number;
  annualPending: number;
  annualRemaining: number;
  annualAvailable: number;
  sick: { total: number; used: number; remaining: number };
  religious: { total: number; used: number; remaining: number };
};

type Failure = { ok: false; error: string; status: number };

const FORBIDDEN: Failure = {
  ok: false,
  error:
    'Forbidden: only project leads, project admins and system admins can see team leave balances, ' +
    'and only for projects they lead or administer.',
  status: 403,
};

const PROJECT_NOT_FOUND: Failure = { ok: false, error: 'Project not found.', status: 404 };

/**
 * The caller may see the team's balances when they are a system admin, or a lead or admin of
 * the project. Callers who can't manage the project get FORBIDDEN before anything about the
 * project is read, so the answer doesn't reveal whether it exists.
 */
export async function assertCanViewTeamBalances(
  supabase: AppSupabase,
  userId: string,
  projectId: string
): Promise<{ ok: true; project: { id: string; name: string } } | Failure> {
  const [systemAdmin, membership] = await Promise.all([
    isSystemAdmin(supabase, userId),
    supabase
      .from('project_members')
      .select('role')
      .eq('project_id', projectId)
      .eq('user_id', userId)
      .maybeSingle(),
  ]);
  const role = membership.data?.role as ProjectRole | undefined;
  if (!systemAdmin && role !== 'lead' && role !== 'admin') return FORBIDDEN;

  const { data: project } = await supabase
    .from('projects')
    .select('id, name, is_archived')
    .eq('id', projectId)
    .maybeSingle();
  if (!project || project.is_archived) return PROJECT_NOT_FOUND;

  return { ok: true, project: { id: project.id as string, name: project.name as string } };
}

type ProjectMemberRow = { userId: string; name: string; email: string; role: ProjectRole };

async function loadProjectMembers(
  supabase: AppSupabase,
  projectId: string,
  onlyUserId?: string
): Promise<{ ok: true; members: ProjectMemberRow[] } | Failure> {
  let query = supabase
    .from('project_members')
    .select('user_id, role, users(id, name, email)')
    .eq('project_id', projectId);
  if (onlyUserId) query = query.eq('user_id', onlyUserId);

  const { data, error } = await query.order('joined_at', { ascending: true });
  if (error) return { ok: false, error: error.message, status: 500 };

  const members = (data || []).map((row) => {
    const user = Array.isArray(row.users) ? row.users[0] : row.users;
    return {
      userId: (row.user_id as string) ?? user?.id ?? '',
      name: (user?.name as string | undefined) ?? 'Member',
      email: (user?.email as string | undefined) ?? '',
      role: row.role as ProjectRole,
    };
  });
  return { ok: true, members };
}

function toMemberBalance(
  member: ProjectMemberRow,
  balance: LeaveBalanceSummary | null,
  grantYear?: number
): MemberLeaveBalance {
  const funds = balance?.annualFunds ?? [];
  return {
    ...member,
    balanceConfigured: balance != null,
    annualFunds: grantYear == null ? funds : funds.filter((fund) => fund.grantYear === grantYear),
    annualTotal: balance?.annualTotal ?? 0,
    annualUsed: balance?.annualUsed ?? 0,
    annualPending: balance?.annualPending ?? 0,
    annualRemaining: balance?.annualRemaining ?? 0,
    annualAvailable: balance?.annualAvailable ?? 0,
    sick: {
      total: balance?.sickTotal ?? 0,
      used: balance?.sickUsed ?? 0,
      remaining: balance?.sickRemaining ?? 0,
    },
    religious: {
      total: balance?.religiousTotal ?? 0,
      used: balance?.religiousUsed ?? 0,
      remaining: balance?.religiousRemaining ?? 0,
    },
  };
}

/**
 * Sort key: annualRemaining, or with a grantYear what is left in that year's fund.
 * Members who don't have that fund get null and go last.
 */
function remainingFor(member: MemberLeaveBalance, grantYear?: number): number | null {
  if (grantYear == null) return member.annualRemaining;
  if (member.annualFunds.length === 0) return null;
  return Math.round(member.annualFunds.reduce((sum, fund) => sum + fund.remaining, 0) * 10) / 10;
}

export function sortByRemaining(members: MemberLeaveBalance[], grantYear?: number) {
  return [...members].sort((a, b) => {
    const left = remainingFor(a, grantYear);
    const right = remainingFor(b, grantYear);
    if (left !== right) {
      if (left == null) return 1;
      if (right == null) return -1;
      return right - left;
    }
    return a.name.localeCompare(b.name);
  });
}

export async function getProjectLeaveBalances(
  supabase: AppSupabase,
  userId: string,
  projectId: string,
  options: { grantYear?: number } = {}
) {
  const access = await assertCanViewTeamBalances(supabase, userId, projectId);
  if (!access.ok) return access;

  const membersResult = await loadProjectMembers(supabase, projectId);
  if (!membersResult.ok) return membersResult;
  const { members } = membersResult;

  const balancesResult = await getLeaveBalancesForUsers(
    supabase,
    members.map((member) => member.userId)
  );
  if (!balancesResult.ok) return balancesResult;

  const { grantYear } = options;
  const rows = members.map((member) =>
    toMemberBalance(member, balancesResult.balances.get(member.userId) ?? null, grantYear)
  );

  return {
    ok: true as const,
    project: access.project,
    grantYear: grantYear ?? null,
    sortedBy:
      grantYear == null
        ? 'annualRemaining, highest first'
        : `days remaining in the ${grantYear} annual fund, highest first (members without that fund last)`,
    members: sortByRemaining(rows, grantYear),
  };
}

export async function getProjectMemberLeaveBalance(
  supabase: AppSupabase,
  userId: string,
  projectId: string,
  memberUserId: string
) {
  const access = await assertCanViewTeamBalances(supabase, userId, projectId);
  if (!access.ok) return access;

  const membersResult = await loadProjectMembers(supabase, projectId, memberUserId);
  if (!membersResult.ok) return membersResult;
  const member = membersResult.members[0];
  if (!member) {
    return { ok: false as const, error: 'That user is not a member of this project.', status: 404 };
  }

  const balancesResult = await getLeaveBalancesForUsers(supabase, [member.userId]);
  if (!balancesResult.ok) return balancesResult;

  return {
    ok: true as const,
    project: access.project,
    member: toMemberBalance(member, balancesResult.balances.get(member.userId) ?? null),
  };
}
