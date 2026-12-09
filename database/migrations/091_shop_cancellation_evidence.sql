-- Financial integrity 091: durable cancellation/reversal evidence and the
-- post-commit processing queue worker primitives.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- Defects corrected:
--   1. Cancelling a shop order only flipped `skf_shop_orders.status`. Reserved
--      stock and redeemed reward points were never restored, and no evidence
--      was written, so a cancelled order silently kept the customer's money
--      (points) and inventory.
--   2. There was no reconciliation surface for an order that claims a points
--      debit but has no durable debit evidence.
--   3. The outbox written by 090 had no safe claim/complete protocol, so a
--      concurrent worker could process one obligation twice.
--
-- Ranking credibility is untouched: no sporting table is read or written.

-- ── Cancellation evidence ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.shop_order_cancellations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL,
  reason TEXT,
  actor_key TEXT,
  points_restored INTEGER NOT NULL DEFAULT 0,
  stock_restored INTEGER NOT NULL DEFAULT 0,
  debit_evidence_present BOOLEAN NOT NULL DEFAULT FALSE,
  reversal_status TEXT NOT NULL DEFAULT 'completed'
    CHECK (reversal_status IN ('completed', 'no_debit_evidence', 'already_reversed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_order_cancellations_order
  ON public.shop_order_cancellations (order_id);

ALTER TABLE public.shop_order_cancellations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_shop_cancellations"
  ON public.shop_order_cancellations;
CREATE POLICY "service_role_full_shop_cancellations"
  ON public.shop_order_cancellations
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── One authoritative cancellation ──────────────────────────────────────────
-- Restores points only when durable debit evidence exists, restores inventory
-- exactly once, cancels the order and records what actually happened. Repeated
-- or concurrent calls are idempotent because the order row is locked first.
DROP FUNCTION IF EXISTS cancel_shop_order(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION cancel_shop_order(
  p_order_id TEXT,
  p_reason TEXT DEFAULT NULL,
  p_actor_key TEXT DEFAULT NULL
) RETURNS TABLE (
  cancelled BOOLEAN,
  reason TEXT,
  points_restored INTEGER,
  stock_restored INTEGER,
  debit_evidence_present BOOLEAN
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_recovery RECORD;
  v_prior RECORD;
  v_points INTEGER := 0;
  v_stock INTEGER := 0;
  v_had_debit BOOLEAN := FALSE;
  v_reversal_status TEXT := 'completed';
  v_balance_before INTEGER := 0;
  v_balance_after INTEGER := 0;
BEGIN
  IF COALESCE(btrim(p_order_id), '') = '' THEN
    RETURN QUERY SELECT FALSE, 'order_id_required'::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- Serialize cancellations for one order. Every later step is therefore
  -- applied at most once for that order.
  SELECT o.* INTO v_order
  FROM skf_shop_orders o
  WHERE o.order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_order'::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF v_order.status = 'cancelled' THEN
    SELECT * INTO v_prior
    FROM shop_order_cancellations c
    WHERE c.order_id = p_order_id;
    RETURN QUERY SELECT
      TRUE,
      'already_cancelled'::TEXT,
      COALESCE(v_prior.points_restored, 0)::INTEGER,
      COALESCE(v_prior.stock_restored, 0)::INTEGER,
      COALESCE(v_prior.debit_evidence_present, FALSE);
    RETURN;
  END IF;

  SELECT srr.* INTO v_recovery
  FROM shop_redemption_recovery srr
  WHERE srr.order_id = p_order_id
  FOR UPDATE;

  IF FOUND AND v_recovery.debit_confirmed_at IS NOT NULL
     AND COALESCE(v_recovery.points, 0) > 0 THEN
    v_had_debit := TRUE;

    IF v_recovery.status = 'reversed' THEN
      v_reversal_status := 'already_reversed';
    ELSE
      SELECT COALESCE(sp.current_balance, 0) INTO v_balance_before
      FROM student_points sp WHERE sp.skf_id = v_recovery.skf_id;

      UPDATE student_points sp
      SET current_balance = COALESCE(sp.current_balance, 0) + v_recovery.points,
          total_redeemed = GREATEST(COALESCE(sp.total_redeemed, 0) - v_recovery.points, 0),
          updated_at = NOW()
      WHERE sp.skf_id = v_recovery.skf_id
      RETURNING sp.current_balance INTO v_balance_after;

      INSERT INTO point_transactions (
        skf_id, type, reason, points, balance_before, balance_after, metadata
      ) VALUES (
        v_recovery.skf_id, 'REDEEM', 'REDEMPTION_REVERSAL', v_recovery.points,
        COALESCE(v_balance_before, 0), COALESCE(v_balance_after, 0),
        jsonb_build_object(
          'orderId', p_order_id,
          'reversalOf', v_recovery.points_transaction_id,
          'restoredPoints', v_recovery.points,
          'actorKey', p_actor_key
        )
      );

      UPDATE shop_redemption_recovery srr
      SET status = 'reversed', last_error = NULL, updated_at = NOW()
      WHERE srr.order_id = p_order_id;

      v_points := v_recovery.points;
    END IF;
  ELSIF FOUND THEN
    -- The order claims a redemption but there is no durable debit evidence.
    -- Restoration is impossible; record it for reconciliation instead of
    -- inventing a refund.
    UPDATE shop_redemption_recovery srr
    SET status = 'failed',
        last_error = 'no debit evidence; restoration refused during cancellation',
        updated_at = NOW()
    WHERE srr.order_id = p_order_id
      AND srr.status <> 'reversed';
    v_reversal_status := 'no_debit_evidence';
  ELSE
    -- Guest / zero-reward order: no debit record is expected.
    v_reversal_status := 'completed';
  END IF;

  -- Restores reserved inventory exactly once and marks the order cancelled.
  v_stock := cancel_order_and_restore_stock(p_order_id);

  INSERT INTO shop_order_cancellations AS c (
    order_id, reason, actor_key, points_restored, stock_restored,
    debit_evidence_present, reversal_status, updated_at
  ) VALUES (
    p_order_id, NULLIF(btrim(COALESCE(p_reason, '')), ''), NULLIF(btrim(COALESCE(p_actor_key, '')), ''),
    v_points, v_stock, v_had_debit, v_reversal_status, NOW()
  )
  ON CONFLICT (order_id) DO UPDATE
    SET reason = COALESCE(EXCLUDED.reason, c.reason),
        actor_key = COALESCE(EXCLUDED.actor_key, c.actor_key),
        points_restored = GREATEST(c.points_restored, EXCLUDED.points_restored),
        stock_restored = GREATEST(c.stock_restored, EXCLUDED.stock_restored),
        debit_evidence_present = c.debit_evidence_present OR EXCLUDED.debit_evidence_present,
        reversal_status = EXCLUDED.reversal_status,
        updated_at = NOW();

  RETURN QUERY SELECT
    TRUE, ''::TEXT, v_points, v_stock, v_had_debit;
END;
$$;

-- ── Reconciliation surface ──────────────────────────────────────────────────
-- Orders that claim a reward debit but have no durable evidence, or that were
-- cancelled without restoring points. Service-role only.
DROP FUNCTION IF EXISTS shop_order_reconciliation_queue(INTEGER);

CREATE OR REPLACE FUNCTION shop_order_reconciliation_queue(
  p_limit INTEGER DEFAULT 100
) RETURNS TABLE (
  order_id TEXT,
  skf_id TEXT,
  order_status TEXT,
  points_used INTEGER,
  recovery_status TEXT,
  debit_confirmed_at TIMESTAMPTZ,
  cancellation_status TEXT,
  issue TEXT
) LANGUAGE SQL
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT
    o.order_id,
    o.skf_id,
    o.status,
    COALESCE(o.points_used, 0),
    srr.status,
    srr.debit_confirmed_at,
    c.reversal_status,
    CASE
      WHEN COALESCE(o.points_used, 0) > 0 AND srr.order_id IS NULL
        THEN 'missing_recovery_row'
      WHEN COALESCE(o.points_used, 0) > 0 AND srr.debit_confirmed_at IS NULL
        THEN 'missing_debit_evidence'
      WHEN o.status = 'cancelled' AND COALESCE(o.points_used, 0) > 0
           AND (c.order_id IS NULL OR c.points_restored = 0)
           AND COALESCE(srr.status, '') <> 'reversed'
        THEN 'cancelled_without_points_restored'
      ELSE 'ok'
    END
  FROM skf_shop_orders o
  LEFT JOIN shop_redemption_recovery srr ON srr.order_id = o.order_id
  LEFT JOIN shop_order_cancellations c ON c.order_id = o.order_id
  WHERE (
    (COALESCE(o.points_used, 0) > 0 AND (srr.order_id IS NULL OR srr.debit_confirmed_at IS NULL))
    OR (
      o.status = 'cancelled'
      AND COALESCE(o.points_used, 0) > 0
      AND (c.order_id IS NULL OR c.points_restored = 0)
      AND COALESCE(srr.status, '') <> 'reversed'
    )
  )
  ORDER BY o.created_at
  LIMIT GREATEST(COALESCE(p_limit, 100), 0);
$$;

-- ── Outbox worker protocol ──────────────────────────────────────────────────
-- Claim a bounded batch with SKIP LOCKED so two workers never process the same
-- obligation. The claim and the status transition are one statement.
DROP FUNCTION IF EXISTS claim_financial_jobs(INTEGER);

CREATE OR REPLACE FUNCTION claim_financial_jobs(
  p_limit INTEGER DEFAULT 10
) RETURNS SETOF financial_processing_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH claimable AS (
    SELECT j.id
    FROM financial_processing_jobs j
    WHERE (
        j.status = 'pending'
        AND j.available_at <= NOW()
      )
      OR (
        -- A worker that died mid-job must not strand the obligation forever.
        j.status = 'processing'
        AND j.claimed_at < NOW() - INTERVAL '5 minutes'
      )
    ORDER BY j.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(COALESCE(p_limit, 10), 0)
  ), claimed AS (
    UPDATE financial_processing_jobs j
    SET status = 'processing',
        claimed_at = NOW(),
        attempts = j.attempts + 1,
        updated_at = NOW()
    FROM claimable c
    WHERE j.id = c.id
    RETURNING j.*
  )
  SELECT * FROM claimed;
END;
$$;

DROP FUNCTION IF EXISTS complete_financial_job(UUID, BOOLEAN, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION complete_financial_job(
  p_id UUID,
  p_succeeded BOOLEAN,
  p_error TEXT DEFAULT NULL,
  p_retry_seconds INTEGER DEFAULT 60
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempts INTEGER;
BEGIN
  SELECT attempts INTO v_attempts
  FROM financial_processing_jobs
  WHERE id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF p_succeeded THEN
    UPDATE financial_processing_jobs
    SET status = 'completed',
        last_error = NULL,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE id = p_id;
    RETURN TRUE;
  END IF;

  -- Retry with backoff while the attempt budget lasts; only then park the job
  -- as failed so an operator can see it. The obligation is never dropped.
  UPDATE financial_processing_jobs
  SET status = CASE WHEN v_attempts >= 10 THEN 'failed' ELSE 'pending' END,
      last_error = p_error,
      available_at = NOW() + make_interval(secs => GREATEST(COALESCE(p_retry_seconds, 60), 1)),
      completed_at = NULL,
      updated_at = NOW()
  WHERE id = p_id;

  RETURN TRUE;
END;
$$;

-- ── Privileges ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_role_list TEXT := 'PUBLIC';
  v_fn TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    v_role_list := v_role_list || ', anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    v_role_list := v_role_list || ', authenticated';
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'cancel_shop_order(TEXT, TEXT, TEXT)',
    'shop_order_reconciliation_queue(INTEGER)',
    'claim_financial_jobs(INTEGER)',
    'complete_financial_job(UUID, BOOLEAN, TEXT, INTEGER)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', v_fn, v_role_list);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
    END IF;
  END LOOP;
END;
$$;
