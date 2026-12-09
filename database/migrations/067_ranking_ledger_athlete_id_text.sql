-- Ranking ledger must key on the athletes TEXT primary key.
--
-- STATUS: PREPARED, NOT APPLIED. Corrective.
--
-- Found during authenticated local qualification: migration 057 declared
-- `ranking_ledger_entries.athlete_id` as UUID, but `athletes.id` is TEXT and
-- every identifier the application holds is a SKF string such as `ath_q1`.
-- Every durable ledger operation therefore failed with
-- `invalid input syntax for type uuid`, so no award, reversal or correction
-- could ever be written for a real athlete.
--
-- The ledger's sporting source identity is stable text. This migration changes
-- the column and every affected RPC parameter, and drops the primary key that
-- assumed UUID-shaped ids.

-- Self-referencing and audit foreign keys depend on the primary key, so they
-- are recreated around the TEXT identity rather than dropped with CASCADE.
ALTER TABLE ranking_ledger_entries DROP CONSTRAINT IF EXISTS ranking_ledger_entries_reversal_of_entry_id_fkey;
ALTER TABLE ranking_ledger_entries DROP CONSTRAINT IF EXISTS ranking_ledger_entries_reversed_by_entry_id_fkey;
ALTER TABLE ranking_ledger_events DROP CONSTRAINT IF EXISTS ranking_ledger_events_entry_id_fkey;

ALTER TABLE ranking_ledger_entries
  ALTER COLUMN athlete_id TYPE TEXT USING athlete_id::TEXT;
ALTER TABLE ranking_ledger_entries
  ALTER COLUMN athlete_id SET NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ranking_ledger_entries_pkey'
      AND conrelid = 'ranking_ledger_entries'::regclass
  ) THEN
    ALTER TABLE ranking_ledger_entries
      ADD CONSTRAINT ranking_ledger_entries_pkey PRIMARY KEY (id);
  END IF;
END $$;

ALTER TABLE ranking_ledger_entries
  ADD CONSTRAINT ranking_ledger_entries_reversal_of_entry_id_fkey
  FOREIGN KEY (reversal_of_entry_id) REFERENCES ranking_ledger_entries(id) ON DELETE RESTRICT;
ALTER TABLE ranking_ledger_entries
  ADD CONSTRAINT ranking_ledger_entries_reversed_by_entry_id_fkey
  FOREIGN KEY (reversed_by_entry_id) REFERENCES ranking_ledger_entries(id) ON DELETE RESTRICT;
ALTER TABLE ranking_ledger_events
  ADD CONSTRAINT ranking_ledger_events_entry_id_fkey
  FOREIGN KEY (entry_id) REFERENCES ranking_ledger_entries(id) ON DELETE CASCADE;

DROP INDEX IF EXISTS uq_ranking_ledger_source_identity;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ranking_ledger_source_identity
  ON ranking_ledger_entries (athlete_id, stable_source_id, category_key)
  WHERE contribution_type <> 'reversal' AND is_delta = FALSE;

-- ── Re-create the RPCs with TEXT athlete identity ─────────────────────────
DROP FUNCTION IF EXISTS award_ranking_entry(
  TEXT, UUID, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT
);
DROP FUNCTION IF EXISTS award_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION award_ranking_entry(
  p_entry_id TEXT,
  p_athlete_id TEXT,
  p_stable_source_id TEXT,
  p_category_key TEXT,
  p_points NUMERIC,
  p_contribution_type TEXT,
  p_policy_version_id TEXT DEFAULT NULL,
  p_source_event_id TEXT DEFAULT NULL,
  p_source_record_id TEXT DEFAULT NULL,
  p_occurred_on DATE DEFAULT CURRENT_DATE,
  p_recorded_by TEXT DEFAULT 'system',
  p_explanation TEXT DEFAULT '',
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS TABLE (
  awarded BOOLEAN,
  reason TEXT,
  entry_id TEXT,
  points NUMERIC
) LANGUAGE plpgsql AS $$
DECLARE
  v_existing RECORD;
BEGIN
  IF p_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'original_entries_are_non_negative'::TEXT, p_entry_id::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  SELECT * INTO v_existing
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal'
  ORDER BY e.revision DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT FALSE, 'source_identity_already_recorded'::TEXT, v_existing.id::TEXT,
      v_existing.points::NUMERIC;
    RETURN;
  END IF;

  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, idempotency_key, explanation, revision, source_record_kind
  ) VALUES (
    p_entry_id, p_athlete_id, p_policy_version_id, p_contribution_type::TEXT, p_stable_source_id,
    p_category_key, p_points, p_source_event_id, p_source_record_id, p_occurred_on, NOW(),
    p_recorded_by, 'active', p_idempotency_key, p_explanation, 1, p_contribution_type::TEXT
  );

  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (p_entry_id, 'applied', p_recorded_by, 'entry awarded', jsonb_build_object('points', p_points));

  RETURN QUERY SELECT TRUE, ''::TEXT, p_entry_id::TEXT, p_points::NUMERIC;
END;
$$;

DROP FUNCTION IF EXISTS reverse_ranking_entry(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT);
DROP FUNCTION IF EXISTS reverse_ranking_entry(TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT);

CREATE OR REPLACE FUNCTION reverse_ranking_entry(
  p_athlete_id TEXT,
  p_stable_source_id TEXT,
  p_category_key TEXT,
  p_reason TEXT,
  p_authorized_by TEXT,
  p_amount NUMERIC DEFAULT NULL,
  p_entry_id TEXT DEFAULT NULL
) RETURNS TABLE (
  reversed BOOLEAN,
  reason TEXT,
  entry_id TEXT,
  points NUMERIC
) LANGUAGE plpgsql AS $$
DECLARE
  v_target RECORD;
  v_points NUMERIC;
  v_id TEXT;
  v_amount NUMERIC;
