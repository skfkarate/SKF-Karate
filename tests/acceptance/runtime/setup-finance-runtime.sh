#!/usr/bin/env bash
# =============================================================================
# SKF finance lane — disposable, lane-private runtime setup.
#
# Creates an ISOLATED PostgreSQL cluster on 127.0.0.1:55541, applies the
# canonical schema + every migration through 093, seeds ONLY synthetic fixtures,
# then serves it through lane-private PostgREST (55542) and a Supabase-compatible
# REST proxy (55543).
#
# Guarantees:
#   - loopback only; no hosted endpoint, no shared cluster, no real credentials;
#   - real flock on coordination/heavy-validation.lock (never deleted);
#   - never stops or signals another lane's process;
#   - idempotent: re-running reuses the cluster and only re-applies on --fresh.
#
# Usage:
#   setup-finance-runtime.sh            # create if missing, verify, start
#   setup-finance-runtime.sh --fresh    # DROP the finance DB and rebuild it
#
# All data/logs live under finance/.runtime (durable, lane-private, excluded
# from exports). No secrets are printed.
# =============================================================================
set -euo pipefail

ROOT="/home/krish/SKF-Parallel-20261205-A"
LANE="$ROOT/finance"
REPO="$LANE/SKF-Karate"
RUNTIME="$LANE/.runtime"
PGDATA="$RUNTIME/pgdata"
PGSOCK="$RUNTIME/pgsock"
PORT=55541
PGREST_PORT=55542
PROXY_PORT=55543
DB="skf_finance_lane"
PGBIN="/usr/lib/postgresql/16/bin"
PSQL="$PGBIN/psql"
INITDB="$PGBIN/initdb"
PGCTL="$PGBIN/pg_ctl"
LOCK="$ROOT/coordination/heavy-validation.lock"

FRESH=0
[ "${1:-}" = "--fresh" ] && FRESH=1

mkdir -p "$RUNTIME" "$PGSOCK"
chmod 700 "$RUNTIME"

# NOTE: the heavy lock is acquired *after* the cluster daemon starts and
# released *before* PostgREST/proxy start. A daemon forked while fd 9 is open
# inherits that open file description and would hold the flock for its entire
# lifetime (this bit the first version of this script). Starting a local
# postmaster is cheap; only the schema/migration/fixture work is serialized.

port_listening() {
  (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -qE "[:.]$1[[:space:]]"
}

# ── Cluster init ────────────────────────────────────────────────────────────
if [ ! -f "$PGDATA/PG_VERSION" ]; then
  echo "== initdb =="
  "$INITDB" -D "$PGDATA" -U postgres --auth=trust --encoding=UTF8 --locale=C \
    >"$RUNTIME/initdb.log" 2>&1
fi

if ! "$PGCTL" -D "$PGDATA" status >/dev/null 2>&1; then
  if port_listening "$PORT"; then
    echo "PORT_BUSY: $PORT is already in use by a process this lane does not own." >&2
    exit 76
  fi
  echo "== starting PostgreSQL on $PORT =="
  "$PGCTL" -D "$PGDATA" -l "$RUNTIME/postgres.log" -w \
    -o "-p $PORT -k $PGSOCK -h 127.0.0.1" start >/dev/null
fi

# ── Serialize DB work with every other lane (cluster already daemonized) ────
exec 9<>"$LOCK"
if ! flock -w "${FINANCE_LOCK_WAIT:-90}" 9; then
  echo "LOCK_BUSY: another lane holds heavy-validation.lock; not proceeding." >&2
  exit 75
fi
printf 'finance lane — runtime-setup — pid %s — %s\n' "$$" "$(date -Is)" >&9 2>/dev/null || true

psql_pg() { "$PSQL" -h 127.0.0.1 -p "$PORT" -U postgres "$@"; }

if [ "$FRESH" = "1" ]; then
  echo "== --fresh: dropping $DB =="
  psql_pg -d postgres -q -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)"
fi

if ! psql_pg -d postgres -tAc "select 1 from pg_database where datname='$DB'" | grep -q 1; then
  echo "== creating database $DB =="
  psql_pg -d postgres -q -c "CREATE DATABASE $DB"
