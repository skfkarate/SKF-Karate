-- RC02 Gate A2: qualification recovery must be durably discoverable in the
-- same transaction that commits publication.
-- Forward-only (127). Does not rewrite 001-126.
--
-- Defect: the app marked qualification_apply_state='pending_recovery' only
-- AFTER publish_event_results_tx_v2/commit_publication_v2 returned. A crash or
-- request termination between commit and that follow-up write left a committed
-- operation with qualification_apply_state IS NULL: the qualification recovery
-- work was not discoverable even though the results were public.
--
-- Correction:
--   1. A BEFORE UPDATE trigger on publication_operations sets the recovery state
--      atomically when status transitions to 'committed' and no state exists.
--      There is no interval between the committed row and its recovery state.
--   2. Existing committed rows with NULL state are backfilled once.
--   3. publication_qualification_recovery_queue() is the read-only, durable
--      discovery surface (service_role only; PUBLIC/anon/authenticated denied).

CREATE INDEX IF NOT EXISTS idx_publication_operations_qualification_recovery
  ON publication_operations (qualification_apply_state, committed_at DESC)
  WHERE qualification_apply_state = 'pending_recovery';

CREATE OR REPLACE FUNCTION stamp_publication_qualification_recovery()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'committed'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'committed')
     AND NEW.qualification_apply_state IS NULL THEN
    NEW.qualification_apply_state :=
      CASE WHEN NEW.kind = 'tournament' THEN 'not_applicable' ELSE 'pending_recovery' END;
    NEW.qualification_apply_error :=
      CASE WHEN NEW.kind = 'tournament' THEN NULL ELSE 'qualification_apply_not_confirmed' END;
    NEW.qualification_apply_result := NULL;
    NEW.qualification_apply_updated_at := NOW();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_publication_qualification_recovery ON publication_operations;
CREATE TRIGGER trg_publication_qualification_recovery
  BEFORE INSERT OR UPDATE ON publication_operations
  FOR EACH ROW EXECUTE FUNCTION stamp_publication_qualification_recovery();

-- One-time backfill: committed rows whose recovery state was never persisted.
UPDATE publication_operations
   SET qualification_apply_state =
         CASE WHEN kind = 'tournament' THEN 'not_applicable' ELSE 'pending_recovery' END,
       qualification_apply_error =
         CASE WHEN kind = 'tournament' THEN NULL ELSE 'qualification_apply_not_confirmed' END,
       qualification_apply_updated_at = NOW()
 WHERE status = 'committed'
   AND qualification_apply_state IS NULL;

-- Read-only discovery of outstanding qualification recovery.
CREATE OR REPLACE FUNCTION publication_qualification_recovery_queue()
RETURNS TABLE (
  operation_id UUID,
  kind TEXT,
  event_id TEXT,
  event_name TEXT,
  qualification_apply_state TEXT,
  qualification_apply_error TEXT,
  committed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  actor_staff_id TEXT,
  actor_name TEXT
) LANGUAGE SQL STABLE AS $$
  SELECT po.id,
         po.kind,
         po.event_id,
         COALESCE(e.name, t.name, po.event_id)::TEXT AS event_name,
         po.qualification_apply_state,
         po.qualification_apply_error,
         po.committed_at,
         po.updated_at,
         po.actor_staff_id,
         po.actor_name
    FROM publication_operations po
    LEFT JOIN events e
      ON po.kind = 'event' AND e.id = po.event_id
    LEFT JOIN tournaments t
      ON po.kind = 'tournament' AND t.id = po.event_id
   WHERE po.qualification_apply_state = 'pending_recovery'
   ORDER BY po.committed_at DESC NULLS LAST, po.id;
$$;

REVOKE ALL ON FUNCTION publication_qualification_recovery_queue() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION publication_qualification_recovery_queue() FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION publication_qualification_recovery_queue() FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION publication_qualification_recovery_queue() TO service_role';
  END IF;
END;
$$;
