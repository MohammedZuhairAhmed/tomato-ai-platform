#!/usr/bin/env bash
# Starts Postgres, two Redis servers, a Kafka stand-in and ClickHouse without Docker.
# The normal way is docker compose (see README). This exists for machines that cannot pull images,
# and for the failure tests, which stop and start each service.
#
#   scripts/native/infra.sh start|stop|status|reset     (reset deletes all local data)
#   scripts/native/infra.sh down|up  postgres|redis|kafka|clickhouse
#
# Needs: Postgres 16 with pgvector, redis-server, librdkafka-dev + gcc, Python with `chdb`.
set -euo pipefail
cd "$(dirname "$0")/../.."
D="$PWD/.data"; mkdir -p "$D"
# Remembered, so that later calls (the failure tests too) find the same Python.
[ -n "${CHDB_PYTHON:-}" ] && echo "export CHDB_PYTHON=$CHDB_PYTHON" > "$D/native.env"
[ -f "$D/native.env" ] && . "$D/native.env"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PY="${CHDB_PYTHON:-python3}"
RUNAS=(); if [ "$(id -u)" = 0 ]; then RUNAS=(runuser -u postgres --); fi
PG_PORT=${PG_PORT:-5432}; R_PORT=${R_PORT:-6379}; RC_PORT=${RC_PORT:-6380}; CH_PORT=${CH_PORT:-8123}

wait_for() { for _ in $(seq 300); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 0.1; done; echo "timed out: $*" >&2; return 1; }

up_postgres() {
  if [ ! -d "$D/pg" ]; then
    mkdir -p "$D/pg"; chmod 755 "$D"
    if [ "$(id -u)" = 0 ]; then chown postgres "$D/pg"; p="$PWD"; while [ "$p" != / ]; do chmod o+x "$p"; p=$(dirname "$p"); done; fi
    "${RUNAS[@]}" "$PGBIN/initdb" -D "$D/pg" -U tomato --auth=trust >/dev/null
  fi
  "${RUNAS[@]}" "$PGBIN/pg_ctl" -D "$D/pg" -w -l "$D/pg/server.log" -o "-p $PG_PORT -c unix_socket_directories=/tmp -c max_connections=200 -c shared_buffers=128MB" start >/dev/null
  psql -h 127.0.0.1 -p "$PG_PORT" -U tomato -d postgres -tc "select 1 from pg_database where datname='tomato'" | grep -q 1 || createdb -h 127.0.0.1 -p "$PG_PORT" -U tomato tomato
}
down_postgres() { "${RUNAS[@]}" "$PGBIN/pg_ctl" -D "$D/pg" -m immediate stop >/dev/null || true; }
start_redis() { redis-server --port "$1" --bind 127.0.0.1 --save '' --appendonly no --maxmemory "$2" --maxmemory-policy "$3" --daemonize yes --pidfile "$D/redis-$1.pid" --logfile "$D/redis-$1.log" >/dev/null; wait_for redis-cli -p "$1" ping; }
up_redis() { start_redis "$R_PORT" 256mb noeviction; start_redis "$RC_PORT" 128mb volatile-lfu; }
down_redis() { redis-cli -p "$R_PORT" shutdown nosave 2>/dev/null || true; redis-cli -p "$RC_PORT" shutdown nosave 2>/dev/null || true; }
up_kafka() {
  if [ -f "$D/kafka.pid" ] && kill -0 "$(cat "$D/kafka.pid")" 2>/dev/null; then kill -USR2 "$(cat "$D/kafka.pid")"; return; fi
  gcc -O2 -o "$D/kafka-standin" scripts/native/kafka-standin.c -lrdkafka
  rm -f "$D/kafka.addr"
  # name:partitions, matching packages/kafka/src/topics.ts
  nohup "$D/kafka-standin" "$D/kafka.addr" 12 gateway.usage gateway.traces gateway.usage.retry:1 gateway.traces.retry:1 \
    gateway.usage.dlq:1 gateway.traces.dlq:1 config.prompts:1 config.teams:1 config.keys:1 config.pricing:1 config.budget-status:1 config.policies:1 config.providers:1 \
    > "$D/kafka.log" 2>&1 & echo $! > "$D/kafka.pid"
  wait_for test -s "$D/kafka.addr"
  # A new stand-in starts empty. Positions from the last one would skip its first messages (see scripts/topics.ts).
  psql -h 127.0.0.1 -p "$PG_PORT" -U tomato -d tomato -qc 'delete from consumer_offsets' 2>/dev/null || true
}
down_kafka() { kill -USR1 "$(cat "$D/kafka.pid")"; }
up_clickhouse() { nohup "$PY" scripts/native/clickhouse-http.py "$D/clickhouse" "$CH_PORT" > "$D/clickhouse.log" 2>&1 & echo $! > "$D/clickhouse.pid"; wait_for curl -sf "http://127.0.0.1:$CH_PORT/ping"; }
down_clickhouse() { kill -9 "$(cat "$D/clickhouse.pid")" 2>/dev/null || true; }

case "${1:-}" in
  start) up_postgres; up_redis; up_kafka; up_clickhouse; "$0" status ;;
  stop) down_postgres; down_redis; kill "$(cat "$D/kafka.pid")" 2>/dev/null || true; down_clickhouse ;;
  reset) "$0" stop; sleep 1; rm -rf "$D/pg" "$D/clickhouse" "$D/spool" "$D/kafka.addr" "$D/kafka.pid"; "$0" start ;;
  up|down) "$1_$2" ;;
  status) echo "KAFKA_BROKERS=$(cat "$D/kafka.addr" 2>/dev/null)"; pg_isready -h 127.0.0.1 -p "$PG_PORT" || true; redis-cli -p "$R_PORT" ping || true; curl -s "http://127.0.0.1:$CH_PORT/ping" || true ;;
  *) echo "usage: $0 start|stop|status|reset | up|down <service>" >&2; exit 2 ;;
esac
