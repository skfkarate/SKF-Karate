-- Authenticated promotion approvals for belt examinations.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to `grading_attempts` (063).
--
-- A grading attempt is a PROPOSAL. The qualification it proposes is applied
-- only after an independent, authenticated approval that is bound to:
--   * the stable student identity (skf_id),
--   * the examination (event_id) and the attempt (attempt_key),
--   * the verified previous qualification and the proposed qualification,
--   * the promotion type,
--   * the exact assessment revision (score/grade/remarks/outcome/examiner),
--   * the authenticated approving staff account (staff_accounts.id),
--   * the actual approval time.
--
-- A request-body approver string is never proof of approval: the approval row
-- itself is the only authority, and it is created by an authenticated action.
-- Self-approval is rejected, forged staff identities are rejected, an approval
-- is stale once the assessment revision changes, and an unsupported promotion
-- (advanced Dan 2-5, Kyu-to-Black through an ordinary Kyu examination, or a
-- belt jump the promotion type does not permit) stays unresolved.

CREATE TABLE IF NOT EXISTS grading_promotion_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_key TEXT NOT NULL UNIQUE,
  skf_id TEXT NOT NULL REFERENCES athletes(skf_id) ON DELETE CASCADE,
  event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  previous_belt TEXT,
  attempted_belt TEXT NOT NULL,
  proposed_belt TEXT,
  promotion_type TEXT NOT NULL DEFAULT 'single'
    CHECK (promotion_type IN ('single', 'double', 'triple')),
  -- Canonical digest of the assessment fields the approval is bound to.
  assessment_revision TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_by_name TEXT,
  approved_by_role TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'approved'
    CHECK (status IN ('approved', 'superseded', 'revoked')),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_grading_approvals_student
  ON grading_promotion_approvals (skf_id, approved_at DESC);
CREATE INDEX IF NOT EXISTS idx_grading_approvals_event
  ON grading_promotion_approvals (event_id);

ALTER TABLE grading_promotion_approvals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_grading_promotion_approvals" ON grading_promotion_approvals;
CREATE POLICY "service_role_full_grading_promotion_approvals" ON grading_promotion_approvals
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Belt sequence helpers (single source of truth: migration 063 ranks) ─────
CREATE OR REPLACE FUNCTION grading_belt_rank(p_belt TEXT)
RETURNS INTEGER LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN CASE lower(btrim(COALESCE(p_belt, '')))
    WHEN 'white' THEN 0 WHEN 'yellow' THEN 1 WHEN 'orange' THEN 2
    WHEN 'green-ii' THEN 3 WHEN 'green-i' THEN 4 WHEN 'blue' THEN 5
    WHEN 'purple' THEN 6 WHEN 'brown-iii' THEN 7 WHEN 'brown-ii' THEN 8
    WHEN 'brown-i' THEN 9 ELSE NULL END;
END;
$$;

-- The proposed qualification must be the next grade(s) after the verified
-- previous qualification. `multiple` has no defined policy and stays
-- unresolved; a Kyu examination may never award Black (separate programme).
CREATE OR REPLACE FUNCTION permitted_promotion_target(
  p_previous_belt TEXT,
  p_promotion_type TEXT,
  p_proposed_belt TEXT
) RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_previous INTEGER;
  v_proposed INTEGER;
BEGIN
  v_previous := grading_belt_rank(p_previous_belt);
  v_proposed := grading_belt_rank(p_proposed_belt);
  IF v_previous IS NULL OR v_proposed IS NULL THEN
    RETURN FALSE; -- unknown/ambiguous or Black target: never permitted here
  END IF;
  RETURN CASE lower(btrim(COALESCE(p_promotion_type, 'single')))
    WHEN 'single' THEN v_proposed = v_previous + 1
    WHEN 'double' THEN v_proposed = v_previous + 2
    WHEN 'triple' THEN v_proposed = v_previous + 3
    ELSE FALSE
  END;
END;
$$;

-- Canonical assessment revision: the exact revision the approval is bound to.
-- Any change to the recorded assessment changes this digest and stales the
-- approval. Mirrored by lib/server/repositories/grading-attempts.ts.
CREATE OR REPLACE FUNCTION grading_assessment_revision(
  p_attempt_key TEXT
) RETURNS TEXT LANGUAGE plpgsql STABLE AS $$
DECLARE
  v RECORD;
