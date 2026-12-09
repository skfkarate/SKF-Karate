#!/usr/bin/env bash
# =============================================================================
# SKF finance lane — build and start the Karate app for HTTP acceptance.
#
# Serves the built app on 127.0.0.1:4301 against the lane runtime, so the real
# `app/api/shop/orders` route can be exercised end to end.
#
# Usage:
#   ./tests/acceptance/runtime/start-karate-app.sh          # start (builds if needed)
#   ./tests/acceptance/runtime/start-karate-app.sh --stop   # stop THIS lane's server
#
# Notes:
#   - Loads finance/.runtime/lane.env, so its JWT_SECRET matches the service-role
#     tokens PostgREST was started with. Restart the app after regenerating lane.env.
#   - Never signals another lane's process: only the pid recorded here, or a
#     listener on this lane's own app port, is stopped.
#   - `npm run start` detaches into its own next-server process; the pid file
#     records THAT pid, because killing the npm wrapper leaves the server alive.
# =============================================================================
set -euo pipefail

ROOT="/home/krish/SKF-Parallel-20261205-A"
REPO="$ROOT/finance/SKF-Karate"
RUNTIME="$ROOT/finance/.runtime"
APP_PORT="${FINANCE_APP_PORT:-4301}"

port_listening() {
  (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -qE "[:.]$1[[:space:]]"
}

stop_app() {
  if [ -f "$RUNTIME/karate-server.pid" ]; then
    local pid
    pid=$(cat "$RUNTIME/karate-server.pid")
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null && echo "TERM karate-server pid=$pid"; fi
  fi
  # Also stop any listener bound to this lane's own app port (never another lane's).
  for p in $(ss -ltnp 2>/dev/null | grep ":${APP_PORT} " | grep -oE 'pid=[0-9]+' | cut -d= -f2); do
    kill -TERM "$p" 2>/dev/null && echo "TERM app-port listener pid=$p"
  done
  sleep 2
  port_listening "$APP_PORT" || echo "port $APP_PORT free"
}

if [ "${1:-}" = "--stop" ]; then
  stop_app
  exit 0
fi

if port_listening "$APP_PORT"; then
  echo "Karate app already listening on $APP_PORT (pid $(ss -ltnp 2>/dev/null | grep ":${APP_PORT} " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2))"
  echo "Restart after any lane.env change: $0 --stop && $0"
  exit 0
fi

cd "$REPO"
if [ ! -d .next ] || [ -z "$(find .next -maxdepth 2 -name 'BUILD_ID' 2>/dev/null | head -1)" ]; then
  echo "== production build =="
  NODE_OPTIONS=--max-old-space-size=4096 npm run build >"$RUNTIME/karate-build.log" 2>&1 || {
    echo "build FAILED — see $RUNTIME/karate-build.log" >&2; exit 1; }

fi

echo "== starting Karate app on $APP_PORT =="
set -a; . "$RUNTIME/lane.env"; set +a
nohup npm run start -- -p "$APP_PORT" >"$RUNTIME/karate-server.log" 2>&1 &

for _ in $(seq 1 90); do
  curl -sS -o /dev/null "http://127.0.0.1:${APP_PORT}/api/health" 2>/dev/null && break
  sleep 1
done

APP_PID=$(ss -ltnp 2>/dev/null | grep ":${APP_PORT} " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
echo "$APP_PID" > "$RUNTIME/karate-server.pid"
echo "Karate app listening on 127.0.0.1:${APP_PORT} (pid $APP_PID)"
curl -sS -o /dev/null -w 'health=%{http_code}\n' "http://127.0.0.1:${APP_PORT}/api/health" || true