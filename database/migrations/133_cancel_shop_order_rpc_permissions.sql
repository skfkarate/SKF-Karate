-- 133: restore least-privilege EXECUTE on shop cancellation/reversal RPCs.
--
-- Forward-only. 130/132 (re)create cancel_shop_order(TEXT,TEXT,TEXT) and
-- reverse_shop_redemption(TEXT) as SECURITY DEFINER functions and grant EXECUTE
-- to service_role, but do not revoke the default PUBLIC grant that PostgreSQL
-- gives to newly-created functions. That leaves anon/authenticated able to
-- EXECUTE unless revoked explicitly.
--
-- This migration revokes PUBLIC/anon/authenticated and grants service_role for
-- BOTH functions and for EVERY existing overload (defensive: covers any legacy
-- signature that may still exist in a long-lived database). It does not rewrite
-- 130/132.

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('cancel_shop_order', 'reverse_shop_redemption')
  LOOP
    -- Revoke separately: PUBLIC must be revoked explicitly (PUBLIC grant makes
    -- anon/authenticated inherit EXECUTE even without direct grants).
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
