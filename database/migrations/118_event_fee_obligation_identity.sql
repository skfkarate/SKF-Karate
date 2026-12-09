-- 118: stable event-fee obligation identity (one authoritative obligation per student/event).
-- Forward-only. Preserves existing paid/pending records and historical duplicate rows.

CREATE INDEX IF NOT EXISTS idx_fee_records_event_source_identity
  ON fee_records (skf_id, source_key)
  WHERE source_type = 'event' AND COALESCE(source_key, '') <> '';

-- Mark existing duplicate event obligations visibly (no deletion). Keep newest-by-updated_at as canonical candidate.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY upper(skf_id), source_key
           ORDER BY
             CASE WHEN status IN ('paid','pending_verification') THEN 0 ELSE 1 END,
             updated_at DESC NULLS LAST,
             created_at DESC NULLS LAST,
             id DESC
         ) AS rn
  FROM fee_records
  WHERE source_type = 'event' AND COALESCE(source_key, '') <> ''
)
UPDATE fee_records fr
SET metadata = COALESCE(fr.metadata, '{}'::jsonb) || jsonb_build_object(
      'duplicate_event_obligation', true,
      'duplicate_detected_by_migration', '118_event_fee_obligation_identity',
      'duplicate_detected_at', NOW()::text
    ),
    notes = COALESCE(NULLIF(fr.notes,''), '') ||
      CASE WHEN COALESCE(fr.notes,'') = '' THEN '[DUPLICATE EVENT OBLIGATION - preserved for evidence; canonical row exists]' ELSE ' [DUPLICATE EVENT OBLIGATION - preserved for evidence]' END,
    updated_at = NOW()
FROM ranked r
WHERE fr.id = r.id AND r.rn > 1
  AND COALESCE((fr.metadata->>'duplicate_event_obligation')::boolean, false) = false;

-- Authoritative upsert for event obligations: locks per student+event source key.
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

  -- DB-level concurrency protection for simultaneous first-time generation/repeat generation.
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
      -- Preserve paid/pending verification amount; only refresh unpaid obligation amount.
      amount = CASE
        WHEN existing.status IN ('paid','pending_verification') THEN existing.amount
        ELSE greatest(coalesce(p_amount, 0), 0)
      END,
      -- Keep stable obligation identity; do not move period/fee_type on existing row.
      metadata = COALESCE(existing.metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'canonical_obligation', true,
        'last_event_fee_sync_at', NOW()::text,
        'requested_fee_type', p_fee_type,
        'requested_month', p_month,
        'requested_year', p_year
      ),
      source_type = 'event',
      source_id = COALESCE(p_source_id, existing.source_id),
      source_label = COALESCE(p_source_label, existing.source_label),
      due_date = COALESCE(p_due_date, existing.due_date),
      branch_snapshot = COALESCE(p_branch_snapshot, existing.branch_snapshot),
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
