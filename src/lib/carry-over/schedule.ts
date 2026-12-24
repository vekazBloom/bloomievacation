/** The project fields that decide when a new annual fund opens and when the old year closes. */
export type ProjectYearDates = {
  annual_accrual_month: number | null;
  annual_accrual_day: number | null;
  year_reset_month: number | null;
  year_reset_day: number | null;
};

/**
 * How long after its date a missed step is still done. Long enough to survive a job that failed for
 * a few days, short enough that turning the job on does not process dates from months ago.
 */
export const CATCH_UP_DAYS = 31;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Calendar date in UTC, the same day the cron job runs on. */
export function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function daysBetween(fromIso: string, toIso: string) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS);
}

/** month/day in `year`; a day the month does not have (31 June) becomes its last day. */
function dateInYear(year: number, month: number | null, day: number | null) {
  const m = month || 1;
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return isoDate(new Date(Date.UTC(year, m - 1, Math.min(day || 1, lastDay))));
}

/** The last time month/day came around, today included. */
function latestOccurrence(month: number | null, day: number | null, today: string) {
  const year = Number(today.slice(0, 4));
  const thisYear = dateInYear(year, month, day);
  return thisYear <= today ? thisYear : dateInYear(year - 1, month, day);
}

function latestAccrual(project: ProjectYearDates, today: string) {
  return latestOccurrence(project.annual_accrual_month, project.annual_accrual_day, today);
}

/** The year a reset on `resetDate` closes: the one before the fund that is open by then. */
function closingYearAt(project: ProjectYearDates, resetDate: string) {
  return Number(latestAccrual(project, resetDate).slice(0, 4)) - 1;
}

/** The fund year to open today, or null when its date is further back than the catch-up window. */
export function dueOpening(project: ProjectYearDates, today: string) {
  const accrualDate = latestAccrual(project, today);
  if (daysBetween(accrualDate, today) > CATCH_UP_DAYS) return null;
  return { year: Number(accrualDate.slice(0, 4)), accrualDate };
}

/** The year to close today, or null. */
export function dueClosing(project: ProjectYearDates, today: string) {
  const resetDate = latestOccurrence(project.year_reset_month, project.year_reset_day, today);
  if (daysBetween(resetDate, today) > CATCH_UP_DAYS) return null;
  return { year: closingYearAt(project, resetDate), resetDate };
}

/** The next reset, today included, and the year whose leftover days it settles. */
export function nextReset(project: ProjectYearDates, today: string) {
  const year = Number(today.slice(0, 4));
  let resetDate = dateInYear(year, project.year_reset_month, project.year_reset_day);
  if (resetDate < today) {
    resetDate = dateInYear(year + 1, project.year_reset_month, project.year_reset_day);
  }
  return {
    resetDate,
    daysUntil: daysBetween(today, resetDate),
    closingYear: closingYearAt(project, resetDate),
  };
}
