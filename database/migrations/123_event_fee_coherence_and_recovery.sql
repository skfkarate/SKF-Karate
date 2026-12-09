-- 123: C5 event-fee coherence + C7 recovery/privilege corrections.
-- Forward-only. Corrects 122 without editing applied migrations.
--
-- C5 invariant:
--   * One canonical event obligation per (student, event source key).
--   * fee_type / month / year / source identity are immutable once created.
--   * Paid or pending-verification financial fields are never overwritten.
--   * An unpaid obligation follows the latest explicit generation for the
--     SAME obligation period/category (so sequential regeneration 1500 -> 2000
--     still works). A request carrying a different fee_type/month/year may not
--     mutate the canonical row; it is retained in metadata under
--     last_requested_* for audit. The row therefore never mixes one request's
--     period/category with another request's amount.
--
-- C7:
--   * Recovery must not make a backoff-pending job run before available_at.
--   * The sensitive SECURITY DEFINER event-fee function must not be executable
--     by PUBLIC/anon/authenticated.
--   * The recovery function remains service_role-only.

CREATE OR REPLACE FUNCTION ensure_event_fee_obligation(
  p_skf_id TEXT,
  p_fee_type TEXT,
  p_month TEXT,
  p_year INTEGER,
  p_amount NUMERIC,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_source_key TEXT DEFAULT '',
  p_source_type TEXT DEFAULT 'event',
  p_source_id TEXT DEFAULT NULL,
  p_source_label TEXT DEFAULT NULL,
  p_due_date DATE DEFAULT NULL,
  p_branch_snapshot TEXT DEFAULT NULL
)
RETURNS fee_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result fee_records;
  normalized_source_key TEXT;
  normalized_skf TEXT;
  existing fee_records;
BEGIN
  normalized_source_key := COALESCE(NULLIF(trim(p_source_key), ''), '');
  normalized_skf := upper(trim(COALESCE(p_skf_id,'')));
  IF normalized_skf = '' THEN
    RAISE EXCEPTION 'skf_id_required' USING ERRCODE = '22023';
  END IF;
  IF normalized_source_key = '' THEN
    RAISE EXCEPTION 'source_key_required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('event_fee_obligation|' || normalized_skf || '|' || normalized_source_key));

  SELECT * INTO existing
  FROM fee_records
  WHERE upper(skf_id) = normalized_skf
    AND source_type = 'event'
    AND source_key = normalized_source_key
    AND COALESCE((metadata->>'duplicate_event_obligation')::boolean, false) = false
  ORDER BY
    CASE WHEN status IN ('paid','pending_verification') THEN 0 ELSE 1 END,
    updated_at DESC NULLS LAST,
    created_at DESC NULLS LAST,
    id DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    UPDATE fee_records
    SET
      -- Stable identity: fee_type/month/year are never moved by a later
      -- generation. Financial fields follow the latest request only when it is
      -- for the same period/category and the row is still unpaid.
      amount = CASE
        WHEN existing.status IN ('paid','pending_verification') THEN existing.amount
        WHEN p_fee_type IS NOT DISTINCT FROM existing.fee_type
         AND p_month IS NOT DISTINCT FROM existing.month
         AND p_year IS NOT DISTINCT FROM existing.year
          THEN greatest(coalesce(p_amount, 0), 0)
        ELSE existing.amount
      END,
      metadata = COALESCE(existing.metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'canonical_obligation', true,
        'last_event_fee_sync_at', NOW()::text,
        'last_requested_fee_type', p_fee_type,
        'last_requested_month', p_month,
        'last_requested_year', p_year,
        'last_requested_amount', greatest(coalesce(p_amount, 0), 0),
        'last_requested_due_date', CASE WHEN p_due_date IS NULL THEN NULL ELSE p_due_date::text END,
        'last_requested_source_label', p_source_label
      ),
      source_type = 'event',
      source_id = COALESCE(existing.source_id, p_source_id),
      source_label = COALESCE(existing.source_label, p_source_label),
      due_date = CASE
        WHEN existing.status IN ('paid','pending_verification') THEN existing.due_date
        WHEN p_fee_type IS NOT DISTINCT FROM existing.fee_type
         AND p_month IS NOT DISTINCT FROM existing.month
         AND p_year IS NOT DISTINCT FROM existing.year
          THEN COALESCE(p_due_date, existing.due_date)
        ELSE existing.due_date
      END,
      branch_snapshot = COALESCE(existing.branch_snapshot, p_branch_snapshot),
      updated_at = NOW()
    WHERE id = existing.id
    RETURNING * INTO result;
    RETURN result;
  END IF;

  INSERT INTO fee_records (
    skf_id, fee_type, month, year, amount, status, metadata,
    source_key, source_type, source_id, source_label, due_date, branch_snapshot, updated_at
  ) VALUES (
    normalized_skf,
    p_fee_type,
    p_month,
    p_year,
    greatest(coalesce(p_amount, 0), 0),
    'due',
    COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('canonical_obligation', true),
    normalized_source_key,
    'event',
    p_source_id,
    p_source_label,
    p_due_date,
    p_branch_snapshot,
    NOW()
  )
  RETURNING * INTO result;

  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_event_fee_obligation(TEXT,TEXT,TEXT,INTEGER,NUMERIC,JSONB,TEXT,TEXT,TEXT,TEXT,DATE,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ensure_event_fee_obligation(TEXT,TEXT,TEXT,INTEGER,NUMERIC,JSONB,TEXT,TEXT,TEXT,TEXT,DATE,TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.ensure_event_fee_obligation(TEXT,TEXT,TEXT,INTEGER,NUMERIC,JSONB,TEXT,TEXT,TEXT,TEXT,DATE,TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_event_fee_obligation(TEXT,TEXT,TEXT,INTEGER,NUMERIC,JSONB,TEXT,TEXT,TEXT,TEXT,DATE,TEXT) TO service_role;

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
    WHERE (status = 'pending' AND available_at <= NOW())
       OR (
         status = 'processing'
         AND (claimed_at IS NULL OR claimed_at < NOW() - INTERVAL '5 minutes')
       )
    ORDER BY created_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(COALESCE(p_limit, 25), 0)
  ), upd AS (
    UPDATE financial_processing_jobs j
    SET status = 'pending',
        -- A due pending retry keeps its own availability; a stale processing
        -- claim becomes available now. Never pull a future backoff forward.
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

REVOKE ALL ON FUNCTION public.recover_financial_jobs(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recover_financial_jobs(integer) FROM anon;
REVOKE ALL ON FUNCTION public.recover_financial_jobs(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.recover_financial_jobs(integer) TO service_role;
