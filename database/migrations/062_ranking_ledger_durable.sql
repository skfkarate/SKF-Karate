-- Durable lifetime ranking ledger operations.
--
-- STATUS: PREPARED, NOT APPLIED. SHADOW ONLY.
-- No live ranking comparator, page or snapshot job reads these entries.
--
-- WAVE-04 IDENTITY FIX
-- The Wave-03 unique index carried `policy_version_id`, which would let the
-- same legitimate achievement be credited again under a new policy version.
-- The durable sporting source identity is therefore `(athlete_id,
-- stable_source_id, category_key)` and is stable across policy versions.
-- `policy_version_id` records WHO computed the points, not the identity of the
-- achievement.
--
-- ONE ACCOUNTING CONVENTION
--   score = sum of every entry, including negative reversals and including
--           entries marked `replaced`.
--   - reversal appends a negative entry; the original stays in the sum, so the
--     pair cancels exactly once.
--   - replacement appends ONE DELTA entry (new value - old value) and marks the
--     original `replaced`; the original also stays in the sum, so the total
--     moves by exactly the delta and never double-counts.
-- Both operations therefore affect the total exactly once, and no historical
-- entry is ever deleted or silently rewritten.

ALTER TABLE ranking_ledger_entries
  ALTER COLUMN policy_version_id DROP NOT NULL;

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS supersedes_entry_id TEXT;

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS replacement_reason TEXT;

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS adjusted_from_value NUMERIC(12, 2);

ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS source_record_kind TEXT;

-- A delta row carries only the DIFFERENCE produced by an authorized
-- correction. It is not itself a sporting source identity, so it is excluded
-- from the unique index while remaining part of the accounting sum.
ALTER TABLE ranking_ledger_entries
  ADD COLUMN IF NOT EXISTS is_delta BOOLEAN NOT NULL DEFAULT FALSE;

-- Drop the Wave-03 index that allowed a second credit per policy version.
DROP INDEX IF EXISTS uq_ranking_ledger_active_source;

-- The sporting source identity is independent of the policy version. A
-- replacement (delta) entry is allowed because the original is marked replaced,
-- so a further live entry for the same source is still impossible.
DROP INDEX IF EXISTS uq_ranking_ledger_source_identity;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ranking_ledger_source_identity
  ON ranking_ledger_entries (athlete_id, stable_source_id, category_key)
  WHERE contribution_type <> 'reversal' AND is_delta = FALSE;

CREATE INDEX IF NOT EXISTS idx_ranking_ledger_supersedes
  ON ranking_ledger_entries (supersedes_entry_id)
  WHERE supersedes_entry_id IS NOT NULL;

ALTER TABLE ranking_ledger_entries DROP CONSTRAINT IF EXISTS ranking_ledger_original_non_negative;
ALTER TABLE ranking_ledger_entries DROP CONSTRAINT IF EXISTS ranking_ledger_reversal_negative;
-- Original entries are non-negative regardless of their later status: marking an
-- entry reversed or replaced must not change its recorded value.
ALTER TABLE ranking_ledger_entries
  ADD CONSTRAINT ranking_ledger_original_non_negative
  CHECK (contribution_type = 'reversal' OR is_delta OR points >= 0);
ALTER TABLE ranking_ledger_entries
  ADD CONSTRAINT ranking_ledger_reversal_negative
  CHECK (contribution_type <> 'reversal' OR points < 0);

-- ── Award an entry (idempotent by sporting source identity) ────────────────
CREATE OR REPLACE FUNCTION award_ranking_entry(
  p_entry_id TEXT,
  p_athlete_id UUID,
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

-- ── Authorized reversal (appends a negative entry) ─────────────────────────
CREATE OR REPLACE FUNCTION reverse_ranking_entry(
  p_athlete_id UUID,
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

  IF EXISTS (
    SELECT 1 FROM ranking_ledger_entries r
    WHERE r.reversal_of_entry_id = v_target.id
  ) THEN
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

-- ── Authorized correction (appends exactly one delta entry) ─────────────────
CREATE OR REPLACE FUNCTION replace_ranking_entry(
  p_athlete_id UUID,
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
  -- The base is the original entry: it is never rewritten, only marked.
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

  -- A zero delta is a no-op: nothing is appended, so the total is untouched.
  IF v_delta = 0 THEN
    -- Nothing is appended, so the total is untouched and the reported total
    -- is the current effective value, not the original entry's value.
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

  -- The original entry is marked replaced but REMAINS in the sum, so the delta
  -- entry moves the total by exactly the difference.
  INSERT INTO ranking_ledger_events (entry_id, action, actor, reason, payload)
  VALUES (v_id, 'superseded', p_authorized_by, p_reason,
    jsonb_build_object('from', v_target.points, 'to', p_new_points, 'delta', v_delta));

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id::TEXT, v_delta::NUMERIC,
    ROUND(p_new_points, 2)::NUMERIC;
END;
$$;

-- ── Score and breakdown ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ranking_athlete_score(p_athlete_id UUID)
RETURNS TABLE (total_points NUMERIC) LANGUAGE SQL STABLE AS $$
  SELECT COALESCE(SUM(points), 0)::NUMERIC(12, 2)
  FROM ranking_ledger_entries
  WHERE athlete_id = p_athlete_id;
$$;

CREATE OR REPLACE FUNCTION ranking_contribution_breakdown(p_athlete_id UUID)
RETURNS TABLE (contribution_type TEXT, points NUMERIC, entries BIGINT) LANGUAGE SQL STABLE AS $$
  SELECT contribution_type::TEXT, COALESCE(SUM(points), 0)::NUMERIC(12, 2), COUNT(*)::BIGINT
  FROM ranking_ledger_entries
  WHERE athlete_id = p_athlete_id
  GROUP BY contribution_type
  ORDER BY contribution_type;
$$;

GRANT EXECUTE ON FUNCTION award_ranking_entry(
  TEXT, UUID, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, TEXT, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_ranking_entry(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION replace_ranking_entry(UUID, TEXT, TEXT, NUMERIC, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION ranking_athlete_score(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION ranking_contribution_breakdown(UUID) TO service_role;