-- Event participation pricing: Kata, Kumite, both and team categories.
--
-- STATUS: PREPARED, NOT APPLIED. Additive to `event_fee_configs` (023).
--
-- The existing config already carries default/branch/belt/branch-belt prices
-- and individual student exceptions. Tournament participation pricing needs
-- the actual sporting category a student registered for, so it is stored as a
-- validated JSONB extension on the SAME config row: no new price table, no
-- second financial engine, and existing precedence rules stay intact.
--
-- Deterministic precedence when resolving one student's obligation:
--   1. Individual student exception (studentOverrides[].amount)
--   2. Participation price for the registered categories
--        (kata only / kumite only / both / kata team / kumite team)
--   3. Branch + belt combination price
--   4. Branch price
--   5. Belt price
--   6. Default amount
-- A participation price of 0 is a configured value and is used as such; a
-- missing key falls through to the next dimension. An explicitly waived
-- student is 0 and never charged.

ALTER TABLE event_fee_configs
  ADD COLUMN IF NOT EXISTS participation_prices JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN event_fee_configs.participation_prices IS
  'Authoritative per-participation prices: kata, kumite, both, kataTeam, kumiteTeam (rupees).';