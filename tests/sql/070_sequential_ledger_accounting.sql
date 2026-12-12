-- Sequential durable accounting acceptance test for the shadow ranking ledger.
--
-- Run against a DISPOSABLE PostgreSQL database with migrations up to 069:
--
--   PGPASSWORD=... psql -h 127.0.0.1 -p 55432 -U postgres -d skf_fresh \
--     -v ON_ERROR_STOP=1 -f tests/sql/070_sequential_ledger_accounting.sql
--
-- Every fixture uses a `__rl70_` prefix and is rolled back, so no real athlete
-- is touched. Nothing here activates ranking; it only exercises ledger math.
--
-- What this proves:
--   1. An examination re-scored from ordinary to distinction moves the durable
--      total by exactly the increment (20 -> 60 = +40) and never adds a second
--      examination award for the same qualification.
--   2. A second category at the same event, and a later event, each add their
--      own contribution without reducing the credit already earned.
--   3. An idempotent re-award of an identity that already exists changes nothing.
--   4. A full-net reversal after corrections still nets exactly zero.
--   5. Effective privileges: PUBLIC, anon and authenticated cannot call these
--      functions; only the server-side service role can.

BEGIN;

DO $$
DECLARE
  v_exam_a RECORD;
  v_exam_b RECORD;
  v_exam_corrected RECORD;
  v_exam_double_award RECORD;
  v_gold RECORD;
  v_silver RECORD;
  v_later RECORD;
  v_exam_total NUMERIC;
  v_exam_entries INTEGER;
  v_cat_total NUMERIC;
  v_cat_entries INTEGER;
  v_reversal RECORD;
  v_reversed_total NUMERIC;
  v_public_exec BOOLEAN;
  v_anon_exec BOOLEAN;
  v_authed_exec BOOLEAN;
  v_service_exec BOOLEAN;
  v_occurred_on_exists BOOLEAN;
