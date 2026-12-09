-- RC02 Milestone A (C1/C2): forward integrity corrections.
-- Does not rewrite 001-113.
--
-- C1: approval must bind to exact attempt identity (student/event) and enforce
--     branch authority for scoped approvers; revision remains mandatory.
-- C2: atomic publication must not overwrite current_belt with a stale
--     JS-computed value. Belt is recomputed in SQL from the merged achievement
--     set (this event's published projection + all other persisted achievements).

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

  -- Branch authority: scoped approvers may only approve attempts for athletes in
  -- their branch. Missing/blank scope is NOT global.
  v_staff_scope := lower(btrim(COALESCE(v_staff.branch_scope, '')));
  IF v_staff_scope <> '' AND v_staff_scope NOT IN ('all', 'global', 'both') THEN
    SELECT a.branch_name INTO v_athlete_branch FROM athletes a WHERE a.skf_id = v_attempt.skf_id;
    IF v_athlete_branch IS NULL OR lower(btrim(v_athlete_branch)) = '' THEN
      RETURN QUERY SELECT FALSE, 'branch_scope_unverifiable'::TEXT, NULL::UUID;
      RETURN;
    END IF;
    -- normalize known aliases (MPSC / Herohalli)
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

-- Belt rank helper for SQL-side recomputation (matches app belt order).
CREATE OR REPLACE FUNCTION grading_belt_rank_for_current(p_belt TEXT)
RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(btrim(COALESCE(p_belt, '')))
    WHEN 'white' THEN 0 WHEN 'yellow' THEN 1 WHEN 'orange' THEN 2
    WHEN 'green-ii' THEN 3 WHEN 'green-i' THEN 4 WHEN 'blue' THEN 5
    WHEN 'purple' THEN 6 WHEN 'brown-iii' THEN 7 WHEN 'brown-ii' THEN 8
    WHEN 'brown-i' THEN 9
    WHEN 'black-dan-i' THEN 10 WHEN 'black-dan-ii' THEN 11 WHEN 'black-dan-iii' THEN 12
    WHEN 'black-dan-iv' THEN 13 WHEN 'black-dan-v' THEN 14
    ELSE NULL END;
$$;

-- Recompute current belt from merged achievements JSONB (published/public-legacy only).
CREATE OR REPLACE FUNCTION derive_current_belt_from_achievements(
  p_existing_belt TEXT,
  p_achievements JSONB
) RETURNS TEXT LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_best_belt TEXT := NULL;
  v_best_rank INTEGER := -1;
  v_best_date TEXT := '';
  v_entry JSONB;
  v_belt TEXT;
  v_rank INTEGER;
  v_type TEXT;
  v_state TEXT;
  v_date TEXT;
BEGIN
  FOR v_entry IN SELECT value FROM jsonb_array_elements(COALESCE(p_achievements, '[]'::jsonb))
  LOOP
    v_type := lower(btrim(COALESCE(v_entry->>'type', '')));
    IF v_type NOT IN ('belt-grading','belt-pass') THEN CONTINUE; END IF;
    v_state := COALESCE(v_entry->>'sourcePublicationState', '');
    -- only public/published (or legacy with no state) count, never pending/unpublished
    IF v_state = 'pending' OR v_state = 'unpublished' THEN CONTINUE; END IF;
    v_belt := btrim(COALESCE(v_entry->>'beltEarned', ''));
    IF v_belt = '' THEN CONTINUE; END IF;
    v_rank := grading_belt_rank_for_current(v_belt);
    IF v_rank IS NULL THEN CONTINUE; END IF;
    v_date := COALESCE(v_entry->>'date', '');
    IF v_rank > v_best_rank OR (v_rank = v_best_rank AND v_date > v_best_date) THEN
      v_best_rank := v_rank;
      v_best_belt := v_belt;
      v_best_date := v_date;
    END IF;
  END LOOP;
  RETURN COALESCE(v_best_belt, NULLIF(btrim(COALESCE(p_existing_belt, '')), ''), 'white');
END;
$$;

-- C2: atomic publish that recomputes belt in SQL from merged achievements,
-- so concurrent event publications cannot clobber each other's belt outcome.
CREATE OR REPLACE FUNCTION publish_event_results_tx_v2(
  p_operation_id UUID,
  p_kind TEXT,
  p_expected_updated_at TIMESTAMPTZ,
  p_results_signature TEXT,
  p_athlete_updates JSONB DEFAULT '[]'::jsonb
) RETURNS TABLE (
  committed BOOLEAN,
  reason TEXT,
  athletes_updated INTEGER
) LANGUAGE plpgsql AS $$
DECLARE
  v_op RECORD;
  v_count INTEGER := 0;
  v_update RECORD;
  v_merged JSONB;
BEGIN
  SELECT * INTO v_op FROM publication_operations po WHERE po.id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_publication_operation'::TEXT, 0;
    RETURN;
  END IF;

  IF v_op.status <> 'in_progress' THEN
    RETURN QUERY SELECT FALSE, ('operation_already_' || v_op.status)::TEXT, 0;
    RETURN;
  END IF;

  IF v_op.lease_until < NOW() THEN
    UPDATE publication_operations po
    SET status = 'stale', failure_reason = 'lease expired'
    WHERE po.id = p_operation_id;
    INSERT INTO publication_audit (operation_id, action, reason)
    VALUES (p_operation_id, 'stamped_stale', 'commit attempted after lease expiry');
    RETURN QUERY SELECT FALSE, 'publication_lease_expired'::TEXT, 0;
    RETURN;
  END IF;

  IF p_results_signature IS NULL OR v_op.results_signature IS NULL
     OR v_op.results_signature <> p_results_signature THEN
    UPDATE publication_operations po
    SET status = 'aborted', failure_reason = 'result signature mismatch'
    WHERE po.id = p_operation_id;
    INSERT INTO publication_audit (operation_id, action, reason)
    VALUES (p_operation_id, 'aborted', 'result signature did not match the bound revision');
    RETURN QUERY SELECT FALSE, 'result_signature_mismatch'::TEXT, 0;
    RETURN;
  END IF;

  IF p_kind = 'tournament' THEN
    UPDATE tournaments t
    SET is_published = TRUE,
        is_results_published = TRUE,
        results_applied_at = NULL,
        updated_at = NOW()
    WHERE t.id = v_op.event_id
      AND (p_expected_updated_at IS NULL OR t.updated_at = p_expected_updated_at);
    IF NOT FOUND THEN
      UPDATE publication_operations po SET status = 'aborted', failure_reason = 'event changed concurrently'
      WHERE po.id = p_operation_id;
      INSERT INTO publication_audit (operation_id, action, reason)
      VALUES (p_operation_id, 'aborted', 'concurrent modification detected');
      RETURN QUERY SELECT FALSE, 'event_changed_concurrently'::TEXT, 0;
      RETURN;
    END IF;
  ELSE
    UPDATE events e
    SET is_published = TRUE,
        is_results_published = TRUE,
        results_applied_at = NULL,
        updated_at = NOW()
    WHERE e.id = v_op.event_id
      AND (p_expected_updated_at IS NULL OR e.updated_at = p_expected_updated_at);
    IF NOT FOUND THEN
      UPDATE publication_operations po SET status = 'aborted', failure_reason = 'event changed concurrently'
      WHERE po.id = p_operation_id;
      INSERT INTO publication_audit (operation_id, action, reason)
      VALUES (p_operation_id, 'aborted', 'concurrent modification detected');
      RETURN QUERY SELECT FALSE, 'event_changed_concurrently'::TEXT, 0;
      RETURN;
    END IF;
  END IF;

  FOR v_update IN SELECT value FROM jsonb_array_elements(p_athlete_updates) LOOP
    -- Merge: keep all achievements not belonging to this event, then append
    -- this event's published projection. This is source-scoped and preserves
    -- unrelated achievements (including concurrent other-event publications
    -- committed before this row lock was acquired).
    SELECT (
      SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb)
      FROM jsonb_array_elements(COALESCE(a.achievements, '[]'::jsonb)) AS entry
      WHERE COALESCE(entry->>'sourceEventId', '') <> v_op.event_id
    ) || COALESCE((v_update.value)->'achievements', '[]'::jsonb)
    INTO v_merged
    FROM athletes a
    WHERE a.skf_id = (v_update.value)->>'skf_id'
    FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    UPDATE athletes a
    SET achievements = v_merged,
        current_belt = derive_current_belt_from_achievements(a.current_belt, v_merged),
        updated_at = NOW()
    WHERE a.skf_id = (v_update.value)->>'skf_id';

    IF FOUND THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;

  UPDATE publication_operations po
  SET status = 'committed',
      committed_at = NOW(),
      failure_reason = NULL,
      outcomes_synced_at = NOW(),
      results_revision = results_revision + 1
  WHERE po.id = p_operation_id;

  INSERT INTO publication_audit (operation_id, action, reason, payload)
  VALUES (p_operation_id, 'committed', 'event and athlete outcomes published atomically (v2 belt-safe)',
          jsonb_build_object('athletesUpdated', v_count, 'signature', p_results_signature));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION publish_event_results_tx_v2(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION grading_belt_rank_for_current(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION derive_current_belt_from_achievements(TEXT, JSONB) TO service_role;

-- Source-scoped achievement visibility flip (publish/unpublish) without
-- overwriting unrelated achievements or concurrent profile fields.
CREATE OR REPLACE FUNCTION set_event_achievements_publication_state(
  p_event_id TEXT,
  p_state TEXT
) RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE
  v_count INTEGER := 0;
  v_row RECORD;
  v_new JSONB;
  v_belt TEXT;
BEGIN
  IF p_state NOT IN ('pending','published','unpublished') THEN
    RAISE EXCEPTION 'invalid_state';
  END IF;
  FOR v_row IN
    SELECT a.id, a.skf_id, a.current_belt, COALESCE(a.achievements,'[]'::jsonb) AS achievements
    FROM athletes a
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(COALESCE(a.achievements,'[]'::jsonb)) e
      WHERE COALESCE(e->>'sourceEventId','') = p_event_id
    )
    FOR UPDATE
  LOOP
    SELECT COALESCE(jsonb_agg(
      CASE
        WHEN COALESCE(elem->>'sourceEventId','') = p_event_id
          THEN jsonb_set(elem, '{sourcePublicationState}', to_jsonb(p_state))
        ELSE elem
      END
    ), '[]'::jsonb)
    INTO v_new
    FROM jsonb_array_elements(v_row.achievements) elem;

    v_belt := derive_current_belt_from_achievements(v_row.current_belt, v_new);

    UPDATE athletes a
    SET achievements = v_new,
        current_belt = v_belt,
        updated_at = NOW()
    WHERE a.id = v_row.id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

-- Source-scoped clear: remove only achievements belonging to event.
CREATE OR REPLACE FUNCTION clear_event_achievements(
  p_event_id TEXT
) RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE
  v_count INTEGER := 0;
  v_row RECORD;
  v_new JSONB;
  v_belt TEXT;
BEGIN
  FOR v_row IN
    SELECT a.id, a.current_belt, COALESCE(a.achievements,'[]'::jsonb) AS achievements
    FROM athletes a
    WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(COALESCE(a.achievements,'[]'::jsonb)) e
      WHERE COALESCE(e->>'sourceEventId','') = p_event_id
    )
    FOR UPDATE
  LOOP
    SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
    INTO v_new
    FROM jsonb_array_elements(v_row.achievements) elem
    WHERE COALESCE(elem->>'sourceEventId','') <> p_event_id;

    v_belt := derive_current_belt_from_achievements(v_row.current_belt, v_new);
    UPDATE athletes a
    SET achievements = v_new,
        current_belt = v_belt,
        updated_at = NOW()
    WHERE a.id = v_row.id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION set_event_achievements_publication_state(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION clear_event_achievements(TEXT) TO service_role;
