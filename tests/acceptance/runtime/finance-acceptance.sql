-- =============================================================================
-- SKF finance lane — F2/F3/F4/F5/F7 acceptance (transactional, self-cleaning).
--
-- Run against the lane-private disposable DB:
--   psql -h 127.0.0.1 -p 55541 -U postgres -d skf_finance_lane \
--        -v ON_ERROR_STOP=1 -f tests/acceptance/runtime/finance-acceptance.sql
--
-- Everything runs inside ONE transaction that ends in ROLLBACK, so the test is
-- repeatable and never contaminates committed fixture state. All synthetic
-- fixtures are prefixed `__acc_` / `__ACC-`.
--
-- Proves, with before/after database assertions:
--   F2 guest checkout  : single stock decrement, durable idempotency ledger,
--                        actor-bound replay refusal, post-commit jobs.
--   F3 athlete checkout: reward debit + evidence, insufficient points/stock
--                        roll back with zero side effects, replay no re-debit.
--   F4 cancellation    : stock + points restored exactly once, reversal row,
--                        second cancel is a no-op, guest cancel restores stock.
--   F5 outbox          : claim -> processing, complete->completed, failure
--                        reschedules, stale claim reclaims with attempts++.
--   F7 ranking batch   : same-event entries share one cap; later event credits
--                        independently; already-recorded is not rewritten.
-- =============================================================================
BEGIN;

-- ── Reset synthetic fixture state inside the transaction ────────────────────
UPDATE skf_products SET variants = '[{"id":"var_m","size":"M","stock":10}]'::jsonb
 WHERE id = 'prd_fin_gloves';
UPDATE skf_products SET variants = '[{"id":"var_l","size":"L","stock":5}]'::jsonb
 WHERE id = 'prd_fin_belt';
UPDATE skf_products SET variants = '[{"id":"var_s","size":"S","stock":0}]'::jsonb
 WHERE id = 'prd_fin_nostock';
UPDATE student_points SET current_balance = 1000, total_earned = 1000, total_redeemed = 0
 WHERE skf_id = 'SKF90FIN001';
UPDATE student_points SET current_balance = 50, total_earned = 50, total_redeemed = 0
 WHERE skf_id = 'SKF90FIN002';

-- ═════════════════════════════════════════════════════════════════════════════
-- F2 — guest checkout
-- ═════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  r RECORD;
  v_stock INTEGER;
  v_orders INTEGER;
  v_ops TEXT;
  v_notif INTEGER;
  v_fee INTEGER;
