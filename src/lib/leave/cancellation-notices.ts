/**
 * Who hears about a cancelled leave request, and how. Pure so it can be unit tested.
 *
 * - Project leads/admins always get an in-app notice; an email only when approved leave was
 *   cancelled (a withdrawn pending request just disappears from their queue).
 * - When a reviewer cancels someone else's request, the employee gets an in-app notice and email.
 * - Nobody is told about their own action.
 */
export type CancellationNotice = {
  userId: string;
  audience: 'reviewer' | 'employee';
  email: boolean;
};

export function planCancellationNotices(params: {
  employeeUserId: string;
  cancelledByUserId: string;
  wasApproved: boolean;
  reviewerUserIds: string[];
}): CancellationNotice[] {
  const notices: CancellationNotice[] = [];
  const seen = new Set<string>([params.cancelledByUserId]);

  if (!seen.has(params.employeeUserId)) {
    notices.push({ userId: params.employeeUserId, audience: 'employee', email: true });
  }
  seen.add(params.employeeUserId);

  for (const userId of params.reviewerUserIds) {
    if (seen.has(userId)) continue;
    seen.add(userId);
    notices.push({ userId, audience: 'reviewer', email: params.wasApproved });
  }

  return notices;
}
