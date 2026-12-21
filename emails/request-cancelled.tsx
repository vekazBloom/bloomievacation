import { EmailCallout, EmailDetails, EmailLayout } from './components/email-layout';

export type RequestCancelledEmailProps = {
  recipientName: string;
  employeeName: string;
  cancelledByName: string;
  /** True when the employee cancelled their own leave (not a reviewer). */
  cancelledByEmployee: boolean;
  /** True when the email goes to the employee whose leave a reviewer cancelled. */
  toEmployee: boolean;
  projectName: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  workingDays: number;
  wasApproved: boolean;
  requestUrl: string;
};

export function RequestCancelledEmail({
  recipientName,
  employeeName,
  cancelledByName,
  cancelledByEmployee,
  toEmployee,
  projectName,
  leaveType,
  startDate,
  endDate,
  workingDays,
  wasApproved,
  requestUrl,
}: RequestCancelledEmailProps) {
  const what = wasApproved ? `approved ${leaveType} leave` : `pending ${leaveType} request`;
  const intro = toEmployee
    ? `Hi ${recipientName}, ${cancelledByName} cancelled your ${what} in ${projectName}.`
    : cancelledByEmployee
      ? `Hi ${recipientName}, ${employeeName} cancelled their ${what} in ${projectName}.`
      : `Hi ${recipientName}, ${cancelledByName} cancelled ${employeeName}'s ${what} in ${projectName}.`;
  const dayWord = workingDays === 1 ? 'working day' : 'working days';

  return (
    <EmailLayout
      preview={intro.replace(/^Hi [^,]+, /, '')}
      title={wasApproved ? 'Approved leave was cancelled' : 'A leave request was withdrawn'}
      intro={intro}
      ctaLabel="View requests"
      ctaUrl={requestUrl}
      footerNote={toEmployee ? 'If this looks wrong, reply to your team lead.' : undefined}
    >
      <EmailCallout tone={wasApproved ? 'warning' : 'neutral'}>
        {toEmployee
          ? wasApproved
            ? `${workingDays} ${dayWord} went back to your balance.`
            : 'This request will not be reviewed.'
          : wasApproved
            ? `${employeeName} is no longer away on these dates. ${workingDays} ${dayWord} went back to their balance.`
            : 'Nothing is waiting for your review on this request anymore.'}
      </EmailCallout>
      <EmailDetails
        rows={[
          { label: 'Employee', value: employeeName },
          { label: 'Project', value: projectName },
          { label: 'Leave type', value: leaveType },
          { label: 'From', value: startDate },
          { label: 'To', value: endDate },
          { label: 'Working days', value: String(workingDays) },
          { label: 'Cancelled by', value: cancelledByName },
        ]}
      />
    </EmailLayout>
  );
}
