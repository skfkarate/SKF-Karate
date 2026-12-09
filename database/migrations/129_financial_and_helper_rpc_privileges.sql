-- RC02 Gate A6 forward correction: effective privileges of sensitive and
-- helper functions.
--
-- Audit result (tests/logs/rc02-a6-privileges.log): the publication/finance/
-- grading RPC family (including the legacy `publish_event_results_tx` overload
-- and `recover_financial_jobs`/`claim_financial_jobs`/`complete_financial_job`)
-- is already service_role-only. The remaining holes were helper and trigger
-- functions still reachable through the default PUBLIC EXECUTE grant:
--
--   assign_certificate_registration_number  (trigger, mints certificate numbers)
--   cleanup_certificate_telemetry           (drops telemetry rows)
--   derive_current_belt_from_achievements   (+ _guarded)
--   ensure_family_group_on_admission
--   grading_belt_grant_authorized
--   grading_belt_rank_for_current
--   latest_qualification
--   stamp_publication_qualification_recovery (trigger added by 127)
--   touch_updated_at                         (trigger helper added by 128)
--
-- Every one is internal to the application/database and must not be callable by
-- anon or authenticated.

DO $$
DECLARE
  r RECORD;
  v_targets TEXT[] := ARRAY[
    'assign_certificate_registration_number',
    'cleanup_certificate_telemetry',
    'derive_current_belt_from_achievements',
    'derive_current_belt_from_achievements_guarded',
    'ensure_family_group_on_admission',
    'grading_belt_grant_authorized',
    'grading_belt_rank_for_current',
    'latest_qualification',
    'stamp_publication_qualification_recovery',
    'touch_updated_at'
  ];
BEGIN
  FOR r IN
    SELECT p.oid, p.proname, n.nspname,
           pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind = 'f'
       AND p.proname = ANY (v_targets)
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM PUBLIC', r.nspname, r.proname, r.args);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM anon', r.nspname, r.proname, r.args);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM authenticated', r.nspname, r.proname, r.args);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%I(%s) TO service_role', r.nspname, r.proname, r.args);
    END IF;
  END LOOP;
END;
$$;

-- Forward guard: the audit target list is explicit and must stay enforced. If
-- any of them is still executable by anon/authenticated the migration fails
-- instead of silently leaving an unauthorized execution path.
DO $$
DECLARE
  v_bad TEXT;
BEGIN
  SELECT p.proname INTO v_bad
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.prokind = 'f'
     AND p.proname IN (
       'assign_certificate_registration_number',
       'cleanup_certificate_telemetry',
       'derive_current_belt_from_achievements',
       'derive_current_belt_from_achievements_guarded',
       'ensure_family_group_on_admission',
       'grading_belt_grant_authorized',
       'grading_belt_rank_for_current',
       'latest_qualification',
       'stamp_publication_qualification_recovery',
       'touch_updated_at'
     )
     AND (has_function_privilege('anon', p.oid, 'EXECUTE')
          OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
   LIMIT 1;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'helper function still executable by anon/authenticated: %', v_bad;
  END IF;
END;
$$;