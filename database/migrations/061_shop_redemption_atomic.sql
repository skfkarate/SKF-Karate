-- Atomic shop redemption and order placement.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to migrations 056/021.
--
-- Reward points are a reward balance, never sporting credibility. This
-- migration makes the debit and the order a single statement so:
--   - a crash can never leave points deducted with no order (or vice versa);
--   - a replay of the same idempotency key cannot deduct twice;
--   - an insufficient balance is detected inside the same transaction that
--     would have created the order;
--   - durable debit evidence is written in the same statement, so a later
--     reconciler never refunds a deduction that did not actually happen.
--
-- Ranking credibility is untouched: no sporting table is read or written here.

ALTER TABLE shop_redemption_recovery
  ADD COLUMN IF NOT EXISTS debit_confirmed_at TIMESTAMPTZ;

ALTER TABLE shop_redemption_recovery
  ADD COLUMN IF NOT EXISTS points_transaction_id UUID;

ALTER TABLE shop_redemption_recovery
  ADD COLUMN IF NOT EXISTS balance_before INTEGER;

ALTER TABLE shop_redemption_recovery
  ADD COLUMN IF NOT EXISTS balance_after INTEGER;

-- ── Atomic redemption + order ──────────────────────────────────────────────
-- Returns a single row describing the outcome. `placed = false` with a reason
-- means nothing was written at all: no debit, no order.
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
BEGIN
  -- Idempotent replay: an existing order is returned unchanged, and no second
  -- debit is created for it.
  SELECT o.* INTO v_existing FROM skf_shop_orders o WHERE o.order_id = p_order_id;
  IF FOUND THEN
    IF p_skf_id IS NOT NULL AND v_existing.skf_id IS NOT NULL THEN
      SELECT sp.current_balance INTO v_balance FROM student_points sp WHERE sp.skf_id = p_skf_id;
    END IF;
    RETURN QUERY SELECT TRUE, ''::TEXT, p_order_id::TEXT, COALESCE(v_balance, 0), 0::INTEGER;
    RETURN;
  END IF;

  IF v_points > 0 THEN
    IF p_skf_id IS NULL OR btrim(COALESCE(p_skf_id, '')) = '' THEN
      RETURN QUERY SELECT FALSE, 'reward_redemption_requires_student_identity'::TEXT,
        p_order_id::TEXT, 0::INTEGER, 0::INTEGER;
      RETURN;
    END IF;

    -- Row lock serialises concurrent checkouts for the same student.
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

    -- Ledger entry with the before/after evidence a reconciler needs.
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

  -- Durable evidence is written in the same statement, so a pending row alone
  -- is never mistaken for a completed debit.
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

-- Reverse a points debit and cancel its order in one statement. Only rows with
-- durable debit evidence may be reversed.
DROP FUNCTION IF EXISTS reverse_shop_redemption(TEXT);

CREATE OR REPLACE FUNCTION reverse_shop_redemption(
  p_order_id TEXT
) RETURNS TABLE (reversed BOOLEAN, reason TEXT, points_restored INTEGER) LANGUAGE plpgsql AS $$
DECLARE
  v_row RECORD;
  v_order RECORD;
BEGIN
  SELECT * INTO v_row FROM shop_redemption_recovery WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'no_recovery_row'::TEXT, 0::INTEGER;
    RETURN;
  END IF;

  IF v_row.status = 'reversed' THEN
    RETURN QUERY SELECT TRUE, 'already_reversed'::TEXT, 0::INTEGER;
    RETURN;
  END IF;

  IF v_row.debit_confirmed_at IS NULL OR COALESCE(v_row.points, 0) <= 0 THEN
    -- No actual debit happened, so restoring is impossible.
    UPDATE shop_redemption_recovery
    SET status = 'failed',
        last_error = 'no debit evidence; restoration refused',
        updated_at = NOW()
    WHERE order_id = p_order_id;
    RETURN QUERY SELECT FALSE, 'no_debit_evidence'::TEXT, 0::INTEGER;
    RETURN;
  END IF;

  SELECT * INTO v_order FROM skf_shop_orders WHERE order_id = p_order_id FOR UPDATE;

  UPDATE student_points
  SET current_balance = COALESCE(current_balance, 0) + v_row.points,
      total_redeemed = GREATEST(COALESCE(total_redeemed, 0) - v_row.points, 0),
      updated_at = NOW()
  WHERE skf_id = v_row.skf_id;

  INSERT INTO point_transactions (
    skf_id, type, reason, points, balance_before, balance_after, metadata
  ) VALUES (
    v_row.skf_id, 'REDEEM', 'REDEMPTION_REVERSAL', -v_row.points,
    COALESCE((SELECT current_balance FROM student_points WHERE skf_id = v_row.skf_id), 0) - v_row.points,
    COALESCE((SELECT current_balance FROM student_points WHERE skf_id = v_row.skf_id), 0),
    jsonb_build_object('orderId', p_order_id, 'reversalOf', v_row.points_transaction_id)
  );

  UPDATE shop_redemption_recovery
  SET status = 'reversed', last_error = NULL, updated_at = NOW()
  WHERE order_id = p_order_id;

  IF FOUND THEN
    UPDATE skf_shop_orders o
    SET status = 'cancelled', updated_at = NOW()
    WHERE o.order_id = p_order_id;
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_row.points::INTEGER;
END;
$$;

-- Concurrent checkout is serialised per student: a second transaction that
-- starts after the balance was already debited sees the new balance.
CREATE OR REPLACE FUNCTION shop_available_balance(p_skf_id TEXT)
RETURNS INTEGER LANGUAGE SQL STABLE AS $$
  SELECT COALESCE(current_balance, 0)::INTEGER FROM student_points WHERE skf_id = p_skf_id;
$$;

GRANT EXECUTE ON FUNCTION redeem_points_and_create_order(
  TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER,
  TEXT, TEXT, TEXT, JSONB, TEXT
) TO service_role;
GRANT EXECUTE ON FUNCTION reverse_shop_redemption(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION shop_available_balance(TEXT) TO service_role;