#!/usr/bin/env bash
# Runs the built apps without Docker: two gateways, admin, worker, eval runner, refund agent, MCP
# server and the provider stand-in. Logs are in .data/logs.
#
#   scripts/native/apps.sh start [app...]   scripts/native/apps.sh stop [app...]   scripts/native/apps.sh status
#
# Needs: scripts/native/infra.sh start, and `pnpm build` first.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"; mkdir -p .data/logs .data/pids
# .env wins over the shell here: a shell may already have ANTHROPIC_BASE_URL set for another tool.
[ -f .env ] && set -a && . ./.env && set +a
# The Kafka stand-in picks a new port each time it starts.
[ -s .data/kafka.addr ] && KAFKA_BROKERS="$(cat .data/kafka.addr)" && export KAFKA_BROKERS
export NODE_ENV=production COOKIE_SECURE=false SPOOL_DIR="$ROOT/.data/spool"
ALL=(standin worker gateway-1 gateway-2 admin eval-runner refund-agent mcp-server)

url() {
  case "$1" in
    standin) echo 9100/healthz ;; worker) echo 9201/healthz ;; gateway-1) echo 8080/readyz ;; gateway-2) echo 8081/readyz ;;
    admin) echo 3000/healthz ;; eval-runner) echo 9202/healthz ;; refund-agent) echo 3001/healthz ;; mcp-server) echo 3002/healthz ;;
  esac
}
start_one() {
  local app="$1" dir="$1" env=()
  case "$app" in
    standin) dir=provider-standin; env=(PORT=9100) ;;
    worker) env=(PORT=9201) ;;
    gateway-1) dir=gateway; env=(PORT=8080 INSTANCE_ID=gateway-1) ;;
    gateway-2) dir=gateway; env=(PORT=8081 INSTANCE_ID=gateway-2) ;;
    admin) env=(PORT=3000) ;;
    eval-runner) env=(PORT=9202) ;;
    refund-agent) env=(PORT=3001) ;;
    mcp-server) env=(PORT=3002) ;;
  esac
  [ -d "apps/$dir" ] || return 0
  if [ -f ".data/pids/$app" ] && kill -0 "$(cat ".data/pids/$app")" 2>/dev/null; then echo "$app is already running"; return; fi
  if [ "$app" = admin ]; then
    (cd apps/admin/.next/standalone/apps/admin && exec env "${env[@]}" HOSTNAME=127.0.0.1 nohup node server.js >> "$ROOT/.data/logs/$app.log" 2>&1) &
  else
    (cd "apps/$dir" && exec env "${env[@]}" nohup node dist/index.js >> "$ROOT/.data/logs/$app.log" 2>&1) &
  fi
  echo $! > ".data/pids/$app"
}
wait_one() {
  for _ in $(seq 150); do curl -sf "http://127.0.0.1:$(url "$1")" >/dev/null 2>&1 && return 0; sleep 0.2; done
  echo "$1 did not become ready, see .data/logs/$1.log" >&2; return 1
}

cmd="${1:-}"; shift || true
APPS=("$@"); [ ${#APPS[@]} = 0 ] && APPS=("${ALL[@]}")
case "$cmd" in
  start) for a in "${APPS[@]}"; do start_one "$a"; done; for a in "${APPS[@]}"; do [ -f ".data/pids/$a" ] && wait_one "$a" && echo "$a ready"; done ;;
  stop)
    for a in "${APPS[@]}"; do [ -f ".data/pids/$a" ] && kill "$(cat ".data/pids/$a")" 2>/dev/null || true; done
    for a in "${APPS[@]}"; do
      [ -f ".data/pids/$a" ] || continue
      for _ in $(seq 100); do kill -0 "$(cat ".data/pids/$a")" 2>/dev/null || break; sleep 0.2; done
      rm -f ".data/pids/$a"
    done ;;
  status) for a in "${ALL[@]}"; do printf '%-14s ' "$a"; curl -s -m 2 -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$(url "$a")" || true; done ;;
  *) echo "usage: $0 start|stop [app...] | status" >&2; exit 2 ;;
esac
