-- Authoritative grading-attempt history.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to `athlete_gradings`.
--
-- `athlete_gradings` carries UNIQUE(skf_id, attempted_belt), which cannot
-- represent a repeat attempt: a legitimate second attempt at the same belt
-- would either be blocked or overwrite the first record. This table keeps every
-- attempt permanently, with a stable attempt identity so a publication retry
-- can never duplicate a promotion.
--
-- No row of `athlete_gradings` is dropped, rewritten or backfilled.

CREATE TABLE IF NOT EXISTS grading_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stable identity: exam:<event>:<skf_id>:<attempt_no>. A retry with the same
  -- key returns the existing row instead of creating a second promotion.
  attempt_key TEXT NOT NULL UNIQUE,
  skf_id TEXT NOT NULL REFERENCES athletes(skf_id) ON DELETE CASCADE,
  event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  event_name TEXT NOT NULL DEFAULT '',
  exam_date DATE NOT NULL DEFAULT CURRENT_DATE,
  venue TEXT,
  city TEXT,
  previous_belt TEXT,
  attempted_belt TEXT NOT NULL,
  awarded_belt TEXT,
  belt_rank_order INTEGER,
  examiner_name TEXT,
  assessment_score NUMERIC(6, 2),
  grade TEXT,
  remarks TEXT,
  result_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (result_status IN ('pass', 'fail', 'provisional', 'absent', 'withheld', 'pending')),
  promotion_type TEXT NOT NULL DEFAULT 'single'
    CHECK (promotion_type IN ('single', 'double', 'triple', 'multiple')),
  -- A multi-grade promotion is authorized explicitly; it is never inferred from
  -- a promotion type alone.
  multi_grade_authorized_by TEXT,
  needs_review BOOLEAN NOT NULL DEFAULT FALSE,
  certificate_number TEXT,
  -- Marks the attempt that actually established the athlete's qualification, so
  -- a later publication or a re-run cannot apply the same promotion twice.
  applied_to_qualification BOOLEAN NOT NULL DEFAULT FALSE,
  recognition_type TEXT,
  recorded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One applied qualification per athlete per awarded belt: a retry cannot
-- duplicate a promotion that has already been applied.
CREATE UNIQUE INDEX IF NOT EXISTS uq_grading_applied_qualification
  ON grading_attempts (skf_id, awarded_belt)
  WHERE applied_to_qualification = TRUE AND awarded_belt IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_grading_attempts_skf_date
  ON grading_attempts (skf_id, exam_date DESC);
CREATE INDEX IF NOT EXISTS idx_grading_attempts_event
  ON grading_attempts (event_id);
CREATE INDEX IF NOT EXISTS idx_grading_attempts_status
  ON grading_attempts (result_status);

ALTER TABLE grading_attempts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_grading_attempts" ON grading_attempts;
CREATE POLICY "service_role_full_grading_attempts" ON grading_attempts
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Record one attempt (idempotent by attempt_key) ─────────────────────────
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
  v_applied BOOLEAN := FALSE;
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

  -- A promotion is applied once per athlete per awarded belt. If another
  -- attempt already established this belt, this attempt is recorded as history
  -- only and never re-applies the qualification.
  IF p_result_status = 'pass' AND p_awarded_belt IS NOT NULL AND btrim(p_awarded_belt) <> '' THEN
    IF EXISTS (
      SELECT 1 FROM grading_attempts g
      WHERE g.skf_id = p_skf_id
        AND g.awarded_belt = p_awarded_belt
        AND g.applied_to_qualification = TRUE
    ) THEN
      v_applied := FALSE;
    ELSE
      v_applied := TRUE;
    END IF;
  END IF;

  v_order := CASE lower(btrim(COALESCE(p_awarded_belt, p_attempted_belt)))
    WHEN 'white' THEN 0 WHEN 'yellow' THEN 1 WHEN 'orange' THEN 2
    WHEN 'green-ii' THEN 3 WHEN 'green-i' THEN 4 WHEN 'blue' THEN 5
    WHEN 'purple' THEN 6 WHEN 'brown-iii' THEN 7 WHEN 'brown-ii' THEN 8
    WHEN 'brown-i' THEN 9 WHEN 'black' THEN 10 ELSE NULL END;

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
    p_multi_grade_authorized_by, COALESCE(p_needs_review, FALSE), v_applied, p_recorded_by
  ) RETURNING id INTO v_id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id, v_applied;
END;
$$;

-- The athlete's current qualification is the highest applied pass, never a
-- failed or withdrawn attempt.
CREATE OR REPLACE FUNCTION latest_qualification(p_skf_id TEXT)
RETURNS TABLE (awarded_belt TEXT, belt_rank_order INTEGER, attempt_id UUID, exam_date DATE)
LANGUAGE SQL STABLE AS $$
  SELECT awarded_belt, belt_rank_order, id, exam_date
  FROM grading_attempts g
  WHERE g.skf_id = p_skf_id
    AND g.result_status = 'pass'
    AND g.applied_to_qualification = TRUE
    AND g.awarded_belt IS NOT NULL
  ORDER BY g.belt_rank_order DESC NULLS LAST, g.exam_date DESC
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION record_grading_attempt(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION latest_qualification(TEXT) TO service_role;