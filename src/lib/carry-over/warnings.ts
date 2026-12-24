import { sendCarryOverWarningEmail } from '@/lib/email/send';
import { shouldSendEmail } from '@/lib/email/preferences';
import { projectPath } from '@/lib/projects/paths';
import { createInAppNotification } from '@/lib/notifications/in-app';
import { getCarryOverRemainingForMembers } from '@/lib/carry-over/remaining';
import { isoDate, nextReset } from '@/lib/carry-over/schedule';
import type { AppSupabase } from '@/lib/supabase/app-client';

const WARNING_DAYS = 14;

export async function sendCarryOverWarnings(service: AppSupabase, today = new Date()) {
  const { data: projects, error } = await service
    .from('projects')
    .select(
      'id, slug, name, year_reset_month, year_reset_day, carry_over_policy, annual_accrual_month, annual_accrual_day'
    )
    .eq('is_archived', false);
  if (error) throw new Error(`Could not load projects: ${error.message}`);

  let warningsSent = 0;

  for (const project of projects || []) {
    if (project.carry_over_policy !== 'ask') continue;
    const { daysUntil, closingYear: year } = nextReset(project, isoDate(today));
    if (daysUntil !== WARNING_DAYS) continue;

    const { data: members } = await service
      .from('project_members')
      .select('user_id, annual_leave_total, annual_leave_used, annual_leave_carried_over, users(name, email)')
      .eq('project_id', project.id);

    const carryOver = await getCarryOverRemainingForMembers(service, year, members || []);
    if (!carryOver.ok) {
      console.error('sendCarryOverWarnings balances', project.id, carryOver.error);
      continue;
    }

    for (const member of members || []) {
      const remaining = carryOver.remaining.get(member.user_id) ?? 0;
      if (remaining <= 0) continue;

      const { data: decision } = await service
        .from('carry_over_decisions')
        .select('decision')
        .eq('project_id', project.id)
        .eq('user_id', member.user_id)
        .eq('year', year)
        .maybeSingle();

      if (decision?.decision) continue;

      const user = member.users as { name?: string; email?: string } | null;
      await createInAppNotification(service, {
        userId: member.user_id,
        type: 'carry_over_warning',
        title: 'Annual leave carry-over decision needed',
        message: `${remaining} day(s) from ${year} are left. Decide before the reset in ${WARNING_DAYS} days.`,
        link: projectPath(project.slug, 'carry-over'),
      });

      if (user?.email && (await shouldSendEmail(service, member.user_id))) {
        await sendCarryOverWarningEmail({
          to: user.email,
          employeeName: user.name || 'Team member',
          projectName: project.name,
          daysRemaining: remaining,
          year,
          projectSlug: project.slug,
        });
        warningsSent += 1;
      }
    }
  }

  return { warningsSent };
}
