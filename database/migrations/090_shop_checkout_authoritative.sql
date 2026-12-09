-- Financial integrity 090: one authoritative shop-checkout transaction for
-- every actor (guest, zero-reward athlete, reward-redeeming athlete), with
-- actor-bound idempotency and a durable post-commit outbox.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- Defects corrected:
--   1. Guest and zero-point checkouts called `reserveInventoryAtomic()` (a REST
--      update) and then `place_shop_order()` (which reserves again). Stock could
--      be decremented twice, or leaked if the second write failed.
--   2. Two different guests both have `skf_id = NULL`, so an idempotency key
--      could replay another guest's order. Idempotency was a route-level
--      check-then-act with a partial payload comparison.
--   3. There was no operation type and no committed-result record.
--   4. Notification and fee reconciliation were best-effort after commit; a
--      crash lost the fee obligation forever.
--
-- This migration makes one function do, in one transaction:
--   price + stock validation, stock reservation, reward debit, order insert,
--   durable debit evidence, idempotency commit and post-commit job enqueue.
--
-- Ranking credibility is untouched: no sporting table is read or written.

-- ── Idempotency ledger ─────────────────────────────────────────────────────
-- `idempotency_key` is globally unique per operation type. A key presented by
-- a different actor is refused rather than silently replayed: a replay token is
-- not transferable between customers.
CREATE TABLE IF NOT EXISTS public.checkout_operations (
  operation_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  order_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'committed', 'failed')),
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (operation_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_checkout_operations_order
  ON public.checkout_operations (order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_operations_actor
  ON public.checkout_operations (actor_key, created_at DESC);

ALTER TABLE public.checkout_operations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_checkout_operations"
  ON public.checkout_operations;
CREATE POLICY "service_role_full_checkout_operations"
  ON public.checkout_operations
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Post-commit outbox ─────────────────────────────────────────────────────
-- Written by the same transaction that creates the order, so a committed order
-- can never lose its notification/fee obligation. `processing_key` is the
-- stable identity; retrying a job can never duplicate the obligation.
CREATE TABLE IF NOT EXISTS public.financial_processing_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type TEXT NOT NULL
    CHECK (job_type IN ('shop_notification', 'shop_fee_reconciliation')),
  processing_key TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_financial_jobs_pending
  ON public.financial_processing_jobs (available_at, created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_financial_jobs_source
  ON public.financial_processing_jobs (source_type, source_id);

ALTER TABLE public.financial_processing_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_financial_jobs"
  ON public.financial_processing_jobs;
CREATE POLICY "service_role_full_financial_jobs"
  ON public.financial_processing_jobs
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── The authoritative checkout ─────────────────────────────────────────────
DROP FUNCTION IF EXISTS checkout_shop_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER,
  INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION checkout_shop_order(
  p_order_id TEXT,
  p_actor_key TEXT,
  p_skf_id TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_type TEXT,
  p_items JSONB,
  p_subtotal INTEGER,
  p_shipping_fee INTEGER,
  p_total INTEGER,
  p_discount INTEGER,
  p_points_used INTEGER,
  p_promo_code TEXT,
  p_status TEXT,
  p_fulfillment_method TEXT,
  p_address JSONB,
  p_idempotency_key TEXT DEFAULT NULL,
  p_request_fingerprint TEXT DEFAULT NULL
) RETURNS TABLE (
  placed BOOLEAN,
  reason TEXT,
  result_order_id TEXT,
  result_balance_after INTEGER,
  points_debited INTEGER,
  replayed BOOLEAN
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_points INTEGER := COALESCE(p_points_used, 0);
  v_actor TEXT := NULLIF(btrim(COALESCE(p_actor_key, '')), '');
  v_key TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_fingerprint TEXT := COALESCE(NULLIF(btrim(COALESCE(p_request_fingerprint, '')), ''), '');
  v_existing RECORD;
  v_op RECORD;
  v_points_row RECORD;
  v_balance INTEGER := 0;
  v_txn_id UUID;
  v_item RECORD;
  v_product RECORD;
  v_variants JSONB;
  v_variant JSONB;
  v_requested INTEGER;
  v_available INTEGER;
  v_index INTEGER;
  v_items JSONB := COALESCE(p_items, '[]'::jsonb);
  v_item_count INTEGER := 0;
  v_computed_subtotal INTEGER := 0;
BEGIN
  IF v_actor IS NULL THEN
    RETURN QUERY SELECT FALSE, 'actor_identity_required'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Idempotency gate ────────────────────────────────────────────────────
  -- Serialize the key first. The row is written in the same transaction as the
  -- order, so a rolled-back attempt leaves no `pending` row behind.
  IF v_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('shop_checkout|' || v_key));

    SELECT * INTO v_op
    FROM checkout_operations o
    WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;

    IF FOUND THEN
      IF v_op.actor_key <> v_actor THEN
        RETURN QUERY SELECT FALSE, 'idempotency_actor_mismatch'::TEXT,
          v_op.order_id::TEXT, 0::INTEGER, 0::INTEGER, TRUE;
        RETURN;
      END IF;
      IF v_fingerprint <> '' AND v_op.request_fingerprint <> v_fingerprint THEN
        RETURN QUERY SELECT FALSE, 'idempotency_conflict'::TEXT,
          v_op.order_id::TEXT, 0::INTEGER, 0::INTEGER, TRUE;
        RETURN;
      END IF;
      IF v_op.status = 'committed' THEN
        RETURN QUERY SELECT TRUE, ''::TEXT, v_op.order_id::TEXT,
          COALESCE((v_op.result->>'balance_after')::INTEGER, 0),
          COALESCE((v_op.result->>'points_debited')::INTEGER, 0), TRUE;
        RETURN;
      END IF;
      -- status = 'pending' after acquiring the lock can only be a row written
      -- by a transaction that later rolled back and was vacuumed, or a legacy
      -- row. Continue and commit it below.
      UPDATE checkout_operations o
      SET updated_at = NOW()
      WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;
    ELSE
      INSERT INTO checkout_operations (
        operation_type, idempotency_key, actor_key, request_fingerprint,
        order_id, status, updated_at
      ) VALUES (
        'shop_checkout', v_key, v_actor, v_fingerprint, p_order_id, 'pending', NOW()
      );
    END IF;
  END IF;

  -- ── Existing order (non-idempotent retry or committed idempotent order) ──
  SELECT o.* INTO v_existing FROM skf_shop_orders o WHERE o.order_id = p_order_id;
  IF FOUND THEN
    -- The order identity must belong to the same actor. Guest orders have a
    -- NULL skf_id, so only the actor ledger can prove ownership.
    IF v_key IS NOT NULL AND v_actor IS NOT NULL THEN
      SELECT * INTO v_op FROM checkout_operations o
      WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;
      IF FOUND AND v_op.actor_key <> v_actor THEN
        RETURN QUERY SELECT FALSE, 'order_identity_mismatch'::TEXT, p_order_id::TEXT,
          0::INTEGER, 0::INTEGER, TRUE;
        RETURN;
      END IF;
    END IF;
    IF p_skf_id IS NOT NULL AND v_existing.skf_id IS NOT NULL
       AND v_existing.skf_id <> p_skf_id THEN
      RETURN QUERY SELECT FALSE, 'order_identity_mismatch'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, TRUE;
      RETURN;
    END IF;

    IF p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> '' THEN
      SELECT sp.current_balance INTO v_balance
      FROM student_points sp WHERE sp.skf_id = p_skf_id;
    END IF;

    IF v_key IS NOT NULL THEN
      UPDATE checkout_operations o
      SET status = 'committed', updated_at = NOW(),
          result = jsonb_build_object(
            'order_id', p_order_id,
            'balance_after', COALESCE(v_balance, 0),
            'points_debited', 0,
            'replayed', TRUE
          )
      WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;
    END IF;

    RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT,
      COALESCE(v_balance, 0), 0::INTEGER, TRUE;
    RETURN;
  END IF;

  IF v_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'invalid_points'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Server-authoritative validation and stock check ─────────────────────
  IF jsonb_typeof(v_items) = 'array' THEN
    v_item_count := jsonb_array_length(v_items);
    IF v_item_count <= 0 THEN
      RETURN QUERY SELECT FALSE, 'empty_cart'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;
    FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
      v_requested := COALESCE((v_item.value->>'quantity')::INTEGER, 0);
      IF v_requested <= 0 THEN
        RETURN QUERY SELECT FALSE, 'invalid_quantity'::TEXT, p_order_id::TEXT,
          0::INTEGER, 0::INTEGER, FALSE;
        RETURN;
      END IF;

      SELECT p.price, p.variants INTO v_product
      FROM skf_products p WHERE p.id = v_item.value->>'productId' FOR UPDATE;
      IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'unknown_product'::TEXT, p_order_id::TEXT,
          0::INTEGER, 0::INTEGER, FALSE;
        RETURN;
      END IF;

      IF COALESCE((v_item.value->>'unitPrice')::INTEGER, 0) <> v_product.price THEN
        RETURN QUERY SELECT FALSE, 'price_mismatch'::TEXT, p_order_id::TEXT,
          0::INTEGER, 0::INTEGER, FALSE;
        RETURN;
      END IF;

      v_computed_subtotal := v_computed_subtotal + (v_product.price * v_requested);

      v_variants := v_product.variants;
      v_variant := NULL;
      IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
        FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
          IF (v_variants->v_index->>'id') = v_item.value->>'variantId' THEN
            v_variant := v_variants->v_index;
          END IF;
        END LOOP;
      END IF;

      IF v_variant IS NULL THEN
        RETURN QUERY SELECT FALSE, 'unknown_variant'::TEXT, p_order_id::TEXT,
          0::INTEGER, 0::INTEGER, FALSE;
        RETURN;
      END IF;

      IF v_variant->>'stock' IS NOT NULL THEN
        v_available := (v_variant->>'stock')::INTEGER;
        IF v_available < v_requested THEN
          RETURN QUERY SELECT FALSE, 'insufficient_stock'::TEXT, p_order_id::TEXT,
            COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = p_skf_id), 0)::INTEGER,
            0::INTEGER, FALSE;
          RETURN;
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- The caller-supplied subtotal must equal the sum of the authoritative
  -- product prices. This prevents a server bug or direct service-role call
  -- from persisting an order whose money disagrees with its items.
  IF v_computed_subtotal <> COALESCE(p_subtotal, 0) THEN
    RETURN QUERY SELECT FALSE, 'subtotal_mismatch'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- The money arithmetic must balance. A caller cannot persist a total that is
  -- lower (or higher) than subtotal + shipping - discount.
  IF COALESCE(p_shipping_fee, 0) < 0
     OR COALESCE(p_discount, 0) < 0
     OR COALESCE(p_total, 0) <>
        (COALESCE(p_subtotal, 0) + COALESCE(p_shipping_fee, 0) - COALESCE(p_discount, 0)) THEN
    RETURN QUERY SELECT FALSE, 'total_mismatch'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Reward balance validation and debit ─────────────────────────────────
  IF v_points > 0 THEN
    IF p_skf_id IS NULL OR btrim(COALESCE(p_skf_id, '')) = '' THEN
      RETURN QUERY SELECT FALSE, 'reward_redemption_requires_student_identity'::TEXT,
        p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    SELECT sp.* INTO v_points_row FROM student_points sp
    WHERE sp.skf_id = p_skf_id FOR UPDATE;
    IF NOT FOUND THEN
      -- No reward account means zero available points. Never create one and
      -- then drive it negative below the `current_balance >= 0` constraint.
      RETURN QUERY SELECT FALSE, 'insufficient_points'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    ELSIF COALESCE(v_points_row.current_balance, 0) < v_points THEN
      RETURN QUERY SELECT FALSE, 'insufficient_points'::TEXT, p_order_id::TEXT,
        COALESCE(v_points_row.current_balance, 0)::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    UPDATE student_points sp
    SET current_balance = COALESCE(sp.current_balance, 0) - v_points,
        total_redeemed = COALESCE(sp.total_redeemed, 0) + v_points,
        updated_at = NOW()
    WHERE sp.skf_id = p_skf_id
    RETURNING sp.current_balance INTO v_balance;

    INSERT INTO point_transactions (
      skf_id, type, reason, points, balance_before, balance_after, metadata
    ) VALUES (
      p_skf_id, 'REDEEM', 'SHOP_REDEMPTION', v_points,
      COALESCE(v_balance, 0) + v_points, v_balance,
      jsonb_build_object('orderId', p_order_id, 'idempotencyKey', v_key, 'actorKey', v_actor)
    ) RETURNING id INTO v_txn_id;
  ELSE
    IF p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> '' THEN
      SELECT sp.current_balance INTO v_balance
      FROM student_points sp WHERE sp.skf_id = p_skf_id;
    END IF;
  END IF;

  -- ── Order insert ────────────────────────────────────────────────────────
  INSERT INTO skf_shop_orders (
    order_id, skf_id, customer_name, customer_phone, customer_type, items,
    subtotal, shipping_fee, total, discount, points_used, promo_code, status,
    fulfillment_method, address
  ) VALUES (
    p_order_id, NULLIF(p_skf_id, ''), p_customer_name, p_customer_phone,
    p_customer_type, v_items, COALESCE(p_subtotal, 0), COALESCE(p_shipping_fee, 0),
    COALESCE(p_total, 0), COALESCE(p_discount, 0), v_points, p_promo_code, p_status,
    p_fulfillment_method, COALESCE(p_address, '{}'::jsonb)
  );

  -- ── Inventory reservation ───────────────────────────────────────────────
  IF jsonb_typeof(v_items) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
      v_requested := COALESCE((v_item.value->>'quantity')::INTEGER, 0);
      SELECT p.variants INTO v_variants
      FROM skf_products p WHERE p.id = v_item.value->>'productId' FOR UPDATE;
      v_variants := COALESCE(v_variants, '[]'::jsonb);
      IF jsonb_typeof(v_variants) = 'array' THEN
        FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
          IF (v_variants->v_index->>'id') = v_item.value->>'variantId'
             AND v_variants->v_index->>'stock' IS NOT NULL THEN
            v_available := (v_variants->v_index->>'stock')::INTEGER;
            IF v_available < v_requested THEN
              -- This row was locked and validated earlier in this transaction,
              -- so reaching here means an unexpected concurrent mutation. Raise
              -- to roll back the debit and the order rather than commit a
              -- half-applied checkout.
              RAISE EXCEPTION 'shop_checkout_stock_changed:%', v_item.value->>'productId';
            END IF;
            v_variants := jsonb_set(
              v_variants, ARRAY[v_index::text, 'stock'],
              to_jsonb(v_available - v_requested)
            );
          END IF;
        END LOOP;
        UPDATE skf_products p
        SET variants = v_variants, updated_at = NOW()
        WHERE p.id = v_item.value->>'productId';
      END IF;
    END LOOP;
  END IF;

  -- ── Durable debit evidence ──────────────────────────────────────────────
  IF v_points > 0 THEN
    INSERT INTO shop_redemption_recovery AS rr (
      order_id, skf_id, points, status, attempts,
      debit_confirmed_at, points_transaction_id, balance_before, balance_after
    ) VALUES (
      p_order_id, p_skf_id, v_points, 'completed', 0, NOW(), v_txn_id,
      COALESCE(v_balance, 0) + v_points, v_balance
    )
    ON CONFLICT (order_id) DO UPDATE
      SET status = 'completed', updated_at = NOW(),
          debit_confirmed_at = COALESCE(rr.debit_confirmed_at, NOW()),
          points_transaction_id = COALESCE(EXCLUDED.points_transaction_id, rr.points_transaction_id),
          balance_before = COALESCE(EXCLUDED.balance_before, rr.balance_before),
          balance_after = COALESCE(EXCLUDED.balance_after, rr.balance_after);
  END IF;

  -- ── Post-commit jobs, in the same transaction ───────────────────────────
  INSERT INTO financial_processing_jobs (
    job_type, processing_key, source_type, source_id, status, payload
  ) VALUES (
    'shop_notification',
    'shop_notification:' || p_order_id,
    'shop_order', p_order_id, 'pending',
    jsonb_build_object(
      'orderId', p_order_id,
      'customerName', p_customer_name,
      'total', COALESCE(p_total, 0),
      'itemCount', v_item_count
    )
  ) ON CONFLICT (processing_key) DO NOTHING;

  IF p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> ''
     AND COALESCE(p_total, 0) > 0 THEN
    INSERT INTO financial_processing_jobs (
      job_type, processing_key, source_type, source_id, status, payload
    ) VALUES (
      'shop_fee_reconciliation',
      'shop_fee_reconciliation:' || p_order_id,
      'shop_order', p_order_id, 'pending',
      jsonb_build_object(
        'orderId', p_order_id,
        'skfId', p_skf_id,
        'total', COALESCE(p_total, 0),
        'subtotal', COALESCE(p_subtotal, 0),
        'shippingFee', COALESCE(p_shipping_fee, 0),
        'discount', COALESCE(p_discount, 0),
        'pointsUsed', v_points,
        'promoCode', p_promo_code,
        'status', p_status,
        'branch', p_address->>'branch',
        'items', v_items,
        -- The obligation is tied to the month/year of the order, not the month
        -- in which a retry happens to run. That keeps the fee record identity
        -- stable across retries and across a midnight/month boundary. The month
        -- name is spelled from a fixed array so a non-English server locale
        -- cannot violate the fee_records month CHECK constraint.
        'month', (ARRAY[
          'January', 'February', 'March', 'April', 'May', 'June',
          'July', 'August', 'September', 'October', 'November', 'December'
        ])[EXTRACT(MONTH FROM NOW())::INTEGER],
        'year', EXTRACT(YEAR FROM NOW())::INTEGER,
        'paidAt', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    ) ON CONFLICT (processing_key) DO NOTHING;
  END IF;

  -- ── Commit the idempotency record with the committed result ─────────────
  IF v_key IS NOT NULL THEN
    UPDATE checkout_operations o
    SET status = 'committed', updated_at = NOW(),
        result = jsonb_build_object(
          'order_id', p_order_id,
          'balance_after', COALESCE(v_balance, 0),
          'points_debited', v_points,
          'replayed', FALSE
        )
    WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT,
    COALESCE(v_balance, 0)::INTEGER, v_points::INTEGER, FALSE;
END;
$$;

-- Compatibility wrapper for callers that have not migrated yet. It derives an
-- actor key from the student identity, so it cannot provide guest-session
-- identity; new callers must use `checkout_shop_order` directly.
DROP FUNCTION IF EXISTS redeem_points_and_create_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER,
  TEXT, TEXT, TEXT, JSONB, TEXT
);

CREATE OR REPLACE FUNCTION redeem_points_and_create_order(
  p_order_id TEXT,
  p_skf_id TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_type TEXT,
  p_items JSONB,
  p_subtotal INTEGER,
  p_shipping_fee INTEGER,
  p_total INTEGER,
  p_discount INTEGER,
  p_points_used INTEGER,
  p_promo_code TEXT,
  p_status TEXT,
  p_fulfillment_method TEXT,
  p_address JSONB,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS TABLE (
  placed BOOLEAN,
  reason TEXT,
  result_order_id TEXT,
  result_balance_after INTEGER,
  points_debited INTEGER
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row RECORD;
  v_actor TEXT;
BEGIN
  v_actor := CASE
    WHEN p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> ''
      THEN 'athlete:' || p_skf_id
    ELSE 'legacy:' || COALESCE(p_customer_phone, 'unknown')
  END;

  SELECT * INTO v_row FROM checkout_shop_order(
    p_order_id, v_actor, p_skf_id, p_customer_name, p_customer_phone,
    p_customer_type, p_items, p_subtotal, p_shipping_fee, p_total, p_discount,
    p_points_used, p_promo_code, p_status, p_fulfillment_method, p_address,
    p_idempotency_key, NULL
  );

  RETURN QUERY SELECT v_row.placed, v_row.reason, v_row.result_order_id,
    v_row.result_balance_after, v_row.points_debited;
END;
$$;

REVOKE EXECUTE ON FUNCTION checkout_shop_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER,
  INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION checkout_shop_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER,
  INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) TO service_role;

REVOKE EXECUTE ON FUNCTION redeem_points_and_create_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER,
  TEXT, TEXT, TEXT, JSONB, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION redeem_points_and_create_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER,
  TEXT, TEXT, TEXT, JSONB, TEXT
) TO service_role;
