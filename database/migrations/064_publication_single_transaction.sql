-- Single-transaction publication of event state and athlete outcomes.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to migrations 059/060.
--
-- Wave-04 committed the event's public state before publishing athlete
-- achievements. This closes that gap with ONE statement that:
--   * checks the operation lease and result signature,
--   * enforces optimistic concurrency on the event row,
--   * exposes the event's results,
--   * flips the staged achievements for that event to `published`,
--   * applies each athlete's derived qualification (current belt).
--
-- A crash cannot therefore expose results whose achievements were never
-- applied, and cannot apply achievements that were never exposed.
--
-- `p_athlete_updates` is computed server-side from the stored results; the
-- signature binds the exact result revision so a stale payload cannot commit.

CREATE OR REPLACE FUNCTION publish_event_results_tx(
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
  -- `jsonb_array_elements` in a set-returning FROM clause emits a column named
  -- `value`, so the loop variable must be a record and the element read as
  -- `v_update.value`.
  v_update RECORD;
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

  -- The signature must match the operation's bound revision, not merely two
  -- caller-provided values.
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

  -- 1. Expose the event, with optimistic concurrency on the stored revision.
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

  -- 2. Flip the staged achievements for THIS event to published and apply the
  --    derived qualification, in the same statement.
  FOR v_update IN SELECT value FROM jsonb_array_elements(p_athlete_updates) LOOP
    UPDATE athletes a
    -- Rebuild the achievement array: entries belonging to other events (and
    -- any legacy entries with no source event) are preserved, entries belonging
    -- to THIS event are replaced by the published set.
    SET achievements = (
          SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb)
          FROM jsonb_array_elements(COALESCE(a.achievements, '[]'::jsonb)) AS entry
          WHERE COALESCE(entry->>'sourceEventId', '') <> v_op.event_id
        ) || COALESCE((v_update.value)->'achievements', '[]'::jsonb),
        current_belt = COALESCE((v_update.value)->>'current_belt', a.current_belt),
        updated_at = NOW()
    WHERE a.skf_id = (v_update.value)->>'skf_id';

    IF FOUND THEN
      v_count := v_count + 1;
    END IF;
  END LOOP;

  -- 3. Mark the operation committed and record the outcomes as synced.
  UPDATE publication_operations po
  SET status = 'committed',
      committed_at = NOW(),
      failure_reason = NULL,
      outcomes_synced_at = NOW(),
      results_revision = results_revision + 1
  WHERE po.id = p_operation_id;

  INSERT INTO publication_audit (operation_id, action, reason, payload)
  VALUES (p_operation_id, 'committed', 'event and athlete outcomes published atomically',
          jsonb_build_object('athletesUpdated', v_count, 'signature', p_results_signature));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION publish_event_results_tx(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB) TO service_role;