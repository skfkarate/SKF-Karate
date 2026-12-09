-- RC02 R02: one coherent cancellation / restoration contract.
--
-- Forward-only (130). 065/091/111/124 are not rewritten.
--
-- Defects corrected:
--   1. cancel_shop_order() cancelled a delivered/completed order. A terminal
--      completed order must be refused, not silently unwound.
--   2. cancel_order_and_restore_stock() reconstructed the restoration from the
--      order-item quantities. That is not proof that stock was deducted: a
--      legacy/manual order, an untracked variant or a partial checkout could be
--      "restored" into inventory that was never taken. Restoration now uses
--      durable per-order deduction evidence written by checkout_shop_order.
--   3. reverse_shop_redemption() had its own (divergent) cancellation path and
--      silently cancelled + restored inventory when no debit evidence existed.
--      It now delegates to cancel_shop_order, so there is exactly one contract.
--   4. Missing reward or stock evidence produced no durable outcome. Both now
--      leave an explicit unresolved record on the cancellation evidence, with
--      zero fabricated restoration, visible to reconciliation.
--   5. Inventory restoration locks products in a deterministic
--      (product_id, variant_id) order. Order -> recovery -> inventory is the one
--      lock order for cancellation and reversal, so the two cannot deadlock.
--   6. Restoration failure (e.g. the product/variant vanished after checkout)
--      raises and rolls the whole cancellation back. Points cannot be restored
--      while inventory silently is not, and the order cannot be marked
--      cancelled on a half-applied restoration.
--
-- Idempotency and history are preserved: an already-cancelled order replays its
-- prior evidence, and no cancellation/deduction history is deleted.

-- ── Verified inventory-deduction evidence ──────────────────────────────────
CREATE TABLE IF NOT EXISTS public.shop_inventory_deductions (
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  tracked_stock BOOLEAN NOT NULL DEFAULT FALSE,
  restored_at TIMESTAMPTZ,
  restored_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (order_id, product_id, variant_id)
);

CREATE INDEX IF NOT EXISTS idx_shop_inventory_deductions_order
  ON public.shop_inventory_deductions (order_id);
CREATE INDEX IF NOT EXISTS idx_shop_inventory_deductions_unrestored
  ON public.shop_inventory_deductions (order_id, product_id, variant_id)
  WHERE tracked_stock AND restored_at IS NULL;

ALTER TABLE public.shop_inventory_deductions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_shop_inventory_deductions"
  ON public.shop_inventory_deductions;
CREATE POLICY "service_role_full_shop_inventory_deductions"
  ON public.shop_inventory_deductions
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- Durable unresolved outcome on the existing per-order cancellation record.
ALTER TABLE public.shop_order_cancellations
  ADD COLUMN IF NOT EXISTS stock_evidence_present BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.shop_order_cancellations
  ADD COLUMN IF NOT EXISTS unresolved_reason TEXT;
ALTER TABLE public.shop_order_cancellations
  DROP CONSTRAINT IF EXISTS shop_order_cancellations_reversal_status_check;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'shop_order_cancellations_reversal_status_check'
  ) THEN
    ALTER TABLE public.shop_order_cancellations
      ADD CONSTRAINT shop_order_cancellations_reversal_status_check
      CHECK (reversal_status IN (
        'completed', 'no_debit_evidence', 'already_reversed', 'unresolved'
      ));
  END IF;
END;
$$;

