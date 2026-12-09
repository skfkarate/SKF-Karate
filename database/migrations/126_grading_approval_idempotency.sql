-- RC02 Gate A1: same-revision duplicate grading approval must be idempotent.
-- Forward-only correction (126). Does not rewrite 001-125.
--
-- Defect (reproduced): an identical authorized retry of
-- approve_grading_promotion() for the same attempt and the same assessment
-- revision raised `unique_violation` on uq_grading_approvals_active_attempt
-- instead of returning the already-recorded authoritative approval. Under
-- concurrency the same defect surfaced as a raw constraint error.
--
-- Correction:
--   * The advisory lock + attempt row lock serialize identical requests.
--   * If an ACTIVE approval already exists for the SAME assessment revision,
--     promotion type and proposed belt:
--       - identical approver  -> idempotent success (same approval_id);
--       - different approver  -> named conflict, no second approval row.
--   * A changed payload for the same revision is a named conflict.
--   * Stale revision still requires re-approval and supersedes the old row.
--   * Self-approval, unauthorized roles, scope and self/identity checks are
--     unchanged.
--   * A unique_violation fallback resolves a race that bypassed the advisory
--     lock without surfacing a raw database error.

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
  v_staff_scope TEXT;
  v_athlete_branch TEXT;
  v_existing RECORD;
BEGIN
  IF p_attempt_key IS NULL OR btrim(p_attempt_key) = '' THEN
    RETURN QUERY SELECT FALSE, 'attempt_key_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF p_approved_by IS NULL OR btrim(p_approved_by) = '' THEN
    RETURN QUERY SELECT FALSE, 'authenticated_approver_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Serialize approval against reassessment/approval of the same attempt.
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

  -- Branch authority: scoped approvers may only approve athletes in their
  -- branch. Missing/blank scope is NOT global.
  v_staff_scope := lower(btrim(COALESCE(v_staff.branch_scope, '')));
  IF v_staff_scope <> '' AND v_staff_scope NOT IN ('all', 'global', 'both') THEN
    SELECT a.branch_name INTO v_athlete_branch FROM athletes a WHERE a.skf_id = v_attempt.skf_id;
    IF v_athlete_branch IS NULL OR lower(btrim(v_athlete_branch)) = '' THEN
      RETURN QUERY SELECT FALSE, 'branch_scope_unverifiable'::TEXT, NULL::UUID;
      RETURN;
    END IF;
    IF NOT (
      (v_staff_scope IN ('mpsc','mp sports club','m p sports club','mp') AND lower(btrim(v_athlete_branch)) IN ('m p sports club','mp sports club','mpsc','mp'))
      OR (v_staff_scope IN ('herohalli','hero','hero martial arts','hero martial arts club') AND lower(btrim(v_athlete_branch)) IN ('herohalli','hero martial arts club','hero','hero martial arts'))
      OR lower(btrim(v_athlete_branch)) = v_staff_scope
    ) THEN
      RETURN QUERY SELECT FALSE, 'branch_scope_not_permitted'::TEXT, NULL::UUID;
      RETURN;
    END IF;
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

  IF v_attempt.awarded_belt IS NOT NULL
     AND btrim(v_attempt.awarded_belt) <> ''
     AND btrim(v_attempt.awarded_belt) <> v_proposed THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF COALESCE(NULLIF(btrim(COALESCE(v_attempt.promotion_type, '')), ''), 'single') <> v_type THEN
    RETURN QUERY SELECT FALSE, 'promotion_type_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF NOT permitted_promotion_target(
      COALESCE(v_attempt.previous_belt, v_attempt.attempted_belt), v_type, v_proposed) THEN
    RETURN QUERY SELECT FALSE, 'unsupported_promotion_transition'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- A1: authoritative idempotent outcome for the SAME revision.
  SELECT * INTO v_existing
    FROM grading_promotion_approvals a
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved'
   ORDER BY a.approved_at DESC, a.id DESC
   LIMIT 1;

  IF FOUND THEN
    IF v_existing.assessment_revision = v_revision
       AND btrim(COALESCE(v_existing.proposed_belt, '')) = v_proposed
       AND btrim(COALESCE(v_existing.promotion_type, 'single')) = v_type THEN
      IF btrim(COALESCE(v_existing.approved_by, '')) = btrim(p_approved_by) THEN
        -- Identical authorized retry: no new row, same authoritative outcome.
        RETURN QUERY SELECT TRUE, 'idempotent_retry'::TEXT, v_existing.id;
        RETURN;
      END IF;
      -- A different approver for an already-approved identical revision is a
      -- conflict, not a second authoritative approval.
      RETURN QUERY SELECT FALSE, 'already_approved_by_other_approver'::TEXT, v_existing.id;
      RETURN;
    END IF;

    IF v_existing.assessment_revision = v_revision THEN
      -- Same revision but a different proposed outcome: conflicting request.
      RETURN QUERY SELECT FALSE, 'conflicting_approval'::TEXT, v_existing.id;
      RETURN;
    END IF;
  END IF;

  -- Re-approval after a genuine reassessment supersedes the earlier revision.
  UPDATE grading_promotion_approvals a
     SET status = 'superseded'
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved'
     AND a.assessment_revision <> v_revision;

  BEGIN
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
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent identical request won the insert. Resolve it as the same
    -- authoritative outcome (or a named conflict) instead of a raw DB error.
    SELECT * INTO v_existing
      FROM grading_promotion_approvals a
     WHERE a.attempt_key = p_attempt_key
       AND a.status = 'approved'
     ORDER BY a.approved_at DESC, a.id DESC
     LIMIT 1;
    IF FOUND
       AND v_existing.assessment_revision = v_revision
       AND btrim(COALESCE(v_existing.approved_by, '')) = btrim(p_approved_by) THEN
      RETURN QUERY SELECT TRUE, 'idempotent_retry'::TEXT, v_existing.id;
      RETURN;
    END IF;
    RETURN QUERY SELECT FALSE, 'concurrent_approval_conflict'::TEXT,
                        CASE WHEN FOUND THEN v_existing.id ELSE NULL::UUID END;
    RETURN;
  END;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id;
END;
$$;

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
