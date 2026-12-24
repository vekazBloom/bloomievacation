import { dueClosing, dueOpening, type ProjectYearDates } from '@/lib/carry-over/schedule';
import type { AppSupabase } from '@/lib/supabase/app-client';

type ProjectRow = ProjectYearDates & { id: string; name: string };

export type YearStep = {
  step: 'open' | 'close';
  project: string;
  /** The database's report: fund year, and per member what was (or would be) done. */
  report?: {
    status: string;
    year: number;
    fund?: string;
    members: { userId: string; status: string; days: number | null }[];
  };
  error?: string;
};

/**
 * Opens the new year's funds and closes the old year for every project whose date has come. Meant to
 * run daily. The rules and the writes are in the database (039_annual_year_reset.sql), one
 * transaction per project and step, so a failure leaves nothing half done and the next run finishes.
 */
export async function runYearReset(
  service: AppSupabase,
  { today, dryRun }: { today: string; dryRun: boolean }
) {
  const { data, error } = await service
    .from('projects')
    .select(
      'id, name, year_reset_month, year_reset_day, annual_accrual_month, annual_accrual_day'
    )
    .eq('is_archived', false)
    .order('id');
  if (error) throw new Error(`Could not load projects: ${error.message}`);
  const projects = (data || []) as ProjectRow[];

  const steps: YearStep[] = [];
  async function run(
    step: YearStep['step'],
    project: ProjectRow,
    fn: string,
    args: Record<string, unknown>
  ) {
    const result = await service.rpc(fn, { p_project_id: project.id, p_dry_run: dryRun, ...args });
    steps.push(
      result.error
        ? { step, project: project.name, error: result.error.message }
        : { step, project: project.name, report: result.data as YearStep['report'] }
    );
  }

  // Every fund opens before any year closes: carried-over days need a fund to go to.
  for (const project of projects) {
    const due = dueOpening(project, today);
    if (!due) continue;
    await run('open', project, 'open_annual_year', {
      p_year: due.year,
      p_accrual_date: due.accrualDate,
    });
  }
  for (const project of projects) {
    const due = dueClosing(project, today);
    if (due) await run('close', project, 'close_annual_year', { p_year: due.year });
  }

  return {
    ok: steps.every((step) => !step.error && step.report?.status === 'ok'),
    date: today,
    dryRun,
    steps,
  };
}
