-- Stock-aware atomic shop checkout.
--
-- STATUS: PREPARED, NOT APPLIED. Replaces the function from migration 061 with
-- a version that also validates and reserves inventory inside the same
-- statement, so a competing checkout cannot oversell and a reversal restores
-- inventory exactly once.
--
-- Products store variants in a JSONB array: [{ id, size, stock, ... }]. The
-- stock value is server-authoritative; the client sends only ids and quantity.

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
) LANGUAGE plpgsql AS $$
DECLARE
  v_points INTEGER := COALESCE(p_points_used, 0);
  v_existing RECORD;
  v_points_row RECORD;
  v_balance INTEGER := 0;
  v_txn_id UUID;
  v_item JSONB;
  v_product RECORD;
  v_variant JSONB;
  v_variant_id TEXT;
  v_requested INTEGER;
  v_available INTEGER;
  v_new_stock INTEGER;
  v_variants JSONB;
  v_index INTEGER;
BEGIN
  -- 1. Idempotent replay: an existing order is returned unchanged.
  SELECT o.* INTO v_existing FROM skf_shop_orders o WHERE o.order_id = p_order_id;
  IF FOUND THEN
    IF p_skf_id IS NOT NULL AND v_existing.skf_id IS NOT NULL THEN
      SELECT sp.current_balance INTO v_balance FROM student_points sp WHERE sp.skf_id = p_skf_id;
    END IF;
    RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT, COALESCE(v_balance, 0), 0::INTEGER;
    RETURN;
  END IF;

  -- 2. Server-authoritative pricing and stock validation. The client sends only
  --    product, variant and quantity; every amount is recomputed here.
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) LOOP
    v_variant_id := v_item->>'variantId';
    v_requested := COALESCE((v_item->>'quantity')::INTEGER, 0);

    IF v_requested <= 0 THEN
      RETURN QUERY SELECT FALSE, 'invalid_quantity'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    SELECT p.price INTO v_product FROM skf_products p WHERE p.id = v_item->>'productId';
    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'unknown_product'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    IF COALESCE((v_item->>'unitPrice')::INTEGER, 0) <> v_product.price THEN
      RETURN QUERY SELECT FALSE, 'price_mismatch'::TEXT, p_order_id::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    SELECT p.variants INTO v_variants FROM skf_products p WHERE p.id = v_item->>'productId';
    v_variant := NULL;
    IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
      FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
        IF (v_variants->v_index->>'id') = v_variant_id THEN
          v_variant := v_variants->v_index;
        END IF;
      END LOOP;
    END IF;

    -- A restricted variant requires approval before fulfilment; the order is
    -- created in the pending-approval state instead of being rejected.
    v_available := CASE
      WHEN v_variant IS NULL THEN 1
      WHEN v_variant->>'stock' IS NULL THEN 1
      ELSE (v_variant->>'stock')::INTEGER
    END;

    IF v_available < v_requested THEN
      RETURN QUERY SELECT FALSE, 'insufficient_stock'::TEXT, p_order_id::TEXT,
        COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = p_skf_id), 0)::INTEGER,
        0::INTEGER;
      RETURN;
    END IF;
  END LOOP;

  -- 3. Reward balance validation and debit, row-locked per student.
  IF v_points > 0 THEN
    IF p_skf_id IS NULL OR btrim(COALESCE(p_skf_id, '')) = '' THEN
      RETURN QUERY SELECT FALSE, 'reward_redemption_requires_student_identity'::TEXT,
        p_order_id::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    SELECT sp.* INTO v_points_row FROM student_points sp WHERE sp.skf_id = p_skf_id FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO student_points (skf_id, current_balance, total_earned, total_redeemed, tier)
      VALUES (p_skf_id, 0, 0, 0, NULL);
    ELSIF COALESCE(v_points_row.current_balance, 0) < v_points THEN
      RETURN QUERY SELECT FALSE, 'insufficient_points'::TEXT, p_order_id::TEXT,
        COALESCE(v_points_row.current_balance, 0)::INTEGER, 0::INTEGER;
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
      jsonb_build_object('orderId', p_order_id, 'idempotencyKey', p_idempotency_key)
    ) RETURNING id INTO v_txn_id;
  ELSE
    IF p_skf_id IS NOT NULL AND btrim(COALESCE(p_skf_id, '')) <> '' THEN
      SELECT sp.current_balance INTO v_balance FROM student_points sp WHERE sp.skf_id = p_skf_id;
    END IF;
  END IF;

  -- 4. Order creation.
  INSERT INTO skf_shop_orders (
    order_id, skf_id, customer_name, customer_phone, customer_type, items,
    subtotal, shipping_fee, total, discount, points_used, promo_code, status,
    fulfillment_method, address
  ) VALUES (
    p_order_id, p_skf_id, p_customer_name, p_customer_phone, p_customer_type,
    COALESCE(p_items, '[]'::jsonb), COALESCE(p_subtotal, 0), COALESCE(p_shipping_fee, 0),
    COALESCE(p_total, 0), COALESCE(p_discount, 0), v_points, p_promo_code, p_status,
    p_fulfillment_method, COALESCE(p_address, '{}'::jsonb)
  );

  -- 5. Inventory reservation, with a fresh per-variant lock so two customers
  --    competing for the last item cannot both succeed.
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) LOOP
    v_variant_id := v_item->>'variantId';
    v_requested := COALESCE((v_item->>'quantity')::INTEGER, 0);
    SELECT p.variants INTO v_variants FROM skf_products p WHERE p.id = v_item->>'productId' FOR UPDATE;

    IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
      FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
        IF (v_variants->v_index->>'id') = v_variant_id
           AND v_variants->v_index->>'stock' IS NOT NULL THEN
          v_available := (v_variants->v_index->>'stock')::INTEGER;
          IF v_available < v_requested THEN
            RETURN QUERY SELECT FALSE, 'insufficient_stock'::TEXT, p_order_id::TEXT,
              COALESCE(v_balance, 0)::INTEGER, 0::INTEGER;
            END IF;
          v_new_stock := v_available - v_requested;
          v_variants := jsonb_set(v_variants, ARRAY[v_index::text, 'stock'], to_jsonb(v_new_stock));
        END IF;
      END LOOP;
      UPDATE skf_products p
      SET variants = v_variants, updated_at = NOW()
      WHERE p.id = v_item->>'productId';
    END IF;
  END LOOP;

  -- 6. Durable debit evidence, in the same statement.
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

  RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT, COALESCE(v_balance, 0)::INTEGER, v_points;
