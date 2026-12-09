-- RC02 Milestone A (C1/C2): make qualification application idempotent when the
-- same student already has an applied promotion outcome for the same awarded
-- belt. This can occur across retried/duplicate attempts after recovery or
-- prior publication; the unique index uq_grading_applied_qualification is
-- authoritative and must not be weakened.
--
-- Forward-only. No 001-116 rewrites.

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

  -- Idempotent outcome: the same awarded belt for the same student was already
  -- applied by another valid attempt. Do not violate uq_grading_applied_qualification
  -- and do not create a competing qualification record.
  IF EXISTS (
    SELECT 1
    FROM grading_attempts g2
    WHERE g2.skf_id = v_attempt.skf_id
      AND g2.awarded_belt = COALESCE(v_attempt.awarded_belt, v_valid.proposed_belt)
      AND g2.applied_to_qualification = true
      AND g2.id <> v_attempt.id
  ) THEN
    RETURN QUERY SELECT TRUE, 'already_applied'::TEXT, v_attempt.id;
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

GRANT EXECUTE ON FUNCTION apply_grading_promotion(TEXT) TO service_role;
