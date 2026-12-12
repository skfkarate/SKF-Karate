-- Durable ranking ledger: serialized source identity, net reversal, safe revisions.
--
-- STATUS: PREPARED, NOT APPLIED. SHADOW ONLY.
-- This migration does not activate any policy and does not touch live ranking.
--
-- Defects this corrects (found by executing the 067 functions against real
-- PostgreSQL):
--
--   1. A reversal only negated the original row. If the source had been
--      corrected with a delta (`is_delta = TRUE`), reversing the original left
--      the delta behind as permanent credit. A reversal must negate the full
--      NET balance of the source.
--   2. A reversal accepted an arbitrary caller-supplied partial amount, so a
--      client could choose to reverse less than the credited amount.
--   3. Concurrent award/reverse/correct calls for the same source identity
--      could both pass the "already recorded" check before either committed.
--      The unique index prevented duplicates but surfaced a raw constraint
--      error instead of a deterministic idempotent result.
--   4. Corrections always wrote `revision = original.revision + 1`, so every
--      later correction wrote the same revision number and a stale correction
--      could silently win.
--   5. The approval reference and the source revision used to compute a
--      recognition were not recorded with the ledger row.
--
-- Accounting convention is unchanged: score = SUM(points) over every entry,
-- including negative reversal rows and signed correction deltas.

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS approval_reference TEXT;

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS source_revision TEXT;

CREATE INDEX IF NOT EXISTS idx_ranking_ledger_approval
  ON ranking_ledger_entries (approval_reference)
  WHERE approval_reference IS NOT NULL;

-- ── Award ──────────────────────────────────────────────────────────────────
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
  p_idempotency_key TEXT DEFAULT NULL,
  p_approval_reference TEXT DEFAULT NULL,
  p_source_revision TEXT DEFAULT NULL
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

  IF COALESCE(btrim(p_athlete_id), '') = ''
     OR COALESCE(btrim(p_stable_source_id), '') = '' THEN
    RETURN QUERY SELECT FALSE, 'invalid_source_identity'::TEXT, p_entry_id::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  -- Serialize every mutation for this sporting source identity. The unique
  -- index remains the durable guard, but the lock turns a concurrent duplicate
  -- into the deterministic `source_identity_already_recorded` result.
  PERFORM pg_advisory_xact_lock(
    hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key)
  );

  SELECT * INTO v_existing
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal'
    AND e.is_delta = FALSE
  ORDER BY e.revision DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT
      FALSE,
      CASE WHEN v_existing.entry_status = 'reversed'
        THEN 'source_identity_already_reversed'::TEXT
        ELSE 'source_identity_already_recorded'::TEXT
      END,
      v_existing.id::TEXT,
      v_existing.points::NUMERIC;
    RETURN;
  END IF;

  -- A reversal row also blocks restoration of the same source, even if the
  -- original was never marked (defence in depth).
  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id
      AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id
      AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'source_identity_already_reversed'::TEXT, p_entry_id::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, idempotency_key, explanation, revision, source_record_kind,
    approval_reference, source_revision
  ) VALUES (
    p_entry_id, p_athlete_id, p_policy_version_id, p_contribution_type::TEXT, p_stable_source_id,
    p_category_key, p_points, p_source_event_id, p_source_record_id, p_occurred_on, NOW(),
    p_recorded_by, 'active', p_idempotency_key, p_explanation, 1, p_contribution_type::TEXT,
    p_approval_reference, p_source_revision
  );

  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (
    p_entry_id, 'applied', p_recorded_by, 'entry awarded',
    jsonb_build_object(
      'points', p_points,
      'approval_reference', p_approval_reference,
      'source_revision', p_source_revision
    )
  );

  RETURN QUERY SELECT TRUE, ''::TEXT, p_entry_id::TEXT, p_points::NUMERIC;
END;
$$;

-- ── Reverse the full net balance ───────────────────────────────────────────
DROP FUNCTION IF EXISTS reverse_ranking_entry(TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT);

CREATE OR REPLACE FUNCTION reverse_ranking_entry(
  p_athlete_id TEXT,
  p_stable_source_id TEXT,
  p_category_key TEXT,
  p_reason TEXT,
  p_authorized_by TEXT,
  p_entry_id TEXT DEFAULT NULL
) RETURNS TABLE (
  reversed BOOLEAN,
  reason TEXT,
  entry_id TEXT,
  points NUMERIC
) LANGUAGE plpgsql AS $$
DECLARE
  v_target RECORD;
  v_net NUMERIC;
  v_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key)
  );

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
    RETURN QUERY SELECT FALSE, 'unknown_source_identity'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id
      AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id
      AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'already_reversed'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  -- Full net balance: original plus every signed correction delta. Never a
  -- caller-chosen partial amount.
  SELECT COALESCE(SUM(e.points), 0)
  INTO v_net
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal';

  IF v_net <= 0 THEN
    RETURN QUERY SELECT FALSE, 'nothing_to_reverse'::TEXT, ''::TEXT, 0::NUMERIC;
    RETURN;
  END IF;

  v_id := COALESCE(
    p_entry_id,
    'rl_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int
  );

  INSERT INTO ranking_ledger_entries (
    id, athlete_id, policy_version_id, contribution_type, stable_source_id, category_key,
    points, source_event_id, source_record_id, occurred_on, recorded_at, recorded_by,
    entry_status, reversal_of_entry_id, explanation, approval_reference, source_revision
  ) VALUES (
    v_id, p_athlete_id, v_target.policy_version_id, 'reversal',
    'reversal:' || v_target.stable_source_id, p_category_key, -v_net,
    v_target.source_event_id, v_target.id, CURRENT_DATE, NOW(), p_authorized_by,
    'active', v_target.id, 'Authorized full-net reversal: ' || p_reason,
    v_target.approval_reference, v_target.source_revision
  );

  -- Mark every entry belonging to the source, not only the original, so the
  -- state is internally consistent. The signed rows stay in the sum.
  UPDATE ranking_ledger_entries
  SET entry_status = 'reversed', reversed_by_entry_id = v_id
  WHERE athlete_id = p_athlete_id
    AND stable_source_id = p_stable_source_id
    AND category_key = p_category_key
    AND contribution_type <> 'reversal';

  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (
    v_id, 'reversed', p_authorized_by, p_reason,
    jsonb_build_object('amount', v_net, 'net', TRUE)
  );

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_net::NUMERIC;
END;
$$;

