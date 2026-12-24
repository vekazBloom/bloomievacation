-- Year reset, in two separate steps, each one transaction (see docs/ANNUAL_ENTITLEMENTS.md):
--   open_annual_year()  on the accrual date: every member gets the new year's fund.
--   close_annual_year() on the reset date: what is left in the old year's fund is moved to the new
--                       one or given up, as the person decided.
-- Called by /api/cron/year-reset. Both take p_dry_run (default TRUE): it returns the same report
-- and writes nothing. Both are safe to run again.
--
-- The change is additive. Only /api/cron/year-reset calls these functions: until this has run, a
-- step that is due there fails (500) and changes nothing. Everything else works as before.

-- One row per person and closed year. It is what makes closing happen once: a person on two
-- projects, or a job that runs twice, must not get the days twice.
CREATE TABLE IF NOT EXISTS public.annual_year_closings (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  year INT NOT NULL,
  project_id UUID REFERENCES public.projects(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('transferred', 'lost')),
  days NUMERIC(5,1) NOT NULL CHECK (days > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, year)
);

-- Server only: no policies, so only the service role reads or writes it.
ALTER TABLE public.annual_year_closings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.annual_year_closings FROM anon, authenticated;
GRANT ALL ON public.annual_year_closings TO service_role;

-- ----------------------------------------------------------------------------
-- Open year p_year for the members of a project.
--
-- The fund comes from the global template for that year (annual_fund_definitions.grant_year), so
-- someone on several projects shares one fund, as with funds assigned by hand. No template: nothing
-- is changed and the report says so.
--
-- The person's 'legacy_migration' row is the fund that follows annual_leave_total (trigger
-- sync_legacy_grant_days_allocated). It moves on to the new year; the old year's row becomes a plain
-- 'grant', so later edits of the total no longer change a past year.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.open_annual_year(
  p_project_id UUID,
  p_year INT,
  p_accrual_date DATE,
  p_dry_run BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_def public.annual_fund_definitions%ROWTYPE;
  v_user UUID;
  v_days NUMERIC;
  v_adopted NUMERIC;
  v_status TEXT;
  v_members JSONB := '[]'::JSONB;
  v_membership RECORD;
BEGIN
  SELECT * INTO v_def
  FROM public.annual_fund_definitions
  WHERE grant_year = p_year
  ORDER BY sort_order, label
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'no_fund_template', 'year', p_year, 'members', v_members);
  END IF;

  FOR v_user IN
    SELECT user_id FROM public.project_members WHERE project_id = p_project_id ORDER BY user_id
  LOOP
    -- One reset at a time per person (they may be on another project that is being reset too).
    PERFORM pg_advisory_xact_lock(hashtextextended('annual-year:' || v_user::TEXT, 0));
    v_days := NULL;

    -- Days an admin already put on this year's fund by hand win over the yearly total.
    SELECT MAX(days_allocated) INTO v_adopted
    FROM public.annual_entitlement_grants
    WHERE user_id = v_user AND definition_id = v_def.id;

    IF EXISTS (
      SELECT 1 FROM public.annual_entitlement_grants
      WHERE user_id = v_user AND grant_year = p_year AND source = 'legacy_migration'
    ) THEN
      v_status := 'already_open';
    ELSIF EXISTS (
      -- A fund for this year without a template would be counted next to the new one.
      SELECT 1 FROM public.annual_entitlement_grants
      WHERE user_id = v_user AND grant_year = p_year AND definition_id IS NULL
    ) THEN
      v_status := 'needs_review';
    ELSIF COALESCE(v_adopted, 0) = 0 AND (
      SELECT MIN(joined_at) FROM public.project_members WHERE user_id = v_user
    )::DATE >= p_accrual_date THEN
      -- Their first fund is already for this year.
      v_status := 'joined_this_year';
    ELSE
      IF COALESCE(v_adopted, 0) > 0 THEN
        v_status := 'kept_existing_days';
        v_days := v_adopted;
      ELSE
        v_status := 'opened';
        -- The yearly total shown and edited on Manage members. When the person's projects differ, the
        -- highest one counts, as it does for the fund itself.
        SELECT COALESCE(MAX(pm.annual_leave_total), 0) INTO v_days
        FROM public.project_members pm
        JOIN public.projects p ON p.id = pm.project_id
        WHERE pm.user_id = v_user AND p.is_archived IS NOT TRUE;
      END IF;

      IF NOT p_dry_run THEN
        -- Older funds: the undated "Legacy" one becomes last year's, open-ended ones end before this
        -- year starts. Extra funds from an undated template are undated on purpose: left alone.
        UPDATE public.annual_entitlement_grants
        SET grant_year = COALESCE(grant_year, p_year - 1),
            valid_to = COALESCE(valid_to, GREATEST(valid_from, p_accrual_date - 1))
        WHERE user_id = v_user
          AND (
            grant_year < p_year
            OR (grant_year IS NULL AND (source = 'legacy_migration' OR definition_id IS NULL))
          );

        UPDATE public.annual_entitlement_grants
        SET source = 'grant'
        WHERE user_id = v_user AND source = 'legacy_migration';

        -- No legacy row exists now, so the sync trigger has nothing to change here. The total is a
        -- whole number; half days go to carried_over (a fund is always total + carried_over).
        UPDATE public.project_members pm
        SET annual_leave_total = FLOOR(v_days),
            annual_leave_carried_over = v_days - FLOOR(v_days),
            annual_leave_used = COALESCE((
              SELECT SUM(lr.working_days_count)
              FROM public.leave_requests lr
              WHERE lr.user_id = pm.user_id
                AND COALESCE(lr.balance_project_id, lr.project_id) = pm.project_id
                AND lr.type = 'annual'
                AND lr.status = 'approved'
                AND lr.start_date >= p_accrual_date
            ), 0)
        WHERE pm.user_id = v_user;

        UPDATE public.user_leave_balances
        SET annual_leave_total = FLOOR(v_days), annual_leave_carried_over = v_days - FLOOR(v_days)
        WHERE user_id = v_user;

        FOR v_membership IN
          SELECT project_id FROM public.project_members WHERE user_id = v_user
        LOOP
          UPDATE public.annual_entitlement_grants
          SET source = 'legacy_migration', days_allocated = v_days
          WHERE id = (
            SELECT id FROM public.annual_entitlement_grants
            WHERE user_id = v_user
              AND project_id = v_membership.project_id
              AND definition_id = v_def.id
            ORDER BY created_at, id
            LIMIT 1
          );

          IF NOT FOUND THEN
            INSERT INTO public.annual_entitlement_grants (
              project_id, user_id, grant_year, label, days_allocated,
              valid_from, valid_to, source, definition_id
            ) VALUES (
              v_membership.project_id, v_user, p_year, v_def.label, v_days,
              v_def.valid_from, v_def.valid_to, 'legacy_migration', v_def.id
            );
          END IF;
        END LOOP;

        INSERT INTO public.user_annual_fund_definition_assignments (user_id, definition_id)
        VALUES (v_user, v_def.id)
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;

    v_members := v_members || jsonb_build_object('userId', v_user, 'status', v_status, 'days', v_days);
  END LOOP;

  -- Saving a member on Manage members points their legacy row at the first of their templates by
  -- sort order, so the current year has to come first or that save would relabel it as last year's.
  IF NOT p_dry_run AND EXISTS (
    SELECT 1 FROM public.annual_fund_definitions
    WHERE id <> v_def.id AND sort_order <= v_def.sort_order
  ) THEN
    UPDATE public.annual_fund_definitions
    SET sort_order = (SELECT MIN(sort_order) - 1 FROM public.annual_fund_definitions)
    WHERE id = v_def.id;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'year', p_year, 'fund', v_def.label, 'members', v_members);
