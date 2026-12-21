import assert from 'node:assert/strict';
import test from 'node:test';
import { planCancellationNotices } from '../src/lib/leave/cancellation-notices';

test('employee cancels approved leave: every reviewer gets in-app + email, employee nothing', () => {
  assert.deepEqual(
    planCancellationNotices({
      employeeUserId: 'emp',
      cancelledByUserId: 'emp',
      wasApproved: true,
      reviewerUserIds: ['lead', 'admin'],
    }),
    [
      { userId: 'lead', audience: 'reviewer', email: true },
      { userId: 'admin', audience: 'reviewer', email: true },
    ]
  );
});

test('employee withdraws a pending request: reviewers get in-app only', () => {
  assert.deepEqual(
    planCancellationNotices({
      employeeUserId: 'emp',
      cancelledByUserId: 'emp',
      wasApproved: false,
      reviewerUserIds: ['lead'],
    }),
    [{ userId: 'lead', audience: 'reviewer', email: false }]
  );
});

test('a lead cancels someone else: employee is told, the acting lead is not', () => {
  assert.deepEqual(
    planCancellationNotices({
      employeeUserId: 'emp',
      cancelledByUserId: 'lead',
      wasApproved: true,
      reviewerUserIds: ['lead', 'admin'],
    }),
    [
      { userId: 'emp', audience: 'employee', email: true },
      { userId: 'admin', audience: 'reviewer', email: true },
    ]
  );
});

test('a lead cancelling their own leave is not notified as a reviewer, and duplicates collapse', () => {
  assert.deepEqual(
    planCancellationNotices({
      employeeUserId: 'lead',
      cancelledByUserId: 'lead',
      wasApproved: true,
      reviewerUserIds: ['lead', 'admin', 'admin'],
    }),
    [{ userId: 'admin', audience: 'reviewer', email: true }]
  );
});

test('a project with no other reviewers produces no notices', () => {
  assert.deepEqual(
    planCancellationNotices({ employeeUserId: 'emp', cancelledByUserId: 'emp', wasApproved: true, reviewerUserIds: [] }),
    []
  );
});
