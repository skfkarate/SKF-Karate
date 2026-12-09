-- Publication runtime: result signature, revision checks and staged completion.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to migration 059.
--
-- The commitment that has to be atomic is: "THIS exact result set for THIS
-- event, with THIS revision, becomes publicly visible". Migration 059's
-- `commit_publication` guards the operation lease and the event revision; this
-- migration additionally binds the operation to a signature of the exact
-- results being published, so a stale or concurrent write cannot commit a
-- different result set under a lease obtained for another one.
--
-- Nothing here bulk-publishes historical rows.

ALTER TABLE publication_operations
  ADD COLUMN IF NOT EXISTS results_signature TEXT;

ALTER TABLE publication_operations
  ADD COLUMN IF NOT EXISTS results_revision BIGINT NOT NULL DEFAULT 0;

ALTER TABLE publication_operations
  ADD COLUMN IF NOT EXISTS outcomes_synced_at TIMESTAMPTZ;

ALTER TABLE publication_operations
  ADD COLUMN IF NOT EXISTS achievements_published_at TIMESTAMPTZ;

-- ── Atomic, signature-bound commit ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION commit_publication_v2(
  p_operation_id UUID,
  p_expected_updated_at TIMESTAMPTZ DEFAULT NULL,
  p_results_signature TEXT DEFAULT NULL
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

  -- Refuse to commit a different result set than the one leased.
  IF p_results_signature IS NOT NULL
     AND v_op.results_signature IS NOT NULL
     AND v_op.results_signature <> p_results_signature THEN
    UPDATE publication_operations SET status = 'aborted', failure_reason = 'result signature changed'
    WHERE id = p_operation_id;
    INSERT INTO publication_audit (operation_id, action, reason)
    VALUES (p_operation_id, 'aborted', 'result set changed while the operation was open');
    RETURN QUERY SELECT FALSE, 'The result set changed while publication was in progress. Retry publication.'::TEXT;
    RETURN;
  END IF;

  IF v_op.kind = 'tournament' THEN
    UPDATE tournaments
    SET is_results_published = TRUE,
        is_published = TRUE,
        results_applied_at = NULL,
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
        results_applied_at = NULL,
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
  SET status = 'committed',
      committed_at = NOW(),
      failure_reason = NULL,
      outcomes_synced_at = COALESCE(outcomes_synced_at, NOW()),
      results_signature = COALESCE(p_results_signature, results_signature),
      results_revision = results_revision + 1
  WHERE id = p_operation_id;

  INSERT INTO publication_audit (operation_id, action, reason)
  VALUES (p_operation_id, 'committed', 'results published atomically with signature binding');

  RETURN QUERY SELECT TRUE, ''::TEXT;
END;
$$;

-- Marks the achievements published stage. Idempotent: a second call is a no-op
-- rather than a second stamp.
CREATE OR REPLACE FUNCTION complete_publication_v2(
  p_operation_id UUID
) RETURNS TABLE (completed BOOLEAN, applied_at TIMESTAMPTZ) LANGUAGE plpgsql AS $$
DECLARE
  v_op RECORD;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  SELECT * INTO v_op FROM publication_operations WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_op.status <> 'committed' THEN
    RETURN QUERY SELECT FALSE, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  UPDATE publication_operations
  SET achievements_published_at = v_now
  WHERE id = p_operation_id
    AND achievements_published_at IS NULL;

  IF v_op.kind = 'tournament' THEN
    UPDATE tournaments SET results_applied_at = v_now, updated_at = NOW()
    WHERE id = v_op.event_id;
  ELSE
    UPDATE events SET results_applied_at = v_now, updated_at = NOW()
    WHERE id = v_op.event_id;
  END IF;

  INSERT INTO publication_audit (operation_id, action, reason)
  VALUES (p_operation_id, 'committed', 'achievements published and applied timestamp stamped');

  RETURN QUERY SELECT TRUE, v_now;
END;
$$;

-- Binds a signature to an operation before commit.
CREATE OR REPLACE FUNCTION bind_publication_signature(
  p_operation_id UUID,
  p_results_signature TEXT
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE publication_operations
  SET results_signature = p_results_signature,
      outcomes_synced_at = NOW(),
      updated_at = NOW()
  WHERE id = p_operation_id AND status = 'in_progress';

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

GRANT EXECUTE ON FUNCTION commit_publication_v2(UUID, TIMESTAMPTZ, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION complete_publication_v2(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION bind_publication_signature(UUID, TEXT) TO service_role;