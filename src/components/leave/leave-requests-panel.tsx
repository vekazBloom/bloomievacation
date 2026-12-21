'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { createClient } from '@/lib/supabase/client';
import { usePendingAction } from '@/hooks/use-pending-action';
import { fundSourceShortLabel } from '@/lib/leave/fund-period-label';
import { formatDateRange } from '@/lib/utils';
import {
  formatAnnualRequestFundsSummary,
  formatLeaveBalancePoolLine,
} from '@/lib/leave/format-annual-request-funds';
import {
  formatSickLeavePoolLabel,
  type SickLeavePoolOption,
} from '@/lib/leave/sick-leave-pools';
import { projectPath } from '@/lib/projects/paths';

type MemberGrantOption = {
  id: string;
  label: string;
  grant_year: number | null;
  source: string;
};

type RequestAllocationRow = {
  grant_id?: string;
  working_days?: number | string | null;
};

function allocationRows(request: { leave_request_grant_allocations?: RequestAllocationRow[] | null }) {
  const raw = request.leave_request_grant_allocations;
  if (!raw?.length) return [];
  return raw.filter((row) => row.grant_id);
}

function dayCount(days: number) {
  return `${days} working day${days === 1 ? '' : 's'}`;
}

/** Explains, in the reviewer's terms, what moving the dates does to the employee's balance. */
function balanceDeltaLabel(previousDays: number, nextDays: number, employeeName: string) {
  const delta = Math.round((nextDays - previousDays) * 10) / 10;
  if (delta === 0) return 'Same number of working days — balance unchanged.';
  if (delta < 0) return `${dayCount(Math.abs(delta))} returned to ${employeeName}.`;
  return `${dayCount(delta)} taken from ${employeeName}.`;
}

