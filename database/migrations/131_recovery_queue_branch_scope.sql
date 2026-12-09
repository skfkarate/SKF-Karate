-- RC02 R03: qualification recovery discovery must be branch scoped.
--
-- The durable queue from 127 was readable by any event-write role and returned
-- every branch's outstanding recovery. A branch-scoped instructor could
-- therefore discover another branch's event id, name, actor and timing, even
-- though the mutation path itself is scoped.
--
-- Forward-only (131). 127 is not rewritten; this replaces the read-only queue
-- function with the same rows plus the event's hosting branch so the
-- application can authorize each row. The application denies global discovery
-- to a missing/malformed scope and filters a valid scoped account to its own
-- branch. Service-role-only execution is preserved.

DROP FUNCTION IF EXISTS publication_qualification_recovery_queue();

CREATE OR REPLACE FUNCTION publication_qualification_recovery_queue()
RETURNS TABLE (
  operation_id UUID,
  kind TEXT,
  event_id TEXT,
  event_name TEXT,
  branch TEXT,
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
         -- Tournaments have no hosting branch column; a tournament publication
         -- is `not_applicable` for qualification recovery and does not appear
         -- in this pending queue. Events carry the authoritative branch.
         NULLIF(btrim(COALESCE(e.hosting_branch, '')), '')::TEXT AS branch,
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