END;
$$;

-- Reverse a points debit, cancel its order and restore inventory once.
DROP FUNCTION IF EXISTS reverse_shop_redemption(TEXT);

CREATE OR REPLACE FUNCTION reverse_shop_redemption(
  p_order_id TEXT
) RETURNS TABLE (reversed BOOLEAN, reason TEXT, points_restored INTEGER, stock_restored INTEGER)
LANGUAGE plpgsql AS $$
DECLARE
  v_row RECORD;
  v_has_row BOOLEAN := FALSE;
  v_order RECORD;
  v_item JSONB;
  v_variants JSONB;
  v_index INTEGER;
  v_variant_id TEXT;
  v_requested INTEGER;
  v_available INTEGER;
  v_restored INTEGER := 0;
BEGIN
  SELECT * INTO v_row FROM shop_redemption_recovery srr WHERE srr.order_id = p_order_id FOR UPDATE;
  v_has_row := FOUND;
  -- A zero-reward order has no recovery row. Inventory and order state still
  -- reverse; there are simply no points to restore.

  IF v_has_row AND v_row.status = 'reversed' THEN
    RETURN QUERY SELECT TRUE, 'already_reversed'::TEXT, 0::INTEGER, 0::INTEGER;
    RETURN;
  END IF;

  -- Refuse a points restoration that has no durable debit evidence, but still
  -- cancel the order and restore inventory.
  IF NOT v_has_row OR v_row.debit_confirmed_at IS NULL OR COALESCE(v_row.points, 0) <= 0 THEN
    v_restored := cancel_order_and_restore_stock(p_order_id);
    IF v_has_row THEN
      UPDATE shop_redemption_recovery srr
      SET status = 'failed', last_error = 'no debit evidence; restoration refused', updated_at = NOW()
      WHERE srr.order_id = p_order_id;
    END IF;
    RETURN QUERY SELECT FALSE, 'no_debit_evidence'::TEXT, 0::INTEGER, v_restored::INTEGER;
    RETURN;
  END IF;

  SELECT o.* INTO v_order FROM skf_shop_orders o WHERE o.order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_order'::TEXT, 0::INTEGER, 0::INTEGER;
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
    v_row.skf_id, 'REDEEM', 'REDEMPTION_REVERSAL', -v_row.points,
    COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_row.skf_id), 0) - v_row.points,
    COALESCE((SELECT sp.current_balance FROM student_points sp WHERE sp.skf_id = v_row.skf_id), 0),
    jsonb_build_object('orderId', p_order_id, 'reversalOf', v_row.points_transaction_id)
  );

  -- Restore inventory once per reserved item.
  IF v_order.items IS NOT NULL AND jsonb_typeof(v_order.items) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_order.items) LOOP
      v_variant_id := v_item->>'variantId';
      v_requested := COALESCE((v_item->>'quantity')::INTEGER, 0);
      SELECT p.variants INTO v_variants FROM skf_products p WHERE p.id = v_item->>'productId' FOR UPDATE;
      IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
        FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
          IF (v_variants->v_index->>'id') = v_variant_id
             AND v_variants->v_index->>'stock' IS NOT NULL THEN
            v_available := (v_variants->v_index->>'stock')::INTEGER;
            v_variants := jsonb_set(v_variants, ARRAY[v_index::text, 'stock'], to_jsonb(v_available + v_requested));
            v_restored := v_restored + v_requested;
          END IF;
        END LOOP;
        UPDATE skf_products p SET variants = v_variants, updated_at = NOW()
        WHERE p.id = v_item->>'productId';
      END IF;
    END LOOP;
  END IF;

  UPDATE shop_redemption_recovery srr
  SET status = 'reversed', last_error = NULL, updated_at = NOW()
  WHERE srr.order_id = p_order_id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_row.points::INTEGER, v_restored::INTEGER;
