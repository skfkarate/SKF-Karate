-- 121: compatible athlete/event-level locking across award/correction/reversal.
-- Forward-only. Preserves signed-net accounting and existing behavior.
-- Lock order: event lock (when known) then source-identity lock.

CREATE OR REPLACE FUNCTION award_ranking_entry(
  p_entry_id TEXT, p_athlete_id TEXT, p_stable_source_id TEXT, p_category_key TEXT,
  p_points NUMERIC, p_contribution_type TEXT, p_policy_version_id TEXT DEFAULT NULL,
  p_source_event_id TEXT DEFAULT NULL, p_source_record_id TEXT DEFAULT NULL,
  p_occurred_on DATE DEFAULT CURRENT_DATE, p_recorded_by TEXT DEFAULT 'system',
  p_explanation TEXT DEFAULT '', p_idempotency_key TEXT DEFAULT NULL,
  p_approval_reference TEXT DEFAULT NULL, p_source_revision TEXT DEFAULT NULL
) RETURNS TABLE (awarded BOOLEAN, reason TEXT, entry_id TEXT, points NUMERIC)
LANGUAGE plpgsql AS $$
DECLARE
  v_existing RECORD;
  v_event TEXT;
BEGIN
  IF p_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'original_entries_are_non_negative'::TEXT, p_entry_id::TEXT, 0::NUMERIC; RETURN;
  END IF;
  IF COALESCE(btrim(p_athlete_id), '') = '' OR COALESCE(btrim(p_stable_source_id), '') = '' THEN
    RETURN QUERY SELECT FALSE, 'invalid_source_identity'::TEXT, p_entry_id::TEXT, 0::NUMERIC; RETURN;
  END IF;
  v_event := NULLIF(btrim(COALESCE(p_source_event_id, '')), '');
  IF v_event IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('ranking_event|' || p_athlete_id || '|' || v_event));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key));

  SELECT * INTO v_existing FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal' AND e.is_delta = FALSE
  ORDER BY e.revision DESC LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT FALSE,
      CASE WHEN v_existing.entry_status = 'reversed' THEN 'source_identity_already_reversed'::TEXT ELSE 'source_identity_already_recorded'::TEXT END,
      v_existing.id::TEXT, v_existing.points::NUMERIC; RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'source_identity_already_reversed'::TEXT, p_entry_id::TEXT, 0::NUMERIC; RETURN;
  END IF;
  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, idempotency_key, explanation, revision, source_record_kind,
    approval_reference, source_revision
  ) VALUES (
    p_entry_id, p_athlete_id, p_policy_version_id, p_contribution_type::TEXT, p_stable_source_id,
    p_category_key, p_points, v_event, p_source_record_id, p_occurred_on, NOW(),
    p_recorded_by, 'active', p_idempotency_key, p_explanation, 1, p_contribution_type::TEXT,
    p_approval_reference, p_source_revision
  );
  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (p_entry_id, 'applied', p_recorded_by, 'entry awarded',
    jsonb_build_object('points', p_points, 'approval_reference', p_approval_reference, 'source_revision', p_source_revision));
  RETURN QUERY SELECT TRUE, ''::TEXT, p_entry_id::TEXT, p_points::NUMERIC;
END;
$$;

CREATE OR REPLACE FUNCTION reverse_ranking_entry(
  p_athlete_id TEXT, p_stable_source_id TEXT, p_category_key TEXT,
  p_reason TEXT, p_authorized_by TEXT, p_entry_id TEXT DEFAULT NULL
) RETURNS TABLE (reversed BOOLEAN, reason TEXT, entry_id TEXT, points NUMERIC)
LANGUAGE plpgsql AS $$
DECLARE
  v_target RECORD; v_net NUMERIC; v_id TEXT; v_event TEXT;
BEGIN
  -- Discover event (source_event_id is immutable for a source) then lock event then source.
  SELECT e.source_event_id INTO v_event FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal' AND e.is_delta = FALSE
  ORDER BY e.revision DESC LIMIT 1;
  v_event := NULLIF(btrim(COALESCE(v_event, '')), '');
  IF v_event IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('ranking_event|' || p_athlete_id || '|' || v_event));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key));

  SELECT * INTO v_target FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal' AND e.is_delta = FALSE
  ORDER BY e.revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_source_identity'::TEXT, ''::TEXT, 0::NUMERIC; RETURN;
  END IF;
  -- ensure event lock held if event known only after locked read (defensive)
  IF v_event IS NULL AND NULLIF(btrim(COALESCE(v_target.source_event_id,'')),'') IS NOT NULL THEN
    v_event := NULLIF(btrim(v_target.source_event_id), '');
    PERFORM pg_advisory_xact_lock(hashtext('ranking_event|' || p_athlete_id || '|' || v_event));
  END IF;

  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'already_reversed'::TEXT, ''::TEXT, 0::NUMERIC; RETURN;
  END IF;

  SELECT COALESCE(SUM(e.points), 0) INTO v_net FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal';
  IF v_net <= 0 THEN
    RETURN QUERY SELECT FALSE, 'nothing_to_reverse'::TEXT, ''::TEXT, 0::NUMERIC; RETURN;
  END IF;
  v_id := COALESCE(p_entry_id, 'rl_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int);
  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, reversal_of_entry_id, explanation, approval_reference, source_revision
  ) VALUES (
    v_id, p_athlete_id, v_target.policy_version_id, 'reversal', 'reversal:' || v_target.stable_source_id, p_category_key, -v_net,
    v_target.source_event_id, v_target.id, CURRENT_DATE, NOW(), p_authorized_by,
    'active', v_target.id, 'Authorized full-net reversal: ' || p_reason, v_target.approval_reference, v_target.source_revision
  );
  UPDATE ranking_ledger_entries SET entry_status = 'reversed', reversed_by_entry_id = v_id
  WHERE athlete_id = p_athlete_id AND stable_source_id = p_stable_source_id AND category_key = p_category_key
    AND contribution_type <> 'reversal';
  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (v_id, 'reversed', p_authorized_by, p_reason, jsonb_build_object('amount', v_net, 'net', TRUE));
  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_net::NUMERIC;
