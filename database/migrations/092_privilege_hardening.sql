-- Financial integrity 092: privilege hardening for money-moving and
-- publication functions.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- Invariant: a database function that can move money, reward points, stock or
-- a published sporting result must not be executable by PUBLIC, `anon` or
-- `authenticated`. Only `service_role` (the application server) may call it.
-- Pure helpers keep their behaviour but get a fixed search_path so a shadowed
-- schema cannot change what they resolve.
--
-- This migration does not change any function's result. It tightens who may
-- invoke it.

DO $$
DECLARE
  v_role_list TEXT := 'PUBLIC';
  v_service_role BOOLEAN := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    v_role_list := v_role_list || ', anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    v_role_list := v_role_list || ', authenticated';
  END IF;

  -- Revoke every overload of every money/publication function. Iterating
  -- pg_proc (rather than naming one signature) means a future overload cannot
  -- silently keep the default PUBLIC grant.
  DECLARE
    r RECORD;
  BEGIN
    FOR r IN
      SELECT p.oid::regprocedure::text AS signature, p.proname
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND (
          p.proname LIKE 'commit\_publication%'
          OR p.proname LIKE 'begin\_publication%'
          OR p.proname LIKE 'abort\_publication%'
          OR p.proname LIKE 'bind\_publication\_signature%'
          OR p.proname LIKE 'stale\_publication\_sweep%'
          OR p.proname LIKE 'publication\_reconciliation\_queue%'
          OR p.proname IN (
            'publish_event_results_tx',
            'place_shop_order',
            'checkout_shop_order',
            'redeem_points_and_create_order',
            'reverse_shop_redemption',
            'cancel_order_and_restore_stock',
            'cancel_shop_order',
            'shop_available_balance',
            'claim_financial_jobs',
            'complete_financial_job',
            'shop_order_reconciliation_queue',
            'ensure_fee_record',
            'normalize_phone',
            'phone_last10',
            'update_updated_at_column'
          )
        )
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', r.signature, v_role_list);
      IF v_service_role THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.signature);
      END IF;
    END LOOP;
  END;

  -- Financial mutation functions must run with a fixed, trusted search_path.
  -- `normalize_phone` / `phone_last10` / `update_updated_at_column` are pure
  -- helpers, so only their search_path is fixed.
  DECLARE
    r RECORD;
  BEGIN
    FOR r IN
      SELECT p.oid::regprocedure::text AS signature, p.proname
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'publish_event_results_tx',
          'place_shop_order',
          'checkout_shop_order',
          'redeem_points_and_create_order',
          'reverse_shop_redemption',
          'cancel_order_and_restore_stock',
          'cancel_shop_order',
          'ensure_fee_record',
          'normalize_phone',
          'phone_last10',
          'update_updated_at_column'
        )
    LOOP
      EXECUTE format('ALTER FUNCTION %s SET search_path = public', r.signature);
    END LOOP;
  END;

  -- The functions that arbitrate money/stock without a caller-supplied SQL
  -- context are SECURITY DEFINER. `ensure_fee_record` already is; re-asserting
  -- it is idempotent. Pure helpers stay invoker.
  DECLARE
    r RECORD;
  BEGIN
    FOR r IN
      SELECT p.oid::regprocedure::text AS signature
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'publish_event_results_tx',
          'place_shop_order',
          'checkout_shop_order',
          'redeem_points_and_create_order',
          'reverse_shop_redemption',
          'cancel_order_and_restore_stock',
          'cancel_shop_order',
          'ensure_fee_record'
        )
    LOOP
      EXECUTE format('ALTER FUNCTION %s SECURITY DEFINER', r.signature);
    END LOOP;
  END;
END;
$$;

-- Defence in depth: the ranking ledger tables are read only through the
-- service role. RLS must remain enabled and anon/authenticated must not hold a
-- direct table privilege.
ALTER TABLE IF EXISTS ranking_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS ranking_ledger_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS ranking_policy_versions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ranking_ledger_entries, ranking_ledger_events, ranking_policy_versions FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ranking_ledger_entries, ranking_ledger_events, ranking_policy_versions FROM authenticated';
  END IF;
END;
$$;
