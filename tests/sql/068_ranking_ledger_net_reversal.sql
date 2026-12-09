-- Acceptance test for 068_ranking_ledger_net_reversal.sql.
--
-- Run against a DISPOSABLE PostgreSQL database after applying migrations up to
-- 069:
--
--   PGPASSWORD=... psql -h 127.0.0.1 -p 55432 -U postgres -d skf_fresh \
--     -v ON_ERROR_STOP=1 -f tests/sql/068_ranking_ledger_net_reversal.sql
--
-- Every fixture uses a `__rl68_` prefix and is rolled back, so no real athlete
-- is touched. Nothing here activates ranking; it only exercises ledger math.

BEGIN;

DO $$
DECLARE
  v_award RECORD;
  v_c1 RECORD;
  v_c2 RECORD;
  v_c3 RECORD;
  v_rev RECORD;
  v_again RECORD;
  v_stale RECORD;
  v_restore RECORD;
  v_kata RECORD;
  v_kumite RECORD;
  v_later RECORD;
  v_total NUMERIC;
  v_count INTEGER;
  v_net NUMERIC;
  v_rev_count INTEGER;
  v_args TEXT;
BEGIN
  DELETE FROM ranking_ledger_entries
  WHERE athlete_id IN ('__rl68_seq', '__rl68_cat', '__rl68_restore');

  -- ── Five-entry signed sequence: +300, +100, +50, -350, -100 = 0 ──────────
  SELECT * INTO v_award FROM award_ranking_entry(
    '__rl68_seq_e1', '__rl68_seq', 'competition:tournament_a:kata', 'kata',
    300, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_a',
    DATE '2026-01-10', 'staff_a', 'original award', 'idem_rl68_seq',
    'approval_ref_rl68', 'source_rev_1'
  );
  IF NOT v_award.awarded THEN
    RAISE EXCEPTION 'award failed: %', v_award.reason;
  END IF;

  SELECT * INTO v_c1 FROM replace_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata', 400,
    'first correction', 'staff_b', '__rl68_seq_c1', 1, 'source_rev_2'
  );
  IF NOT v_c1.replaced OR v_c1.delta <> 100 THEN
    RAISE EXCEPTION 'correction 1 expected delta 100, got % (%)', v_c1.delta, v_c1.reason;
  END IF;

  SELECT * INTO v_c2 FROM replace_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata', 450,
    'second correction', 'staff_b', '__rl68_seq_c2', 2, 'source_rev_3'
  );
  IF NOT v_c2.replaced OR v_c2.delta <> 50 THEN
    RAISE EXCEPTION 'correction 2 expected delta 50, got % (%)', v_c2.delta, v_c2.reason;
  END IF;

  SELECT * INTO v_c3 FROM replace_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata', 100,
    'third correction', 'staff_b', '__rl68_seq_c3', 3, 'source_rev_4'
  );
  IF NOT v_c3.replaced OR v_c3.delta <> -350 THEN
    RAISE EXCEPTION 'correction 3 expected delta -350, got % (%)', v_c3.delta, v_c3.reason;
  END IF;

  -- A stale correction must not silently win.
  SELECT * INTO v_stale FROM replace_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata', 999,
    'stale correction', 'staff_b', '__rl68_seq_stale', 1, 'source_rev_stale'
  );
  IF v_stale.replaced OR v_stale.reason <> 'stale_revision' THEN
    RAISE EXCEPTION 'stale correction was accepted: % (%)', v_stale.replaced, v_stale.reason;
  END IF;

  -- Reversal negates the full NET balance (100), not the original row (300).
  SELECT * INTO v_rev FROM reverse_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata',
    'misrecorded result', 'staff_c', '__rl68_seq_rev'
  );
  IF NOT v_rev.reversed OR v_rev.points <> 100 THEN
    RAISE EXCEPTION 'reversal expected net 100, got % (%)', v_rev.points, v_rev.reason;
  END IF;

  SELECT COUNT(*), COALESCE(SUM(points), 0)
  INTO v_count, v_total
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl68_seq';

  IF v_count <> 5 THEN
    RAISE EXCEPTION 'expected 5 historical entries, found %', v_count;
  END IF;
  IF v_total <> 0 THEN
    RAISE EXCEPTION 'expected signed net 0 after reversal, found %', v_total;
  END IF;

  SELECT COALESCE(SUM(points), 0) INTO v_net
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl68_seq'
    AND contribution_type <> 'reversal'
    AND category_key = 'kata';
  IF v_net <> 100 THEN
    RAISE EXCEPTION 'expected source net 100 before reversal row, found %', v_net;
  END IF;

  SELECT COUNT(*) INTO v_rev_count
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl68_seq' AND contribution_type = 'reversal';
  IF v_rev_count <> 1 THEN
    RAISE EXCEPTION 'expected exactly one reversal row, found %', v_rev_count;
  END IF;

  -- Duplicate reversal is refused.
  SELECT * INTO v_again FROM reverse_ranking_entry(
    '__rl68_seq', 'competition:tournament_a:kata', 'kata',
    'duplicate reversal', 'staff_c', '__rl68_seq_rev_dup'
  );
  IF v_again.reversed OR v_again.reason <> 'already_reversed' THEN
    RAISE EXCEPTION 'duplicate reversal was accepted: % (%)', v_again.reversed, v_again.reason;
  END IF;

  -- Restoration through a fresh award is refused after reversal.
  SELECT * INTO v_restore FROM award_ranking_entry(
    '__rl68_seq_restore', '__rl68_seq', 'competition:tournament_a:kata', 'kata',
    300, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_a',
    DATE '2026-01-10', 'staff_a', 'restore attempt', 'idem_rl68_restore',
    'approval_ref_rl68', 'source_rev_1'
  );
  IF v_restore.awarded OR v_restore.reason <> 'source_identity_already_reversed' THEN
    RAISE EXCEPTION 'restoration was accepted: % (%)', v_restore.awarded, v_restore.reason;
  END IF;

  -- The approval reference and source revision are stored and carried onto the
  -- reversal row.
  IF NOT EXISTS (
    SELECT 1 FROM ranking_ledger_entries
    WHERE athlete_id = '__rl68_seq'
      AND contribution_type = 'reversal'
      AND approval_reference = 'approval_ref_rl68'
      AND source_revision = 'source_rev_1'
  ) THEN
    RAISE EXCEPTION 'reversal did not carry approval/source revision metadata';
  END IF;

  -- The reversal RPC must not expose a caller-chosen amount parameter.
  SELECT pg_get_function_identity_arguments(p.oid) INTO v_args
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'reverse_ranking_entry'
  ORDER BY p.oid DESC
  LIMIT 1;
  IF v_args LIKE '%p_amount%' THEN
    RAISE EXCEPTION 'reverse_ranking_entry still accepts an arbitrary amount: %', v_args;
  END IF;

  -- ── Same tournament, independent Kata and Kumite contributions ───────────
  SELECT * INTO v_kata FROM award_ranking_entry(
    '__rl68_cat_kata', '__rl68_cat', 'competition:evt_a:kata', 'kata',
    300, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_kata',
    DATE '2026-02-01', 'staff_a', 'kata gold', NULL, NULL, NULL
  );
  SELECT * INTO v_kumite FROM award_ranking_entry(
    '__rl68_cat_kumite', '__rl68_cat', 'competition:evt_a:kumite', 'kumite',
    110, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_kumite',
    DATE '2026-02-01', 'staff_a', 'kumite silver', NULL, NULL, NULL
  );
  SELECT * INTO v_later FROM award_ranking_entry(
    '__rl68_cat_later', '__rl68_cat', 'competition:evt_b:kata', 'kata',
    150, 'competition', 'v3-shadow-candidate', 'evt_b', 'rec_later',
    DATE '2026-03-01', 'staff_a', 'later bronze', NULL, NULL, NULL
  );

  IF NOT (v_kata.awarded AND v_kumite.awarded AND v_later.awarded) THEN
    RAISE EXCEPTION 'independent category awards were not all recorded';
  END IF;

  SELECT COUNT(*), COALESCE(SUM(points), 0)
  INTO v_count, v_total
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl68_cat';
  IF v_count <> 3 OR v_total <> 560 THEN
    RAISE EXCEPTION 'expected 3 entries totalling 560, found % entries totalling %', v_count, v_total;
  END IF;

  IF (SELECT COUNT(*) FROM ranking_ledger_entries
      WHERE athlete_id = '__rl68_cat' AND source_event_id = 'evt_a') <> 2 THEN
    RAISE EXCEPTION 'same-tournament Kata/Kumite did not produce two independent entries';
  END IF;

  IF (SELECT COUNT(*) FROM ranking_ledger_entries
      WHERE athlete_id = '__rl68_cat' AND source_event_id = 'evt_b') <> 1 THEN
    RAISE EXCEPTION 'later tournament was not independent';
  END IF;

  RAISE NOTICE '068 ledger acceptance test passed';
END $$;

ROLLBACK;