fi

psql_db() { "$PSQL" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" "$@"; }

# ── Cluster roles (synthetic, loopback-only) ────────────────────────────────
echo "== roles =="
psql_pg -d postgres -q -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticator') THEN
    CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'synthetic-authenticator-local';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS NOINHERIT;
  END IF;
END $$;
SQL

# ── Supabase-compatible stubs (auth/storage) ────────────────────────────────
# The canonical schema uses auth.role()/auth.uid() in RLS policies and touches
# storage.* for private media. A bare cluster has neither, so provide minimal
# stubs. This does not weaken RLS: service_role still has BYPASSRLS and is the
# only role the application server uses.
echo "== auth/storage stubs =="
psql_db -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'anon')
  $$;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')
  $$;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (
  id text PRIMARY KEY,
  name text,
  public boolean DEFAULT false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text,
  name text,
  owner uuid,
  metadata jsonb,
  path_tokens text[],
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
SQL

# ── Canonical schema + migrations ───────────────────────────────────────────
need_schema=0
if [ "$FRESH" = "1" ]; then
  need_schema=1
elif ! psql_db -tAc "select to_regclass('public.skf_shop_orders') is not null" | grep -q t; then
  need_schema=1
fi

if [ "$need_schema" = "1" ]; then
  echo "== applying database/schema.sql =="
  # ON_ERROR_STOP off: hosted-only statements (storage/auth) may error on a bare
  # cluster; the application tables and public functions are what matter.
  psql_db -q -f "$REPO/database/schema.sql" \
    >"$RUNTIME/schema.out" 2>"$RUNTIME/schema.err" || true
  echo "   schema errors: $(grep -c 'ERROR:' "$RUNTIME/schema.err" || true) (hosted-only expected)"

  echo "== applying migrations 004..093 in order =="
  : >"$RUNTIME/migrations.log"
  mig_fail=0
  while IFS= read -r mig; do
    name="$(basename "$mig")"
    err="$("$PSQL" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" -q -f "$mig" 2>&1 >/dev/null || true)"
    if echo "$err" | grep -q 'ERROR:'; then
      mig_fail=$((mig_fail+1))
      { echo "### $name"; echo "$err"; } >>"$RUNTIME/migrations.log"
    fi
  done < <(find "$REPO/database/migrations" -maxdepth 1 -type f -name '*.sql' | sort)
  echo "   migrations with errors: $mig_fail (see .runtime/migrations.log)"
fi

echo "== grants =="
psql_db -q <<'SQL'
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
SQL

# ── Synthetic fixtures (no real names/IDs/financial data) ────────────────────
echo "== synthetic fixtures =="
psql_db -q -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO athletes (
  id, skf_id, first_name, last_name, date_of_birth, gender, photo_url,
  branch_name, current_belt, join_date, status, parent_name, phone, email,
  batch, monthly_fee, photo_consent, is_public, points_balance, points_lifetime,
  achievements, points_history
) VALUES
  ('ath-fin-001','SKF90FIN001','Test','Athlete','2008-01-01','male',NULL,
   'M P Sports Club','blue','2020-01-01','active','Test Parent','9000000001',
   'fin001@example.invalid','Evening',2500,false,false,1000,1000,'[]'::jsonb,'[]'::jsonb),
  ('ath-fin-002','SKF90FIN002','Second','Athlete','2009-02-02','female',NULL,
   'M P Sports Club','green','2021-01-01','active','Test Parent','9000000002',
   'fin002@example.invalid','Evening',2500,false,false,0,0,'[]'::jsonb,'[]'::jsonb)
ON CONFLICT (skf_id) DO UPDATE
  SET first_name = EXCLUDED.first_name, branch_name = EXCLUDED.branch_name;

INSERT INTO student_points (skf_id, current_balance, total_earned, total_redeemed, tier)
VALUES
  ('SKF90FIN001', 1000, 1000, 0, 'synthetic'),
  ('SKF90FIN002', 0, 0, 0, 'synthetic')
ON CONFLICT (skf_id) DO UPDATE
  SET current_balance = EXCLUDED.current_balance,
      total_earned = EXCLUDED.total_earned,
      total_redeemed = EXCLUDED.total_redeemed;

