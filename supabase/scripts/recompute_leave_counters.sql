-- ============================================================================
-- Leave counters: RECOMPUTE from approved requests
--
-- Run recompute_leave_counters_preview.sql first to see what will change.
--
-- The *_used counters are only ever moved by the sync_leave_balance trigger
-- (+days on approval, −days when an approved request is cancelled, rejected,
-- edited or deleted), so over time they drift from the real requests. This
-- resets every counter to what the approved requests say, using the same rules
-- the trigger and the yearly reset follow:
--
--   user_leave_balances (global, never reset):
--     *_used = all approved working days of that type for the person.
--
--   project_members (per project pool):
--     sick_leave_used, religious_leave_used
--       = all approved days charged to this pool
--         (COALESCE(balance_project_id, project_id) = the project), never reset.
--     annual_leave_used
--       = approved annual days charged to this project that start on or after
--         the project's most recent year-reset date (year_reset_month/day) —
--         what the counter holds when the yearly reset runs on schedule.
--
-- Totals (*_total, annual_leave_carried_over), annual funds and allocations are
-- not touched, so no other trigger fires. It is one statement, so it either
-- applies completely or not at all, and it is safe to run again (rows that
-- already match are left alone). It returns how many rows it changed.
-- ============================================================================

WITH last_reset AS (
  SELECT
    p.id AS project_id,
    CASE WHEN r.this_year <= CURRENT_DATE THEN r.this_year ELSE r.prev_year END AS since
  FROM public.projects p
  CROSS JOIN LATERAL (
    SELECT
      make_date(v.y, v.m, LEAST(v.d, EXTRACT(DAY FROM make_date(v.y, v.m, 1) + INTERVAL '1 month - 1 day')::int)) AS this_year,
      make_date(v.y - 1, v.m, LEAST(v.d, EXTRACT(DAY FROM make_date(v.y - 1, v.m, 1) + INTERVAL '1 month - 1 day')::int)) AS prev_year
    FROM (
      SELECT
        EXTRACT(YEAR FROM CURRENT_DATE)::int AS y,
        COALESCE(p.year_reset_month, 1) AS m,
        COALESCE(p.year_reset_day, 1) AS d
    ) v
  ) r
),
approved AS (
  SELECT
    lr.user_id,
    COALESCE(lr.balance_project_id, lr.project_id) AS pool_project_id,
    lr.type,
    lr.start_date,
    lr.working_days_count
  FROM public.leave_requests lr
  WHERE lr.status = 'approved'
),
user_expected AS (
  SELECT
    b.user_id,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'annual'), 0) AS annual,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'sick'), 0) AS sick,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'religious'), 0) AS religious
  FROM public.user_leave_balances b
  LEFT JOIN approved a ON a.user_id = b.user_id
  GROUP BY b.user_id
),
member_expected AS (
  SELECT
    pm.id,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'annual' AND a.start_date >= lr.since), 0) AS annual,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'sick'), 0) AS sick,
    COALESCE(SUM(a.working_days_count) FILTER (WHERE a.type = 'religious'), 0) AS religious
  FROM public.project_members pm
  JOIN last_reset lr ON lr.project_id = pm.project_id
  LEFT JOIN approved a ON a.user_id = pm.user_id AND a.pool_project_id = pm.project_id
  GROUP BY pm.id
),
fixed_global AS (
  UPDATE public.user_leave_balances b
  SET
    annual_leave_used = e.annual,
    sick_leave_used = e.sick,
    religious_leave_used = e.religious
  FROM user_expected e
  WHERE e.user_id = b.user_id
    AND (
      COALESCE(b.annual_leave_used, 0) IS DISTINCT FROM e.annual
      OR COALESCE(b.sick_leave_used, 0) IS DISTINCT FROM e.sick
      OR COALESCE(b.religious_leave_used, 0) IS DISTINCT FROM e.religious
    )
  RETURNING b.user_id
),
fixed_members AS (
  UPDATE public.project_members pm
  SET
    annual_leave_used = e.annual,
    sick_leave_used = e.sick,
    religious_leave_used = e.religious
  FROM member_expected e
  WHERE e.id = pm.id
    AND (
      COALESCE(pm.annual_leave_used, 0) IS DISTINCT FROM e.annual
      OR COALESCE(pm.sick_leave_used, 0) IS DISTINCT FROM e.sick
      OR COALESCE(pm.religious_leave_used, 0) IS DISTINCT FROM e.religious
    )
  RETURNING pm.id
)
SELECT
  (SELECT COUNT(*) FROM fixed_global) AS people_fixed,
  (SELECT COUNT(*) FROM fixed_members) AS project_memberships_fixed;