export function LeaveRequestsPanel({
  requests,
  canReview,
  canEditRequestFunds = false,
  projectId,
  projectSlug,
  currentUserId,
}: {
  requests: any[];
  canReview: boolean;
  canEditRequestFunds?: boolean;
  projectId?: string;
  projectSlug?: string;
  currentUserId?: string;
}) {
  const { run, isPending, isPendingPrefix, busy } = usePendingAction();
  const supabase = useMemo(() => createClient(), []);

  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionAction, setDecisionAction] = useState<'reject' | 'approve'>('reject');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editStartDate, setEditStartDate] = useState('');
  const [editEndDate, setEditEndDate] = useState('');
  const [editReason, setEditReason] = useState('');
  const [memberGrants, setMemberGrants] = useState<MemberGrantOption[]>([]);
  const [annualFundGrantId, setAnnualFundGrantId] = useState('');
  const [annualFundSplits, setAnnualFundSplits] = useState<Record<string, string>>({});
  const [sickPools, setSickPools] = useState<SickLeavePoolOption[]>([]);
  const [sickPoolProjectId, setSickPoolProjectId] = useState('');
  const [decisionStartDate, setDecisionStartDate] = useState('');
  const [decisionEndDate, setDecisionEndDate] = useState('');
  const [previewDays, setPreviewDays] = useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const pendingCount = requests.filter((request) => request.status === 'pending').length;
  const decisionRequest = rejectingId ? requests.find((r) => r.id === rejectingId) : null;

  useEffect(() => {
    if (!rejectingId || !canEditRequestFunds || !decisionRequest) {
      setMemberGrants([]);
      setSickPools([]);
      return;
    }

    let cancelled = false;
    void (async () => {
      if (decisionRequest.type === 'annual') {
        const { data, error } = await supabase
          .from('annual_entitlement_grants')
          .select('id, label, grant_year, source')
          .eq('user_id', decisionRequest.user_id)
          .order('valid_from', { ascending: true });

        if (cancelled) return;
        setMemberGrants(error ? [] : ((data || []) as MemberGrantOption[]));
        setSickPools([]);
        return;
      }

      if (decisionRequest.type === 'sick') {
        const { data: memberships, error } = await supabase
          .from('project_members')
          .select('project_id, sick_leave_total, sick_leave_used, projects(name)')
          .eq('user_id', decisionRequest.user_id);

        if (cancelled) return;
        if (error) {
          setSickPools([]);
          setMemberGrants([]);
          return;
        }
        const pools: SickLeavePoolOption[] = (memberships || []).map((row) => {
          const project = row.projects as { name?: string } | { name?: string }[] | null;
          const name = Array.isArray(project) ? project[0]?.name : project?.name;
          const total = Number(row.sick_leave_total ?? 0);
          const used = Number(row.sick_leave_used ?? 0);
          return {
            projectId: row.project_id as string,
            projectName: name || 'Project',
            sickTotal: total,
            sickUsed: used,
            sickRemaining: Math.max(0, total - used),
          };
        });
        setSickPools(pools);
        setMemberGrants([]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [rejectingId, canEditRequestFunds, decisionRequest, supabase]);

  const decisionDatesChanged = Boolean(
    decisionRequest &&
      (decisionStartDate !== decisionRequest.start_date ||
        decisionEndDate !== decisionRequest.end_date)
  );

  /** Working days depend on national holidays, so only the server can recompute them. */
  useEffect(() => {
    if (!rejectingId || !decisionRequest || !decisionStartDate || !decisionEndDate) return;

    if (
      decisionStartDate === decisionRequest.start_date &&
      decisionEndDate === decisionRequest.end_date
    ) {
      setPreviewDays(null);
      setPreviewError(null);
      return;
    }

    if (decisionEndDate < decisionStartDate) {
      setPreviewDays(null);
      setPreviewError('End date must be on or after the start date.');
      return;
    }

    let cancelled = false;
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        const query = new URLSearchParams({
          projectId: decisionRequest.project_id,
          startDate: decisionStartDate,
          endDate: decisionEndDate,
          excludeRequestId: decisionRequest.id,
        });
        const response = await fetch(`/api/leave-requests/preview?${query}`);
        const body = await response.json().catch(() => ({}));
        if (cancelled) return;
        setPreviewLoading(false);
        if (!response.ok) {
          setPreviewDays(null);
          setPreviewError(body.error || 'Could not work out the new working days.');
          return;
        }
        setPreviewError(null);
        setPreviewDays(Number(body.workingDays ?? 0));
      })();
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [rejectingId, decisionRequest, decisionStartDate, decisionEndDate]);

  function resetFundEditor() {
    setAnnualFundGrantId('');
    setAnnualFundSplits({});
    setMemberGrants([]);
    setSickPools([]);
    setSickPoolProjectId('');
  }

  function closeDecisionEditor() {
    setRejectingId(null);
    setDecisionNote('');
    setDecisionStartDate('');
    setDecisionEndDate('');
    setPreviewDays(null);
    setPreviewLoading(false);
    setPreviewError(null);
    resetFundEditor();
  }

  function openDecisionEditor(
    request: {
    id: string;
    status: string;
    decision_note?: string | null;
    type: string;
    start_date: string;
    end_date: string;
    balance_project_id?: string | null;
    leave_request_grant_allocations?: RequestAllocationRow[] | null;
    },
    actionOverride?: 'reject' | 'approve'
  ) {
    setRejectingId(request.id);
    setDecisionAction(actionOverride ?? (request.status === 'approved' ? 'approve' : 'reject'));
    setDecisionNote(request.decision_note || '');
    setDecisionStartDate(request.start_date);
    setDecisionEndDate(request.end_date);
    setPreviewDays(null);
    setPreviewLoading(false);
    setPreviewError(null);

    setSickPoolProjectId((request.balance_project_id as string | null) ?? '');

    const rows = allocationRows(request);
    if (rows.length > 1) {
      setAnnualFundGrantId('__split__');
      const splits: Record<string, string> = {};
      for (const row of rows) {
        if (row.grant_id) splits[row.grant_id] = String(row.working_days ?? '');
      }
      setAnnualFundSplits(splits);
    } else if (rows.length === 1 && rows[0].grant_id) {
      setAnnualFundGrantId(rows[0].grant_id);
      setAnnualFundSplits({});
    } else {
      setAnnualFundGrantId('');
      setAnnualFundSplits({});
    }
  }

  function buildAnnualAllocationsPayload(
    request: { type: string },
    workingDays: number
  ): { grantId: string; workingDays: number }[] | undefined {
    if (request.type !== 'annual' || !canEditRequestFunds || decisionAction !== 'approve') {
      return undefined;
    }

    if (!Number.isFinite(workingDays) || workingDays <= 0) return undefined;

    if (annualFundGrantId === '__split__') {
      const parts = Object.entries(annualFundSplits)
        .map(([grantId, value]) => ({ grantId, workingDays: Number(value) }))
        .filter((part) => Number.isFinite(part.workingDays) && part.workingDays > 0);
      if (parts.length === 0) return undefined;
      const sum = parts.reduce((total, part) => total + part.workingDays, 0);
      if (Math.abs(sum - workingDays) > 0.02) {
        toast.error(`Fund days must total ${workingDays} (currently ${sum}).`);
        return undefined;
      }
      return parts;
    }

    if (!annualFundGrantId) {
      toast.error('Select which annual fund this request uses.');
      return undefined;
    }
    return [{ grantId: annualFundGrantId, workingDays }];
  }

  function updateRequest(
    id: string,
    kind: 'decision' | 'edit' | 'cancel',
    payload: Record<string, unknown>,
    successMessage: string
  ) {
    return run(`${id}:${kind}`, async () => {
      const response = await fetch(`/api/leave-requests/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast.error(body.error || 'Failed to update request');
        return false;
      }
      toast.success(successMessage);
      closeDecisionEditor();
      setEditingId(null);
    });
  }

  function cancelRequest(request: any) {
    const message =
      request.status === 'approved'
        ? `Cancel your approved ${request.type} leave (${formatDateRange(request.start_date, request.end_date)})? The days go back to your balance.`
        : `Withdraw this ${request.type} leave request (${formatDateRange(request.start_date, request.end_date)})?`;
    if (!window.confirm(message)) return;
    void updateRequest(request.id, 'cancel', { action: 'cancel' }, 'Request cancelled');
  }

  function openAttachment(id: string) {
    if (busy) return;
    // Open the tab synchronously so popup blockers allow it, then point it at the signed URL.
    const tab = window.open('', '_blank');
    return run(
      `${id}:attachment`,
      async () => {
        try {
          const response = await fetch(`/api/leave-requests/${id}/attachment`);
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || !payload.url) {
            tab?.close();
            toast.error(payload.error || 'Failed to open attachment');
            return false;
          }
          if (tab) {
            tab.opener = null;
            tab.location.href = payload.url;
          } else {
            window.open(payload.url, '_blank', 'noopener,noreferrer');
          }
        } catch (error) {
          tab?.close();
          throw error;
        }
      },
      { refresh: false }
    );
  }

  function startEditing(request: any) {
    setEditingId(request.id);
    setEditStartDate(request.start_date);
    setEditEndDate(request.end_date);
    setEditReason(request.reason || '');
  }

  return (
    <div className="space-y-4">
      {canReview && pendingCount > 0 ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {pendingCount} pending request{pendingCount === 1 ? '' : 's'} waiting for review.
        </div>
      ) : null}

      <div className="divide-y divide-border rounded-lg border border-border">
        {requests.length === 0 ? (
          <p className="px-6 py-8 text-sm text-muted-foreground">No leave requests yet.</p>
        ) : (
          requests.map((request) => {
            const canCancel =
              Boolean(currentUserId) &&
              request.user_id === currentUserId &&
              (request.status === 'pending' || request.status === 'approved');
            const canEdit =
              request.status === 'pending' &&
              currentUserId &&
              request.user_id === currentUserId;
            const profileHref =
              projectSlug && request.user_id
                ? projectPath(projectSlug, 'members', request.user_id)
                : null;
            const isEditing = editingId === request.id;
            const isRejecting = rejectingId === request.id;
            const canEditDecision = canReview && (request.status === 'approved' || request.status === 'rejected');
            const showAnnualFundEditor =
              isRejecting &&
              canEditRequestFunds &&
              request.type === 'annual' &&
              decisionAction === 'approve' &&
              memberGrants.length > 0;
            const showSickFundEditor =
              isRejecting &&
              canEditRequestFunds &&
              request.type === 'sick' &&
              decisionAction === 'approve' &&
              sickPools.length > 0;
            const storedWorkingDays = Number(request.working_days_count);
            const datesEdited = isRejecting && decisionDatesChanged;
            const effectiveWorkingDays =
              datesEdited && previewDays != null ? previewDays : storedWorkingDays;
            const employeeName = request.users?.name || 'the employee';
            const rowBusy = isPendingPrefix(`${request.id}:`) && !isPending(`${request.id}:attachment`);

            return (
              <div
                key={request.id}
                aria-busy={rowBusy || undefined}
                className={`space-y-3 px-6 py-4 transition-opacity ${rowBusy ? 'opacity-70' : ''}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    {profileHref ? (
                      <Link href={profileHref} className="font-medium hover:underline">
                        {request.users?.name || 'Employee'}
                      </Link>
                    ) : (
                      <p className="font-medium">{request.users?.name || 'Employee'}</p>
                    )}
                    <p className="text-sm text-muted-foreground">
                      {request.type} · {formatDateRange(request.start_date, request.end_date)} ·{' '}
                      {request.working_days_count} days
                    </p>
                    {request.type === 'annual' ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {formatAnnualRequestFundsSummary(request.leave_request_grant_allocations)}
                      </p>
                    ) : request.type === 'sick' || request.type === 'religious' ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {formatLeaveBalancePoolLine(request.type, request.balance_project)}
                      </p>
                    ) : null}
                    {request.reason ? (
                      <p className="mt-1 text-sm text-muted-foreground">{request.reason}</p>
                    ) : null}
                    {request.decision_note ? (
                      <p
                        className={`mt-1 text-sm ${request.status === 'rejected' ? 'text-rose-700' : 'text-muted-foreground'}`}
                      >
                        {request.status === 'rejected' ? 'Rejection note' : 'Decision note'}:{' '}
                        {request.decision_note}
                      </p>
                    ) : null}
                    {request.attachment_url ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="link"
                        className="h-auto px-0"
                        loading={isPending(`${request.id}:attachment`)}
                        onClick={() => void openAttachment(request.id)}
                      >
                        View attachment
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="uppercase">
                      {request.status}
                    </Badge>
                    {canReview && request.status === 'pending' && !isRejecting ? (
                      <>
                        <Button
                          size="sm"
                          disabled={rowBusy}
                          onClick={() => {
                            setDecisionAction('approve');
                            setDecisionNote('');
                            openDecisionEditor(request, 'approve');
                          }}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={rowBusy}
                          onClick={() => {
                            setDecisionAction('reject');
                            setDecisionNote('');
                            openDecisionEditor(request, 'reject');
                          }}
                        >
                          Reject
                        </Button>
                      </>
                    ) : null}
                    {canEditDecision && !isRejecting ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={rowBusy}
                        onClick={() => openDecisionEditor(request)}
                      >
                        Edit decision
                      </Button>
                    ) : null}
                    {canEdit && !isEditing ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={rowBusy}
                        onClick={() => startEditing(request)}
                      >
                        Edit
                      </Button>
                    ) : null}
                    {canCancel ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy && !isPending(`${request.id}:cancel`)}
                        loading={isPending(`${request.id}:cancel`)}
                        onClick={() => cancelRequest(request)}
                      >
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                </div>

                {isRejecting ? (
                  <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                    <label className="text-sm font-medium" htmlFor={`reject-note-${request.id}`}>
                      Decision
                    </label>
                    <select
                      value={decisionAction}
                      onChange={(event) =>
                        setDecisionAction(event.target.value as 'reject' | 'approve')
                      }
                      className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                    >
                      <option value="approve">Approve</option>
                      <option value="reject">Reject</option>
                    </select>

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          className="text-sm font-medium"
                          htmlFor={`decision-start-${request.id}`}
                        >
                          Start date
                        </label>
                        <Input
                          id={`decision-start-${request.id}`}
                          type="date"
                          value={decisionStartDate}
                          onChange={(event) => setDecisionStartDate(event.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          className="text-sm font-medium"
                          htmlFor={`decision-end-${request.id}`}
                        >
                          End date
                        </label>
                        <Input
                          id={`decision-end-${request.id}`}
                          type="date"
                          value={decisionEndDate}
                          onChange={(event) => setDecisionEndDate(event.target.value)}
                        />
                      </div>
                    </div>

                    {datesEdited ? (
                      <p
                        className={`text-xs ${previewError ? 'text-rose-700' : 'text-muted-foreground'}`}
                      >
                        {previewLoading
                          ? 'Recalculating working days…'
                          : previewError
                            ? previewError
                            : previewDays != null
                              ? `Now ${dayCount(previewDays)}, was ${dayCount(storedWorkingDays)}. ${balanceDeltaLabel(storedWorkingDays, previewDays, employeeName)}`
                              : null}
                      </p>
                    ) : null}

                    {showSickFundEditor ? (
                      <div className="space-y-2 rounded-md border border-dashed border-border bg-background/80 p-3">
                        <p className="text-sm font-medium">Sick leave pool (system admin)</p>
                        <p className="text-xs text-muted-foreground">
                          Choose which project&apos;s sick allowance this request uses.
                        </p>
                        <select
                          required
                          value={sickPoolProjectId}
                          onChange={(e) => setSickPoolProjectId(e.target.value)}
                          className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                        >
                          <option value="" disabled>
                            Select project pool…
                          </option>
                          {sickPools.map((pool) => (
                            <option key={pool.projectId} value={pool.projectId}>
                              {formatSickLeavePoolLabel(pool)}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    {showAnnualFundEditor ? (
                      <div className="space-y-2 rounded-md border border-dashed border-border bg-background/80 p-3">
                        <p className="text-sm font-medium">Annual fund (system admin)</p>
                        <p className="text-xs text-muted-foreground">
                          Choose which entitlement fund this request uses (
                          {dayCount(effectiveWorkingDays)} total).
                        </p>
                        <select
                          value={annualFundGrantId}
                          onChange={(e) => {
                            const value = e.target.value;
                            setAnnualFundGrantId(value);
                            if (value !== '__split__') setAnnualFundSplits({});
                          }}
                          className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                        >
                          <option value="">Select fund…</option>
                          {memberGrants.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.label || 'Fund'}
                              {g.grant_year != null ? ` (${g.grant_year})` : ''} ·{' '}
                              {fundSourceShortLabel(g.source)}
                            </option>
                          ))}
                          {allocationRows(request).length > 1 ? (
                            <option value="__split__">Split across multiple funds…</option>
                          ) : null}
                        </select>

                        {annualFundGrantId === '__split__' ? (
                          <div className="space-y-2">
                            {memberGrants.map((g) => (
                              <div key={g.id} className="flex flex-wrap items-end gap-2">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <label
                                    htmlFor={`decision-fund-${request.id}-${g.id}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {g.label || 'Fund'}
                                  </label>
                                  <Input
                                    id={`decision-fund-${request.id}-${g.id}`}
                                    type="number"
                                    step="0.1"
                                    min={0}
                                    value={annualFundSplits[g.id] ?? ''}
                                    onChange={(e) =>
                                      setAnnualFundSplits((prev) => ({
                                        ...prev,
                                        [g.id]: e.target.value,
                                      }))
                                    }
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <label className="text-sm font-medium" htmlFor={`decision-note-${request.id}`}>
                      Decision note
                    </label>
                    <textarea
                      id={`decision-note-${request.id}`}
                      value={decisionNote}
                      onChange={(event) => setDecisionNote(event.target.value)}
                      className="min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      placeholder="Optional note for the employee"
                    />
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || (datesEdited && (previewLoading || previewDays == null))}
                        loading={isPending(`${request.id}:decision`)}
                        onClick={() => {
                          if (datesEdited && previewError) {
                            toast.error(previewError);
                            return;
                          }
                          const payload: Record<string, unknown> = {
                            action: decisionAction,
                            decisionNote: decisionNote.trim() || null,
                          };
                          if (datesEdited) {
                            payload.startDate = decisionStartDate;
                            payload.endDate = decisionEndDate;
                          }
                          if (showAnnualFundEditor) {
                            const allocations = buildAnnualAllocationsPayload(
                              request,
                              effectiveWorkingDays
                            );
                            if (!allocations) return;
                            payload.annualAllocations = allocations;
                          }
                          if (showSickFundEditor) {
                            if (!sickPoolProjectId) {
                              toast.error('Select a sick leave pool.');
                              return;
                            }
                            payload.balanceProjectId = sickPoolProjectId;
                          }
                          void updateRequest(
                            request.id,
                            'decision',
                            payload,
                            datesEdited && request.status === 'approved' && decisionAction === 'approve'
                              ? 'Dates updated'
                              : decisionAction === 'approve'
                                ? 'Request approved'
                                : 'Request rejected'
                          );
                        }}
                      >
                        Save decision
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isPending(`${request.id}:decision`)}
                        onClick={closeDecisionEditor}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}

                {isEditing ? (
                  <div className="grid gap-3 rounded-md border border-border bg-muted/30 p-3 md:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-sm font-medium" htmlFor={`edit-start-${request.id}`}>
                        Start date
                      </label>
                      <Input
                        id={`edit-start-${request.id}`}
                        type="date"
                        value={editStartDate}
                        onChange={(event) => setEditStartDate(event.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-sm font-medium" htmlFor={`edit-end-${request.id}`}>
                        End date
                      </label>
                      <Input
                        id={`edit-end-${request.id}`}
                        type="date"
                        value={editEndDate}
                        onChange={(event) => setEditEndDate(event.target.value)}
                      />
                    </div>
                    <div className="space-y-1 md:col-span-2">
                      <label className="text-sm font-medium" htmlFor={`edit-reason-${request.id}`}>
                        Reason
                      </label>
                      <textarea
                        id={`edit-reason-${request.id}`}
                        value={editReason}
                        onChange={(event) => setEditReason(event.target.value)}
                        className="min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="flex gap-2 md:col-span-2">
                      <Button
                        size="sm"
                        loading={isPending(`${request.id}:edit`)}
                        disabled={busy}
                        onClick={() =>
                          void updateRequest(
                            request.id,
                            'edit',
                            {
                              startDate: editStartDate,
                              endDate: editEndDate,
                              reason: editReason.trim() || null,
                            },
                            'Request updated'
                          )
                        }
                      >
                        Save changes
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isPending(`${request.id}:edit`)}
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
