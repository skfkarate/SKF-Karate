-- RC02 Milestone A (C2): durable, discoverable qualification-apply recovery state.
-- Forward-only; does not rewrite 001-114.

ALTER TABLE publication_operations
  ADD COLUMN IF NOT EXISTS qualification_apply_state TEXT,
  ADD COLUMN IF NOT EXISTS qualification_apply_error TEXT,
  ADD COLUMN IF NOT EXISTS qualification_apply_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qualification_apply_result JSONB;

-- Constrain known states (nullable for legacy rows).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'publication_operations_qualification_apply_state_chk'
  ) THEN
    ALTER TABLE publication_operations
      ADD CONSTRAINT publication_operations_qualification_apply_state_chk
      CHECK (qualification_apply_state IS NULL OR qualification_apply_state IN ('complete','pending_recovery','not_applicable'));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION set_publication_qualification_apply_state(
  p_operation_id UUID,
  p_state TEXT,
  p_error TEXT DEFAULT NULL,
  p_result JSONB DEFAULT NULL
) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  UPDATE publication_operations
  SET qualification_apply_state = p_state,
      qualification_apply_error = p_error,
      qualification_apply_result = p_result,
      qualification_apply_updated_at = NOW(),
      updated_at = NOW()
  WHERE id = p_operation_id;
END;
$$;

GRANT EXECUTE ON FUNCTION set_publication_qualification_apply_state(UUID, TEXT, TEXT, JSONB) TO service_role;
