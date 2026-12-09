-- 122: prevent mixed-state updates on concurrent/repeat event-fee obligation upserts.
-- Forward-only. Preserves stable original obligation identity and coherent fields.
-- Paid/pending_verification were already protected; this also prevents unpaid rows
-- from mixing amount/category/period/due_date from a competing request.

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
      -- Preserve original canonical financial/period identity for all existing obligations.
      -- This avoids mixed-state rows when concurrent or repeated generation carries different payloads.
      amount = existing.amount,
      metadata = COALESCE(existing.metadata, '{}'::jsonb) || jsonb_build_object(
        'canonical_obligation', true,
        'last_event_fee_sync_at', NOW()::text,
        'last_requested_fee_type', p_fee_type,
        'last_requested_month', p_month,
        'last_requested_year', p_year,
        'last_requested_amount', greatest(coalesce(p_amount, 0), 0),
        'last_requested_due_date', CASE WHEN p_due_date IS NULL THEN NULL ELSE p_due_date::text END
      ),
      source_type = 'event',
      source_id = COALESCE(existing.source_id, p_source_id),
      source_label = COALESCE(existing.source_label, p_source_label),
      due_date = COALESCE(existing.due_date, p_due_date),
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

GRANT EXECUTE ON FUNCTION ensure_event_fee_obligation(TEXT,TEXT,TEXT,INTEGER,NUMERIC,JSONB,TEXT,TEXT,TEXT,TEXT,DATE,TEXT) TO service_role;