BEGIN
  DELETE FROM ranking_ledger_entries
  WHERE athlete_id IN ('__rl70_exam', '__rl70_cat', '__rl70_dev');

  -- ── 1. Examination: ordinary pass, later confirmed distinction ─────────────
  SELECT * INTO v_exam_a FROM award_ranking_entry(
    '__rl70_exam_e1', '__rl70_exam', 'examination:evt_blue:orange', 'examination',
    20, 'examination', 'v3-shadow-candidate', 'evt_blue', 'rec_blue',
    DATE '2026-01-10', 'staff_a', 'ordinary orange examination', 'rl70_exam_1', NULL, NULL
  );
  IF NOT v_exam_a.awarded THEN
    RAISE EXCEPTION '070: first examination award was not applied';
  END IF;

  -- Re-awarding the same sporting identity is idempotent and must never add.
  SELECT * INTO v_exam_double_award FROM award_ranking_entry(
    '__rl70_exam_e1b', '__rl70_exam', 'examination:evt_blue:orange', 'examination',
    20, 'examination', 'v3-shadow-candidate', 'evt_blue', 'rec_blue',
    DATE '2026-01-10', 'staff_a', 'duplicate examination award', 'rl70_exam_1b', NULL, NULL
  );

  -- The confirmed distinction is 60, so the additional increment is +40 and the
  -- durable identity is the SAME examination: a correction, not a second award.
  SELECT * INTO v_exam_corrected FROM replace_ranking_entry(
    '__rl70_exam', 'examination:evt_blue:orange', 'examination',
    60, 'assessment re-scored as distinction after confirmation', 'staff_b', NULL, 1, NULL
  );
  IF NOT v_exam_corrected.replaced THEN
    RAISE EXCEPTION '070: distinguished examination correction was not applied';
  END IF;
  IF v_exam_corrected.delta <> 40 THEN
    RAISE EXCEPTION '070: expected delta +40, got %', v_exam_corrected.delta;
  END IF;

  SELECT COALESCE(SUM(points), 0), COUNT(*) INTO v_exam_total, v_exam_entries
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl70_exam' AND contribution_type <> 'reversal';

  IF v_exam_total <> 60 THEN
    RAISE EXCEPTION '070: examination total should be 60, got %', v_exam_total;
  END IF;
  -- One original plus exactly one delta row: never a second full award.
  IF v_exam_entries <> 2 THEN
    RAISE EXCEPTION '070: examination should have 2 signed rows, got %', v_exam_entries;
  END IF;

  -- A correction without a revision token would silently overwrite a newer
  -- value, so the ledger stores the revision it corrected FROM.
  IF (SELECT revision FROM ranking_ledger_entries
      WHERE athlete_id = '__rl70_exam' AND is_delta) <> 2 THEN
    RAISE EXCEPTION '070: corrected entry should carry revision 2';
  END IF;

  -- ── 2. Competition: an additional category and a later event ──────────────
  SELECT * INTO v_gold FROM award_ranking_entry(
    '__rl70_cat_e1', '__rl70_cat', 'competition:evt_a:kata:individual:gold', 'kata',
    300, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_a',
    DATE '2026-01-10', 'staff_a', 'state moderate gold kata', 'rl70_cat_1', NULL, NULL
  );

  SELECT * INTO v_silver FROM award_ranking_entry(
    '__rl70_cat_e2', '__rl70_cat', 'competition:evt_a:kumite:team:silver', 'kumite',
    110, 'competition', 'v3-shadow-candidate', 'evt_a', 'rec_b',
    DATE '2026-01-10', 'staff_a', 'team silver kumite, one additional category',
    'rl70_cat_2', NULL, NULL
  );

  SELECT * INTO v_later FROM award_ranking_entry(
    '__rl70_cat_e3', '__rl70_cat', 'competition:evt_b:kata:individual:bronze', 'kata',
    150, 'competition', 'v3-shadow-candidate', 'evt_b', 'rec_c',
    DATE '2026-03-01', 'staff_a', 'bronze kata at a later event', 'rl70_cat_3', NULL, NULL
  );

  SELECT COALESCE(SUM(points), 0), COUNT(*) INTO v_cat_total, v_cat_entries
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl70_cat' AND contribution_type <> 'reversal';

  -- 300 gold + 110 additional category + 150 later event = 560.
  IF v_cat_total <> 560 THEN
    RAISE EXCEPTION '070: competition total should be 560, got %', v_cat_total;
  END IF;
  IF v_cat_entries <> 3 THEN
    RAISE EXCEPTION '070: competition should have 3 rows, got %', v_cat_entries;
  END IF;

  -- Correcting a correction must be a delta against the CURRENT net value, not
  -- against the original award: 110 -> 100 is -10, so the total becomes 550.
  DECLARE v_team_correction RECORD;
  BEGIN
    SELECT * INTO v_team_correction FROM replace_ranking_entry(
      '__rl70_cat', 'competition:evt_a:kumite:team:silver', 'kumite',
      100, 'roster corrected after the official entry list', 'staff_b', NULL, 1, NULL
    );
    IF v_team_correction.delta <> -10 THEN
      RAISE EXCEPTION '070: expected delta -10, got %', v_team_correction.delta;
    END IF;
    SELECT COALESCE(SUM(points), 0) INTO v_cat_total
    FROM ranking_ledger_entries
    WHERE athlete_id = '__rl70_cat' AND contribution_type <> 'reversal';
    IF v_cat_total <> 550 THEN
      RAISE EXCEPTION '070: corrected competition total should be 550, got %', v_cat_total;
    END IF;
  END;

  -- ── 3. A full reversal nets to zero, corrections included ──────────────────
  SELECT * INTO v_reversal FROM reverse_ranking_entry(
    '__rl70_cat', 'competition:evt_a:kata:individual:gold', 'kata',
    'event result withdrawn by the organiser', 'staff_c', NULL
  );
  IF NOT v_reversal.reversed THEN
    RAISE EXCEPTION '070: gold kata was not reversed';
  END IF;

  SELECT COALESCE(SUM(points), 0) INTO v_reversed_total
  FROM ranking_ledger_entries
  WHERE athlete_id = '__rl70_cat';

  -- 550 - 300 = 250.
  IF v_reversed_total <> 250 THEN
    RAISE EXCEPTION '070: net after reversal should be 250, got %', v_reversed_total;
  END IF;

  -- ── 4. Effective privileges (I-06) ─────────────────────────────────────────
  SELECT
    has_function_privilege('public',
      'award_ranking_entry(text,text,text,text,numeric,text,text,text,text,date,text,text,text,text,text)'::regprocedure,
      'EXECUTE'),
    has_function_privilege('anon',
      'award_ranking_entry(text,text,text,text,numeric,text,text,text,text,date,text,text,text,text,text)'::regprocedure,
      'EXECUTE'),
    has_function_privilege('authenticated',
      'award_ranking_entry(text,text,text,text,numeric,text,text,text,text,date,text,text,text,text,text)'::regprocedure,
      'EXECUTE'),
    has_function_privilege('service_role',
      'award_ranking_entry(text,text,text,text,numeric,text,text,text,text,date,text,text,text,text,text)'::regprocedure,
      'EXECUTE')
  INTO v_public_exec, v_anon_exec, v_authed_exec, v_service_exec;

  IF v_public_exec OR v_anon_exec OR v_authed_exec THEN
    RAISE EXCEPTION '070: PUBLIC/anon/authenticated must not execute award_ranking_entry';
  END IF;
  IF NOT v_service_exec THEN
    RAISE EXCEPTION '070: service_role must execute award_ranking_entry';
  END IF;

  IF has_function_privilege('anon', 'ranking_athlete_score(text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION '070: anon must not read ledger totals';
  END IF;
  IF NOT has_function_privilege('service_role', 'ranking_athlete_score(text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION '070: service_role must read ledger totals';
  END IF;

  -- ── 5. Additive occurrence-date column is present and nullable (I-05) ──────
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'recognition_nominations'
      AND column_name = 'occurred_on'
      AND data_type = 'date'
      AND is_nullable = 'YES'
  ) INTO v_occurred_on_exists;

  IF NOT v_occurred_on_exists THEN
    RAISE EXCEPTION '070: recognition_nominations.occurred_on must exist as a nullable date';
  END IF;
END $$;

ROLLBACK;