-- 132: forward hardening for cancel_shop_order reward restoration evidence.
-- Builds on 130; does not rewrite 130. Keeps 130's schema contract
-- (shop_order_cancellations evidence row) and only hardens reward proof.
--
-- Hardening:
--  - verifies original debit transaction identity: skf_id, type=REDEEM,
--    reason=SHOP_REDEMPTION, metadata.orderId matches, points == order.points_used
--  - locks student_points row and confirms account UPDATE affects 1 row before
--    recording RESTORE evidence
--  - missing/ambiguous evidence remains unresolved; no fabricated restoration

DROP FUNCTION IF EXISTS cancel_shop_order(TEXT);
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
  v_points_rows INTEGER := 0;
  v_stock_evidence_count INTEGER := 0;
  v_item_count INTEGER := 0;
  v_txn_proven BOOLEAN := FALSE;
  v_txn RECORD;
BEGIN
  IF COALESCE(btrim(p_order_id), '') = '' THEN
    RETURN QUERY SELECT FALSE, 'order_id_required'::TEXT, 0::INTEGER, 0::INTEGER,
      FALSE, FALSE, NULL::TEXT;
    RETURN;
  END IF;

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

  IF v_order.status IN ('delivered', 'completed') THEN
    RETURN QUERY SELECT FALSE, 'unsupported_terminal_state'::TEXT, 0::INTEGER,
      0::INTEGER, FALSE, FALSE, NULL::TEXT;
    RETURN;
  END IF;

  SELECT srr.* INTO v_recovery
  FROM shop_redemption_recovery srr
  WHERE srr.order_id = p_order_id
  FOR UPDATE;

  v_points := GREATEST(COALESCE(v_order.points_used, 0), 0);

  -- ── Reward restoration: only from durable, provable debit evidence ──────
  IF FOUND AND v_recovery.debit_confirmed_at IS NOT NULL
     AND COALESCE(v_recovery.points, 0) > 0 THEN

    IF v_recovery.status = 'reversed' THEN
      v_reversal_status := 'already_reversed';
      v_had_debit := TRUE;
      v_points := COALESCE(v_recovery.points, v_points);
    ELSE
      -- Prove the original debit transaction: exact identity + amount + order.
      SELECT pt.* INTO v_txn
      FROM point_transactions pt
      WHERE pt.id = v_recovery.points_transaction_id
        AND pt.skf_id = v_recovery.skf_id
        AND pt.skf_id = v_order.skf_id
        AND pt.type = 'REDEEM'
        AND pt.reason = 'SHOP_REDEMPTION'
        AND COALESCE(pt.metadata->>'orderId', '') = p_order_id
        AND GREATEST(COALESCE(pt.points, 0), 0) = GREATEST(COALESCE(v_recovery.points, 0), 0)
        AND GREATEST(COALESCE(v_recovery.points, 0), 0) = v_points
      FOR UPDATE;

      v_txn_proven := FOUND;

      IF v_txn_proven THEN
        SELECT sp.current_balance INTO v_balance_before
        FROM student_points sp
        WHERE sp.skf_id = v_recovery.skf_id
        FOR UPDATE;

        IF NOT FOUND THEN
          v_unresolved := 'missing_reward_debit_evidence';
          v_reversal_status := 'unresolved';
          v_had_debit := FALSE;
        ELSE
          v_balance_before := COALESCE(v_balance_before, 0);
          UPDATE student_points sp
          SET current_balance = COALESCE(sp.current_balance, 0) + v_recovery.points,
              total_redeemed = GREATEST(COALESCE(sp.total_redeemed, 0) - v_recovery.points, 0),
              updated_at = NOW()
          WHERE sp.skf_id = v_recovery.skf_id
          RETURNING sp.current_balance INTO v_balance_after;

          GET DIAGNOSTICS v_points_rows = ROW_COUNT;
          IF v_points_rows <> 1 OR v_balance_after IS NULL THEN
            RAISE EXCEPTION 'reward_restore_account_update_failed';
          END IF;

          -- Record restoration only after the account update is proven. The
          -- ledger type stays REDEEM (point_transactions_type_check) with
          -- reason REDEMPTION_REVERSAL, matching migration 130, and carries the
          -- verified original transaction identity in metadata.
          INSERT INTO point_transactions (
            skf_id, type, reason, points, balance_before, balance_after, metadata
          ) VALUES (
            v_recovery.skf_id, 'REDEEM', 'REDEMPTION_REVERSAL', v_recovery.points,
            v_balance_before, v_balance_after,
            jsonb_build_object(
              'orderId', p_order_id,
              'reversalOf', v_txn.id,
              'originalType', v_txn.type,
              'originalReason', v_txn.reason,
              'originalPoints', v_recovery.points,
              'restoredPoints', v_recovery.points,
              'actorKey', p_actor_key,
              'restoredBy', 'cancel_shop_order'
            )
          );

          UPDATE shop_redemption_recovery srr
          SET status = 'reversed', last_error = NULL, updated_at = NOW()
          WHERE srr.order_id = p_order_id;

          v_points := v_recovery.points;
          v_had_debit := TRUE;
        END IF;
      ELSE
        v_unresolved := 'reward_debit_transaction_unproven';
        v_reversal_status := 'unresolved';
        v_had_debit := FALSE;
        UPDATE shop_redemption_recovery srr
        SET status = 'failed',
            last_error = 'debit evidence does not match a real ledger transaction; restoration refused',
            updated_at = NOW()
        WHERE srr.order_id = p_order_id
          AND srr.status <> 'reversed';
      END IF;
    END IF;
  ELSIF FOUND THEN
    v_unresolved := 'no_debit_evidence';
    v_reversal_status := 'unresolved';
    UPDATE shop_redemption_recovery srr
    SET status = 'failed',
        last_error = 'no debit evidence; restoration refused during cancellation',
        updated_at = NOW()
    WHERE srr.order_id = p_order_id
      AND srr.status <> 'reversed';
  ELSE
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
    CASE WHEN v_had_debit THEN v_points ELSE 0 END,
    CASE WHEN v_had_stock_evidence THEN v_stock ELSE 0 END,
    v_had_debit, v_had_stock_evidence, v_reversal_status,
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

  RETURN QUERY SELECT TRUE, ''::TEXT,
    CASE WHEN v_had_debit THEN v_points ELSE 0 END,
    CASE WHEN v_had_stock_evidence THEN v_stock ELSE 0 END,
    v_had_debit, v_had_stock_evidence, v_unresolved;
END;
$$;

GRANT EXECUTE ON FUNCTION cancel_shop_order(TEXT, TEXT, TEXT) TO service_role;

-- Recreate reverse_shop_redemption (delegates to hardened contract)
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

GRANT EXECUTE ON FUNCTION reverse_shop_redemption(TEXT) TO service_role;