-- ── Checkout records verified deductions ───────────────────────────────────
CREATE OR REPLACE FUNCTION checkout_shop_order(p_order_id text, p_actor_key text, p_skf_id text, p_customer_name text, p_customer_phone text, p_customer_type text, p_items jsonb, p_subtotal integer, p_shipping_fee integer, p_total integer, p_discount integer, p_points_used integer, p_promo_code text, p_status text, p_fulfillment_method text, p_address jsonb, p_idempotency_key text DEFAULT NULL::text, p_request_fingerprint text DEFAULT NULL::text)
 RETURNS TABLE(placed boolean, reason text, result_order_id text, result_balance_after integer, points_debited integer, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_skf TEXT := NULLIF(btrim(COALESCE(p_skf_id, '')), '');
  v_points INTEGER := COALESCE(p_points_used, 0);
  v_actor TEXT := NULLIF(btrim(COALESCE(p_actor_key, '')), '');
  v_key TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_fingerprint TEXT := NULLIF(btrim(COALESCE(p_request_fingerprint, '')), '');
  v_existing RECORD;
  v_op RECORD;
  v_op_found BOOLEAN := FALSE;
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
  v_promo TEXT;
  v_promo_discount INTEGER := 0;
  v_points_discount INTEGER := 0;
  v_max_points INTEGER := 0;
  v_agg_items JSONB := '[]'::jsonb;
  v_agg RECORD;
  v_tracked BOOLEAN;
BEGIN
  IF v_actor IS NULL THEN
    RETURN QUERY SELECT FALSE, 'actor_identity_required'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF v_key IS NOT NULL AND v_fingerprint IS NULL THEN
    RETURN QUERY SELECT FALSE, 'request_fingerprint_required'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF v_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('shop_checkout|' || v_key));
    SELECT * INTO v_op
    FROM checkout_operations o
    WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;

    IF FOUND THEN
      v_op_found := TRUE;
      IF v_op.actor_key <> v_actor THEN
        RETURN QUERY SELECT FALSE, 'idempotency_actor_mismatch'::TEXT,
          v_op.order_id::TEXT, 0::INTEGER, 0::INTEGER, TRUE;
        RETURN;
      END IF;
      IF COALESCE(v_op.request_fingerprint, '') <> v_fingerprint THEN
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
    END IF;
  END IF;

  SELECT o.* INTO v_existing FROM skf_shop_orders o WHERE o.order_id = p_order_id FOR UPDATE;
  IF FOUND THEN
    IF v_key IS NULL OR NOT v_op_found THEN
      RETURN QUERY SELECT FALSE, 'order_id_conflict'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;
    IF (v_existing.skf_id IS NULL) <> (v_skf IS NULL)
       OR (v_existing.skf_id IS NOT NULL AND v_skf IS NOT NULL AND v_existing.skf_id <> v_skf) THEN
      RETURN QUERY SELECT FALSE, 'order_identity_mismatch'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, TRUE;
      RETURN;
    END IF;
    IF v_skf IS NOT NULL THEN
      SELECT sp.current_balance INTO v_balance FROM student_points sp WHERE sp.skf_id = v_skf;
    END IF;
    UPDATE checkout_operations o
    SET status = 'committed', updated_at = NOW(),
        result = jsonb_build_object('order_id', p_order_id, 'balance_after', COALESCE(v_balance, 0), 'points_debited', 0, 'replayed', TRUE)
    WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;
    RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT, COALESCE(v_balance, 0), 0::INTEGER, TRUE;
    RETURN;
  END IF;

  IF v_points < 0 THEN
    RETURN QUERY SELECT FALSE, 'invalid_points'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF jsonb_typeof(v_items) <> 'array' THEN
    RETURN QUERY SELECT FALSE, 'invalid_cart'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  v_item_count := jsonb_array_length(v_items);
  IF v_item_count <= 0 THEN
    RETURN QUERY SELECT FALSE, 'empty_cart'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- Aggregate duplicate inventory quantities (same product+variant) deterministically.
  FOR v_agg IN
    SELECT
      value->>'productId' AS product_id,
      value->>'variantId' AS variant_id,
      MAX(COALESCE((value->>'unitPrice')::INTEGER, 0)) AS unit_price,
      SUM(CASE
        WHEN (value->>'quantity') ~ '^[0-9]+$' THEN (value->>'quantity')::INTEGER
        ELSE -1
      END) AS quantity,
      MIN(value->>'quantity') AS raw_quantity
    FROM jsonb_array_elements(v_items)
    GROUP BY value->>'productId', value->>'variantId'
    ORDER BY value->>'productId', value->>'variantId'
  LOOP
    IF v_agg.raw_quantity IS NULL OR v_agg.quantity < 1 OR (v_agg.raw_quantity !~ '^[0-9]+$') THEN
      RETURN QUERY SELECT FALSE, 'invalid_quantity'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    SELECT p.price, p.variants INTO v_product
    FROM skf_products p WHERE p.id = v_agg.product_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'unknown_product'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;
    IF v_agg.unit_price <> v_product.price THEN
      RETURN QUERY SELECT FALSE, 'price_mismatch'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    v_computed_subtotal := v_computed_subtotal + (v_product.price * v_agg.quantity);
    v_variants := v_product.variants;
    v_variant := NULL;
    IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
      FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
        IF (v_variants->v_index->>'id') = v_agg.variant_id THEN
          v_variant := v_variants->v_index;
        END IF;
      END LOOP;
    END IF;
    IF v_variant IS NULL THEN
      RETURN QUERY SELECT FALSE, 'unknown_variant'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;
    IF v_variant->>'stock' IS NOT NULL THEN
      v_available := (v_variant->>'stock')::INTEGER;
      IF v_available < v_agg.quantity THEN
        RETURN QUERY SELECT FALSE, 'insufficient_stock'::TEXT, p_order_id::TEXT,
          COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_skf), 0)::INTEGER,
          0::INTEGER, FALSE;
        RETURN;
      END IF;
    END IF;

    v_agg_items := v_agg_items || jsonb_build_object(
      'productId', v_agg.product_id,
      'variantId', v_agg.variant_id,
      'unitPrice', v_product.price,
      'quantity', v_agg.quantity
    );
  END LOOP;

  IF v_computed_subtotal <> COALESCE(p_subtotal, 0) THEN
    RETURN QUERY SELECT FALSE, 'subtotal_mismatch'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;
  IF COALESCE(p_shipping_fee, 0) <> 0 THEN
    RETURN QUERY SELECT FALSE, 'shipping_not_supported'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  v_promo := upper(btrim(COALESCE(p_promo_code, '')));
  IF v_promo = '' THEN
    v_promo_discount := 0;
  ELSIF v_promo = 'SKF10' THEN
    v_promo_discount := round(v_computed_subtotal::NUMERIC * 0.10)::INTEGER;
  ELSE
    RETURN QUERY SELECT FALSE, 'invalid_promo'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- Reward points are redeemed in whole 100-point blocks, each worth ₹25, and
  -- the redemption may never exceed 10% of the payable subtotal. This is the
  -- conversion the shared cart logic (lib/shop/logic.ts), the storefront and
  -- the legacy overload all implement; migration 120 restructured this
  -- function but its body silently switched to a different conversion
  -- (1 point = ₹10), which no caller satisfies. Forward fix, not a rewrite.
  v_max_points := LEAST(
    COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_skf), 0),
    floor((v_computed_subtotal::NUMERIC * 0.10) / 25)::INTEGER * 100
  );
  IF v_points > 0 AND (v_points % 100) <> 0 THEN
    RETURN QUERY SELECT FALSE, 'invalid_points'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;
  v_points_discount := (v_points / 100) * 25;
  IF v_points > 0 AND v_skf IS NULL THEN
    RETURN QUERY SELECT FALSE, 'reward_redemption_requires_student_identity'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;
  IF v_points > v_max_points THEN
    RETURN QUERY SELECT FALSE, 'insufficient_points'::TEXT, p_order_id::TEXT,
      COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_skf), 0)::INTEGER,
      0::INTEGER, FALSE;
    RETURN;
  END IF;
  IF COALESCE(p_discount, 0) <> (v_promo_discount + v_points_discount) THEN
    RETURN QUERY SELECT FALSE, 'discount_mismatch'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;
  IF COALESCE(p_total, 0) <> (v_computed_subtotal + COALESCE(p_shipping_fee, 0) - COALESCE(p_discount, 0)) THEN
    RETURN QUERY SELECT FALSE, 'total_mismatch'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF v_points > 0 THEN
    SELECT sp.* INTO v_points_row FROM student_points sp WHERE sp.skf_id = v_skf FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'insufficient_points'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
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
    WHERE sp.skf_id = v_skf
    RETURNING sp.current_balance INTO v_balance;

    INSERT INTO point_transactions (
      skf_id, type, reason, points, balance_before, balance_after, metadata
    ) VALUES (
      v_skf, 'REDEEM', 'SHOP_REDEMPTION', v_points,
      COALESCE(v_balance, 0) + v_points, v_balance,
      jsonb_build_object('orderId', p_order_id, 'idempotencyKey', v_key, 'actorKey', v_actor)
    ) RETURNING id INTO v_txn_id;
  END IF;

  INSERT INTO skf_shop_orders (
    order_id, skf_id, customer_name, customer_phone, customer_type, items,
    subtotal, shipping_fee, total, discount, points_used, promo_code, status,
    fulfillment_method, address, created_at, updated_at
  ) VALUES (
    p_order_id, v_skf, p_customer_name, p_customer_phone, p_customer_type, v_agg_items,
    v_computed_subtotal, COALESCE(p_shipping_fee, 0), COALESCE(p_total, 0), COALESCE(p_discount, 0),
    v_points, NULLIF(v_promo, ''),
    CASE WHEN p_status IN ('processing','payment-pending','pending-approval','approved','shipped','delivered','cancelled') THEN p_status ELSE 'processing' END,
    COALESCE(NULLIF(p_fulfillment_method, ''), 'dojo-pickup'), COALESCE(p_address, '{}'::jsonb),
    NOW(), NOW()
  );

  -- reserve stock from aggregated quantities (deterministic order)
  FOR v_item IN
    SELECT value FROM jsonb_array_elements(v_agg_items)
    ORDER BY value->>'productId', value->>'variantId'
  LOOP
    SELECT p.variants INTO v_variants FROM skf_products p WHERE p.id = v_item.value->>'productId' FOR UPDATE;
    IF v_variants IS NULL THEN
      v_variants := '[]'::jsonb;
    END IF;
    v_requested := COALESCE((v_item.value->>'quantity')::INTEGER, 0);
    v_tracked := FALSE;
    FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
      IF (v_variants->v_index->>'id') = v_item.value->>'variantId'
         AND v_variants->v_index->>'stock' IS NOT NULL THEN
        v_tracked := TRUE;
        v_available := (v_variants->v_index->>'stock')::INTEGER;
        IF v_available < v_requested THEN
          RAISE EXCEPTION 'shop_checkout_stock_changed:%', v_item.value->>'productId';
        END IF;
        v_variants := jsonb_set(v_variants, ARRAY[v_index::text, 'stock'], to_jsonb(v_available - v_requested));
      END IF;
    END LOOP;
    UPDATE skf_products p SET variants = v_variants, updated_at = NOW() WHERE p.id = v_item.value->>'productId';

    -- Verified deduction evidence for the cancellation/restoration contract.
    -- It is written in the same statement that reserves inventory, so a
    -- cancellation can restore exactly what was deducted and never infer a
    -- restoration from the order lines after the fact. `tracked_stock` records
    -- whether stock was actually decremented; an unlimited variant still gets a
    -- row so its presence proves that checkout evidence exists.
    INSERT INTO shop_inventory_deductions AS d (
      order_id, product_id, variant_id, quantity, tracked_stock
    ) VALUES (
      p_order_id, v_item.value->>'productId', v_item.value->>'variantId', v_requested, v_tracked
    ) ON CONFLICT (order_id, product_id, variant_id) DO UPDATE
      SET quantity = EXCLUDED.quantity,
          tracked_stock = EXCLUDED.tracked_stock,
          restored_at = NULL,
          restored_by = NULL;
  END LOOP;

  IF v_points > 0 THEN
    INSERT INTO shop_redemption_recovery AS rr (
      order_id, skf_id, points, status, attempts, debit_confirmed_at,
      points_transaction_id, balance_before, balance_after
    ) VALUES (
      p_order_id, v_skf, v_points, 'completed', 0, NOW(), v_txn_id,
      COALESCE(v_balance, 0) + v_points, v_balance
    )
    ON CONFLICT (order_id) DO UPDATE
      SET status = 'completed', updated_at = NOW(),
          debit_confirmed_at = COALESCE(rr.debit_confirmed_at, NOW()),
          points_transaction_id = COALESCE(EXCLUDED.points_transaction_id, rr.points_transaction_id),
          balance_before = COALESCE(EXCLUDED.balance_before, rr.balance_before),
          balance_after = COALESCE(EXCLUDED.balance_after, rr.balance_after);
  END IF;

  INSERT INTO financial_processing_jobs (job_type, processing_key, source_type, source_id, status, payload)
  VALUES ('shop_notification','shop_notification:' || p_order_id,'shop_order',p_order_id,'pending',
    jsonb_build_object('orderId',p_order_id,'customerName',p_customer_name,'total',COALESCE(p_total,0),'itemCount',v_item_count))
  ON CONFLICT (processing_key) DO NOTHING;

  IF v_skf IS NOT NULL AND COALESCE(p_total, 0) > 0 THEN
    INSERT INTO financial_processing_jobs (job_type, processing_key, source_type, source_id, status, payload)
    VALUES ('shop_fee_reconciliation','shop_fee_reconciliation:' || p_order_id,'shop_order',p_order_id,'pending',
      jsonb_build_object('orderId',p_order_id,'skfId',v_skf,'total',COALESCE(p_total,0),'subtotal',COALESCE(p_subtotal,0),'shippingFee',COALESCE(p_shipping_fee,0),'discount',COALESCE(p_discount,0),'pointsUsed',v_points,'promoCode',NULLIF(v_promo,''),'status',p_status,'branch',p_address->>'branch','items',v_items,'month',(ARRAY['January','February','March','April','May','June','July','August','September','October','November','December'])[EXTRACT(MONTH FROM NOW())::INTEGER],'year',EXTRACT(YEAR FROM NOW())::INTEGER,'paidAt',to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    ON CONFLICT (processing_key) DO NOTHING;
  END IF;

  IF v_key IS NOT NULL THEN
    INSERT INTO checkout_operations (operation_type, idempotency_key, actor_key, request_fingerprint, order_id, status, result, updated_at)
    VALUES ('shop_checkout', v_key, v_actor, v_fingerprint, p_order_id, 'committed',
      jsonb_build_object('order_id',p_order_id,'balance_after',COALESCE(v_balance,0),'points_debited',v_points,'replayed',FALSE), NOW())
    ON CONFLICT (operation_type, idempotency_key) DO UPDATE
      SET actor_key = EXCLUDED.actor_key,
          request_fingerprint = EXCLUDED.request_fingerprint,
          order_id = EXCLUDED.order_id,
          status = 'committed',
          result = EXCLUDED.result,
          updated_at = NOW();
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT, COALESCE(v_balance, 0), v_points, FALSE;
END;
$function$;

GRANT EXECUTE ON FUNCTION checkout_shop_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER,
  INTEGER, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) TO service_role;
REVOKE ALL ON FUNCTION checkout_shop_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER,
  INTEGER, INTEGER, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) FROM anon, authenticated;