-- ── Correct with a signed delta and a safe revision ────────────────────────
DROP FUNCTION IF EXISTS replace_ranking_entry(TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION replace_ranking_entry(
  p_athlete_id TEXT,
  p_stable_source_id TEXT,
  p_category_key TEXT,
  p_new_points NUMERIC,
  p_reason TEXT,
  p_authorized_by TEXT,
  p_entry_id TEXT DEFAULT NULL,
  p_expected_revision INTEGER DEFAULT NULL,
  p_source_revision TEXT DEFAULT NULL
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
  v_current_revision INTEGER;
  v_id TEXT;
BEGIN
  IF p_new_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'corrected_value_must_be_non_negative'::TEXT, ''::TEXT, 0::NUMERIC, 0::NUMERIC;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_athlete_id || '|' || p_stable_source_id || '|' || p_category_key)
  );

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

  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.athlete_id = p_athlete_id
      AND r.contribution_type = 'reversal'
      AND r.stable_source_id = 'reversal:' || p_stable_source_id
      AND r.category_key = p_category_key
  ) THEN
    RETURN QUERY SELECT FALSE, 'already_reversed'::TEXT, v_target.id::TEXT, 0::NUMERIC, 0::NUMERIC;
    RETURN;
  END IF;

  SELECT
    COALESCE(SUM(e.points), 0),
    COALESCE(MAX(e.revision), 1)
  INTO v_current, v_current_revision
  FROM ranking_ledger_entries e
  WHERE e.athlete_id = p_athlete_id
    AND e.stable_source_id = p_stable_source_id
    AND e.category_key = p_category_key
    AND e.contribution_type <> 'reversal';

  IF p_expected_revision IS NOT NULL AND p_expected_revision <> v_current_revision THEN
    RETURN QUERY SELECT FALSE, 'stale_revision'::TEXT, v_target.id::TEXT, 0::NUMERIC, ROUND(v_current, 2)::NUMERIC;
    RETURN;
  END IF;

  v_delta := ROUND(p_new_points - v_current, 2);

  IF v_delta = 0 THEN
    RETURN QUERY SELECT TRUE, 'no_change'::TEXT, v_target.id::TEXT, 0::NUMERIC,
      ROUND(p_new_points, 2)::NUMERIC;
    RETURN;
  END IF;

  v_id := COALESCE(
    p_entry_id,
    'rc_' || v_target.id || '_' || to_char(NOW(), 'YYYYMMDDHH24MISSUS') || '_' || floor(random() * 1000000)::int
  );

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
  VALUES (
    v_id, 'superseded', p_authorized_by, p_reason,
    jsonb_build_object(
      'from', v_current,
      'to', p_new_points,
      'delta', v_delta,
      'revision', v_current_revision + 1,
      'expected_revision', p_expected_revision
    )
  );

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_delta::NUMERIC, ROUND(p_new_points, 2)::NUMERIC;
END;
$$;

GRANT EXECUTE ON FUNCTION award_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

GRANT EXECUTE ON FUNCTION reverse_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

GRANT EXECUTE ON FUNCTION replace_ranking_entry(
  TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, INTEGER, TEXT
) TO service_role;

-- Effective privileges: new functions in `public` default to PUBLIC EXECUTE.
-- The durable ranking ledger may not be callable by unauthenticated or
-- low-privilege roles, so PUBLIC is revoked explicitly and only the trusted
-- server-side role keeps EXECUTE.
REVOKE EXECUTE ON FUNCTION award_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION reverse_ranking_entry(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION replace_ranking_entry(
  TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, INTEGER, TEXT
) FROM PUBLIC;

-- The read path is equally restricted: only the service role may read ledger
-- totals, so a score can never be probed by an anon or authenticated role. The
-- signature is resolved at runtime because migration 067 widened the athlete
-- identity, so a hard-coded argument list would silently match nothing.
DO $$
DECLARE
  v_signature TEXT;
BEGIN
  FOR v_signature IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('ranking_athlete_score', 'ranking_contribution_breakdown')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', v_signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_signature);
  END LOOP;
END $$;
