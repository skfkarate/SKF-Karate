-- RC02 Milestone A (C1/C2): belt authority guard.
-- Forward-only; does not rewrite 001-115.
-- Prevents publish_event_results_tx_v2 from granting a belt-grading qualification
-- when there is no valid independent approval for that attempt.

CREATE OR REPLACE FUNCTION grading_belt_grant_authorized(
  p_event_id TEXT,
  p_skf_id TEXT,
  p_belt_earned TEXT
) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_attempt RECORD;
  v_valid RECORD;
BEGIN
  -- Find the matching pass attempt for this student/event/belt.
  SELECT g.* INTO v_attempt
  FROM grading_attempts g
  WHERE g.event_id = p_event_id
    AND g.skf_id = p_skf_id
    AND g.result_status = 'pass'
    AND COALESCE(NULLIF(btrim(g.awarded_belt),''), NULLIF(btrim(g.attempted_belt),'')) = btrim(p_belt_earned)
  ORDER BY g.exam_date DESC, g.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  SELECT * INTO v_valid FROM valid_grading_promotion_approval(v_attempt.attempt_key);
  RETURN COALESCE(v_valid.approved, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION derive_current_belt_from_achievements_guarded(
  p_existing_belt TEXT,
  p_achievements JSONB,
  p_event_id TEXT,
  p_skf_id TEXT
) RETURNS TEXT LANGUAGE plpgsql STABLE AS $$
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
  v_source_event TEXT;
BEGIN
  FOR v_entry IN SELECT value FROM jsonb_array_elements(COALESCE(p_achievements, '[]'::jsonb))
  LOOP
    v_type := lower(btrim(COALESCE(v_entry->>'type', '')));
    IF v_type NOT IN ('belt-grading','belt-pass') THEN CONTINUE; END IF;
    v_state := COALESCE(v_entry->>'sourcePublicationState', '');
    IF v_state = 'pending' OR v_state = 'unpublished' THEN CONTINUE; END IF;
    v_belt := btrim(COALESCE(v_entry->>'beltEarned', ''));
    IF v_belt = '' THEN CONTINUE; END IF;
    v_rank := grading_belt_rank_for_current(v_belt);
    IF v_rank IS NULL THEN CONTINUE; END IF;
    v_source_event := COALESCE(v_entry->>'sourceEventId','');
    -- For the event being published now, require a valid approval.
    IF v_source_event = p_event_id THEN
      IF NOT grading_belt_grant_authorized(p_event_id, p_skf_id, v_belt) THEN
        CONTINUE;
      END IF;
    END IF;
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

-- Replace v2 to use guarded belt derivation.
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
  v_skf_id TEXT;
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
    v_skf_id := (v_update.value)->>'skf_id';
    SELECT (
      SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb)
      FROM jsonb_array_elements(COALESCE(a.achievements, '[]'::jsonb)) AS entry
      WHERE COALESCE(entry->>'sourceEventId', '') <> v_op.event_id
    ) || COALESCE((v_update.value)->'achievements', '[]'::jsonb)
    INTO v_merged
    FROM athletes a
    WHERE a.skf_id = v_skf_id
    FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    UPDATE athletes a
    SET achievements = v_merged,
        current_belt = derive_current_belt_from_achievements_guarded(a.current_belt, v_merged, v_op.event_id, v_skf_id),
        updated_at = NOW()
    WHERE a.skf_id = v_skf_id;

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
  VALUES (p_operation_id, 'committed', 'event and athlete outcomes published atomically (v2 belt-safe guarded)',
          jsonb_build_object('athletesUpdated', v_count, 'signature', p_results_signature));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION grading_belt_grant_authorized(TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION derive_current_belt_from_achievements_guarded(TEXT, JSONB, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION publish_event_results_tx_v2(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB) TO service_role;