-- ── Verified, deterministic, rollback-safe stock restoration ───────────────
-- This is the internal inventory step. It restores ONLY durable deductions and
-- never infers a quantity from the order lines. It does not change the order
-- status; cancel_shop_order owns the contract.
DROP FUNCTION IF EXISTS cancel_order_and_restore_stock(TEXT);

CREATE OR REPLACE FUNCTION cancel_order_and_restore_stock(p_order_id TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_row RECORD;
  v_variants JSONB;
  v_index INTEGER;
  v_found BOOLEAN;
  v_available INTEGER;
  v_restored INTEGER := 0;
  v_evidence_count INTEGER := 0;
BEGIN
  SELECT o.* INTO v_order
  FROM skf_shop_orders o
  WHERE o.order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  SELECT count(*) INTO v_evidence_count
  FROM shop_inventory_deductions d
  WHERE d.order_id = p_order_id;

  -- No durable deduction evidence: never invent a restoration.
  IF v_evidence_count = 0 THEN
    RETURN 0;
  END IF;

  -- Deterministic inventory lock order: (product_id, variant_id). Two
  -- concurrent cancellations touching the same products therefore acquire the
  -- row locks in the same sequence.
  FOR v_row IN
    SELECT d.product_id, d.variant_id, d.quantity
    FROM shop_inventory_deductions d
    WHERE d.order_id = p_order_id
      AND d.tracked_stock
      AND d.restored_at IS NULL
    ORDER BY d.product_id, d.variant_id
    FOR UPDATE
  LOOP
    SELECT p.variants INTO v_variants
    FROM skf_products p
    WHERE p.id = v_row.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      -- The deduction is verified, so a missing product is a real restoration
      -- failure. Raise so the whole cancellation rolls back.
      RAISE EXCEPTION 'shop_restore_product_missing:%', v_row.product_id;
    END IF;

    v_variants := COALESCE(v_variants, '[]'::jsonb);
    v_found := FALSE;

    IF jsonb_typeof(v_variants) = 'array' THEN
      FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
        IF (v_variants->v_index->>'id') = v_row.variant_id THEN
          IF (v_variants->v_index->>'stock') IS NULL THEN
            RAISE EXCEPTION 'shop_restore_variant_untracked:%', v_row.variant_id;
          END IF;
          v_found := TRUE;
          v_available := (v_variants->v_index->>'stock')::INTEGER;
          v_variants := jsonb_set(
            v_variants, ARRAY[v_index::text, 'stock'],
            to_jsonb(v_available + v_row.quantity)
          );
          v_restored := v_restored + v_row.quantity;
          EXIT;
        END IF;
      END LOOP;
    END IF;

    IF NOT v_found THEN
      RAISE EXCEPTION 'shop_restore_variant_missing:%', v_row.variant_id;
    END IF;

    UPDATE skf_products p
    SET variants = v_variants, updated_at = NOW()
    WHERE p.id = v_row.product_id;

    UPDATE shop_inventory_deductions d
    SET restored_at = NOW()
    WHERE d.order_id = p_order_id
      AND d.product_id = v_row.product_id
      AND d.variant_id = v_row.variant_id;
  END LOOP;

  RETURN v_restored;
END;
$$;

-- ── One authoritative cancellation ─────────────────────────────────────────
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
  debit_evidence_present BOOLEAN,
  stock_evidence_present BOOLEAN,
  unresolved_reason TEXT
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
  v_had_stock_evidence BOOLEAN := FALSE;
  v_unresolved TEXT := NULL;
  v_reversal_status TEXT := 'completed';
  v_balance_before INTEGER := 0;
  v_balance_after INTEGER := 0;
  v_stock_evidence_count INTEGER := 0;
  v_item_count INTEGER := 0;
  v_txn_proven BOOLEAN := FALSE;
BEGIN
  IF COALESCE(btrim(p_order_id), '') = '' THEN
    RETURN QUERY SELECT FALSE, 'order_id_required'::TEXT, 0::INTEGER, 0::INTEGER,
      FALSE, FALSE, NULL::TEXT;
    RETURN;
  END IF;

  -- Order -> recovery -> inventory is the single lock order for every
  -- cancellation and reversal. Serializing the order makes the rest at most
  -- once per order.
  SELECT o.* INTO v_order
  FROM skf_shop_orders o
  WHERE o.order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_order'::TEXT, 0::INTEGER, 0::INTEGER,
      FALSE, FALSE, NULL::TEXT;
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
      COALESCE(v_prior.debit_evidence_present, FALSE),
      COALESCE(v_prior.stock_evidence_present, FALSE),
      v_prior.unresolved_reason;
    RETURN;
  END IF;

  -- A completed/delivered order is terminal. Cancellation is refused and
  -- nothing is written.
  IF v_order.status IN ('delivered', 'completed') THEN
    RETURN QUERY SELECT FALSE, 'unsupported_terminal_state'::TEXT, 0::INTEGER,
      0::INTEGER, FALSE, FALSE, NULL::TEXT;
    RETURN;
  END IF;

  -- ── Reward restoration: only from durable, provable debit evidence ──────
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
      -- The debit record must still point at the exact ledger transaction.
      SELECT EXISTS (
        SELECT 1
        FROM point_transactions pt
        WHERE pt.id = v_recovery.points_transaction_id
          AND pt.skf_id = v_recovery.skf_id
          AND pt.points = v_recovery.points
      ) INTO v_txn_proven;

      IF v_txn_proven THEN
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
      ELSE
        v_unresolved := 'reward_debit_transaction_unproven';
        v_reversal_status := 'unresolved';
        UPDATE shop_redemption_recovery srr
        SET status = 'failed',
            last_error = 'debit evidence does not match a real ledger transaction; restoration refused',
            updated_at = NOW()
        WHERE srr.order_id = p_order_id
          AND srr.status <> 'reversed';
      END IF;
    END IF;
  ELSIF FOUND THEN
    -- The order claims a redemption but there is no durable debit evidence.
    -- Restoration is impossible; record it instead of inventing a refund.
    v_unresolved := 'no_debit_evidence';
    v_reversal_status := 'unresolved';
    UPDATE shop_redemption_recovery srr
    SET status = 'failed',
        last_error = 'no debit evidence; restoration refused during cancellation',
        updated_at = NOW()
    WHERE srr.order_id = p_order_id
      AND srr.status <> 'reversed';
  ELSE
    -- Guest / zero-reward order: no debit record is expected. A points-bearing
    -- order without a recovery row, however, has unproven ownership.
    IF COALESCE(v_order.points_used, 0) > 0 THEN
      v_unresolved := 'missing_reward_debit_evidence';
      v_reversal_status := 'unresolved';
    ELSE
      v_reversal_status := 'completed';
    END IF;
  END IF;

  -- ── Inventory restoration: only from verified deductions ────────────────
  SELECT count(*) INTO v_stock_evidence_count
  FROM shop_inventory_deductions d
  WHERE d.order_id = p_order_id;

  IF v_stock_evidence_count > 0 THEN
    v_had_stock_evidence := TRUE;
    -- Restores only tracked deductions, in deterministic product order. Any
    -- real restoration failure raises and rolls the entire cancellation back.
    v_stock := cancel_order_and_restore_stock(p_order_id);
  ELSE
    IF jsonb_typeof(v_order.items) = 'array' THEN
      v_item_count := jsonb_array_length(v_order.items);
    ELSE
      v_item_count := 0;
    END IF;

    IF v_item_count > 0 THEN
      v_unresolved := concat_ws(';', v_unresolved, 'missing_stock_deduction_evidence');
      v_reversal_status := 'unresolved';
      v_had_stock_evidence := FALSE;
    ELSE
      v_had_stock_evidence := TRUE;
    END IF;
  END IF;

  UPDATE skf_shop_orders o
  SET status = 'cancelled', updated_at = NOW()
  WHERE o.order_id = p_order_id;

  INSERT INTO shop_order_cancellations AS c (
    order_id, reason, actor_key, points_restored, stock_restored,
    debit_evidence_present, stock_evidence_present, reversal_status,
    unresolved_reason, updated_at
  ) VALUES (
    p_order_id,
    NULLIF(btrim(COALESCE(p_reason, '')), ''),
    NULLIF(btrim(COALESCE(p_actor_key, '')), ''),
    v_points, v_stock, v_had_debit, v_had_stock_evidence, v_reversal_status,
    v_unresolved, NOW()
  )
  ON CONFLICT (order_id) DO UPDATE
    SET reason = COALESCE(EXCLUDED.reason, c.reason),
        actor_key = COALESCE(EXCLUDED.actor_key, c.actor_key),
        points_restored = GREATEST(c.points_restored, EXCLUDED.points_restored),
        stock_restored = GREATEST(c.stock_restored, EXCLUDED.stock_restored),
        debit_evidence_present = c.debit_evidence_present OR EXCLUDED.debit_evidence_present,
        stock_evidence_present = c.stock_evidence_present OR EXCLUDED.stock_evidence_present,
        reversal_status = EXCLUDED.reversal_status,
        unresolved_reason = COALESCE(EXCLUDED.unresolved_reason, c.unresolved_reason),
        updated_at = NOW();

  RETURN QUERY SELECT TRUE, ''::TEXT, v_points, v_stock, v_had_debit,
    v_had_stock_evidence, v_unresolved;
END;
$$;

-- ── Reversal is the same contract ──────────────────────────────────────────
DROP FUNCTION IF EXISTS reverse_shop_redemption(TEXT);

CREATE OR REPLACE FUNCTION reverse_shop_redemption(p_order_id TEXT)
RETURNS TABLE (
  reversed BOOLEAN,
  reason TEXT,
  points_restored INTEGER,
  stock_restored INTEGER
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result RECORD;
BEGIN
  SELECT * INTO v_result
  FROM cancel_shop_order(p_order_id, 'redemption_reversal', 'system:reverse_shop_redemption');

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_order'::TEXT, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  IF v_result.cancelled IS NOT TRUE THEN
    RETURN QUERY SELECT FALSE, v_result.reason, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  IF v_result.unresolved_reason IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, v_result.unresolved_reason,
      COALESCE(v_result.points_restored, 0), COALESCE(v_result.stock_restored, 0);
    RETURN;
  END IF;

  RETURN QUERY SELECT
    TRUE,
    CASE WHEN v_result.reason = 'already_cancelled' THEN 'already_reversed'::TEXT ELSE ''::TEXT END,
    COALESCE(v_result.points_restored, 0),
    COALESCE(v_result.stock_restored, 0);
END;
$$;

-- ── Reconciliation surface, including unresolved restoration ───────────────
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
  stock_evidence_present BOOLEAN,
  unresolved_reason TEXT,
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
    COALESCE(c.stock_evidence_present, FALSE),
    c.unresolved_reason,
    CASE
      WHEN COALESCE(o.points_used, 0) > 0 AND srr.order_id IS NULL
        THEN 'missing_recovery_row'
      WHEN COALESCE(o.points_used, 0) > 0 AND srr.debit_confirmed_at IS NULL
        THEN 'missing_debit_evidence'
      WHEN o.status = 'cancelled' AND COALESCE(o.points_used, 0) > 0
           AND (c.order_id IS NULL OR c.points_restored = 0)
           AND COALESCE(srr.status, '') <> 'reversed'
        THEN 'cancelled_without_points_restored'
      WHEN o.status = 'cancelled'
           AND CASE WHEN jsonb_typeof(o.items) = 'array' THEN jsonb_array_length(o.items) ELSE 0 END > 0
           AND NOT COALESCE(c.stock_evidence_present, FALSE)
        THEN 'cancelled_without_stock_evidence'
      WHEN c.unresolved_reason IS NOT NULL
        THEN 'unresolved_restoration'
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
    OR (
      o.status = 'cancelled'
      AND CASE WHEN jsonb_typeof(o.items) = 'array' THEN jsonb_array_length(o.items) ELSE 0 END > 0
      AND NOT COALESCE(c.stock_evidence_present, FALSE)
    )
    OR c.unresolved_reason IS NOT NULL
  )
  ORDER BY o.created_at
  LIMIT GREATEST(COALESCE(p_limit, 100), 0);
$$;

-- ── Privileges ─────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_role_list TEXT := 'PUBLIC';
  r RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    v_role_list := v_role_list || ', anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    v_role_list := v_role_list || ', authenticated';
  END IF;

  FOR r IN
    SELECT p.oid::regprocedure::text AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'checkout_shop_order',
        'redeem_points_and_create_order',
        'reverse_shop_redemption',
        'cancel_shop_order',
        'cancel_order_and_restore_stock',
        'shop_order_reconciliation_queue'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', r.signature, v_role_list);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.signature);
    END IF;
  END LOOP;
END;
$$;
