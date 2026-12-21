import {
  resolveGrantBookableEnd,
  type ProjectFirstUsePolicy,
} from '@/lib/leave/entitlement-grants';
import {
  mergeGrantsPerUserByDefinition,
  type UserGrantRow,
} from '@/lib/leave/user-annual-funds-shared';
import {
  buildMemberAnnualBalances,
  type AnnualBalanceRequestRow,
  type MemberFundBalanceRow,
  type StoredRequestAllocation,
} from '@/lib/projects/overview-fund-stats';

/** One annual fund as the person sees it (shared across all their projects). */
export type AnnualFundBalance = {
  label: string;
  grantYear: number | null;
  validFrom: string;
  /** Last day leave may start from this fund (project first-use policy applied); null = open-ended. */
  bookableUntil: string | null;
  total: number;
  /** Approved working days charged to this fund. */
  used: number;
  /** Working days in requests still waiting for approval (already reserved). */
  pending: number;
  /** total − used. */
  remaining: number;
  /** total − used − pending: what a new request can still take. */
  available: number;
  expired: boolean;
};

export type RequestUsageRow = {
  type: string;
  status: string;
  working_days_count: number | string | null;
};

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * Per-fund annual balance computed from grants + allocations — the same pools that
 * leave validation and the member page use — instead of the global `annual_leave_used`
 * counter, which never resets across years and can drift from the real requests.
 */
export function summarizeAnnualFunds(input: {
  userId: string;
  grants: UserGrantRow[];
  definitionLabels: Map<string, string>;
  requests: AnnualBalanceRequestRow[];
  storedAllocations: StoredRequestAllocation[];
  policyByProject: Map<string, ProjectFirstUsePolicy>;
  today: string;
}): AnnualFundBalance[] {
  const ownGrants = input.grants.filter((grant) => grant.user_id === input.userId);
  if (ownGrants.length === 0) return [];

  const merged = mergeGrantsPerUserByDefinition(ownGrants) as UserGrantRow[];
  const balances = buildMemberAnnualBalances(
    [],
    ownGrants,
    input.requests.filter((request) => request.user_id === input.userId),
    undefined,
    input.storedAllocations,
    merged
  );

  const funds = merged.map((grant): AnnualFundBalance => {
    const balance: MemberFundBalanceRow = (grant.definition_id
      ? balances.byDefinition[grant.definition_id]?.[input.userId]
      : balances.byGrantId[grant.id]) ?? { used: 0, total: Number(grant.days_allocated || 0), reserved: 0 };

    // A fund is shared across the person's projects; each project's first-use policy may
    // extend it differently, so the fund stays bookable until the latest of those dates.
    const poolRows = ownGrants.filter((row) =>
      grant.definition_id ? row.definition_id === grant.definition_id : row.id === grant.id
    );
    let bookableUntil: string | null = '';
    for (const row of poolRows) {
      const policy = row.project_id ? input.policyByProject.get(row.project_id) : undefined;
      const end = resolveGrantBookableEnd(
        { grant_year: row.grant_year ?? null, valid_to: row.valid_to },
        policy?.firstUseMonth,
        policy?.firstUseDay
      );
      if (end == null) {
        bookableUntil = null;
        break;
      }
      if (end > bookableUntil) bookableUntil = end;
    }

    const total = round1(balance.total);
    const used = round1(balance.used);
    const pending = round1(Math.max(0, balance.reserved - balance.used));
    const label =
      (grant.definition_id ? input.definitionLabels.get(grant.definition_id) : null) ||
      grant.label ||
      (grant.grant_year ? `Annual ${grant.grant_year}` : 'Annual leave');

    return {
      label,
      grantYear: grant.grant_year ?? null,
      validFrom: grant.valid_from,
      bookableUntil,
      total,
      used,
      pending,
      remaining: round1(Math.max(0, total - used)),
      available: round1(Math.max(0, total - used - pending)),
      expired: bookableUntil != null && bookableUntil < input.today,
    };
  });

  return funds.sort((a, b) => a.validFrom.localeCompare(b.validFrom));
}

/** Sum of funds that can still be booked; expired funds are listed but not counted. */
export function totalsFromFunds(funds: AnnualFundBalance[]) {
  const open = funds.filter((fund) => !fund.expired);
  const sum = (pick: (fund: AnnualFundBalance) => number) =>
    round1(open.reduce((acc, fund) => acc + pick(fund), 0));
  return {
    total: sum((fund) => fund.total),
    used: sum((fund) => fund.used),
    pending: sum((fund) => fund.pending),
    remaining: sum((fund) => fund.remaining),
    available: sum((fund) => fund.available),
  };
}

/** Approved and pending working days per leave type, straight from the requests. */
export function usageFromRequests(rows: RequestUsageRow[]) {
  const usage = {
    annual: { approved: 0, pending: 0 },
    sick: { approved: 0, pending: 0 },
    religious: { approved: 0, pending: 0 },
  };
  for (const row of rows) {
    const bucket = usage[row.type as keyof typeof usage];
    const days = Number(row.working_days_count ?? 0);
    if (!bucket || !Number.isFinite(days)) continue;
    if (row.status === 'approved') bucket.approved += days;
    else if (row.status === 'pending') bucket.pending += days;
  }
  for (const bucket of Object.values(usage)) {
    bucket.approved = round1(bucket.approved);
    bucket.pending = round1(bucket.pending);
  }
  return usage;
}