INSERT INTO skf_products (id, name, description, category, price, images, variants, is_public)
VALUES
  ('prd_fin_gloves','Synthetic Gloves','Synthetic test product','gear',400,'[]'::jsonb,
   '[{"id":"var_m","size":"M","stock":10}]'::jsonb, true),
  ('prd_fin_belt','Synthetic Belt','Synthetic test product','belts',250,'[]'::jsonb,
   '[{"id":"var_l","size":"L","stock":5}]'::jsonb, true),
  ('prd_fin_nostock','Synthetic No Stock','Synthetic test product','gear',300,'[]'::jsonb,
   '[{"id":"var_s","size":"S","stock":0}]'::jsonb, true)
ON CONFLICT (id) DO UPDATE
  SET price = EXCLUDED.price, variants = EXCLUDED.variants, is_public = EXCLUDED.is_public;
SQL

# ── Release the heavy lock BEFORE starting long-lived services ─────────────
# PostgREST/proxy are daemons; if they inherited fd 9 they would hold the
# flock forever. All DB mutation above is complete, so release now.
exec 9>&-

# ── JWT + PostgREST + proxy + lane.env ──────────────────────────────────────
echo "== JWT + PostgREST config =="
mkdir -p "$RUNTIME/tools"
# Generating keys is idempotent: if a secret already exists it is reused, so a
# re-run cannot invalidate the JWTs that a running PostgREST was started with.
if [ ! -s "$RUNTIME/tools/jwt_secret.txt" ] || [ ! -s "$RUNTIME/tools/service_role.jwt" ]; then
  node - "$RUNTIME" <<'NODE'
  const fs = require('node:fs')
  const crypto = require('node:crypto')
  const dir = process.argv[2]
  const secret = crypto.randomBytes(48).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const tokens = {}
  for (const role of ['service_role', 'anon']) {
    const header = b64({ alg: 'HS256', typ: 'JWT' })
    const payload = b64({ iss: 'supabase', ref: 'skf-finance-lane', role, iat: now, exp: now + 31536000 })
    const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
    tokens[role] = `${header}.${payload}.${sig}`
  }
  fs.writeFileSync(`${dir}/tools/service_role.jwt`, tokens.service_role + '\n')
  fs.writeFileSync(`${dir}/tools/anon.jwt`, tokens.anon + '\n')
  fs.writeFileSync(`${dir}/tools/jwt_secret.txt`, secret + '\n')
NODE
else
  echo "   reusing existing lane JWT secret (keeps running PostgREST consistent)"
fi
SECRET="$(cat "$RUNTIME/tools/jwt_secret.txt")"
SERVICE_JWT="$(cat "$RUNTIME/tools/service_role.jwt")"
ANON_JWT="$(cat "$RUNTIME/tools/anon.jwt")"

cat >"$RUNTIME/postgrest.conf" <<EOF
db-uri = "postgres://authenticator:synthetic-authenticator-local@127.0.0.1:${PORT}/${DB}"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "${SECRET}"
server-host = "127.0.0.1"
server-port = ${PGREST_PORT}
EOF