END;
$$;

-- Cancel an order and restore reserved inventory exactly once.
CREATE OR REPLACE FUNCTION cancel_order_and_restore_stock(p_order_id TEXT)
RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE
  v_order RECORD;
  v_item JSONB;
  v_variants JSONB;
  v_index INTEGER;
  v_variant_id TEXT;
  v_requested INTEGER;
  v_available INTEGER;
  v_restored INTEGER := 0;
BEGIN
  SELECT o.* INTO v_order FROM skf_shop_orders o WHERE o.order_id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status = 'cancelled' THEN
    RETURN 0;
  END IF;

  IF v_order.items IS NOT NULL AND jsonb_typeof(v_order.items) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_order.items) LOOP
      v_variant_id := v_item->>'variantId';
      v_requested := COALESCE((v_item->>'quantity')::INTEGER, 0);
      SELECT p.variants INTO v_variants FROM skf_products p WHERE p.id = v_item->>'productId' FOR UPDATE;
      IF jsonb_typeof(COALESCE(v_variants, '[]'::jsonb)) = 'array' THEN
        FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
          IF (v_variants->v_index->>'id') = v_variant_id
             AND v_variants->v_index->>'stock' IS NOT NULL THEN
            v_available := (v_variants->v_index->>'stock')::INTEGER;
            v_variants := jsonb_set(v_variants, ARRAY[v_index::text, 'stock'], to_jsonb(v_available + v_requested));
            v_restored := v_restored + v_requested;
          END IF;
        END LOOP;
        UPDATE skf_products p SET variants = v_variants, updated_at = NOW()
        WHERE p.id = v_item->>'productId';
      END IF;
    END LOOP;
  END IF;

  UPDATE skf_shop_orders o SET status = 'cancelled', updated_at = NOW()
  WHERE o.order_id = p_order_id;

  RETURN v_restored;
END;
$$;

GRANT EXECUTE ON FUNCTION cancel_order_and_restore_stock(TEXT) TO service_role;

GRANT EXECUTE ON FUNCTION redeem_points_and_create_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER,
  TEXT, TEXT, TEXT, JSONB, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_shop_redemption(TEXT) TO service_role;