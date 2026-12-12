#!/usr/bin/env bash
# Two-session concurrency acceptance test for 068_ranking_ledger_net_reversal.sql.
#
# Requires a DISPOSABLE PostgreSQL database with migrations up to 069 applied.
# Configuration via the usual libpq variables (PGHOST, PGPORT, PGUSER,
# PGPASSWORD, PGDATABASE) or the first positional argument as the database name.
#
#   PGPASSWORD=... tests/sql/run-ranking-ledger-concurrency.sh skf_fresh
#
# It proves that concurrent award and reversal calls for one sporting source
# identity serialize on the advisory lock and return a deterministic idempotent
# result instead of both writing or surfacing a raw unique-constraint error.

set -euo pipefail

if [[ $# -gt 0 ]]; then
  export PGDATABASE="$1"
fi

ATHLETE='__rl68_conc'
SOURCE='competition:evt_conc:kata'

cleanup() {
  psql -v ON_ERROR_STOP=1 -q -c "DELETE FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}'" >/dev/null
}
trap cleanup EXIT
cleanup

award_sql="SELECT awarded, reason FROM award_ranking_entry(
  '__rl68_conc_a', '${ATHLETE}', '${SOURCE}', 'kata', 300, 'competition',
  'v3-shadow-candidate', 'evt_conc', 'rec_conc', DATE '2026-01-10',
  'staff_a', 'concurrency award', 'idem_rl68_conc', NULL, NULL);"

# Session A holds the source advisory lock for two seconds after awarding.
psql -v ON_ERROR_STOP=1 -q -tA -c "BEGIN; ${award_sql} SELECT pg_sleep(2); COMMIT;" \
  > /tmp/opencode/rl68-conc-a.out 2>&1 &
session_a=$!

sleep 0.5

# Session B must block, then observe the committed row.
psql -v ON_ERROR_STOP=1 -q -tA -c "${award_sql}" \
  > /tmp/opencode/rl68-conc-b.out 2>&1

wait "${session_a}"

b_output="$(tr -d '[:space:]' < /tmp/opencode/rl68-conc-b.out)"
if [[ "${b_output}" != "f|source_identity_already_recorded" ]]; then
  echo "FAIL: second award did not return idempotent result: ${b_output}" >&2
  exit 1
fi

count="$(psql -v ON_ERROR_STOP=1 -q -tA -c "SELECT COUNT(*) FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}'")"
if [[ "${count}" != "1" ]]; then
  echo "FAIL: expected exactly one committed award, found ${count}" >&2
  exit 1
fi

# Now race two reversals for the same source.
reverse_sql="SELECT reversed, reason, points FROM reverse_ranking_entry(
  '${ATHLETE}', '${SOURCE}', 'kata', 'concurrency reversal', 'staff_c', NULL);"

psql -v ON_ERROR_STOP=1 -q -tA -c "BEGIN; ${reverse_sql} SELECT pg_sleep(2); COMMIT;" \
  > /tmp/opencode/rl68-rev-a.out 2>&1 &
session_a=$!

sleep 0.5

psql -v ON_ERROR_STOP=1 -q -tA -c "${reverse_sql}" \
  > /tmp/opencode/rl68-rev-b.out 2>&1

wait "${session_a}"

b_rev="$(tr -d '[:space:]' < /tmp/opencode/rl68-rev-b.out)"
if [[ "${b_rev}" != "f|already_reversed|0.00" && "${b_rev}" != "f|already_reversed|0" ]]; then
  echo "FAIL: second reversal did not return already_reversed: ${b_rev}" >&2
  exit 1
fi

rev_count="$(psql -v ON_ERROR_STOP=1 -q -tA -c "SELECT COUNT(*) FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}' AND contribution_type = 'reversal'")"
if [[ "${rev_count}" != "1" ]]; then
  echo "FAIL: expected exactly one reversal row, found ${rev_count}" >&2
  exit 1
fi

net="$(psql -v ON_ERROR_STOP=1 -q -tA -c "SELECT COALESCE(SUM(points), 0) FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}'")"
if [[ "${net}" != "0" && "${net}" != "0.00" ]]; then
  echo "FAIL: expected net 0 after reversal, found ${net}" >&2
  exit 1
fi

echo "PASS: concurrent award and reversal serialized (1 award, 1 reversal, net 0)"

# ── Two-session correction ─────────────────────────────────────────────────────
# A correction must be serialized against a revision, so a second corrector
# working from the same (now stale) revision fails instead of overwriting.
CORRECTION_SOURCE='competition:evt_conc_corr:kata'

psql -v ON_ERROR_STOP=1 -q -tA -c "DELETE FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}' AND stable_source_id = '${CORRECTION_SOURCE}'" >/dev/null

award_corr="SELECT awarded FROM award_ranking_entry(
  '__rl68_conc_c1', '${ATHLETE}', '${CORRECTION_SOURCE}', 'kata', 200, 'competition',
  'v3-shadow-candidate', 'evt_conc_corr', 'rec_conc_corr', DATE '2026-01-10',
  'staff_a', 'correction concurrency seed', 'idem_rl68_conc_corr', NULL, NULL);"

psql -v ON_ERROR_STOP=1 -q -tA -c "${award_corr}" >/dev/null

correct_sql="SELECT replaced, reason, delta FROM replace_ranking_entry(
  '${ATHLETE}', '${CORRECTION_SOURCE}', 'kata', 250,
  'two-session correction', 'staff_corr_', NULL, 1, NULL);"

# Session A commits a revision-1 correction and holds the advisory lock briefly.
psql -v ON_ERROR_STOP=1 -q -tA -c "BEGIN; ${correct_sql} SELECT pg_sleep(2); COMMIT;" \
  > /tmp/opencode/rl68-corr-a.out 2>&1 &
session_a=$!

sleep 0.5

# Session B, still holding the stale revision 1, must fail with stale_revision.
psql -v ON_ERROR_STOP=1 -q -tA -c "${correct_sql}" > /tmp/opencode/rl68-corr-b.out 2>&1

wait "${session_a}"

b_corr="$(tr -d '[:space:]' < /tmp/opencode/rl68-corr-b.out)"
if [[ "${b_corr}" != "f|stale_revision|0.00" && "${b_corr}" != "f|stale_revision|0" ]]; then
  echo "FAIL: second corrector was not rejected as stale: ${b_corr}" >&2
  exit 1
fi

corr_total="$(psql -v ON_ERROR_STOP=1 -q -tA -c "SELECT COALESCE(SUM(points), 0) FROM ranking_ledger_entries WHERE athlete_id = '${ATHLETE}' AND stable_source_id = '${CORRECTION_SOURCE}' AND contribution_type <> 'reversal'")"
if [[ "${corr_total}" != "250.00" && "${corr_total}" != "250" ]]; then
  echo "FAIL: expected the corrected value 250, found ${corr_total}" >&2
  exit 1
fi

echo "PASS: concurrent correction serialized on revision (stale_revision rejected, 250 applied)"
