-- ============================================================================
-- Leave counters: PREVIEW (read-only — changes nothing)
--
-- Lists every stored "used days" counter that differs from what the approved
-- leave requests say. Run this first; if the differences look right, run
-- recompute_leave_counters.sql. The rules are documented there.
-- ============================================================================

WITH last_reset AS (
  -- Most recent year-reset date per project (year_reset_month/day, clamped to month length).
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
diffs AS (
  SELECT u.email, 'all projects (global)' AS scope, c.counter, c.stored, c.expected
  FROM public.user_leave_balances b
  JOIN user_expected e ON e.user_id = b.user_id
  JOIN public.users u ON u.id = b.user_id
  CROSS JOIN LATERAL (VALUES
    ('annual_leave_used', b.annual_leave_used, e.annual),
    ('sick_leave_used', b.sick_leave_used, e.sick),
    ('religious_leave_used', b.religious_leave_used, e.religious)
  ) AS c(counter, stored, expected)

  UNION ALL

  SELECT u.email, p.name || ' (since ' || to_char(lr.since, 'YYYY-MM-DD') || ' for annual)', c.counter, c.stored, c.expected
  FROM public.project_members pm
  JOIN member_expected e ON e.id = pm.id
  JOIN public.users u ON u.id = pm.user_id
  JOIN public.projects p ON p.id = pm.project_id
  JOIN last_reset lr ON lr.project_id = pm.project_id
  CROSS JOIN LATERAL (VALUES
    ('annual_leave_used', pm.annual_leave_used, e.annual),
    ('sick_leave_used', pm.sick_leave_used, e.sick),
    ('religious_leave_used', pm.religious_leave_used, e.religious)
  ) AS c(counter, stored, expected)
)
SELECT
  email,
  scope,
  counter,
  COALESCE(stored, 0) AS stored,
  expected,
  expected - COALESCE(stored, 0) AS change
FROM diffs
WHERE COALESCE(stored, 0) IS DISTINCT FROM expected
ORDER BY email, scope, counter;
