-- RC02 Gate A3 forward correction: legacy tables carry `set_*_updated_at`
-- BEFORE UPDATE triggers that execute `update_updated_at_column()`, which
-- assigns `NEW.updated_at`. Four tables never received the `updated_at` column
-- that those triggers assume, so EVERY update on them fails with
-- PostgreSQL 42703 (`record "new" has no field "updated_at"`).
--
-- Real impact found by Gate A3 acceptance:
--   * certificates  -> certificate publication (issue/verify) failed outright,
--   * fee_receipts  -> receipt voiding (`voidReceipt`) failed,
--   * fee_audit_logs / ranking_snapshots -> any update failed.
--
-- The fix is forward and additive (001-127 untouched): add the missing
-- `updated_at` column with a stable default so the existing triggers become
-- valid and continue to stamp the row.

ALTER TABLE certificates
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE fee_audit_logs
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE fee_receipts
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Make sure every `set_*_updated_at` trigger is bound to a function that only
-- touches columns that exist. Re-point them at an explicit, per-table-touched
-- timestamp function so a future schema drift cannot silently break writes.
CREATE OR REPLACE FUNCTION touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  r RECORD;
BEGIN
  -- Rebind each legacy trigger that references update_updated_at_column onto
  -- touch_updated_at (same semantics, no hidden field assumptions).
  FOR r IN
    SELECT c.oid AS table_oid, c.relname AS table_name, t.tgname AS trigger_name
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal
      AND p.proname = 'update_updated_at_column'
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = t.tgrelid AND a.attname = 'updated_at')
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', r.trigger_name, r.table_name);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', r.trigger_name, r.table_name);
  END LOOP;
END;
$$;

-- Guard: any remaining trigger that assigns a NEW field its table lacks is a
-- live defect. Raise instead of leaving a silent write failure in place.
DO $$
DECLARE
  v_bad TEXT;
BEGIN
  SELECT format('%s.%s -> %s', t.tgrelid::regclass::text, t.tgname, m[1])
    INTO v_bad
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  CROSS JOIN LATERAL regexp_matches(p.prosrc, 'NEW\.([a-zA-Z0-9_]+)', 'g') AS m
  WHERE NOT t.tgisinternal
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a
       WHERE a.attrelid = t.tgrelid AND a.attname = m[1])
  LIMIT 1;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'trigger references missing NEW column: %', v_bad;
  END IF;
END;
$$;