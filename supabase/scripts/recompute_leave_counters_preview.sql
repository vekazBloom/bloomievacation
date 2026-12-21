-- ============================================================================
-- Leave counters: PREVIEW (read-only — changes nothing)
--
-- Lists every global "used days" counter (user_leave_balances) that differs
-- from what the approved leave requests say. Run this first; if the
-- differences look right, run recompute_leave_counters.sql, which changes
-- exactly these rows. Project counters (project_members) are left to the
-- yearly reset; see recompute_leave_counters.sql for why.
-- ============================================================================

WITH approved AS (
  SELECT lr.user_id, lr.type, lr.working_days_count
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
diffs AS (
  SELECT u.email, c.counter, c.stored, c.expected
  FROM public.user_leave_balances b
  JOIN user_expected e ON e.user_id = b.user_id
  JOIN public.users u ON u.id = b.user_id
  CROSS JOIN LATERAL (VALUES
    ('annual_leave_used', b.annual_leave_used, e.annual),
    ('sick_leave_used', b.sick_leave_used, e.sick),
    ('religious_leave_used', b.religious_leave_used, e.religious)
  ) AS c(counter, stored, expected)
)
SELECT
  email,
  counter,
  COALESCE(stored, 0) AS stored,
  expected,
  expected - COALESCE(stored, 0) AS change
FROM diffs
WHERE COALESCE(stored, 0) IS DISTINCT FROM expected
ORDER BY email, counter;
