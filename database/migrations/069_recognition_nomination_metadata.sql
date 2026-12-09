-- Recognition nominations carry the authoritative event classification.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- The ranking engine must not invent a level, difficulty band, recognition
-- kind or performance date when the nomination did not record one. These
-- columns persist the authoritative classification at nomination time. When a
-- column is NULL the ranking surface reports `review_required` instead of
-- scoring a default.

ALTER TABLE recognition_nominations
  ADD COLUMN IF NOT EXISTS event_level TEXT;

ALTER TABLE recognition_nominations
  ADD COLUMN IF NOT EXISTS event_difficulty_band TEXT;

ALTER TABLE recognition_nominations
  ADD COLUMN IF NOT EXISTS recognition_kind TEXT;

-- Authoritative date of the recognised performance.
--
-- Additive: existing rows stay NULL and are reported as review_required. This
-- is deliberately NOT the approval instant and NOT the row creation time: the
-- approval date is paperwork, and a ranking contribution must be dated by the
-- sporting performance it is crediting.
ALTER TABLE recognition_nominations
  ADD COLUMN IF NOT EXISTS occurred_on DATE;

COMMENT ON COLUMN recognition_nominations.event_level IS
  'Official level of the associated event; NULL means unknown and must be reviewed.';
COMMENT ON COLUMN recognition_nominations.event_difficulty_band IS
  'Difficulty band of the associated event; NULL means unknown and must be reviewed.';
COMMENT ON COLUMN recognition_nominations.recognition_kind IS
  'outstanding | technical | sportsmanship; NULL means unknown and must be reviewed.';
COMMENT ON COLUMN recognition_nominations.occurred_on IS
  'Date of the recognised performance; NULL means unknown and must be reviewed. Never the approval instant.';