BEGIN
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-GUEST-1', 'guest:__acc_guest_a', NULL, 'Accept Guest', '9100000001', 'guest',
    '[{"productId":"prd_fin_belt","variantId":"var_l","quantity":1,"unitPrice":250,"name":"Synthetic Belt","size":"L"}]'::jsonb,
    250, 0, 250, 0, 0, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Accept Guest","phone":"9100000001"}'::jsonb,
    '__acc_guest_key_1', '__acc_guest_fp_1');
  IF NOT r.placed OR COALESCE(r.reason,'') <> '' THEN
    RAISE EXCEPTION 'F2: guest checkout not placed: %', r.reason;
  END IF;
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_belt';
  IF v_stock <> 4 THEN RAISE EXCEPTION 'F2: expected stock 4 after guest order, got %', v_stock; END IF;

  SELECT count(*) INTO v_orders FROM skf_shop_orders WHERE order_id='__ACC-GUEST-1';
  IF v_orders <> 1 THEN RAISE EXCEPTION 'F2: expected 1 order row, got %', v_orders; END IF;

  SELECT status INTO v_ops FROM checkout_operations WHERE idempotency_key='__acc_guest_key_1';
  IF v_ops IS DISTINCT FROM 'committed' THEN RAISE EXCEPTION 'F2: idempotency not committed: %', v_ops; END IF;

  SELECT count(*) INTO v_notif FROM financial_processing_jobs
   WHERE source_id='__ACC-GUEST-1' AND job_type='shop_notification';
  IF v_notif <> 1 THEN RAISE EXCEPTION 'F2: expected 1 notification job, got %', v_notif; END IF;
  SELECT count(*) INTO v_fee FROM financial_processing_jobs
   WHERE source_id='__ACC-GUEST-1' AND job_type='shop_fee_reconciliation';
  IF v_fee <> 0 THEN RAISE EXCEPTION 'F2: guest order must not enqueue a fee job, got %', v_fee; END IF;

  -- Identical replay: reports success, charges nothing again.
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-GUEST-1', 'guest:__acc_guest_a', NULL, 'Accept Guest', '9100000001', 'guest',
    '[{"productId":"prd_fin_belt","variantId":"var_l","quantity":1,"unitPrice":250,"name":"Synthetic Belt","size":"L"}]'::jsonb,
    250, 0, 250, 0, 0, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Accept Guest","phone":"9100000001"}'::jsonb,
    '__acc_guest_key_1', '__acc_guest_fp_1');
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_belt';
  IF v_stock <> 4 THEN RAISE EXCEPTION 'F2: replay double-decremented stock to %', v_stock; END IF;
  IF NOT r.replayed THEN RAISE EXCEPTION 'F2: replay was not flagged replayed'; END IF;

  -- A different guest presenting the same key must be refused, not replayed.
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-GUEST-1', 'guest:__acc_guest_b', NULL, 'Other Guest', '9100000002', 'guest',
    '[{"productId":"prd_fin_belt","variantId":"var_l","quantity":1,"unitPrice":250,"name":"Synthetic Belt","size":"L"}]'::jsonb,
    250, 0, 250, 0, 0, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Other Guest","phone":"9100000002"}'::jsonb,
    '__acc_guest_key_1', '__acc_guest_fp_1');
  IF r.placed OR r.reason <> 'idempotency_actor_mismatch' THEN
    RAISE EXCEPTION 'F2: cross-actor key was not refused: placed=% reason=%', r.placed, r.reason;
  END IF;
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_belt';
  IF v_stock <> 4 THEN RAISE EXCEPTION 'F2: refused cross-actor checkout changed stock to %', v_stock; END IF;

  RAISE NOTICE 'PASS F2 guest: stock 5->4, one order, committed idempotency, replay+refusal correct';
END $$;

-- ═════════════════════════════════════════════════════════════════════════════
-- F3 — athlete checkout with reward debit
-- ═════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  r RECORD;
  v_stock INTEGER;
  v_balance INTEGER;
  v_redeemed INTEGER;
  v_txns INTEGER;
  v_rec_status TEXT;
  v_orders INTEGER;
  v_fee INTEGER;
