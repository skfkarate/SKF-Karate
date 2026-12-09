-- =============================================================================
-- SKF finance lane — F6 runtime privilege verification.
--
-- Read-only. Exits non-zero (RAISE EXCEPTION) if any money-moving or
-- publication function is reachable by an unprivileged role, or if the ranking
-- ledger tables lost RLS / leaked table privileges.
--
--   psql -h 127.0.0.1 -p 55541 -U postgres -d skf_finance_lane \
--        -v ON_ERROR_STOP=1 -f tests/acceptance/runtime/verify-privileges.sql
--
-- Checks the same predicate migration 092 hardened, so a future overload of a
-- money function is caught automatically (it iterates pg_proc, not a fixed list
-- of signatures).
-- =============================================================================
DO $$
DECLARE
  r RECORD;
  v_checked INTEGER := 0;
  v_anon BOOLEAN;
  v_auth BOOLEAN;
  v_service BOOLEAN;
  v_rel TEXT;
  v_rls BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')) THEN
    RAISE EXCEPTION 'F6: expected roles anon/authenticated/service_role to exist';
  END IF;

  FOR r IN
    SELECT p.oid, p.oid::regprocedure::text AS signature, p.proname, p.prosecdef, p.proconfig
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
          'publish_event_results_tx','place_shop_order','checkout_shop_order',
          'redeem_points_and_create_order','reverse_shop_redemption',
          'cancel_order_and_restore_stock','cancel_shop_order',
          'shop_available_balance','claim_financial_jobs','complete_financial_job',
          'shop_order_reconciliation_queue','ensure_fee_record',
          'award_ranking_entries_batch','normalize_phone','phone_last10',
          'update_updated_at_column'
        )
      )
  LOOP
    v_checked := v_checked + 1;
    v_anon := has_function_privilege('anon', r.oid, 'EXECUTE');
    v_auth := has_function_privilege('authenticated', r.oid, 'EXECUTE');
    v_service := has_function_privilege('service_role', r.oid, 'EXECUTE');

    -- has_function_privilege accounts for PUBLIC, so anon/authenticated=false
    -- also proves PUBLIC was revoked.
    IF v_anon THEN
      RAISE EXCEPTION 'F6: anon can EXECUTE %', r.signature;
    END IF;
    IF v_auth THEN
      RAISE EXCEPTION 'F6: authenticated can EXECUTE %', r.signature;
    END IF;
    IF NOT v_service THEN
      RAISE EXCEPTION 'F6: service_role is MISSING EXECUTE on %', r.signature;
    END IF;
  END LOOP;

  IF v_checked = 0 THEN
    RAISE EXCEPTION 'F6: no target functions matched — predicate is wrong';
  END IF;

  -- Money-moving functions must be SECURITY DEFINER with a pinned search_path.
  FOR r IN
    SELECT p.oid::regprocedure::text AS signature, p.prosecdef, p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND p.proname IN (
        'publish_event_results_tx','place_shop_order','checkout_shop_order',
        'redeem_points_and_create_order','reverse_shop_redemption',
        'cancel_order_and_restore_stock','cancel_shop_order','ensure_fee_record'
      )
  LOOP
    IF NOT r.prosecdef THEN
      RAISE EXCEPTION 'F6: % is not SECURITY DEFINER', r.signature;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM unnest(COALESCE(r.proconfig, ARRAY[]::text[])) c
      WHERE c LIKE 'search_path=%public%'
    ) THEN
      RAISE EXCEPTION 'F6: % does not pin search_path=public', r.signature;
    END IF;
  END LOOP;

  -- RLS must stay enabled on every financial/sporting ledger surface.
  FOREACH v_rel IN ARRAY ARRAY[
    'ranking_ledger_entries','ranking_ledger_events','ranking_policy_versions',
    'checkout_operations','financial_processing_jobs',
    'skf_shop_orders','shop_redemption_recovery','shop_order_cancellations'
  ] LOOP
    SELECT c.relrowsecurity INTO v_rls
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=v_rel;
    IF v_rls IS NULL THEN
      RAISE EXCEPTION 'F6: expected table public.% to exist', v_rel;
    END IF;
    IF NOT v_rls THEN
      RAISE EXCEPTION 'F6: RLS is disabled on public.%', v_rel;
    END IF;
  END LOOP;

  -- Ranking ledger tables must not be reachable directly by anon/authenticated.
  FOR r IN
    SELECT c.relname,
      has_table_privilege('anon', c.oid, 'SELECT') AS anon_sel,
      has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_sel,
      has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE') AS anon_dml,
      has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE') AS auth_dml
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public'
      AND c.relname IN ('ranking_ledger_entries','ranking_ledger_events','ranking_policy_versions')
  LOOP
    IF r.anon_sel OR r.auth_sel OR r.anon_dml OR r.auth_dml THEN
      RAISE EXCEPTION 'F6: unprivileged role still holds table privilege on public.%', r.relname;
    END IF;
  END LOOP;

  RAISE NOTICE 'PASS F6: % money/publication functions are service-role only, SECURITY DEFINER + pinned search_path; 8 ledger tables RLS; ranking tables not reachable by anon/authenticated', v_checked;
END $$;
