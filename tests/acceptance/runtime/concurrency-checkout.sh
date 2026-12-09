#!/usr/bin/env bash
# =============================================================================
# SKF finance lane — real two-session checkout concurrency acceptance.
#
# Two independent psql connections race against the lane-private disposable DB.
# This is NOT a mocked test: it exercises PostgreSQL row locks + the
# transaction-scoped idempotency advisory lock.
#
#   A. Last unit of stock, two different idempotency keys:
#        exactly one order commits, the other is refused 'insufficient_stock',
#        stock ends at 0, exactly one order + one notification job exist.
#   B. Same idempotency key presented twice concurrently:
#        both report placed, exactly one physical order, stock decremented once,
#        exactly one notification job, and exactly one caller is not a replay.
#
# Usage: concurrency-checkout.sh
# Env (defaults match the finance runtime):
#   PGHOST=127.0.0.1 PGPORT=55541 PGUSER=postgres PGDATABASE=skf_finance_lane
# =============================================================================
set -euo pipefail

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-55541}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:-skf_finance_lane}"
PSQL="/usr/lib/postgresql/16/bin/psql"
RT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"  # repo root (SKF-Karate)
EVID="$RT/tests/acceptance/runtime/evidence"
mkdir -p "$EVID"
STAMP="$(date +%Y%m%dT%H%M%S)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

psql_run() { "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -v ON_ERROR_STOP=1 -tA "$@"; }

fail() { echo "FAIL: $*" >&2; exit 1; }

reset_state() {
  psql_run -q <<'SQL'
DELETE FROM financial_processing_jobs WHERE source_id LIKE '__CC-%';
DELETE FROM checkout_operations WHERE idempotency_key LIKE '__cc_%';
DELETE FROM point_transactions WHERE metadata->>'orderId' LIKE '__CC-%';
DELETE FROM shop_redemption_recovery WHERE order_id LIKE '__CC-%';
DELETE FROM shop_order_cancellations WHERE order_id LIKE '__CC-%';
DELETE FROM skf_shop_orders WHERE order_id LIKE '__CC-%';
UPDATE skf_products SET variants='[{"id":"var_m","size":"M","stock":1}]'::jsonb WHERE id='prd_fin_gloves';
SQL
}

scenario_a() {
  echo "── A: two keys race for the last unit of stock ──"
  psql_run -q <<'SQL'
UPDATE skf_products SET variants='[{"id":"var_m","size":"M","stock":1}]'::jsonb WHERE id='prd_fin_gloves';
SQL

  local call_a call_b
  call_a="SELECT * FROM checkout_shop_order('__CC-A-1','guest:__cc_a',NULL,'CC A','9200000001','guest',
    '[{\"productId\":\"prd_fin_gloves\",\"variantId\":\"var_m\",\"quantity\":1,\"unitPrice\":400,\"name\":\"Synthetic Gloves\",\"size\":\"M\"}]'::jsonb,
    400,0,400,0,0,NULL,'processing','dojo-pickup','{\"fullName\":\"CC A\",\"phone\":\"9200000001\"}'::jsonb,
    '__cc_key_a','__cc_fp_a');"
  call_b="SELECT * FROM checkout_shop_order('__CC-A-2','guest:__cc_b',NULL,'CC B','9200000002','guest',
    '[{\"productId\":\"prd_fin_gloves\",\"variantId\":\"var_m\",\"quantity\":1,\"unitPrice\":400,\"name\":\"Synthetic Gloves\",\"size\":\"M\"}]'::jsonb,
    400,0,400,0,0,NULL,'processing','dojo-pickup','{\"fullName\":\"CC B\",\"phone\":\"9200000002\"}'::jsonb,
    '__cc_key_b','__cc_fp_b');"

  # Align the two sessions, then let them contend on the product row.
  "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -tA -v ON_ERROR_STOP=1 -c "SELECT pg_sleep(0.5); $call_a" >"$TMP/a1.out" 2>"$TMP/a1.err" &
  local p1=$!
  "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -tA -v ON_ERROR_STOP=1 -c "SELECT pg_sleep(0.5); $call_b" >"$TMP/a2.out" 2>"$TMP/a2.err" &
  local p2=$!
  wait "$p1" || true
  wait "$p2" || true

  local stock orders jobs placed_true
  stock=$(psql_run -c "SELECT (variants->0->>'stock')::int FROM skf_products WHERE id='prd_fin_gloves';")
  orders=$(psql_run -c "SELECT count(*) FROM skf_shop_orders WHERE order_id LIKE '__CC-A-%';")
  jobs=$(psql_run -c "SELECT count(*) FROM financial_processing_jobs WHERE source_id LIKE '__CC-A-%' AND job_type='shop_notification';")
  placed_true=$(grep -h '^t|' "$TMP/a1.out" "$TMP/a2.out" 2>/dev/null | wc -l | tr -d ' ')

  { echo "== scenario A outputs =="; cat "$TMP/a1.out" "$TMP/a2.out";
    echo "== stderr =="; cat "$TMP/a1.err" "$TMP/a2.err";
    echo "stock=$stock orders=$orders jobs=$jobs placed_true=$placed_true"; } | tee "$EVID/concurrency-A-$STAMP.txt"

  [ "$stock" = "0" ] || fail "A: stock should be 0, got $stock"
  [ "$orders" = "1" ] || fail "A: expected exactly 1 order, got $orders"
  [ "$jobs" = "1" ] || fail "A: expected exactly 1 notification job, got $jobs"
  [ "$placed_true" = "1" ] || fail "A: expected exactly 1 successful checkout, got $placed_true"
  grep -qh 'insufficient_stock' "$TMP/a1.out" "$TMP/a2.out" || fail "A: loser was not refused with insufficient_stock"
  echo "PASS A: 1 commit, 1 refusal (insufficient_stock), stock 0, 1 order, 1 job"
}