BEGIN
  SELECT * INTO v_target
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal'
  ORDER BY e.revision DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_source_identity'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM ranking_ledger_entries r WHERE r.reversal_of_entry_id = v_target.id) THEN
    RETURN QUERY SELECT FALSE, 'already_reversed'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  v_points := v_target.points;
  v_amount := COALESCE(p_amount, v_points);
  IF v_amount <= 0 OR v_amount > v_points THEN
    RETURN QUERY SELECT FALSE, 'invalid_reversal_amount'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  v_id := COALESCE(p_entry_id, 'rl_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int);

  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, reversal_of_entry_id, explanation
  ) VALUES (
    v_id, p_athlete_id, v_target.policy_version_id, 'reversal',
    'reversal:' || v_target.stable_source_id, p_category_key, -v_amount,
    v_target.source_event_id, v_target.id, CURRENT_DATE, NOW(), p_authorized_by,
    'active', v_target.id, 'Authorized reversal: ' || p_reason
  );

  UPDATE ranking_ledger_entries
  SET entry_status = 'reversed', reversed_by_entry_id = v_id
  WHERE id = v_target.id;

  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (v_id, 'reversed', p_authorized_by, p_reason, jsonb_build_object('amount', v_amount));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_amount::NUMERIC;
END;
$$;

DROP FUNCTION IF EXISTS replace_ranking_entry(UUID, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS replace_ranking_entry(TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION replace_ranking_entry(
  p_athlete_id TEXT,
  p_stable_source_id TEXT,
  p_category_key TEXT,
  p_new_points NUMERIC,
  p_reason TEXT,
  p_authorized_by TEXT,
  p_entry_id TEXT DEFAULT NULL
) RETURNS TABLE (
  replaced BOOLEAN,
  reason TEXT,
  entry_id TEXT,
  delta NUMERIC,
  new_total_for_source NUMERIC
) LANGUAGE plpgsql AS $$
DECLARE
  v_target RECORD;
  v_delta NUMERIC;
  v_current NUMERIC;
  v_id TEXT;
BEGIN
  SELECT * INTO v_target
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal'
    AND e.is_delta = FALSE
  ORDER BY e.revision DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_source_identity'::TEXT, ''::TEXT, 0::NUMERIC, 0::NUMERIC;
    RETURN;
  END IF;

  v_current := COALESCE((
    SELECT SUM(e.points)
    FROM ranking_ledger_entries e
    WHERE e.athlete_id = p_athlete_id
      AND e.stable_source_id = p_stable_source_id
      AND e.category_key = p_category_key
      AND e.contribution_type <> 'reversal'
  ), 0);

  v_delta := ROUND(p_new_points - v_current, 2);

  IF v_delta = 0 THEN
    RETURN QUERY SELECT TRUE, 'no_change'::TEXT, v_target.id::TEXT, 0::NUMERIC,
      ROUND(p_new_points, 2)::NUMERIC;
    RETURN;
  END IF;

  v_id := COALESCE(p_entry_id, 'rc_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int);

  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, idempotency_key, explanation, revision, supersedes_entry_id,
    replacement_reason, adjusted_from_value, source_record_kind, is_delta
  ) VALUES (
    v_id, p_athlete_id, v_target.policy_version_id, v_target.contribution_type,
    v_target.stable_source_id, p_category_key, v_delta,
    v_target.source_event_id, v_target.source_record_id, CURRENT_DATE, NOW(), p_authorized_by,
    'active', 'correction:' || v_id, 'Authorized correction: ' || p_reason,
    v_target.revision + 1, v_target.id, p_reason, v_current, v_target.contribution_type,
    TRUE
  );

  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (v_id, 'superseded', p_authorized_by, p_reason,
    jsonb_build_object('from', v_current, 'to', p_new_points, 'delta', v_delta));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_delta::NUMERIC, ROUND(p_new_points, 2)::NUMERIC;
END;
$$;

DROP FUNCTION IF EXISTS ranking_athlete_score(UUID);
DROP FUNCTION IF EXISTS ranking_athlete_score(TEXT);
CREATE OR REPLACE FUNCTION ranking_athlete_score(p_athlete_id TEXT)
RETURNS TABLE (total_points NUMERIC) LANGUAGE SQL STABLE AS $$
  SELECT COALESCE(SUM(points), 0)::NUMERIC(12, 2)
  FROM ranking_ledger_entries
  WHERE athlete_id = p_athlete_id;
$$;

DROP FUNCTION IF EXISTS ranking_contribution_breakdown(UUID);
DROP FUNCTION IF EXISTS ranking_contribution_breakdown(TEXT);
CREATE OR REPLACE FUNCTION ranking_contribution_breakdown(p_athlete_id TEXT)
RETURNS TABLE (contribution_type TEXT, points NUMERIC, entries BIGINT) LANGUAGE SQL STABLE AS $$
  SELECT contribution_type::TEXT, COALESCE(SUM(points), 0)::NUMERIC(12, 2), COUNT(*)::BIGINT
  FROM ranking_ledger_entries
  WHERE athlete_id = p_athlete_id
  GROUP BY contribution_type
  ORDER BY contribution_type;
$$;

GRANT EXECUTE ON FUNCTION award_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_ranking_entry(TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION replace_ranking_entry(TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION ranking_athlete_score(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION ranking_contribution_breakdown(TEXT) TO service_role;