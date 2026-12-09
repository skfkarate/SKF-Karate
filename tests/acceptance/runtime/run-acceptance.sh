#!/usr/bin/env bash
# =============================================================================
# SKF finance lane — one-command F2..F7 runtime acceptance runner.
#
# Requires the lane-private runtime already provisioned by
# setup-finance-runtime.sh (PostgreSQL 55541, PostgREST 55542, proxy 55543).
#
# Runs, in order:
#   1. F2/F3/F4/F5/F7 transactional SQL acceptance (rolled back, repeatable)
#   2. F6 privilege verification (read-only)
#   3. Real two-session checkout concurrency
#
# Every run writes a timestamped transcript under
# tests/acceptance/runtime/evidence/. Exit 0 only if all stages pass.
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
EVID="$HERE/evidence"
mkdir -p "$EVID"
STAMP="$(date +%Y%m%dT%H%M%S)"
LOG="$EVID/acceptance-$STAMP.log"

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-55541}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:-skf_finance_lane}"
PSQL="/usr/lib/postgresql/16/bin/psql"

status=0
say() { echo "$*" | tee -a "$LOG"; }

{
  say "== finance acceptance $STAMP =="
  say "host=$PGHOST:$PGPORT db=$PGDATABASE"
} 

# Runtime must be up.
if ! (ss -ltn 2>/dev/null || true) | grep -qE "[:.]${PGPORT}[[:space:]]"; then
  say "RUNTIME_DOWN: nothing listening on $PGPORT. Run setup-finance-runtime.sh first."
  exit 1
fi

say "-- [1/3] SQL acceptance (F2/F3/F4/F5/F7) --"
if "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" \
     -v ON_ERROR_STOP=1 -f "$HERE/finance-acceptance.sql" 2>&1 | tee -a "$LOG"; then
  say "STAGE 1 PASS"
else
  say "STAGE 1 FAIL"; status=1
fi

say "-- [2/3] privilege verification (F6) --"
if "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" \
     -v ON_ERROR_STOP=1 -f "$HERE/verify-privileges.sql" 2>&1 | tee -a "$LOG"; then
  say "STAGE 2 PASS"
else
  say "STAGE 2 FAIL"; status=1
fi

say "-- [3/3] real two-session concurrency --"
if PGHOST="$PGHOST" PGPORT="$PGPORT" PGUSER="$PGUSER" PGDATABASE="$PGDATABASE" \
     bash "$HERE/concurrency-checkout.sh" 2>&1 | tee -a "$LOG"; then
  say "STAGE 3 PASS"
else
  say "STAGE 3 FAIL"; status=1
fi

say "-- [4/4] HTTP acceptance through the real Next route (optional) --"
APP_HEALTH="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:4301/api/health" 2>/dev/null || true)"
if [ "${SKIP_HTTP:-0}" = "1" ]; then
  say "STAGE 4 SKIPPED (SKIP_HTTP=1)"
elif printf '%s' "$APP_HEALTH" | grep -qE '^(200|503)$'; then
  STAMP_HTTP="$(date +%Y%m%dT%H%M%S)"
  if node "$HERE/http-acceptance.mjs" 2>&1 | tee "$EVID/acceptance-http-$STAMP_HTTP.log"; then
    say "STAGE 4 PASS"
  else
    say "STAGE 4 FAIL (log: $EVID/acceptance-http-$STAMP_HTTP.log)"; status=1
  fi
else
  say "STAGE 4 SKIPPED (Karate app not reachable on 127.0.0.1:4301 — build+start it to enable)"
fi

if [ "$status" = "0" ]; then
  say "RESULT: ALL STAGES PASSED (log: $LOG)"
else
  say "RESULT: FAILURES PRESENT (log: $LOG)"
fi
exit "$status"
