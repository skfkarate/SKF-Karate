-- 144: preserve stored historical financial amounts in the authoritative ensure RPC.
-- Apply BEFORE deploying the retirement application changes. Independent of 142/143.
-- Preserves effective 023 upsert semantics except historical installment repricing.
-- No existing fee/payment/receipt is rewritten by this migration.
BEGIN;
DO $$DECLARE routine oid:=to_regprocedure('public.ensure_fee_record(text,text,text,integer,numeric,jsonb,text,text,text,text,date,text)'); BEGIN
 IF routine IS NOT NULL AND (SELECT proowner FROM pg_proc WHERE oid=routine) IS DISTINCT FROM
   (SELECT relowner FROM pg_class WHERE oid='public.fee_records'::regclass) THEN
  RAISE EXCEPTION '144: unexpected ensure_fee_record ownership; review preflight';
 END IF;
END$$;
CREATE OR REPLACE FUNCTION ensure_fee_record(
  p_skf_id TEXT,
  p_fee_type TEXT,
  p_month TEXT,
  p_year INTEGER,
  p_amount NUMERIC,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_source_key TEXT DEFAULT '',
  p_source_type TEXT DEFAULT NULL,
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
BEGIN
  normalized_source_key := COALESCE(NULLIF(trim(p_source_key), ''), '');

  INSERT INTO fee_records (
    skf_id,
    fee_type,
    month,
    year,
    amount,
    status,
    metadata,
    source_key,
    source_type,
    source_id,
    source_label,
    due_date,
    branch_snapshot,
    updated_at
  )
  VALUES (
    upper(trim(p_skf_id)),
    p_fee_type,
    p_month,
    p_year,
    greatest(coalesce(p_amount, 0), 0),
    'due',
    coalesce(p_metadata, '{}'::jsonb),
    normalized_source_key,
    p_source_type,
    p_source_id,
    p_source_label,
    p_due_date,
    p_branch_snapshot,
    now()
  )
  ON CONFLICT (skf_id, fee_type, month, year, source_key)
  DO UPDATE SET
    amount = CASE
      WHEN fee_records.status IN ('paid', 'pending_verification') OR
        coalesce(fee_records.metadata->>'temporaryOverride','')='black_belt_exam_installment_2026' OR
        coalesce(fee_records.metadata->>'blackBeltInstallmentPartialPayment','')='true' OR
        fee_records.source_type='black_belt_installment_balance' OR
        fee_records.source_label IN ('Black Belt Exam Installment','Black Belt Exam Installment Balance')
      THEN fee_records.amount
      ELSE EXCLUDED.amount
    END,
    metadata = coalesce(fee_records.metadata, '{}'::jsonb) || coalesce(EXCLUDED.metadata, '{}'::jsonb),
    source_type = coalesce(EXCLUDED.source_type, fee_records.source_type),
    source_id = coalesce(EXCLUDED.source_id, fee_records.source_id),
    source_label = coalesce(EXCLUDED.source_label, fee_records.source_label),
    due_date = coalesce(EXCLUDED.due_date, fee_records.due_date),
    branch_snapshot = coalesce(EXCLUDED.branch_snapshot, fee_records.branch_snapshot),
    updated_at = now()
  RETURNING * INTO result;

  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION ensure_fee_record(text,text,text,integer,numeric,jsonb,text,text,text,text,date,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION ensure_fee_record(text,text,text,integer,numeric,jsonb,text,text,text,text,date,text) TO service_role;
COMMIT;
