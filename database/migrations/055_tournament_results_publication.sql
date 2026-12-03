-- Tournament results publication gate.
--
-- Standalone events already carry `is_results_published`; tournaments did not.
-- FeeTrack publishes results by (1) saving the event/results and (2) syncing
-- achievements. Without a separate flag, setting `is_published = true` during
-- step 1 exposed results on public pages before the sync completed, and a
-- failed sync left publicly visible results with no applied achievements.
--
-- The column is intentionally nullable with no default and no backfill:
--   * pre-migration NULL rows are treated as NOT results-published. Being
--     published/completed with results is not evidence of approval, so these
--     rows need an explicit reconciliation decision before results are public;
--   * every new write stores an explicit boolean.
-- This migration does not rewrite historical production data.

ALTER TABLE tournaments
  ADD COLUMN IF NOT EXISTS is_results_published BOOLEAN;

CREATE INDEX IF NOT EXISTS idx_tournaments_results_publication
  ON tournaments (is_published, is_results_published)
  WHERE is_published = true;