END;
$$;

-- ----------------------------------------------------------------------------
-- Close year p_year for the members of a project.
--
-- Left = allocated − approved − pending days, over the person's funds for that year. The amount is
-- worked out here, not taken from the decision row: leave may have been booked since.
--   transferred: the days are MOVED. The old fund shrinks to what was used, the new one grows
--                through annual_leave_carried_over, so no day exists twice.
--   lost:        the old fund shrinks to what was used.
--   undecided:   (policy 'ask' and no decision) nothing is changed; it is only reported.
-- Funds are shared across projects, so the person's latest decision on any project counts, and
-- without one the policies of all their projects do.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.close_annual_year(
  p_project_id UUID,
  p_year INT,
  p_dry_run BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user UUID;
  v_left NUMERIC;
  v_outcome TEXT;
  v_status TEXT;
  v_new_fund_open BOOLEAN;
  v_members JSONB := '[]'::JSONB;
BEGIN
  FOR v_user IN
    SELECT user_id FROM public.project_members WHERE project_id = p_project_id ORDER BY user_id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('annual-year:' || v_user::TEXT, 0));
    IF NOT p_dry_run THEN
      -- A booking locks the fund it is charged to (foreign key), so it waits for this or is counted.
      PERFORM 1 FROM public.annual_entitlement_grants WHERE user_id = v_user FOR UPDATE;
    END IF;
    v_left := NULL;

    v_new_fund_open := EXISTS (
      SELECT 1 FROM public.annual_entitlement_grants
      WHERE user_id = v_user AND grant_year = p_year + 1 AND source = 'legacy_migration'
    );

    IF EXISTS (
      SELECT 1 FROM public.annual_year_closings WHERE user_id = v_user AND year = p_year
    ) THEN
      v_status := 'already_closed';
    ELSIF EXISTS (
      -- Not charged to any fund, so what is left cannot be trusted.
      SELECT 1 FROM public.leave_requests lr
      WHERE lr.user_id = v_user
        AND lr.type = 'annual'
        AND lr.status IN ('pending', 'approved')
        AND EXTRACT(YEAR FROM lr.start_date) = p_year
        AND NOT EXISTS (
          SELECT 1 FROM public.leave_request_grant_allocations a WHERE a.leave_request_id = lr.id
        )
    ) THEN
      v_status := 'needs_review';
    ELSE
      -- One pool per template: rows on several projects are the same days, not more of them.
      SELECT COALESCE(SUM(GREATEST(0, pool.days - pool.reserved)), 0) INTO v_left
      FROM (
        SELECT
          MAX(g.days_allocated) AS days,
          COALESCE(SUM((
            SELECT SUM(a.working_days)
            FROM public.leave_request_grant_allocations a
            JOIN public.leave_requests lr ON lr.id = a.leave_request_id
            WHERE a.grant_id = g.id AND lr.status IN ('pending', 'approved')
          )), 0) AS reserved
        FROM public.annual_entitlement_grants g
        WHERE g.user_id = v_user
          AND (
            g.grant_year = p_year
            -- Only in a preview: opening the new year gives these funds their year.
            OR (
              g.grant_year IS NULL AND NOT v_new_fund_open
              AND (g.source = 'legacy_migration' OR g.definition_id IS NULL)
            )
          )
        GROUP BY COALESCE(g.definition_id, g.id)
      ) pool;

      SELECT d.decision INTO v_outcome
      FROM public.carry_over_decisions d
      WHERE d.user_id = v_user AND d.year = p_year AND d.decision IN ('transferred', 'lost')
      ORDER BY d.decided_at DESC NULLS LAST
      LIMIT 1;

      IF v_outcome IS NULL THEN
        -- No decision, so the policy. Days are only given up when all the person's projects say so.
        SELECT CASE
          WHEN BOOL_OR(p.carry_over_policy = 'auto_transfer') THEN 'transferred'
          WHEN BOOL_AND(COALESCE(p.carry_over_policy = 'auto_lose', FALSE)) THEN 'lost'
        END INTO v_outcome
        FROM public.project_members pm
        JOIN public.projects p ON p.id = pm.project_id
        WHERE pm.user_id = v_user AND p.is_archived IS NOT TRUE;
      END IF;

      IF v_left = 0 THEN
        v_status := 'nothing_left';
      ELSIF v_outcome IS NULL THEN
        v_status := 'undecided';
      ELSIF NOT v_new_fund_open AND NOT p_dry_run THEN
        v_status := 'new_year_not_open';
      ELSE
        v_status := v_outcome;

        IF NOT p_dry_run THEN
          INSERT INTO public.annual_year_closings (user_id, year, project_id, outcome, days)
          VALUES (v_user, p_year, p_project_id, v_outcome, v_left);

          UPDATE public.annual_entitlement_grants g
          SET days_allocated = pool.reserved
          FROM (
            SELECT
              COALESCE(g2.definition_id, g2.id) AS key,
              COALESCE(SUM((
                SELECT SUM(a.working_days)
                FROM public.leave_request_grant_allocations a
                JOIN public.leave_requests lr ON lr.id = a.leave_request_id
                WHERE a.grant_id = g2.id AND lr.status IN ('pending', 'approved')
              )), 0) AS reserved
            FROM public.annual_entitlement_grants g2
            WHERE g2.user_id = v_user AND g2.grant_year = p_year
            GROUP BY 1
          ) pool
          WHERE g.user_id = v_user
            AND g.grant_year = p_year
            AND COALESCE(g.definition_id, g.id) = pool.key
            AND g.days_allocated > pool.reserved;

          IF v_outcome = 'transferred' THEN
            -- The sync trigger adds the days to the new year's (legacy) fund.
            UPDATE public.project_members
            SET annual_leave_carried_over = COALESCE(annual_leave_carried_over, 0) + v_left
            WHERE user_id = v_user;

            UPDATE public.user_leave_balances
            SET annual_leave_carried_over = COALESCE(annual_leave_carried_over, 0) + v_left
            WHERE user_id = v_user;
          END IF;
        END IF;
      END IF;
    END IF;

    v_members := v_members || jsonb_build_object('userId', v_user, 'status', v_status, 'days', v_left);
  END LOOP;

  RETURN jsonb_build_object('status', 'ok', 'year', p_year, 'members', v_members);
END;
$$;

REVOKE ALL ON FUNCTION public.open_annual_year(UUID, INT, DATE, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.close_annual_year(UUID, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.open_annual_year(UUID, INT, DATE, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.close_annual_year(UUID, INT, BOOLEAN) TO service_role;
