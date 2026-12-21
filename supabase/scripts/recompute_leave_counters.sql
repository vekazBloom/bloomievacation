-- ============================================================================
-- Leave counters: RECOMPUTE the global "used days" counters from approved requests
--
-- Run recompute_leave_counters_preview.sql first to see what will change.
--
-- The *_used counters are only ever moved by the sync_leave_balance trigger
-- (+days on approval, −days when an approved request is cancelled, rejected,
-- edited or deleted). Older data (before the trigger covered every change)
-- left some of the global counters too high. This sets them back to what the
-- approved requests say:
--
--   user_leave_balances (global, never reset):
--     annual_leave_used, sick_leave_used, religious_leave_used
--       = all approved working days of that type for the person.
--
-- project_members counters are NOT touched. Their annual_leave_used belongs to
-- the yearly reset: runYearResetForProject reads it to work out how many days
-- carry over, then zeroes it and opens the new year's fund. Rewriting it here
-- would do half of a reset without the carry-over.
--
-- Totals (*_total, annual_leave_carried_over), annual funds and allocations are
-- not touched, so no other trigger fires. It is one statement, so it either
-- applies completely or not at all, and it is safe to run again (rows that
-- already match are left alone). It returns how many people it changed.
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
)
SELECT (SELECT COUNT(*) FROM fixed_global) AS people_fixed;