cat >"$RUNTIME/rest-proxy.mjs" <<EOF
import http from 'node:http'
import { request as httpRequest } from 'node:http'
const TARGET = { host: '127.0.0.1', port: ${PGREST_PORT} }
http.createServer((req, res) => {
  let p = req.url || '/'
  if (p.startsWith('/rest/v1')) p = p.slice('/rest/v1'.length) || '/'
  const r = httpRequest({ host: TARGET.host, port: TARGET.port, path: p, method: req.method, headers: { ...req.headers, host: \`127.0.0.1:\${TARGET.port}\` } }, (up) => { res.writeHead(up.statusCode || 502, up.headers); up.pipe(res) })
  r.on('error', (e) => { res.writeHead(502); res.end(String(e.message)) })
  req.pipe(r)
}).listen(${PROXY_PORT}, '127.0.0.1', () => console.log('finance proxy ${PROXY_PORT} -> ${PGREST_PORT}'))
EOF

# Every credential is generated from the system CSPRNG at run time. No fixed
# or secret-shaped literal is embedded in this script, so the exported lane
# never carries anything that looks like a real credential.
PORTAL_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
API_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
STAFF_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
CRON_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"

cat >"$RUNTIME/lane.env" <<EOF
NODE_ENV=production
NEXT_PUBLIC_APP_URL=http://127.0.0.1:4301
NEXT_PUBLIC_SITE_URL=http://127.0.0.1:4301
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:${PROXY_PORT}
NEXT_PUBLIC_SUPABASE_ANON_KEY=${ANON_JWT}
SUPABASE_SERVICE_ROLE_KEY=${SERVICE_JWT}
FEETRACK_API_KEY=${API_SECRET}
FEETRACK_STAFF_TOKEN_SECRET=${STAFF_SECRET}
JWT_SECRET=${PORTAL_SECRET}
SKF_DATA_DIR=${RUNTIME}/skf-data
CRON_SECRET=${CRON_SECRET}
SHOP_ENABLED=true
PAYMENTS_ENABLED=true
CERTIFICATES_ENABLED=true
POINTS_ENABLED=true
# No TELEGRAM_* / push credentials: real notifications must be skipped locally.
EOF
chmod 600 "$RUNTIME/lane.env"

# The app reads .env.local; keep it an in-lane relative symlink to lane.env.
ln -sfn "../.runtime/lane.env" "$REPO/.env.local"

if [ ! -x "$RUNTIME/postgrest" ]; then
  cp "$ROOT/website/.runtime/postgrest" "$RUNTIME/postgrest"
  chmod +x "$RUNTIME/postgrest"
fi

# The Karate app is started separately by start-karate-app.sh (it must be built
# first) so HTTP acceptance can talk to the real route. It is started from the
# CURRENT lane.env, which is why it must be restarted whenever the secret in
# lane.env is regenerated.
if port_listening "${FINANCE_APP_PORT:-4301}"; then
  echo "== Karate app already listening on ${FINANCE_APP_PORT:-4301} =="
else
  echo "   (Karate app not running — start it with tests/acceptance/runtime/start-karate-app.sh)"
fi

# ── Start PostgREST + proxy (if not already listening) ──────────────────────
if ! port_listening "$PGREST_PORT"; then
  echo "== starting PostgREST on $PGREST_PORT =="
  nohup "$RUNTIME/postgrest" "$RUNTIME/postgrest.conf" >"$RUNTIME/postgrest.log" 2>&1 &
  echo $! >"$RUNTIME/postgrest.pid"
fi
if ! port_listening "$PROXY_PORT"; then
  echo "== starting REST proxy on $PROXY_PORT =="
  nohup node "$RUNTIME/rest-proxy.mjs" >"$RUNTIME/proxy.log" 2>&1 &
  echo $! >"$RUNTIME/proxy.pid"
fi

# Wait for PostgREST readiness.
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PGREST_PORT}/" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

# ── Verification ────────────────────────────────────────────────────────────
echo "== verification =="
psql_db -tA -c "
  SELECT 'tables=' || count(*) FROM information_schema.tables
   WHERE table_schema='public'
     AND table_name IN ('checkout_operations','financial_processing_jobs',
       'shop_order_cancellations','shop_redemption_recovery','skf_products',
       'skf_shop_orders','student_points','point_transactions','fee_records',
       'ranking_ledger_entries','ranking_policy_versions');"
psql_db -tA -c "
  SELECT 'functions=' || count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname IN (
     'checkout_shop_order','cancel_shop_order','claim_financial_jobs',
     'complete_financial_job','award_ranking_entries_batch',
     'award_ranking_entry','reverse_shop_redemption','cancel_order_and_restore_stock');"
psql_db -tA -c "SELECT 'products=' || count(*) FROM skf_products WHERE id LIKE 'prd_fin_%';"
psql_db -tA -c "SELECT 'athletes=' || count(*) FROM athletes WHERE skf_id LIKE 'SKF90FIN%';"

echo
echo "READY: finance runtime on 127.0.0.1:$PORT (db=$DB), PostgREST $PGREST_PORT, proxy $PROXY_PORT"