BEGIN
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-ATH-1', 'athlete:SKF90FIN001', 'SKF90FIN001', 'Accept Athlete', '9100000011', 'athlete',
    '[{"productId":"prd_fin_gloves","variantId":"var_m","quantity":1,"unitPrice":400,"name":"Synthetic Gloves","size":"M"}]'::jsonb,
    400, 0, 375, 25, 100, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Accept Athlete","phone":"9100000011"}'::jsonb,
    '__acc_ath_key_1', '__acc_ath_fp_1');
  IF NOT r.placed THEN RAISE EXCEPTION 'F3: athlete checkout not placed: %', r.reason; END IF;
  IF r.points_debited <> 100 OR r.result_balance_after <> 900 THEN
    RAISE EXCEPTION 'F3: debit result wrong: debited=% balance=%', r.points_debited, r.result_balance_after;
  END IF;

  SELECT current_balance, total_redeemed INTO v_balance, v_redeemed FROM student_points WHERE skf_id='SKF90FIN001';
  IF v_balance <> 900 OR v_redeemed <> 100 THEN
    RAISE EXCEPTION 'F3: points state wrong: balance=% redeemed=%', v_balance, v_redeemed;
  END IF;
  SELECT count(*) INTO v_txns FROM point_transactions
   WHERE skf_id='SKF90FIN001' AND metadata->>'orderId'='__ACC-ATH-1'
     AND type='REDEEM' AND reason='SHOP_REDEMPTION' AND points=100;
  IF v_txns <> 1 THEN RAISE EXCEPTION 'F3: expected 1 REDEEM txn, got %', v_txns; END IF;
  SELECT status INTO v_rec_status FROM shop_redemption_recovery WHERE order_id='__ACC-ATH-1';
  IF v_rec_status IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'F3: recovery not completed: %', v_rec_status; END IF;
  IF NOT EXISTS (SELECT 1 FROM shop_redemption_recovery WHERE order_id='__ACC-ATH-1' AND debit_confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'F3: debit evidence missing';
  END IF;
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_gloves';
  IF v_stock <> 9 THEN RAISE EXCEPTION 'F3: expected stock 9, got %', v_stock; END IF;
  SELECT count(*) INTO v_fee FROM financial_processing_jobs
   WHERE source_id='__ACC-ATH-1' AND job_type='shop_fee_reconciliation';
  IF v_fee <> 1 THEN RAISE EXCEPTION 'F3: expected 1 fee job, got %', v_fee; END IF;

  -- Replay: no second debit, no second transaction, no second fee job.
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-ATH-1', 'athlete:SKF90FIN001', 'SKF90FIN001', 'Accept Athlete', '9100000011', 'athlete',
    '[{"productId":"prd_fin_gloves","variantId":"var_m","quantity":1,"unitPrice":400,"name":"Synthetic Gloves","size":"M"}]'::jsonb,
    400, 0, 375, 25, 100, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Accept Athlete","phone":"9100000011"}'::jsonb,
    '__acc_ath_key_1', '__acc_ath_fp_1');
  SELECT current_balance INTO v_balance FROM student_points WHERE skf_id='SKF90FIN001';
  IF v_balance <> 900 THEN RAISE EXCEPTION 'F3: replay re-debited points to %', v_balance; END IF;
  SELECT count(*) INTO v_txns FROM point_transactions
   WHERE skf_id='SKF90FIN001' AND metadata->>'orderId'='__ACC-ATH-1' AND reason='SHOP_REDEMPTION';
  IF v_txns <> 1 THEN RAISE EXCEPTION 'F3: replay duplicated REDEEM txn: %', v_txns; END IF;

  -- Insufficient points: SKF90FIN002 has 50, asks to redeem 100.
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-ATH-INSUFF', 'athlete:SKF90FIN002', 'SKF90FIN002', 'Second Athlete', '9100000012', 'athlete',
    '[{"productId":"prd_fin_gloves","variantId":"var_m","quantity":1,"unitPrice":400,"name":"Synthetic Gloves","size":"M"}]'::jsonb,
    400, 0, 375, 25, 100, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Second Athlete","phone":"9100000012"}'::jsonb,
    '__acc_ath_key_2', '__acc_ath_fp_2');
  IF r.placed OR r.reason <> 'insufficient_points' THEN
    RAISE EXCEPTION 'F3: insufficient points not refused: placed=% reason=%', r.placed, r.reason;
  END IF;
  SELECT current_balance INTO v_balance FROM student_points WHERE skf_id='SKF90FIN002';
  IF v_balance <> 50 THEN RAISE EXCEPTION 'F3: insuff. points changed balance to %', v_balance; END IF;
  SELECT count(*) INTO v_orders FROM skf_shop_orders WHERE order_id='__ACC-ATH-INSUFF';
  IF v_orders <> 0 THEN RAISE EXCEPTION 'F3: insuff. points left an order row'; END IF;
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_gloves';
  IF v_stock <> 9 THEN RAISE EXCEPTION 'F3: insuff. points changed stock to %', v_stock; END IF;

  -- Insufficient stock.
  SELECT * INTO r FROM checkout_shop_order(
    '__ACC-ATH-NOSTOCK', 'athlete:SKF90FIN001', 'SKF90FIN001', 'Accept Athlete', '9100000011', 'athlete',
    '[{"productId":"prd_fin_nostock","variantId":"var_s","quantity":1,"unitPrice":300,"name":"Synthetic No Stock","size":"S"}]'::jsonb,
    300, 0, 300, 0, 0, NULL, 'processing', 'dojo-pickup',
    '{"fullName":"Accept Athlete","phone":"9100000011"}'::jsonb,
    '__acc_ath_key_3', '__acc_ath_fp_3');
  IF r.placed OR r.reason <> 'insufficient_stock' THEN
    RAISE EXCEPTION 'F3: insufficient stock not refused: placed=% reason=%', r.placed, r.reason;
  END IF;
  SELECT count(*) INTO v_orders FROM skf_shop_orders WHERE order_id='__ACC-ATH-NOSTOCK';
  IF v_orders <> 0 THEN RAISE EXCEPTION 'F3: insuff. stock left an order row'; END IF;

  RAISE NOTICE 'PASS F3 athlete: debit 100, evidence present, insuff. points/stock rolled back, replay safe';
