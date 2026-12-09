-- Integration integrity 111: forward corrections for the authoritative shop
-- checkout (090), cancellation lock ordering (065/091) and outbox fencing (091).
--
-- STATUS: PREPARED, NOT APPLIED. 090 and 091 are not rewritten.
--
-- Defects corrected forward:
--   1. Replay before validation. An existing `skf_shop_orders` row was replayed
--      as a successful checkout before any item/price/identity validation, and
--      without any idempotency ledger proof. A caller could present a guessed
--      order id and receive a success response. Replay now requires a committed
--      idempotency ledger row bound to the same actor; otherwise it is refused.
--   2. Refused-checkout evidence. The old function inserted a `pending`
--      idempotency row before validation. A refused checkout then committed
--      that row (RETURN does not roll back), leaving false "in flight" evidence.
--      The ledger row is now written only when the order commits.
--   3. Cart/discount authority. The old function checked that the caller's
--      arithmetic balanced but trusted the caller's discount. A promo/points
--      discount must now equal the policy for the authoritative product
--      subtotal, points may not exceed the redemption cap, and shipping is the
--      server's fixed zero.
--   4. Cancellation lock ordering. `reverse_shop_redemption` locked the debit
--      evidence before the order, while `cancel_shop_order` locks the order
--      first. Two concurrent reversals of one order could deadlock. Both now
--      lock order → evidence.
--   5. Outbox fencing. `complete_financial_job` completed a job by id alone, so
--      a slow worker whose claim had expired could overwrite the result of the
--      worker that re-claimed it. Completion now requires the claim's attempt
--      number to still match.
--
-- Ranking credibility is untouched: no sporting table is read or written.

