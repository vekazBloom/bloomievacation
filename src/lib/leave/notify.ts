import {
  sendRequestApprovedEmail,
  sendRequestCancelledEmail,
  sendRequestDatesChangedEmail,
  sendRequestEditedEmail,
  sendRequestRejectedEmail,
  sendRequestSubmittedEmail,
} from '@/lib/email/send';
import { shouldSendEmail } from '@/lib/email/preferences';
import { projectPath } from '@/lib/projects/paths';
import { getProjectSlugById } from '@/lib/projects/resolve';
import { formatDateRange } from '@/lib/utils';
import { createInAppNotification } from '@/lib/notifications/in-app';
import { planCancellationNotices } from '@/lib/leave/cancellation-notices';
import type { AppSupabase } from '@/lib/supabase/app-client';
import type { LeaveType } from '@/types/database';

type ServiceClient = AppSupabase;

export async function notifyRequestSubmitted(
  service: ServiceClient,
  params: {
    projectId: string;
    requestId: string;
    employeeName: string;
    employeeEmail: string;
    projectName: string;
    leaveType: LeaveType;
    startDate: string;
    endDate: string;
  }
) {
  const { slug: projectSlug } = await getProjectSlugById(service, params.projectId);
  if (!projectSlug) return;

  const { data: reviewers } = await service
    .from('project_members')
    .select('user_id, users(name, email)')
    .eq('project_id', params.projectId)
    .in('role', ['admin', 'lead']);

  const dateRange = formatDateRange(params.startDate, params.endDate);

  for (const reviewer of reviewers || []) {
    const user = reviewer.users as { name?: string; email?: string } | null;
    await createInAppNotification(service, {
      userId: reviewer.user_id,
      type: 'request_submitted',
      title: `New ${params.leaveType} request from ${params.employeeName}`,
      message: dateRange,
      link: projectPath(projectSlug, 'requests'),
    });

    if (user?.email && (await shouldSendEmail(service, reviewer.user_id))) {
      await sendRequestSubmittedEmail({
        to: user.email,
        managerName: user.name || 'Team lead',
        employeeName: params.employeeName,
        projectName: params.projectName,
        leaveType: params.leaveType,
        startDate: params.startDate,
        endDate: params.endDate,
        requestId: params.requestId,
        projectSlug,
      });
    }
  }
}

export async function notifyRequestDecision(
  service: ServiceClient,
  params: {
    requestId: string;
    projectId: string;
    projectName: string;
    employeeUserId: string;
    leaveType: LeaveType;
    startDate: string;
    endDate: string;
    status: 'approved' | 'rejected';
    reason?: string;
  }
) {
  const { slug: projectSlug } = await getProjectSlugById(service, params.projectId);
  if (!projectSlug) return;

  const { data: employee } = await service
    .from('users')
    .select('name, email')
    .eq('id', params.employeeUserId)
    .maybeSingle();

  const dateRange = formatDateRange(params.startDate, params.endDate);

  await createInAppNotification(service, {
    userId: params.employeeUserId,
    type: params.status === 'approved' ? 'request_approved' : 'request_rejected',
    title:
      params.status === 'approved'
        ? `Your ${params.leaveType} request was approved`
        : `Your ${params.leaveType} request was not approved`,
    message: dateRange,
    link: projectPath(projectSlug, 'requests'),
  });

  if (!employee?.email || !(await shouldSendEmail(service, params.employeeUserId))) return;

  if (params.status === 'approved') {
    await sendRequestApprovedEmail({
      to: employee.email,
      employeeName: employee.name,
      employeeEmail: employee.email,
      projectName: params.projectName,
      leaveType: params.leaveType,
      startDate: params.startDate,
      endDate: params.endDate,
      requestId: params.requestId,
      projectSlug,
    });
  } else {
    await sendRequestRejectedEmail({
      to: employee.email,
      employeeName: employee.name,
      projectName: params.projectName,
      leaveType: params.leaveType,
      startDate: params.startDate,
      endDate: params.endDate,
      reason: params.reason,
      requestId: params.requestId,
      projectSlug,
    });
  }
}