END;
$$;

CREATE OR REPLACE FUNCTION replace_ranking_entry(
  p_athlete_id TEXT, p_stable_source_id TEXT, p_category_key TEXT,
  p_new_points NUMERIC, p_reason TEXT, p_authorized_by TEXT,
  p_entry_id TEXT DEFAULT NULL, p_expected_revision INTEGER DEFAULT NULL, p_source_revision TEXT DEFAULT NULL
) RETURNS TABLE (replaced BOOLEAN, reason TEXT, entry_id TEXT, delta NUMERIC, new_total_for_source NUMERIC)
LANGUAGE plpgsql AS $$
DECLARE
  v_target RECORD; v_delta NUMERIC; v_current NUMERIC; v_current_revision INTEGER; v_id TEXT; v_event TEXT;
BEGIN
  IF p_new_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'corrected_value_must_be_non_negative'::TEXT, ''::TEXT, 0::NUMERIC, 0::NUMERIC; RETURN;
  END IF;
  SELECT e.source_event_id INTO v_event FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal' AND e.is_delta = FALSE
  ORDER BY e.revision DESC LIMIT 1;
  v_event := NULLIF(btrim(COALESCE(v_event, '')), '');
  IF v_event IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('ranking_event|' || p_athlete_id || '|' || v_event));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key));
  SELECT * INTO v_target FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal' AND e.is_delta = FALSE
  ORDER BY e.revision DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_source_identity'::TEXT, ''::TEXT, 0::NUMERIC, 0::NUMERIC; RETURN;
  END IF;
  IF v_event IS NULL AND NULLIF(btrim(COALESCE(v_target.source_event_id,'')),'') IS NOT NULL THEN
    v_event := NULLIF(btrim(v_target.source_event_id), '');
    PERFORM pg_advisory_xact_lock(hashtext('ranking_event|' || p_athlete_id || '|' || v_event));
  END IF;
  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'already_reversed'::TEXT, v_target.id::TEXT, 0::NUMERIC, 0::NUMERIC; RETURN;
  END IF;
  SELECT COALESCE(SUM(e.points), 0), COALESCE(MAX(e.revision), 1) INTO v_current, v_current_revision
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id AND e.stable_source_id = p_stable_source_id AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal';
  IF p_expected_revision IS NOT NULL AND p_expected_revision <> v_current_revision THEN
    RETURN QUERY SELECT FALSE, 'stale_revision'::TEXT, v_target.id::TEXT, 0::NUMERIC, ROUND(v_current, 2)::NUMERIC; RETURN;
  END IF;
  v_delta := ROUND(p_new_points - v_current, 2);
  IF v_delta = 0 THEN
    RETURN QUERY SELECT TRUE, 'no_change'::TEXT, v_target.id::TEXT, 0::NUMERIC, ROUND(p_new_points, 2)::NUMERIC; RETURN;
  END IF;
  v_id := COALESCE(p_entry_id, 'rc_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int);
  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, idempotency_key, explanation, revision, supersedes_entry_id,
    replacement_reason, adjusted_from_value, source_record_kind, is_delta,
    approval_reference, source_revision
  ) VALUES (
    v_id, p_athlete_id, v_target.policy_version_id, v_target.contribution_type,
    v_target.stable_source_id, p_category_key, v_delta,
    v_target.source_event_id, v_target.source_record_id, CURRENT_DATE, NOW(), p_authorized_by,
    'active', 'correction:' || v_id, 'Authorized correction: ' || p_reason,
    v_current_revision + 1, v_target.id, p_reason, v_current, v_target.contribution_type,
    TRUE, v_target.approval_reference, COALESCE(p_source_revision, v_target.source_revision)
  );
  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (v_id, 'superseded', p_authorized_by, p_reason,
    jsonb_build_object('from', v_current, 'to', p_new_points, 'delta', v_delta, 'revision', v_current_revision + 1, 'expected_revision', p_expected_revision));
  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_delta::NUMERIC, ROUND(p_new_points, 2)::NUMERIC;
END;
$$;

REVOKE EXECUTE ON FUNCTION award_ranking_entry(TEXT,TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,TEXT,DATE,TEXT,TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION reverse_ranking_entry(TEXT,TEXT,TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION replace_ranking_entry(TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,INTEGER,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION award_ranking_entry(TEXT,TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,TEXT,DATE,TEXT,TEXT,TEXT,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_ranking_entry(TEXT,TEXT,TEXT,TEXT,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION replace_ranking_entry(TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,INTEGER,TEXT) TO service_role;
