-- Publication operation ledger and atomic commit path.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- The Wave-02 publication flow is a multi-step sequence
-- (save hidden -> sync pending -> expose -> publish). It is retry-safe but it
-- is NOT atomic: a process death or a concurrent writer between the steps can
-- leave an event exposed with unpublished achievements, or hidden with applied
-- achievements. This migration adds a durable, leasable operation record plus
-- an atomic commit RPC so the application can be changed to a real
-- single-statement commit without changing behaviour for old rows.
--
-- NO ROW IS BACKFILLED. Legacy `NULL` tournaments are never bulk-published.

CREATE TABLE IF NOT EXISTS publication_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('tournament', 'event')),
  event_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'committed', 'aborted', 'stale')),
  -- Idempotency: the same logical publication attempt carries one key.
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  actor_staff_id TEXT,
  actor_name TEXT,
  lease_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '60 seconds'),
  expected_updated_at TIMESTAMPTZ,
  failure_reason TEXT,
  committed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_publication_operations_idempotency
  ON publication_operations (kind, event_id, idempotency_key);

-- At most one live operation per event: this is the concurrency guard.
CREATE UNIQUE INDEX IF NOT EXISTS uq_publication_operations_live
  ON publication_operations (kind, event_id)
  WHERE status = 'in_progress';

CREATE INDEX IF NOT EXISTS idx_publication_operations_status
  ON publication_operations (status, lease_until);