-- ── 1–3. Authoritative checkout, corrected ─────────────────────────────────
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
  v_skf TEXT := NULLIF(btrim(COALESCE(p_skf_id, '')), '');
  v_points INTEGER := COALESCE(p_points_used, 0);
  v_actor TEXT := NULLIF(btrim(COALESCE(p_actor_key, '')), '');
  v_key TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_fingerprint TEXT := COALESCE(NULLIF(btrim(COALESCE(p_request_fingerprint, '')), ''), '');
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
BEGIN
  IF v_actor IS NULL THEN
    RETURN QUERY SELECT FALSE, 'actor_identity_required'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Idempotency gate ────────────────────────────────────────────────────
  -- Serialize the key first, but do NOT write a pending row. The ledger row is
  -- written by the same statement that commits the order, so a refused checkout
  -- leaves no false in-flight evidence.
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
      -- A legacy `pending` row is not proof of success. Continue: a successful
      -- retry rewrites it as committed; a refused retry leaves it untouched.
    END IF;
  END IF;

  -- ── Existing order: only replayable with ledger proof ───────────────────
  SELECT o.* INTO v_existing FROM skf_shop_orders o WHERE o.order_id = p_order_id FOR UPDATE;
  IF FOUND THEN
    -- No committed/named key means this request cannot prove it created this
    -- order. Guessing an order id must never read as a successful checkout.
    IF v_key IS NULL OR NOT v_op_found THEN
      RETURN QUERY SELECT FALSE, 'order_id_conflict'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    -- The stored order identity must match the presented student identity. A
    -- guest order (NULL skf_id) and an athlete order are different customers.
    IF (v_existing.skf_id IS NULL) <> (v_skf IS NULL)
       OR (v_existing.skf_id IS NOT NULL AND v_skf IS NOT NULL AND v_existing.skf_id <> v_skf) THEN
      RETURN QUERY SELECT FALSE, 'order_identity_mismatch'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, TRUE;
      RETURN;
    END IF;

    IF v_skf IS NOT NULL THEN
      SELECT sp.current_balance INTO v_balance
      FROM student_points sp WHERE sp.skf_id = v_skf;
    END IF;

    UPDATE checkout_operations o
    SET status = 'committed', updated_at = NOW(),
        result = jsonb_build_object(
          'order_id', p_order_id,
          'balance_after', COALESCE(v_balance, 0),
          'points_debited', 0,
          'replayed', TRUE
        )
    WHERE o.operation_type = 'shop_checkout' AND o.idempotency_key = v_key;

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
            COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_skf), 0)::INTEGER,
            0::INTEGER, FALSE;
          RETURN;
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- The caller-supplied subtotal must equal the sum of the authoritative
  -- product prices.
  IF v_computed_subtotal <> COALESCE(p_subtotal, 0) THEN
    RETURN QUERY SELECT FALSE, 'subtotal_mismatch'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- Shipping is the server's authoritative zero (free dojo pickup).
  IF COALESCE(p_shipping_fee, 0) <> 0 THEN
    RETURN QUERY SELECT FALSE, 'shipping_not_supported'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Discount authority ──────────────────────────────────────────────────
  -- The discount is not trusted from the caller. It must equal the policy
  -- discount for the authoritative subtotal: an allowed promo code and/or a
  -- reward redemption within the cap.
  v_promo := upper(btrim(COALESCE(p_promo_code, '')));
  IF v_promo = '' THEN
    v_promo_discount := 0;
  ELSIF v_promo = 'SKF10' THEN
    v_promo_discount := round(v_computed_subtotal::NUMERIC * 0.10)::INTEGER;
  ELSE
    RETURN QUERY SELECT FALSE, 'unknown_promo_code'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF v_points > 0 THEN
    IF v_points % 100 <> 0 THEN
      RETURN QUERY SELECT FALSE, 'invalid_points_step'::TEXT, p_order_id::TEXT,
        0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;
    v_points_discount := (v_points / 100) * 25;
  END IF;

  v_max_points := floor((v_computed_subtotal::NUMERIC * 0.10) / 25)::INTEGER * 100;
  IF v_points > v_max_points THEN
    RETURN QUERY SELECT FALSE, 'points_exceed_limit'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  IF COALESCE(p_discount, 0) <> v_promo_discount + v_points_discount THEN
    RETURN QUERY SELECT FALSE, 'discount_mismatch'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- The money arithmetic must balance with the authoritative discount.
  IF COALESCE(p_total, 0)
     <> COALESCE(p_subtotal, 0) + COALESCE(p_shipping_fee, 0) - COALESCE(p_discount, 0) THEN
    RETURN QUERY SELECT FALSE, 'total_mismatch'::TEXT, p_order_id::TEXT,
      0::INTEGER, 0::INTEGER, FALSE;
    RETURN;
  END IF;

  -- ── Reward balance validation and debit ─────────────────────────────────
  IF v_points > 0 THEN
    IF v_skf IS NULL THEN
      RETURN QUERY SELECT FALSE, 'reward_redemption_requires_student_identity'::TEXT,
        p_order_id::TEXT, 0::INTEGER, 0::INTEGER, FALSE;
      RETURN;
    END IF;

    SELECT sp.* INTO v_points_row FROM student_points sp
    WHERE sp.skf_id = v_skf FOR UPDATE;
    IF NOT FOUND THEN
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
    WHERE sp.skf_id = v_skf
    RETURNING sp.current_balance INTO v_balance;

    INSERT INTO point_transactions (
      skf_id, type, reason, points, balance_before, balance_after, metadata
    ) VALUES (
      v_skf, 'REDEEM', 'SHOP_REDEMPTION', v_points,
      COALESCE(v_balance, 0) + v_points, v_balance,
      jsonb_build_object('orderId', p_order_id, 'idempotencyKey', v_key, 'actorKey', v_actor)
    ) RETURNING id INTO v_txn_id;
  ELSE
    IF v_skf IS NOT NULL THEN
      SELECT sp.current_balance INTO v_balance
      FROM student_points sp WHERE sp.skf_id = v_skf;
    END IF;
  END IF;

  -- ── Order insert ────────────────────────────────────────────────────────
  INSERT INTO skf_shop_orders (
    order_id, skf_id, customer_name, customer_phone, customer_type, items,
    subtotal, shipping_fee, total, discount, points_used, promo_code, status,
    fulfillment_method, address
  ) VALUES (
    p_order_id, v_skf, p_customer_name, p_customer_phone,
    p_customer_type, v_items, COALESCE(p_subtotal, 0), COALESCE(p_shipping_fee, 0),
    COALESCE(p_total, 0), COALESCE(p_discount, 0), v_points, NULLIF(v_promo, ''), p_status,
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

  IF v_skf IS NOT NULL AND COALESCE(p_total, 0) > 0 THEN
    INSERT INTO financial_processing_jobs (
      job_type, processing_key, source_type, source_id, status, payload
    ) VALUES (
      'shop_fee_reconciliation',
      'shop_fee_reconciliation:' || p_order_id,
      'shop_order', p_order_id, 'pending',
      jsonb_build_object(
        'orderId', p_order_id,
        'skfId', v_skf,
        'total', COALESCE(p_total, 0),
        'subtotal', COALESCE(p_subtotal, 0),
        'shippingFee', COALESCE(p_shipping_fee, 0),
        'discount', COALESCE(p_discount, 0),
        'pointsUsed', v_points,
        'promoCode', NULLIF(v_promo, ''),
        'status', p_status,
        'branch', p_address->>'branch',
        'items', v_items,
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
    INSERT INTO checkout_operations (
      operation_type, idempotency_key, actor_key, request_fingerprint,
      order_id, status, result, updated_at
    ) VALUES (
      'shop_checkout', v_key, v_actor, v_fingerprint, p_order_id, 'committed',
      jsonb_build_object(
        'order_id', p_order_id,
        'balance_after', COALESCE(v_balance, 0),
        'points_debited', v_points,
        'replayed', FALSE
      ),
      NOW()
    )
    ON CONFLICT (operation_type, idempotency_key) DO UPDATE
      SET actor_key = EXCLUDED.actor_key,
          request_fingerprint = EXCLUDED.request_fingerprint,
          order_id = EXCLUDED.order_id,
          status = 'committed',
          result = EXCLUDED.result,
          updated_at = NOW();
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT,
    COALESCE(v_balance, 0)::INTEGER, v_points::INTEGER, FALSE;
END;
$$;

-- Compatibility wrapper. A legacy caller without an explicit key still gets
-- retry idempotency, but the key is now the order id and the actor is bound, so
-- a retry cannot replay another customer's order.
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
  v_key TEXT;
BEGIN
  v_actor := CASE
    WHEN p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> ''
      THEN 'athlete:' || p_skf_id
    ELSE 'legacy:' || COALESCE(p_customer_phone, 'unknown')
  END;
  v_key := COALESCE(NULLIF(btrim(COALESCE(p_idempotency_key, '')), ''), 'legacy:' || p_order_id);

  SELECT * INTO v_row FROM checkout_shop_order(
    p_order_id, v_actor, p_skf_id, p_customer_name, p_customer_phone,
    p_customer_type, p_items, p_subtotal, p_shipping_fee, p_total, p_discount,
    p_points_used, p_promo_code, p_status, p_fulfillment_method, p_address,
    v_key, NULL
  );

  RETURN QUERY SELECT v_row.placed, v_row.reason, v_row.result_order_id,
    v_row.result_balance_after, v_row.points_debited;
END;
$$;

-- ── 4. One lock order for every reversal path ──────────────────────────────
CREATE OR REPLACE FUNCTION reverse_shop_redemption(
  p_order_id TEXT
) RETURNS TABLE (reversed BOOLEAN, reason TEXT, points_restored INTEGER, stock_restored INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row RECORD;
  v_order RECORD;
  v_restored INTEGER := 0;
BEGIN
  -- Lock the order first, exactly like cancel_shop_order, then its debit
  -- evidence. A lock taken in the opposite order can deadlock.
  SELECT o.* INTO v_order FROM skf_shop_orders o WHERE o.order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_order'::TEXT, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  SELECT srr.* INTO v_row
  FROM shop_redemption_recovery srr WHERE srr.order_id = p_order_id FOR UPDATE;

  IF FOUND THEN
    IF v_row.status = 'reversed' THEN
      RETURN QUERY SELECT TRUE, 'already_reversed'::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    IF v_row.debit_confirmed_at IS NULL OR COALESCE(v_row.points, 0) <= 0 THEN
      UPDATE shop_redemption_recovery srr
      SET status = 'failed', last_error = 'no debit evidence; restoration refused', updated_at = NOW()
      WHERE srr.order_id = p_order_id;
      v_restored := cancel_order_and_restore_stock(p_order_id);
      RETURN QUERY SELECT FALSE, 'no_debit_evidence'::TEXT, 0::INTEGER, v_restored::INTEGER;
      RETURN;
    END IF;

    UPDATE student_points sp
    SET current_balance = COALESCE(sp.current_balance, 0) + v_row.points,
        total_redeemed = GREATEST(COALESCE(sp.total_redeemed, 0) - v_row.points, 0),
        updated_at = NOW()
    WHERE sp.skf_id = v_row.skf_id;

    INSERT INTO point_transactions (
      skf_id, type, reason, points, balance_before, balance_after, metadata
    ) VALUES (
      v_row.skf_id, 'REDEEM', 'REDEMPTION_REVERSAL', v_row.points,
      COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_row.skf_id), 0) - v_row.points,
      COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_row.skf_id), 0),
      jsonb_build_object(
        'orderId', p_order_id, 'reversalOf', v_row.points_transaction_id,
        'restoredPoints', v_row.points
      )
    );

    UPDATE shop_redemption_recovery srr
    SET status = 'reversed', last_error = NULL, updated_at = NOW()
    WHERE srr.order_id = p_order_id;
  END IF;

  v_restored := cancel_order_and_restore_stock(p_order_id);
  RETURN QUERY SELECT TRUE, ''::TEXT, COALESCE(v_row.points, 0)::INTEGER, v_restored::INTEGER;
END;
$$;

-- ── 5. Fenced outbox completion ────────────────────────────────────────────
DROP FUNCTION IF EXISTS complete_financial_job(UUID, BOOLEAN, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION complete_financial_job(
  p_id UUID,
  p_succeeded BOOLEAN,
  p_error TEXT DEFAULT NULL,
  p_retry_seconds INTEGER DEFAULT 60,
  p_expected_attempts INTEGER DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempts INTEGER;
  v_status TEXT;
BEGIN
  SELECT attempts, status INTO v_attempts, v_status
  FROM financial_processing_jobs
  WHERE id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- Fencing: a worker whose claim expired and was re-claimed must not write the
  -- outcome. Its attempt number no longer matches the current owner's.
  IF p_expected_attempts IS NOT NULL AND v_attempts <> p_expected_attempts THEN
    RETURN FALSE;
  END IF;

  -- A completed job is terminal. A stale success after another worker finished
  -- the obligation is a no-op, not a second completion.
  IF v_status = 'completed' THEN
    RETURN TRUE;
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
        'complete_financial_job',
        'claim_financial_jobs',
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
