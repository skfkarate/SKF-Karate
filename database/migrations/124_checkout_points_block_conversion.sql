-- 124: restore the 100-point-block reward conversion in checkout_shop_order.
--
-- Migration 120 hardened the authoritative checkout RPC (canonical request
-- fingerprints, deterministic duplicate-line aggregation, strict quantity
-- validation) but also replaced migration 111's reward conversion with an
-- ad-hoc one: `v_points_discount := v_points * 10` and a 10%-of-subtotal cap
-- counted in single points. Every caller computes the redemption with the
-- shared cart logic in lib/shop/logic.ts, which redeems in whole 100-point
-- blocks each worth ₹25 and caps at floor((subtotal * 0.10)/25)*100 blocks. The
-- two never agreed, so any authenticated checkout that redeems more than zero
-- points was refused with discount_mismatch (or insufficient_points when the
-- request exceeded the single-point cap), while the cart UI kept showing a
-- block discount. Migration 120's own header states that order/discount price
-- authority comes from 111, and the legacy overload delegates here, so the
-- block conversion is the intended contract.
--
-- Forward-only: the 120 hardening (fingerprints, aggregation, strict
-- quantities, fencing) is preserved unchanged; only the points arithmetic and
-- the cap unit are restored to 111's block semantics.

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
    IF v_variants IS NULL THEN CONTINUE; END IF;
    v_requested := COALESCE((v_item.value->>'quantity')::INTEGER, 0);
    FOR v_index IN 0 .. jsonb_array_length(v_variants) - 1 LOOP
      IF (v_variants->v_index->>'id') = v_item.value->>'variantId' THEN
        v_available := COALESCE((v_variants->v_index->>'stock')::INTEGER, 0);
        IF v_available < v_requested THEN
          RAISE EXCEPTION 'shop_checkout_stock_changed:%', v_item.value->>'productId';
        END IF;
        v_variants := jsonb_set(v_variants, ARRAY[v_index::text, 'stock'], to_jsonb(v_available - v_requested));
      END IF;
    END LOOP;
    UPDATE skf_products p SET variants = v_variants, updated_at = NOW() WHERE p.id = v_item.value->>'productId';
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