BEGIN
  SELECT * INTO v FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF NOT FOUND THEN
    RETURN '';
  END IF;
  RETURN md5(concat_ws('|',
    v.skf_id,
    COALESCE(v.event_id, ''),
    COALESCE(v.previous_belt, ''),
    v.attempted_belt,
    COALESCE(v.awarded_belt, ''),
    COALESCE(v.examiner_name, ''),
    COALESCE(v.assessment_score::text, ''),
    COALESCE(v.grade, ''),
    COALESCE(v.remarks, ''),
    v.result_status,
    v.promotion_type
  ));
END;
$$;

-- ── Approve one proposed promotion ──────────────────────────────────────────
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
) LANGUAGE plpgsql AS $$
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

  -- The approver must be a real, active staff account. A forged identifier
  -- cannot create an approval.
  SELECT * INTO v_staff FROM staff_accounts s
   WHERE s.id::text = p_approved_by AND s.is_active = TRUE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_approver'::TEXT, NULL::UUID;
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

-- ── Is there a valid approval for this attempt right now? ───────────────────
CREATE OR REPLACE FUNCTION valid_grading_promotion_approval(
  p_attempt_key TEXT
) RETURNS TABLE (
  approved BOOLEAN,
  reason TEXT,
  approval_id UUID,
  approved_by TEXT,
  approved_by_name TEXT,
  promotion_type TEXT,
  proposed_belt TEXT,
  assessment_revision TEXT,
  approved_at TIMESTAMPTZ
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_attempt RECORD;
  v_approval RECORD;
BEGIN
  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT * INTO v_approval FROM grading_promotion_approvals a
   WHERE a.attempt_key = p_attempt_key AND a.status = 'approved'
   ORDER BY a.approved_at DESC LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'approval_required'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Stale approval after an assessment change must block application.
  IF v_approval.assessment_revision <> grading_assessment_revision(p_attempt_key) THEN
    RETURN QUERY SELECT FALSE, 'stale_assessment_revision'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_attempt.result_status <> 'pass' THEN
    RETURN QUERY SELECT FALSE, 'attempt_is_not_a_pass'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_attempt.awarded_belt IS NOT NULL AND v_attempt.awarded_belt <> v_approval.proposed_belt THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_changed'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_approval.id, v_approval.approved_by,
    v_approval.approved_by_name, v_approval.promotion_type, v_approval.proposed_belt,
    v_approval.assessment_revision, v_approval.approved_at;
END;
$$;

-- ── Apply one approved promotion exactly once ───────────────────────────────
CREATE OR REPLACE FUNCTION apply_grading_promotion(
  p_attempt_key TEXT
) RETURNS TABLE (
  applied BOOLEAN,
  reason TEXT,
  attempt_id UUID
) LANGUAGE plpgsql AS $$
DECLARE
  v_attempt RECORD;
  v_valid RECORD;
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

-- ── Recovery/apply sweep for one published examination ──────────────────────
-- Called as recoverable post-commit work after publication. Idempotent: an
-- attempt that is already applied is returned as `already_applied`.
CREATE OR REPLACE FUNCTION apply_grading_promotions_for_event(
  p_event_id TEXT
) RETURNS TABLE (
  attempt_key TEXT,
  applied BOOLEAN,
  reason TEXT
) LANGUAGE plpgsql AS $$
DECLARE
  v_attempt RECORD;
  v_result RECORD;
BEGIN
  FOR v_attempt IN
    SELECT g.attempt_key FROM grading_attempts g
     WHERE g.event_id = p_event_id AND g.applied_to_qualification = FALSE
     ORDER BY g.exam_date, g.created_at
  LOOP
    -- Return the attempt key alongside the single promotion outcome. Expanding
    -- `(apply_grading_promotion(...)).*` directly would misalign the declared
    -- output columns (applied/reason are not the first column).
    SELECT * INTO v_result FROM apply_grading_promotion(v_attempt.attempt_key);
    attempt_key := v_attempt.attempt_key;
    applied := v_result.applied;
    reason := v_result.reason;
    RETURN NEXT;
  END LOOP;
  RETURN;
END;
$$;

-- ── Record one attempt: always a proposal ───────────────────────────────────
-- Same signature as migration 063 so existing callers keep working. The only
-- behavioural change: a promotion is never applied at record time. Recording
-- an assessment proposes a qualification; an authenticated approval applies
-- it. A legacy client-supplied `multiGradeAuthorizedBy` string is retained as
-- history only when a valid approval later confirms it, and never as proof.
CREATE OR REPLACE FUNCTION record_grading_attempt(
  p_attempt_key TEXT,
  p_skf_id TEXT,
  p_attempted_belt TEXT,
  p_result_status TEXT,
  p_event_id TEXT DEFAULT NULL,
  p_event_name TEXT DEFAULT '',
  p_exam_date DATE DEFAULT CURRENT_DATE,
  p_previous_belt TEXT DEFAULT NULL,
  p_awarded_belt TEXT DEFAULT NULL,
  p_examiner_name TEXT DEFAULT NULL,
  p_assessment_score NUMERIC DEFAULT NULL,
  p_grade TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL,
  p_promotion_type TEXT DEFAULT 'single',
  p_multi_grade_authorized_by TEXT DEFAULT NULL,
  p_needs_review BOOLEAN DEFAULT FALSE,
  p_recorded_by TEXT DEFAULT 'system'
) RETURNS TABLE (
  recorded BOOLEAN,
  reason TEXT,
  attempt_id UUID,
  applied_to_qualification BOOLEAN
) LANGUAGE plpgsql AS $$
DECLARE
  v_existing RECORD;
  v_id UUID;
  v_order INTEGER;
  v_needs_review BOOLEAN;
BEGIN
  IF p_attempt_key IS NULL OR btrim(p_attempt_key) = '' THEN
    RETURN QUERY SELECT FALSE, 'attempt_key_required'::TEXT, NULL::UUID, FALSE;
    RETURN;
  END IF;

  SELECT * INTO v_existing FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF FOUND THEN
    RETURN QUERY SELECT TRUE, 'already_recorded'::TEXT, v_existing.id, v_existing.applied_to_qualification;
    RETURN;
  END IF;

  -- A promoted qualification always needs an independent approval before it is
  -- applied, and an unsupported promotion type or belt never is.
  v_needs_review := COALESCE(p_needs_review, FALSE)
    OR p_result_status IN ('provisional', 'withheld', 'pending')
    OR COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single') <> 'single'
    OR p_result_status = 'pass' AND NOT permitted_promotion_target(
         COALESCE(p_previous_belt, p_attempted_belt),
         COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single'),
         p_awarded_belt);

  v_order := grading_belt_rank(COALESCE(p_awarded_belt, p_attempted_belt));

  INSERT INTO grading_attempts (
    attempt_key, skf_id, event_id, event_name, exam_date, previous_belt, attempted_belt,
    awarded_belt, belt_rank_order, examiner_name, assessment_score, grade, remarks,
    result_status, promotion_type, multi_grade_authorized_by, needs_review,
    applied_to_qualification, recorded_by
  ) VALUES (
    p_attempt_key, p_skf_id, p_event_id, p_event_name, COALESCE(p_exam_date, CURRENT_DATE),
    p_previous_belt, p_attempted_belt, p_awarded_belt, v_order, p_examiner_name,
    p_assessment_score, p_grade, p_remarks, p_result_status,
    COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single'),
    p_multi_grade_authorized_by, v_needs_review,
    -- Proposals are never applied at record time. Publication applies an
    -- approved promotion exactly once through apply_grading_promotion.
    FALSE, p_recorded_by
  ) RETURNING id INTO v_id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id, FALSE;
END;
$$;

GRANT EXECUTE ON FUNCTION approve_grading_promotion(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION valid_grading_promotion_approval(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION apply_grading_promotion(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION apply_grading_promotions_for_event(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION grading_assessment_revision(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION permitted_promotion_target(TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION grading_belt_rank(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION record_grading_attempt(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT
) TO service_role;