export async function notifyRequestEdited(
  service: ServiceClient,
  params: {
    requestId: string;
    projectId: string;
    projectName: string;
    editorName: string;
    leaveType: LeaveType;
    startDate: string;
    endDate: string;
    /** Reviewers who already know — typically whoever made the edit, and the employee. */
    excludeUserIds?: string[];
  }
) {
  const { slug: projectSlug } = await getProjectSlugById(service, params.projectId);
  if (!projectSlug) return;

  const { data: reviewers } = await service
    .from('project_members')
    .select('user_id, users(name, email)')
    .eq('project_id', params.projectId)
    .in('role', ['admin', 'lead']);

  const dateRange = formatDateRange(params.startDate, params.endDate);
  const skip = new Set(params.excludeUserIds ?? []);

  for (const reviewer of reviewers || []) {
    if (skip.has(reviewer.user_id)) continue;
    const user = reviewer.users as { name?: string; email?: string } | null;
    await createInAppNotification(service, {
      userId: reviewer.user_id,
      type: 'request_edited',
      title: `Leave request updated in ${params.projectName}`,
      message: dateRange,
      link: projectPath(projectSlug, 'requests'),
    });

    if (user?.email && (await shouldSendEmail(service, reviewer.user_id))) {
      await sendRequestEditedEmail({
        to: user.email,
        recipientName: user.name || 'Team lead',
        editorName: params.editorName,
        projectName: params.projectName,
        leaveType: params.leaveType,
        startDate: params.startDate,
        endDate: params.endDate,
        requestId: params.requestId,
        projectSlug,
      });
    }
  }
}

/**
 * A reviewer moved the dates of someone else's request. Unlike notifyRequestEdited — which tells
 * reviewers that an employee changed something — this tells the employee, then keeps the rest of the
 * review team in the loop.
 */
export async function notifyRequestDatesChanged(
  service: ServiceClient,
  params: {
    requestId: string;
    projectId: string;
    projectName: string;
    employeeUserId: string;
    editorUserId: string;
    editorName: string;
    leaveType: LeaveType;
    previousStartDate: string;
    previousEndDate: string;
    startDate: string;
    endDate: string;
    previousWorkingDays: number;
    workingDays: number;
  }
) {
  const { slug: projectSlug } = await getProjectSlugById(service, params.projectId);
  if (!projectSlug) return;

  const { data: employee } = await service
    .from('users')
    .select('name, email')
    .eq('id', params.employeeUserId)
    .maybeSingle();

  const previousRange = formatDateRange(params.previousStartDate, params.previousEndDate);
  const newRange = formatDateRange(params.startDate, params.endDate);

  await createInAppNotification(service, {
    userId: params.employeeUserId,
    type: 'request_edited',
    title: `Your ${params.leaveType} leave was moved to new dates`,
    message: `${previousRange} → ${newRange}`,
    link: projectPath(projectSlug, 'requests'),
  });

  if (employee?.email && (await shouldSendEmail(service, params.employeeUserId))) {
    await sendRequestDatesChangedEmail({
      to: employee.email,
      employeeName: employee.name || 'there',
      editorName: params.editorName,
      projectName: params.projectName,
      leaveType: params.leaveType,
      previousStartDate: params.previousStartDate,
      previousEndDate: params.previousEndDate,
      startDate: params.startDate,
      endDate: params.endDate,
      previousWorkingDays: params.previousWorkingDays,
      workingDays: params.workingDays,
      requestId: params.requestId,
      projectSlug,
    });
  }

  await notifyRequestEdited(service, {
    requestId: params.requestId,
    projectId: params.projectId,
    projectName: params.projectName,
    editorName: params.editorName,
    leaveType: params.leaveType,
    startDate: params.startDate,
    endDate: params.endDate,
    excludeUserIds: [params.editorUserId, params.employeeUserId],
  });
}

