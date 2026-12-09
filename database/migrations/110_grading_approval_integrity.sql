-- Integration integrity 110: forward corrections for grading promotion
-- approvals (081) and the grading RPC privilege surface.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- Defects corrected forward (081 is not rewritten):
--   1. `attempt_key TEXT NOT NULL UNIQUE` made approval history impossible. The
--      approval function supersedes the previous approval and then inserts a
--      new row for the same attempt, so the second approval violated the unique
--      constraint. Only the ACTIVE approval must be unique; superseded rows are
--      history.
--   2. Any active staff account could approve a promotion, including a
--      fee_viewer. Approval is an examination decision and is limited to the
--      same roles the recognition workflow trusts (`admin`, `instructor`).
--   3. An approval could propose a belt that differs from the belt actually
--      recorded on the attempt. The proposed qualification is now bound to the
--      recorded `awarded_belt` whenever that outcome is present.
--   4. An approved promotion could be applied to an athlete's qualification
--      before the examination's results were published. Application now
--      requires the source event's results to be published (attempts without an
--      event remain applicable, e.g. imported history).
--   5. The grading functions were executable by PUBLIC by default. Only the
--      application server (`service_role`) may call them.

-- ── 1. One ACTIVE approval per attempt, history allowed ─────────────────────
-- Collapse any pre-existing duplicate active approvals first so the partial
-- unique index can be created on real data.
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY attempt_key
           ORDER BY approved_at DESC, created_at DESC, id DESC
         ) AS rn
  FROM grading_promotion_approvals
  WHERE status = 'approved'
)
UPDATE grading_promotion_approvals a
SET status = 'superseded'
FROM ranked r
WHERE a.id = r.id AND r.rn > 1;

ALTER TABLE grading_promotion_approvals
  DROP CONSTRAINT IF EXISTS grading_promotion_approvals_attempt_key_key;

DROP INDEX IF EXISTS grading_promotion_approvals_attempt_key_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_grading_approvals_active_attempt
  ON grading_promotion_approvals (attempt_key)
  WHERE status = 'approved';

-- ── 2–3. Approve: role authority and outcome binding ────────────────────────
CREATE OR REPLACE FUNCTION approve_grading_promotion(
  p_attempt_key TEXT,
  p_approved_by TEXT,
  p_promotion_type TEXT DEFAULT NULL,
  p_proposed_belt TEXT DEFAULT NULL,
  p_assessment_revision TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
) RETURNS TABLE (
  approved BOOLEAN,
  reason TEXT,
  approval_id UUID
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt RECORD;
  v_staff RECORD;
  v_type TEXT;
  v_proposed TEXT;
  v_revision TEXT;
  v_id UUID;
BEGIN
  IF p_attempt_key IS NULL OR btrim(p_attempt_key) = '' THEN
    RETURN QUERY SELECT FALSE, 'attempt_key_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF p_approved_by IS NULL OR btrim(p_approved_by) = '' THEN
    RETURN QUERY SELECT FALSE, 'authenticated_approver_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- The approver must be a real, active staff account with a role that may
  -- decide an examination result. A fee-only account cannot approve a belt.
  SELECT * INTO v_staff FROM staff_accounts s
   WHERE s.id::text = p_approved_by AND s.is_active = TRUE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_approver'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF lower(btrim(COALESCE(v_staff.role, ''))) NOT IN ('admin', 'instructor') THEN
    RETURN QUERY SELECT FALSE, 'approver_role_not_permitted'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Independent approval: the recorder may not approve their own attempt.
  IF COALESCE(v_attempt.recorded_by, '') = p_approved_by THEN
    RETURN QUERY SELECT FALSE, 'self_approval_rejected'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Only a passing assessment proposes a qualification.
  IF v_attempt.result_status <> 'pass' THEN
    RETURN QUERY SELECT FALSE, 'attempt_is_not_a_pass'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_type := COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), v_attempt.promotion_type, 'single');
  v_proposed := COALESCE(NULLIF(btrim(COALESCE(p_proposed_belt, '')), ''), v_attempt.awarded_belt, '');
  v_revision := COALESCE(
    NULLIF(btrim(COALESCE(p_assessment_revision, '')), ''),
    grading_assessment_revision(p_attempt_key)
  );

  -- Stale approval: the assessment changed after this revision was bound.
  IF v_revision <> grading_assessment_revision(p_attempt_key) THEN
    RETURN QUERY SELECT FALSE, 'stale_assessment_revision'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_proposed = '' THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- An approval may never award a different belt than the one the examiner
  -- recorded. When no awarded belt is recorded (an unresolved proposal) the
  -- promotion type / revision guard still applies.
  IF v_attempt.awarded_belt IS NOT NULL
     AND btrim(v_attempt.awarded_belt) <> ''
     AND btrim(v_attempt.awarded_belt) <> v_proposed THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF NOT permitted_promotion_target(
      COALESCE(v_attempt.previous_belt, v_attempt.attempted_belt), v_type, v_proposed) THEN
    RETURN QUERY SELECT FALSE, 'unsupported_promotion_transition'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Re-approval after an assessment change supersedes the earlier approval.
  UPDATE grading_promotion_approvals a
     SET status = 'superseded'
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved';

  INSERT INTO grading_promotion_approvals (
    attempt_key, skf_id, event_id, previous_belt, attempted_belt,
    proposed_belt, promotion_type, assessment_revision,
    approved_by, approved_by_name, approved_by_role, reason
  ) VALUES (
    p_attempt_key, v_attempt.skf_id, v_attempt.event_id,
    v_attempt.previous_belt, v_attempt.attempted_belt, v_proposed, v_type,
    v_revision, p_approved_by, v_staff.display_name, v_staff.role,
    p_reason
  ) RETURNING id INTO v_id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id;