scenario_b() {
  echo "── B: same idempotency key presented concurrently ──"
  psql_run -q <<'SQL'
UPDATE skf_products SET variants='[{"id":"var_m","size":"M","stock":5}]'::jsonb WHERE id='prd_fin_gloves';
SQL

  local call
  call="SELECT * FROM checkout_shop_order('__CC-B-1','guest:__cc_same',NULL,'CC Same','9200000009','guest',
    '[{\"productId\":\"prd_fin_gloves\",\"variantId\":\"var_m\",\"quantity\":1,\"unitPrice\":400,\"name\":\"Synthetic Gloves\",\"size\":\"M\"}]'::jsonb,
    400,0,400,0,0,NULL,'processing','dojo-pickup','{\"fullName\":\"CC Same\",\"phone\":\"9200000009\"}'::jsonb,
    '__cc_key_same','__cc_fp_same');"

  "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -tA -v ON_ERROR_STOP=1 -c "SELECT pg_sleep(0.5); $call" >"$TMP/b1.out" 2>"$TMP/b1.err" &
  local p1=$!
  "$PSQL" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -tA -v ON_ERROR_STOP=1 -c "SELECT pg_sleep(0.5); $call" >"$TMP/b2.out" 2>"$TMP/b2.err" &
  local p2=$!
  wait "$p1" || true
  wait "$p2" || true

  local stock orders jobs non_replay
  stock=$(psql_run -c "SELECT (variants->0->>'stock')::int FROM skf_products WHERE id='prd_fin_gloves';")
  orders=$(psql_run -c "SELECT count(*) FROM skf_shop_orders WHERE order_id LIKE '__CC-B-%';")
  jobs=$(psql_run -c "SELECT count(*) FROM financial_processing_jobs WHERE source_id LIKE '__CC-B-%' AND job_type='shop_notification';")
  # replayed is the 6th column; count rows whose final field is 'f'
  non_replay=$(cat "$TMP/b1.out" "$TMP/b2.out" | grep -c '|f$' || true)

  { echo "== scenario B outputs =="; cat "$TMP/b1.out" "$TMP/b2.out";
    echo "== stderr =="; cat "$TMP/b1.err" "$TMP/b2.err";
    echo "stock=$stock orders=$orders jobs=$jobs non_replay=$non_replay"; } | tee "$EVID/concurrency-B-$STAMP.txt"

  [ "$stock" = "4" ] || fail "B: stock should be 4 (one decrement), got $stock"
  [ "$orders" = "1" ] || fail "B: expected exactly 1 order, got $orders"
  [ "$jobs" = "1" ] || fail "B: expected exactly 1 notification job, got $jobs"
  [ "$non_replay" = "1" ] || fail "B: expected exactly 1 non-replay, got $non_replay"
  echo "PASS B: same key serialized, 1 order, stock 5->4, 1 job, 1 original + 1 replay"
}

echo "Finance checkout concurrency acceptance — $PGDATABASE @ $PGHOST:$PGPORT"
reset_state
scenario_a
scenario_b
echo "ALL CONCURRENCY CHECKS PASSED ($STAMP)"