END $$;

-- ═════════════════════════════════════════════════════════════════════════════
-- F4 — cancellation restores stock and points exactly once
-- ═════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  r RECORD;
  r2 RECORD;
  v_stock INTEGER;
  v_balance INTEGER;
  v_redeemed INTEGER;
  v_reversed INTEGER;
  v_status TEXT;
  v_cancel_pts INTEGER;
  v_cancel_stock INTEGER;
BEGIN
  SELECT * INTO r FROM cancel_shop_order('__ACC-ATH-1', 'acceptance cancel', 'staff:__acc');
  IF NOT r.cancelled THEN RAISE EXCEPTION 'F4: cancel not applied: %', r.reason; END IF;
  IF r.points_restored <> 100 OR r.stock_restored <> 1 OR NOT r.debit_evidence_present THEN
    RAISE EXCEPTION 'F4: cancel restored pts=% stock=% evidence=%',
      r.points_restored, r.stock_restored, r.debit_evidence_present;
  END IF;

  SELECT current_balance, total_redeemed INTO v_balance, v_redeemed FROM student_points WHERE skf_id='SKF90FIN001';
  IF v_balance <> 1000 OR v_redeemed <> 0 THEN
    RAISE EXCEPTION 'F4: points not fully restored: balance=% redeemed=%', v_balance, v_redeemed;
  END IF;
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_gloves';
  IF v_stock <> 10 THEN RAISE EXCEPTION 'F4: stock not restored, got %', v_stock; END IF;
  SELECT count(*) INTO v_reversed FROM point_transactions
   WHERE skf_id='SKF90FIN001' AND metadata->>'orderId'='__ACC-ATH-1' AND reason='REDEMPTION_REVERSAL';
  IF v_reversed <> 1 THEN RAISE EXCEPTION 'F4: expected 1 reversal txn, got %', v_reversed; END IF;
  SELECT status INTO v_status FROM shop_redemption_recovery WHERE order_id='__ACC-ATH-1';
  IF v_status IS DISTINCT FROM 'reversed' THEN RAISE EXCEPTION 'F4: recovery not reversed: %', v_status; END IF;
  SELECT status INTO v_status FROM skf_shop_orders WHERE order_id='__ACC-ATH-1';
  IF v_status IS DISTINCT FROM 'cancelled' THEN RAISE EXCEPTION 'F4: order not cancelled: %', v_status; END IF;
  SELECT points_restored, stock_restored INTO v_cancel_pts, v_cancel_stock
   FROM shop_order_cancellations WHERE order_id='__ACC-ATH-1';
  IF v_cancel_pts <> 100 OR v_cancel_stock <> 1 THEN
    RAISE EXCEPTION 'F4: cancellation evidence wrong pts=% stock=%', v_cancel_pts, v_cancel_stock;
  END IF;

  -- Second cancel must not double-restore.
  SELECT * INTO r2 FROM cancel_shop_order('__ACC-ATH-1', 'again', 'staff:__acc');
  IF NOT r2.cancelled OR r2.reason <> 'already_cancelled' THEN
    RAISE EXCEPTION 'F4: repeat cancel not idempotent: %', r2.reason;
  END IF;
  SELECT current_balance INTO v_balance FROM student_points WHERE skf_id='SKF90FIN001';
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_gloves';
  IF v_balance <> 1000 OR v_stock <> 10 THEN
    RAISE EXCEPTION 'F4: repeat cancel double-restored: balance=% stock=%', v_balance, v_stock;
  END IF;

  -- Guest cancel restores reserved inventory without any points movement.
  SELECT * INTO r2 FROM cancel_shop_order('__ACC-GUEST-1', 'guest cancel', 'staff:__acc');
  SELECT (variants->0->>'stock')::int INTO v_stock FROM skf_products WHERE id='prd_fin_belt';
  IF v_stock <> 5 THEN RAISE EXCEPTION 'F4: guest cancel did not restore belt stock: %', v_stock; END IF;

  RAISE NOTICE 'PASS F4 cancel: points 900->1000, stock 9->10, reversal row, repeat no-op, guest stock restored';
