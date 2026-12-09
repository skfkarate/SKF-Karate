-- Recognition nominations and approvals.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- An Outstanding Performer nomination is first-class evidence, not a checkbox
-- on a result row. Gold medals alone are explicitly insufficient: the model
-- requires observed technical excellence, the challenge or prior expectation,
-- a stated reason, and supporting evidence, and requires an authorized
-- approval before the recognition can contribute any sporting credibility.
--
-- Backfill: none. Existing `special-award` achievements keep their legacy flat
-- points under the legacy formula. Their migration into this workflow is a
-- review workflow, not an automatic conversion.

CREATE TABLE IF NOT EXISTS recognition_nominations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'tournament',
  participant_id TEXT,
  skf_id TEXT,
  athlete_name TEXT NOT NULL DEFAULT '',
  branch_name TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT 'tournament'
    CHECK (context IN ('tournament', 'examination', 'other')),
  category TEXT NOT NULL DEFAULT 'other',
  context_exam_level TEXT,
  -- Evidence required by policy: an award without these is rejected.
  observed_technical_excellence TEXT NOT NULL,
  challenge_or_expectation TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  nominated_by_staff_id TEXT NOT NULL,
  nominated_by_name TEXT NOT NULL DEFAULT '',
  approved_by_staff_id TEXT,
  approved_by_name TEXT,
  approved_at TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One live nomination per athlete per event per category: a second equivalent
-- label for the same performance cannot create a second award.
CREATE UNIQUE INDEX IF NOT EXISTS uq_recognition_live_nomination
  ON recognition_nominations (event_id, skf_id, context, category)
  WHERE status <> 'withdrawn';

CREATE INDEX IF NOT EXISTS idx_recognition_status ON recognition_nominations (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recognition_event ON recognition_nominations (event_id);
CREATE INDEX IF NOT EXISTS idx_recognition_participant ON recognition_nominations (event_id, participant_id)
  WHERE participant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recognition_skf ON recognition_nominations (skf_id)
  WHERE skf_id IS NOT NULL;

ALTER TABLE recognition_nominations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_recognition_nominations" ON recognition_nominations;
CREATE POLICY "service_role_full_recognition_nominations" ON recognition_nominations
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Approval audit trail ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS recognition_approval_events (
  id BIGSERIAL PRIMARY KEY,
  nomination_id UUID NOT NULL REFERENCES recognition_nominations(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('nominated', 'approved', 'rejected', 'withdrawn', 'reviewed')),
  actor_staff_id TEXT NOT NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recognition_events_nomination
  ON recognition_approval_events (nomination_id, created_at DESC);

ALTER TABLE recognition_approval_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_recognition_approval_events" ON recognition_approval_events;
CREATE POLICY "service_role_full_recognition_approval_events" ON recognition_approval_events
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');