END;
$$;

-- ── 4. Apply: never before the examination results are published ────────────
CREATE OR REPLACE FUNCTION apply_grading_promotion(
  p_attempt_key TEXT
) RETURNS TABLE (
  applied BOOLEAN,
  reason TEXT,
  attempt_id UUID
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt RECORD;
  v_valid RECORD;
  v_results_published BOOLEAN;
BEGIN
  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_attempt.applied_to_qualification THEN
    RETURN QUERY SELECT TRUE, 'already_applied'::TEXT, v_attempt.id;
    RETURN;
  END IF;

  -- A qualification is public sporting history. It may not change before the
  -- examination that produced it has published its results.
  IF v_attempt.event_id IS NOT NULL THEN
    SELECT e.is_results_published INTO v_results_published
    FROM events e
    WHERE e.id = v_attempt.event_id;

    IF v_results_published IS NOT TRUE THEN
      RETURN QUERY SELECT FALSE, 'event_results_not_published'::TEXT, v_attempt.id;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO v_valid FROM valid_grading_promotion_approval(p_attempt_key);
  IF v_valid.approved IS NOT TRUE THEN
    RETURN QUERY SELECT FALSE, COALESCE(v_valid.reason, 'approval_required')::TEXT, v_attempt.id;
    RETURN;
  END IF;

  UPDATE grading_attempts g
     SET applied_to_qualification = TRUE,
         awarded_belt = COALESCE(g.awarded_belt, v_valid.proposed_belt),
         multi_grade_authorized_by = v_valid.approved_by_name,
         updated_at = NOW()
   WHERE g.id = v_attempt.id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_attempt.id;
END;
$$;

-- ── 5. Privileges: grading decisions are service-role only ──────────────────
DO $$
DECLARE
  v_role_list TEXT := 'PUBLIC';
  r RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    v_role_list := v_role_list || ', anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    v_role_list := v_role_list || ', authenticated';
  END IF;

  FOR r IN
    SELECT p.oid::regprocedure::text AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        p.proname LIKE 'grading\_%'
        OR p.proname LIKE '%\_grading\_promotion%'
        OR p.proname IN (
          'approve_grading_promotion',
          'valid_grading_promotion_approval',
          'apply_grading_promotion',
          'apply_grading_promotions_for_event',
          'record_grading_attempt',
          'permitted_promotion_target'
        )
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', r.signature, v_role_list);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.signature);
    END IF;
  END LOOP;
END;
$$;
