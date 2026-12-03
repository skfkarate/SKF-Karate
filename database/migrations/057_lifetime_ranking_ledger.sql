-- Lifetime ranking ledger and policy versions.
--
-- STATUS: PREPARED, NOT APPLIED, SHADOW ONLY.
-- No scoring policy is activated by this migration. It creates the accounting
-- structure so that the lifetime ranking engine can be exercised in shadow
-- mode and later activated by a separate, approved decision.

-- ── Policy versions ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ranking_policy_versions (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'shadow'
    CHECK (status IN ('shadow', 'approved', 'active', 'retired')),
  parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
  parameters_hash TEXT NOT NULL,
  notes TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ
);

ALTER TABLE ranking_policy_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_ranking_policy_versions" ON ranking_policy_versions;
CREATE POLICY "service_role_full_ranking_policy_versions" ON ranking_policy_versions
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Ledger entries ────────────────────────────────────────────────────────
-- One accounting convention: the athlete's score is the SUM of every entry,
-- including negative reversals. A reversal never also excludes its original
-- positive entry, so no credit is subtracted twice.
CREATE TABLE IF NOT EXISTS ranking_ledger_entries (
  id TEXT PRIMARY KEY,
  athlete_id UUID NOT NULL,
  policy_version_id TEXT NOT NULL REFERENCES ranking_policy_versions(id) ON DELETE RESTRICT,
  contribution_type TEXT NOT NULL
    CHECK (contribution_type IN (
      'qualification', 'competition', 'examination', 'recognition', 'development', 'reversal'
    )),
  -- Stable identity of the real-world fact. Never derived from a timestamp.
  stable_source_id TEXT NOT NULL,
  category_key TEXT NOT NULL DEFAULT '',
  points NUMERIC(12, 2) NOT NULL,
  source_event_id TEXT,
  source_record_id TEXT,
  occurred_on DATE NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  recorded_by TEXT NOT NULL,
  entry_status TEXT NOT NULL DEFAULT 'active'
    CHECK (entry_status IN ('active', 'reversed')),
  reversal_of_entry_id TEXT REFERENCES ranking_ledger_entries(id) ON DELETE RESTRICT,
  reversed_by_entry_id TEXT REFERENCES ranking_ledger_entries(id) ON DELETE RESTRICT,
  idempotency_key TEXT,
  explanation TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT ranking_ledger_original_non_negative
    CHECK (contribution_type = 'reversal' OR (points >= 0 AND entry_status <> 'reversed')),
  CONSTRAINT ranking_ledger_reversal_negative
    CHECK (contribution_type <> 'reversal' OR points < 0)
);

-- One active positive credit per athlete per source per category per version.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ranking_ledger_active_source
  ON ranking_ledger_entries (policy_version_id, athlete_id, stable_source_id, category_key)
  WHERE contribution_type <> 'reversal';

-- One idempotency key per policy version.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ranking_ledger_idempotency
  ON ranking_ledger_entries (policy_version_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- One reversal per original entry.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ranking_ledger_reversal
  ON ranking_ledger_entries (reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ranking_ledger_athlete_date
  ON ranking_ledger_entries (athlete_id, occurred_on DESC);

CREATE INDEX IF NOT EXISTS idx_ranking_ledger_source_event
  ON ranking_ledger_entries (source_event_id)
  WHERE source_event_id IS NOT NULL;

ALTER TABLE ranking_ledger_entries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_ranking_ledger" ON ranking_ledger_entries;
CREATE POLICY "service_role_full_ranking_ledger" ON ranking_ledger_entries
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Ledger audit events ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ranking_ledger_events (
  id BIGSERIAL PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES ranking_ledger_entries(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('applied', 'reversed', 'superseded', 'reviewed')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ranking_ledger_events_entry ON ranking_ledger_events (entry_id, created_at DESC);

ALTER TABLE ranking_ledger_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_ranking_ledger_events" ON ranking_ledger_events;
CREATE POLICY "service_role_full_ranking_ledger_events" ON ranking_ledger_events
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Historical benchmarks ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ranking_historical_benchmarks (
  id TEXT PRIMARY KEY,
  policy_version_id TEXT NOT NULL REFERENCES ranking_policy_versions(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  rows JSONB NOT NULL DEFAULT '[]'::jsonb,
  note TEXT,
  captured_by TEXT,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ranking_benchmarks_version ON ranking_historical_benchmarks (policy_version_id, captured_at DESC);

ALTER TABLE ranking_historical_benchmarks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_ranking_benchmarks" ON ranking_historical_benchmarks;
CREATE POLICY "service_role_full_ranking_benchmarks" ON ranking_historical_benchmarks
  FOR ALL USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ── Seed the shadow policy version ────────────────────────────────────────
-- Inserted as `shadow`. Activation requires a separate approved change.
INSERT INTO ranking_policy_versions (id, version, status, parameters_hash, notes)
VALUES (
  'v3-shadow-candidate',
  'v3-shadow-candidate',
  'shadow',
  'unapproved',
  'Shadow-only lifetime ranking policy. Not activated; no live comparator uses it.'
) ON CONFLICT (id) DO NOTHING;