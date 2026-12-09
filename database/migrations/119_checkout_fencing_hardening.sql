-- 119: forward hardening for checkout authority + financial job fencing.
-- Builds on 090/111/091; does not rewrite them.

-- 1) Worker claim fencing mandatory: completion must prove current claim ownership.
CREATE OR REPLACE FUNCTION public.complete_financial_job(
  p_id uuid,
  p_succeeded boolean,
  p_error text DEFAULT NULL::text,
  p_retry_seconds integer DEFAULT 60,
  p_expected_attempts integer DEFAULT NULL::integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_attempts INTEGER;
  v_status TEXT;
BEGIN
  IF p_expected_attempts IS NULL OR p_expected_attempts < 1 THEN
    RAISE EXCEPTION 'financial_job_claim_proof_required' USING ERRCODE = '22023';
  END IF;

  SELECT attempts, status INTO v_attempts, v_status
  FROM financial_processing_jobs
  WHERE id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- Fencing: stale/reclaimed worker must not write outcome.
  IF v_attempts <> p_expected_attempts THEN
    RETURN FALSE;
  END IF;

  IF v_status = 'completed' THEN
    RETURN TRUE;
  END IF;

  IF p_succeeded THEN
    UPDATE financial_processing_jobs
    SET status = 'completed',
        last_error = NULL,
        completed_at = NOW(),
        updated_at = NOW()
    WHERE id = p_id;
    RETURN TRUE;
  END IF;

  UPDATE financial_processing_jobs
  SET status = CASE WHEN v_attempts >= 10 THEN 'failed' ELSE 'pending' END,
      last_error = p_error,
      available_at = NOW() + make_interval(secs => GREATEST(COALESCE(p_retry_seconds, 60), 1)),
      completed_at = NULL,
      updated_at = NOW()
  WHERE id = p_id;

  RETURN TRUE;
END;
$function$;

-- 2) Secured authorized recovery mechanism independent of future checkout traffic.
-- Re-queues eligible pending/expired-processing jobs; does not complete them.
CREATE OR REPLACE FUNCTION public.recover_financial_jobs(p_limit integer DEFAULT 25)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_count integer := 0;
BEGIN
  WITH candidates AS (
    SELECT id
    FROM financial_processing_jobs
    WHERE status = 'pending'
       OR (status = 'processing' AND claimed_at < NOW() - INTERVAL '5 minutes')
    ORDER BY created_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(COALESCE(p_limit, 25), 0)
  ), upd AS (
    UPDATE financial_processing_jobs j
    SET status = 'pending',
        available_at = LEAST(j.available_at, NOW()),
        updated_at = NOW()
    FROM candidates c
    WHERE j.id = c.id
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM upd;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_financial_job(uuid, boolean, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recover_financial_jobs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_financial_job(uuid, boolean, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.recover_financial_jobs(integer) TO service_role;
