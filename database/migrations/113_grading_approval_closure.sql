-- Integration closure 113: forward correction for grading promotion approval
-- authority (081/110). Does not rewrite 001-112.
--
-- Defects corrected:
--   1. Missing assessment revision must not default to the current revision.
--   2. Approval must serialize against concurrent reassessment/approval.
--   3. Proposed belt/type must match the recorded attempt (no arbitrary body).
--   4. Approval binds to the exact attempt row (student/event/attempt key) and
--      requires an independent active eligible approver.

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
  v_current_revision TEXT;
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

  -- Serialize approval against reassessment of the same attempt.
  PERFORM pg_advisory_xact_lock(hashtext('grading_attempt|' || p_attempt_key));

  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID;
    RETURN;
  END IF;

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

  IF COALESCE(v_attempt.recorded_by, '') = p_approved_by THEN
    RETURN QUERY SELECT FALSE, 'self_approval_rejected'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_attempt.result_status <> 'pass' THEN
    RETURN QUERY SELECT FALSE, 'attempt_is_not_a_pass'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_type := COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), v_attempt.promotion_type, 'single');
  v_proposed := COALESCE(NULLIF(btrim(COALESCE(p_proposed_belt, '')), ''), v_attempt.awarded_belt, '');
  v_revision := NULLIF(btrim(COALESCE(p_assessment_revision, '')), '');
  IF v_revision IS NULL THEN
    RETURN QUERY SELECT FALSE, 'assessment_revision_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_current_revision := grading_assessment_revision(p_attempt_key);
  IF v_revision <> v_current_revision THEN
    RETURN QUERY SELECT FALSE, 'stale_assessment_revision'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_proposed = '' THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- The proposed qualification must match the recorded attempt outcome.
  IF v_attempt.awarded_belt IS NOT NULL
     AND btrim(v_attempt.awarded_belt) <> ''
     AND btrim(v_attempt.awarded_belt) <> v_proposed THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- The promotion type must match the recorded attempt proposal.
  IF COALESCE(NULLIF(btrim(COALESCE(v_attempt.promotion_type, '')), ''), 'single') <> v_type THEN
    RETURN QUERY SELECT FALSE, 'promotion_type_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF NOT permitted_promotion_target(
      COALESCE(v_attempt.previous_belt, v_attempt.attempted_belt), v_type, v_proposed) THEN
    RETURN QUERY SELECT FALSE, 'unsupported_promotion_transition'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Preserve superseded history; only one ACTIVE approval per attempt.
  UPDATE grading_promotion_approvals a
     SET status = 'superseded'
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved'
     AND a.assessment_revision <> v_revision;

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

-- Keep the approval function service-role only.
REVOKE ALL ON FUNCTION approve_grading_promotion(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION approve_grading_promotion(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION approve_grading_promotion(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION approve_grading_promotion(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role';
  END IF;
END;
$$;