ALTER TABLE publication_operations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_publication_operations" ON publication_operations;
CREATE POLICY "service_role_full_publication_operations" ON publication_operations
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Audit ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS publication_audit (
  id BIGSERIAL PRIMARY KEY,
  operation_id UUID NOT NULL REFERENCES publication_operations(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('begun', 'committed', 'aborted', 'stamped_stale', 'reconciled')),
  actor_staff_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_publication_audit_operation
  ON publication_audit (operation_id, created_at DESC);

ALTER TABLE publication_audit ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_publication_audit" ON publication_audit;
CREATE POLICY "service_role_full_publication_audit" ON publication_audit
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Atomic commit ─────────────────────────────────────────────────────────
-- One statement. Either the event and its publication flag move together, or
-- nothing moves. `expected_updated_at` implements optimistic concurrency so a
-- stale writer cannot overwrite a newer edit.
CREATE OR REPLACE FUNCTION begin_publication(
  p_kind TEXT,
  p_event_id TEXT,
  p_idempotency_key TEXT,
  p_payload_hash TEXT,
  p_actor_staff_id TEXT DEFAULT NULL,
  p_actor_name TEXT DEFAULT NULL
) RETURNS TABLE (
  operation_id UUID,
  status TEXT,
  reason TEXT
) LANGUAGE plpgsql AS $$
DECLARE
  v_id UUID;
  v_existing RECORD;
BEGIN
  SELECT * INTO v_existing
  FROM publication_operations
  WHERE publication_operations.kind = p_kind
    AND publication_operations.event_id = p_event_id
    AND publication_operations.status = 'in_progress'
    AND publication_operations.lease_until > NOW()
  FOR UPDATE SKIP LOCKED;

  IF FOUND THEN
    RETURN QUERY SELECT v_existing.id, 'in_progress'::TEXT,
      'Another publication operation is currently in progress for this event.'::TEXT;
    RETURN;
  END IF;

  INSERT INTO publication_operations (
    kind, event_id, idempotency_key, payload_hash, actor_staff_id, actor_name, status
  ) VALUES (p_kind, p_event_id, p_idempotency_key, p_payload_hash, p_actor_staff_id, p_actor_name, 'in_progress')
  ON CONFLICT (kind, event_id, idempotency_key)
  DO UPDATE SET updated_at = NOW(), status = 'in_progress', lease_until = NOW() + INTERVAL '60 seconds'
  RETURNING id INTO v_id;

  INSERT INTO publication_audit (operation_id, action, actor_staff_id, reason)
  VALUES (v_id, 'begun', p_actor_staff_id, 'publication started');

  RETURN QUERY SELECT v_id, 'in_progress'::TEXT, ''::TEXT;
END;
$$;

CREATE OR REPLACE FUNCTION commit_publication(
  p_operation_id UUID,
  p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
) RETURNS TABLE (committed BOOLEAN, reason TEXT) LANGUAGE plpgsql AS $$
DECLARE
  v_op RECORD;
BEGIN
  SELECT * INTO v_op FROM publication_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'Unknown publication operation.'::TEXT;
    RETURN;
  END IF;

  IF v_op.status <> 'in_progress' THEN
    RETURN QUERY SELECT FALSE, ('Operation already ' || v_op.status)::TEXT;
    RETURN;
  END IF;

  IF v_op.lease_until < NOW() THEN
    UPDATE publication_operations SET status = 'stale', failure_reason = 'lease expired'
    WHERE id = p_operation_id;
    INSERT INTO publication_audit (operation_id, action, reason)
    VALUES (p_operation_id, 'stamped_stale', 'commit attempted after lease expiry');
    RETURN QUERY SELECT FALSE, 'Publication lease expired; retry publication.'::TEXT;
    RETURN;
  END IF;

  IF v_op.kind = 'tournament' THEN
    UPDATE tournaments
    SET is_results_published = TRUE,
        is_published = TRUE,
        results_applied_at = NOW(),
        updated_at = NOW()
    WHERE id = v_op.event_id
      AND (p_expected_updated_at IS NULL OR updated_at = p_expected_updated_at);

    IF NOT FOUND THEN
      UPDATE publication_operations SET status = 'aborted', failure_reason = 'event changed concurrently'
      WHERE id = p_operation_id;
      INSERT INTO publication_audit (operation_id, action, reason)
      VALUES (p_operation_id, 'aborted', 'concurrent modification detected');
      RETURN QUERY SELECT FALSE, 'The event changed concurrently; publication was not applied.'::TEXT;
      RETURN;
    END IF;
  ELSE
    UPDATE events
    SET is_results_published = TRUE,
        is_published = TRUE,
        results_applied_at = NOW(),
        updated_at = NOW()
    WHERE id = v_op.event_id
      AND (p_expected_updated_at IS NULL OR updated_at = p_expected_updated_at);

    IF NOT FOUND THEN
      UPDATE publication_operations SET status = 'aborted', failure_reason = 'event changed concurrently'
      WHERE id = p_operation_id;
      INSERT INTO publication_audit (operation_id, action, reason)
      VALUES (p_operation_id, 'aborted', 'concurrent modification detected');
      RETURN QUERY SELECT FALSE, 'The event changed concurrently; publication was not applied.'::TEXT;
      RETURN;
    END IF;
  END IF;

  UPDATE publication_operations
  SET status = 'committed', committed_at = NOW(), failure_reason = NULL
  WHERE id = p_operation_id;

  INSERT INTO publication_audit (operation_id, action, reason)
  VALUES (p_operation_id, 'committed', 'results published atomically');

  RETURN QUERY SELECT TRUE, ''::TEXT;
END;
$$;

CREATE OR REPLACE FUNCTION abort_publication(
  p_operation_id UUID,
  p_reason TEXT DEFAULT 'withdrawn'
) RETURNS TABLE (aborted BOOLEAN, reason TEXT) LANGUAGE plpgsql AS $$
DECLARE
  v_op RECORD;
BEGIN
  SELECT * INTO v_op FROM publication_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'Unknown publication operation.'::TEXT;
    RETURN;
  END IF;
  IF v_op.status <> 'in_progress' THEN
    RETURN QUERY SELECT FALSE, ('Operation already ' || v_op.status)::TEXT;
    RETURN;
  END IF;

  IF v_op.kind = 'tournament' THEN
    UPDATE tournaments SET is_results_published = FALSE, is_published = FALSE,
      show_in_journey = FALSE, results_applied_at = NULL, updated_at = NOW()
    WHERE id = v_op.event_id;
  ELSE
    UPDATE events SET is_results_published = FALSE, is_published = FALSE,
      show_in_journey = FALSE, results_applied_at = NULL, updated_at = NOW()
    WHERE id = v_op.event_id;
  END IF;

  UPDATE publication_operations SET status = 'aborted', failure_reason = p_reason
  WHERE id = p_operation_id;

  INSERT INTO publication_audit (operation_id, action, reason)
  VALUES (p_operation_id, 'aborted', p_reason);

  RETURN QUERY SELECT TRUE, ''::TEXT;
END;
$$;

-- Marks expired in-progress operations stale. It NEVER publishes anything:
-- a stale operation must be retried or reviewed by a human.
CREATE OR REPLACE FUNCTION stale_publication_sweep()
RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE
  v_count INTEGER;
BEGIN
  WITH expired AS (
    UPDATE publication_operations
    SET status = 'stale', failure_reason = 'lease expired; requires retry or review'
    WHERE status = 'in_progress' AND lease_until < NOW()
    RETURNING id
  ), audited AS (
    INSERT INTO publication_audit (operation_id, action, reason)
    SELECT id, 'stamped_stale', 'lease expired' FROM expired
  )
  SELECT COUNT(*)::INTEGER INTO v_count FROM expired;
  RETURN v_count;
END;
$$;

-- Read-only reconciliation queue. Historical `NULL` rows are listed for review;
-- nothing here ever publishes them.
CREATE OR REPLACE FUNCTION publication_reconciliation_queue()
RETURNS TABLE (
  kind TEXT,
  event_id TEXT,
  event_name TEXT,
  is_published BOOLEAN,
  is_results_published BOOLEAN,
  results_count INTEGER,
  updated_at TIMESTAMPTZ,
  stale_operations INTEGER
) LANGUAGE SQL STABLE AS $$
  SELECT 'tournament'::TEXT AS kind, id AS event_id, name AS event_name,
         is_published, is_results_published,
         COALESCE(jsonb_array_length(results::jsonb), 0)::INTEGER AS results_count,
         updated_at,
         (SELECT COUNT(*)::INTEGER FROM publication_operations o
           WHERE o.event_id = id::text AND o.status = 'stale') AS stale_operations
  FROM tournaments
  WHERE is_results_published IS NULL OR is_results_published = FALSE
  UNION ALL
  SELECT 'event'::TEXT AS kind, id AS event_id, name AS event_name,
         is_published, is_results_published,
         COALESCE(jsonb_array_length(results::jsonb), 0)::INTEGER AS results_count,
         updated_at,
         (SELECT COUNT(*)::INTEGER FROM publication_operations o
           WHERE o.event_id = id::text AND o.status = 'stale') AS stale_operations
  FROM events
  WHERE is_results_published IS NULL OR is_results_published = FALSE;
$$;

GRANT EXECUTE ON FUNCTION begin_publication(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION commit_publication(UUID, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION abort_publication(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION stale_publication_sweep() TO service_role;
GRANT EXECUTE ON FUNCTION publication_reconciliation_queue() TO service_role;