/**
 * A pending or approved request was cancelled. Tells the project's leads/admins (email only for
 * approved leave) and, when a reviewer cancelled it, the employee. See planCancellationNotices.
 * Uses the `request_edited` notification type so no enum migration is needed.
 */
export async function notifyRequestCancelled(
  service: ServiceClient,
  params: {
    requestId: string;
    projectId: string;
    employeeUserId: string;
    cancelledByUserId: string;
    leaveType: LeaveType;
    startDate: string;
    endDate: string;
    workingDays: number;
    previousStatus: string;
  }
) {
  if (params.previousStatus !== 'approved' && params.previousStatus !== 'pending') return;
  const wasApproved = params.previousStatus === 'approved';

  const [{ data: project }, { data: people }, { data: reviewers }] = await Promise.all([
    service.from('projects').select('name, slug').eq('id', params.projectId).maybeSingle(),
    service
      .from('users')
      .select('id, name, email')
      .in('id', Array.from(new Set([params.employeeUserId, params.cancelledByUserId]))),
    service
      .from('project_members')
      .select('user_id, users(name, email)')
      .eq('project_id', params.projectId)
      .in('role', ['admin', 'lead']),
  ]);
  if (!project?.slug) return;

  const byId = new Map((people ?? []).map((person: { id: string; name: string; email: string }) => [person.id, person]));
  const employee = byId.get(params.employeeUserId);
  const canceller = byId.get(params.cancelledByUserId);
  const employeeName = employee?.name || 'An employee';
  const cancelledByName = canceller?.name || 'A reviewer';
  const cancelledByEmployee = params.cancelledByUserId === params.employeeUserId;

  const contacts = new Map<string, { name?: string; email?: string }>();
  for (const reviewer of reviewers || []) {
    contacts.set(reviewer.user_id, (reviewer.users as { name?: string; email?: string } | null) ?? {});
  }
  if (employee) contacts.set(employee.id, { name: employee.name, email: employee.email });

  const notices = planCancellationNotices({
    employeeUserId: params.employeeUserId,
    cancelledByUserId: params.cancelledByUserId,
    wasApproved,
    reviewerUserIds: (reviewers || []).map((reviewer: { user_id: string }) => reviewer.user_id),
  });

  const dateRange = formatDateRange(params.startDate, params.endDate);
  const link = projectPath(project.slug, 'requests');

  for (const notice of notices) {
    const toEmployee = notice.audience === 'employee';
    const title = toEmployee
      ? `Your ${params.leaveType} leave was cancelled by ${cancelledByName}`
      : cancelledByEmployee
        ? wasApproved
          ? `${employeeName} cancelled approved ${params.leaveType} leave`
          : `${employeeName} withdrew a ${params.leaveType} request`
        : `${cancelledByName} cancelled ${employeeName}'s ${params.leaveType} leave`;

    await createInAppNotification(service, {
      userId: notice.userId,
      type: 'request_edited',
      title,
      message: `${dateRange} · ${params.workingDays} working day${params.workingDays === 1 ? '' : 's'}`,
      link,
    });

    const contact = contacts.get(notice.userId);
    if (!notice.email || !contact?.email || !(await shouldSendEmail(service, notice.userId))) continue;

    await sendRequestCancelledEmail({
      to: contact.email,
      recipientName: contact.name || (toEmployee ? employeeName : 'Team lead'),
      employeeName,
      cancelledByName,
      cancelledByEmployee,
      toEmployee,
      projectName: project.name,
      leaveType: params.leaveType,
      startDate: params.startDate,
      endDate: params.endDate,
      workingDays: params.workingDays,
      wasApproved,
      projectSlug: project.slug,
    });
  }
}