END $$;

-- ═════════════════════════════════════════════════════════════════════════════
-- F5 — durable outbox claim/complete/retry/stale-reclaim protocol
-- ═════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  j RECORD;
  v_id UUID;
  v_status TEXT;
  v_attempts INTEGER;
  v_ok BOOLEAN;
  v_available TIMESTAMPTZ;
BEGIN
  -- claim -> processing
  INSERT INTO financial_processing_jobs (job_type, processing_key, source_type, source_id, status, payload)
  VALUES ('shop_notification','__acc_job_ok','acceptance','__ACC-JOB-OK','pending','{}'::jsonb);
  SELECT * INTO j FROM financial_processing_jobs WHERE processing_key='__acc_job_ok';
  v_id := j.id;
  PERFORM claim_financial_jobs(1000);
  SELECT status, attempts INTO v_status, v_attempts FROM financial_processing_jobs WHERE id=v_id;
  IF v_status <> 'processing' OR v_attempts <> 1 THEN
    RAISE EXCEPTION 'F5: claim wrong: status=% attempts=%', v_status, v_attempts;
  END IF;
  SELECT complete_financial_job(v_id, TRUE) INTO v_ok;
  IF NOT v_ok THEN RAISE EXCEPTION 'F5: complete success returned false'; END IF;
  SELECT status INTO v_status FROM financial_processing_jobs WHERE id=v_id;
  IF v_status <> 'completed' THEN RAISE EXCEPTION 'F5: job not completed: %', v_status; END IF;

  -- claim -> failure reschedules into the future, keeping the obligation
  INSERT INTO financial_processing_jobs (job_type, processing_key, source_type, source_id, status, payload)
  VALUES ('shop_notification','__acc_job_fail','acceptance','__ACC-JOB-FAIL','pending','{}'::jsonb);
  SELECT id INTO v_id FROM financial_processing_jobs WHERE processing_key='__acc_job_fail';
  PERFORM claim_financial_jobs(1000);
  SELECT complete_financial_job(v_id, FALSE, 'synthetic failure', 30) INTO v_ok;
  IF NOT v_ok THEN RAISE EXCEPTION 'F5: complete failure returned false'; END IF;
  SELECT status, available_at INTO v_status, v_available FROM financial_processing_jobs WHERE id=v_id;
  IF v_status <> 'pending' THEN RAISE EXCEPTION 'F5: failed job not rescheduled: %', v_status; END IF;
  IF v_available <= NOW() THEN RAISE EXCEPTION 'F5: retry not delayed: %', v_available; END IF;

  -- stale processing claim (worker died) is reclaimable, attempts increase
  INSERT INTO financial_processing_jobs (job_type, processing_key, source_type, source_id, status, payload)
  VALUES ('shop_notification','__acc_job_stale','acceptance','__ACC-JOB-STALE','pending','{}'::jsonb);
  SELECT id INTO v_id FROM financial_processing_jobs WHERE processing_key='__acc_job_stale';
  PERFORM claim_financial_jobs(1000);
  UPDATE financial_processing_jobs SET claimed_at = NOW() - INTERVAL '10 minutes' WHERE id=v_id;
  PERFORM claim_financial_jobs(1000);
  SELECT status, attempts INTO v_status, v_attempts FROM financial_processing_jobs WHERE id=v_id;
  IF v_status <> 'processing' OR v_attempts <> 2 THEN
    RAISE EXCEPTION 'F5: stale reclaim wrong: status=% attempts=%', v_status, v_attempts;
  END IF;

  RAISE NOTICE 'PASS F5 outbox: claim->processing, complete->completed, failure rescheduled, stale reclaimed with attempts=2';
