-- 125: tighten EXECUTE on the publication/state-mutation RPCs and the fee
-- credit RPC (effective privilege verification, including legacy overloads).
--
-- Migration 092 hardened the shop/ranking surface, and migration 123 hardened
-- the event-fee obligation RPC, but a privilege sweep over public found that
-- these functions still inherited EXECUTE for PUBLIC (hence anon and
-- authenticated through PostgREST):
--
--   publish_event_results_tx_v2        (atomic publication transaction)
--   complete_publication_v2            (publication completion)
--   set_publication_qualification_apply_state
--   clear_event_achievements           (destroys event achievements)
--   set_event_achievements_publication_state
--   apply_fee_credit                   (credit ledger mutation)
--
-- Every caller in the merged application reaches these through supabaseAdmin,
-- i.e. as service_role, so removing anon/authenticated changes nothing for the
-- application and removes a live "unauthenticated can publish results / apply
-- fee credit" path. Legacy overloads that already carry the correct grant
-- (publish_event_results_tx, the shop and ranking families) are verified in the
-- acceptance run and deliberately left untouched.

DO $$
DECLARE
  v_names TEXT[] := ARRAY[
    'publish_event_results_tx_v2',
    'complete_publication_v2',
    'set_publication_qualification_apply_state',
    'clear_event_achievements',
    'set_event_achievements_publication_state',
    'apply_fee_credit'
  ];
  v_args TEXT[] := ARRAY[
    'p_operation_id uuid, p_kind text, p_expected_updated_at timestamp with time zone, p_results_signature text, p_athlete_updates jsonb',
    'p_operation_id uuid',
    'p_operation_id uuid, p_state text, p_error text, p_result jsonb',
    'p_event_id text',
    'p_event_id text, p_state text',
    'p_credit_id uuid, p_skf_id text, p_month text, p_year integer, p_fee_type text, p_actor text'
  ];
  i INT;
BEGIN
  FOR i IN 1..array_length(v_names, 1) LOOP
    IF EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = v_names[i]
        AND pg_get_function_identity_arguments(p.oid) = v_args[i]
    ) THEN
      -- Revoke from PUBLIC too: anon/authenticated inherit PUBLIC's default
      -- grant, so revoking only from the named roles leaves the path open.
      EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC', v_names[i], v_args[i]);
      EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM anon, authenticated', v_names[i], v_args[i]);
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO service_role', v_names[i], v_args[i]);
      RAISE NOTICE 'hardened %', v_names[i];
    ELSE
      RAISE NOTICE 'skipped missing function %', v_names[i];
    END IF;
  END LOOP;
END $$;