END $$;

-- ═════════════════════════════════════════════════════════════════════════════
-- F7 — ranking batch award honours a per-event cap without touching scores
-- ═════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  r RECORD;
  v_total NUMERIC;
  v_rows INTEGER;
BEGIN
  DELETE FROM ranking_ledger_entries WHERE athlete_id='__acc_rank';

  -- Two kata/kumite results at the SAME event with a 300 cap. First credits
  -- 300; the second must be capped to 0. A later event credits independently.
  SELECT * INTO r FROM award_ranking_entries_batch(
    '__acc_rank',
    '[
      {"entryId":"__acc_le_1","stableSourceId":"competition:__acc_evt_a:kata:individual:gold","categoryKey":"kata","points":300,"contributionType":"competition","policyVersionId":"v3-shadow-candidate","sourceEventId":"__acc_evt_a","sourceRecordId":"__acc_rec_a","occurredOn":"2026-01-10","explanation":"cap fixture gold","idempotencyKey":"__acc_idem_1"},
      {"entryId":"__acc_le_2","stableSourceId":"competition:__acc_evt_a:kumite:individual:gold","categoryKey":"kumite","points":300,"contributionType":"competition","policyVersionId":"v3-shadow-candidate","sourceEventId":"__acc_evt_a","sourceRecordId":"__acc_rec_b","occurredOn":"2026-01-10","explanation":"cap fixture second gold","idempotencyKey":"__acc_idem_2"},
      {"entryId":"__acc_le_3","stableSourceId":"competition:__acc_evt_b:kata:individual:bronze","categoryKey":"kata","points":150,"contributionType":"competition","policyVersionId":"v3-shadow-candidate","sourceEventId":"__acc_evt_b","sourceRecordId":"__acc_rec_c","occurredOn":"2026-03-01","explanation":"later event bronze","idempotencyKey":"__acc_idem_3"}
    ]'::jsonb,
    '{"__acc_evt_a":300,"__acc_evt_b":300}'::jsonb,
    'staff:__acc');

  SELECT COALESCE(SUM(points),0), COUNT(*) INTO v_total, v_rows
   FROM ranking_ledger_entries
   WHERE athlete_id='__acc_rank' AND contribution_type='competition' AND entry_status='active';
  IF v_total <> 450 THEN
    RAISE EXCEPTION 'F7: expected capped total 450 (300 evt_a + 150 evt_b), got %', v_total;
  END IF;

  -- Second entry at evt_a must be reported as capped, not silently dropped.
  IF NOT EXISTS (
    SELECT 1 FROM (
      SELECT * FROM award_ranking_entries_batch('__acc_rank',
        '[{"stableSourceId":"competition:__acc_evt_a:kumite:individual:gold","categoryKey":"kumite","points":300,"contributionType":"competition","sourceEventId":"__acc_evt_a","explanation":"replay","idempotencyKey":"__acc_idem_2"}]'::jsonb,
        '{"__acc_evt_a":300}'::jsonb, 'staff:__acc')
    ) x WHERE x.applied = FALSE AND x.reason IN ('already_recorded','event_cap_reached')
  ) THEN
    RAISE EXCEPTION 'F7: duplicate/capped entry was not reported as not-applied';
  END IF;

  RAISE NOTICE 'PASS F7 ranking batch: evt_a capped at 300, evt_b adds 150 => total 450, replay not re-credited';
END $$;

-- Prove the tenant/accounting surfaces still reconcile for the created orders.
DO $$
DECLARE v_issues INTEGER;
BEGIN
  SELECT count(*) INTO v_issues FROM shop_order_reconciliation_queue(1000) q
   WHERE q.order_id IN ('__ACC-ATH-1','__ACC-GUEST-1');
  IF v_issues <> 0 THEN
    RAISE EXCEPTION 'RECON: cancelled/clean orders still flagged by reconciliation queue: %', v_issues;
  END IF;
  RAISE NOTICE 'PASS reconciliation: created orders have no unresolved debit/restoration issues';
END $$;

ROLLBACK;
