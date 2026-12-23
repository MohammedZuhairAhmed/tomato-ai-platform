#!/usr/bin/env bash
# The whole platform in a Kubernetes cluster on this computer, with autoscaling.
#
#   scripts/k8s.sh up        build the images, start the stores, run the migration, start the apps
#   scripts/k8s.sh status    pods, autoscalers and CPU
#   scripts/k8s.sh open      http://localhost:8000 until Ctrl-C
#   scripts/k8s.sh load      stress test from inside, and what the autoscaler does: up, and down again
#   scripts/k8s.sh roll      replaces every gateway while 60 streams are open. None may break
#   scripts/k8s.sh crash     kills one gateway hard while 60 streams are open. Only its own streams may break
#   scripts/k8s.sh trace ID  everything about one request (scripts/trace.ts)
#   scripts/k8s.sh down      removes the namespace with all its data
#
# Needs kubectl, docker, a .env, and a local cluster with about 4 CPUs and 6 GB. Stop the Compose setup first,
# there is no room for both. With Colima:  colima start --cpu 4 --memory 8 --kubernetes
# Autoscaling needs metrics-server. Colima and Rancher Desktop have it, Docker Desktop and kind do not.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  up | status | open | load | roll | crash | trace | down) ;;
  *) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac

CONTEXT="${K8S_CONTEXT:-$(kubectl config current-context)}"
# This makes and deletes things, so it does not touch a cluster that is not on this computer.
case "$CONTEXT" in
  colima* | docker-desktop | rancher-desktop | orbstack | minikube | kind-* | k3d-*) ;;
  *) echo "\"$CONTEXT\" does not look like a cluster on this computer. Choose one: kubectl config use-context colima" >&2; exit 1 ;;
esac
k() { kubectl --context "$CONTEXT" -n tomato "$@"; }
IMAGES="gateway worker eval-runner refund-agent mcp-server admin provider-standin tools"

secret() {
  local file; file="$(mktemp)"; chmod 600 "$file"
  # kubectl keeps quotes as part of the value, Docker and shells do not.
  sed -E 's/^([A-Za-z_][A-Za-z0-9_]*)="(.*)"[[:space:]]*$/\1=\2/' .env | grep -E '^[A-Za-z_][A-Za-z0-9_]*=' > "$file"
  k create secret generic tomato-secrets --from-env-file="$file" --dry-run=client -o yaml | k apply -f - > /dev/null
  rm -f "$file"
}

up() {
  [ -f .env ] || { echo "No .env. First: cp .env.example .env" >&2; exit 1; }
  docker compose --env-file .env -f infra/docker-compose.yml build
  case "$CONTEXT" in
    kind-*) for i in $IMAGES; do kind load docker-image "tomato/$i:local" --name "${CONTEXT#kind-}"; done ;;
    minikube) for i in $IMAGES; do minikube image load "tomato/$i:local"; done ;;
    k3d-*) for i in $IMAGES; do k3d image import "tomato/$i:local" -c "${CONTEXT#k3d-}"; done ;;
  esac
  local again=''; k get statefulset gateway > /dev/null 2>&1 && again=yes
  echo '--- stores'
  kubectl --context "$CONTEXT" apply -k infra/k8s/local/stores
  secret
  for s in postgres redis redis-cache kafka clickhouse; do k rollout status "statefulset/$s" --timeout=5m; done
  echo '--- tables, topics, demo data'
  k delete job migrate --ignore-not-found
  kubectl --context "$CONTEXT" apply -k infra/k8s/migrate
  if ! k wait --for=condition=complete job/migrate --timeout=3m; then k logs job/migrate --tail=40; exit 1; fi
  echo '--- apps'
  kubectl --context "$CONTEXT" apply -k infra/k8s/local
  # The tag "local" stays the same, so pods that were already there do not notice a new image by themselves.
  [ -z "$again" ] || k rollout restart statefulset/gateway deployment/provider-standin deployment/admin deployment/refund-agent deployment/mcp-server deployment/eval-runner deployment/worker-budget deployment/worker-traces
  k rollout status statefulset/gateway --timeout=5m
  for d in provider-standin edge admin refund-agent mcp-server eval-runner worker-budget worker-traces; do k rollout status "deployment/$d" --timeout=5m; done
  if ! kubectl --context "$CONTEXT" get apiservice v1beta1.metrics.k8s.io > /dev/null 2>&1; then
    echo 'WARNING: this cluster has no metrics-server, so nothing will scale. See https://github.com/kubernetes-sigs/metrics-server'
  fi
  echo 'Ready. Next: scripts/k8s.sh open, or scripts/k8s.sh load'
}

gateways() { k get statefulset gateway -o jsonpath='{.status.readyReplicas}/{.spec.replicas}'; }
job_done() { [ -n "$(k get job load -o jsonpath='{.status.succeeded}{.status.failed}')" ]; }
line() {
  local cpu; cpu="$(k get hpa gateway -o jsonpath='{.status.currentMetrics[0].resource.current.averageUtilization}')"
  printf '%s   gateways ready %-6s CPU %s%% of the request (target 60%%)\n' "$(date +%H:%M:%S)" "$(gateways)" "${cpu:-?}"
}
start_load() { k delete job load --ignore-not-found > /dev/null; k apply -f infra/k8s/local/load.yaml > /dev/null; }

load() {
  start_load
  echo 'A minute with 20 streams, two minutes with 150, a minute with 20. Then five quiet minutes at most.'
  until job_done; do line; sleep 10; done
  k logs job/load
  local min; min="$(k get hpa gateway -o jsonpath='{.spec.minReplicas}')"
  for _ in $(seq 30); do
    line
    [ "$(gateways)" = "$min/$min" ] && { echo "Back to $min gateways."; break; }
    sleep 10
  done
  k get events --field-selector involvedObject.kind=HorizontalPodAutoscaler --sort-by=.lastTimestamp | grep -i rescale | tail -15 || true
  echo 'The disk of a gateway that went away stays, in case it held charges that Kafka had not taken yet:'
  k get pvc -l app=gateway
}

steady_load() {
  k delete job load --ignore-not-found > /dev/null
  sed -e "s/value: '60' }/value: '$1' }/" -e "s/'20,150,150,20'/'60'/" infra/k8s/local/load.yaml | k apply -f - > /dev/null
  sleep 30
  line
}
finish_load() { until job_done; do line; sleep 10; done; k logs job/load; }

roll() {
  steady_load 150
  echo 'Replacing every gateway under load'
  k rollout restart statefulset/gateway
  k rollout status statefulset/gateway --timeout=10m
  finish_load
}

crash() {
  steady_load 60
  echo 'Killing gateway-0 without warning'
  k delete pod gateway-0 --grace-period=0 --force
  finish_load
  echo 'Its own streams, up to half of the 60, are cut: nothing can save those. After them, a 502 means that'
  echo 'the edge still knew the dead pod. That ends within seconds, and the OpenAI SDKs repeat such a request.'
}

forward() {
  # Closed again when the script ends.
  k port-forward "$@" > /dev/null 2>&1 & FORWARDS="${FORWARDS:-} $!"
  # shellcheck disable=SC2064
  trap "kill $FORWARDS 2>/dev/null || true" EXIT
}

case "${1:-}" in
  up) up ;;
  status) k get hpa; echo; k get pods -o wide; echo; k top pod 2> /dev/null || true ;;
  open) echo 'http://localhost:8000 (admin@tomato.test), http://localhost:8000/agent. Ctrl-C ends it.'; k port-forward service/edge 8000:8000 ;;
  load) load ;;
  roll) roll ;;
  crash) crash ;;
  trace)
    forward service/clickhouse 18123:8123; forward service/postgres 15432:5432; sleep 2
    CLICKHOUSE_URL=http://127.0.0.1:18123 CLICKHOUSE_USER=tomato CLICKHOUSE_PASSWORD=tomato DATABASE_URL=postgres://tomato:tomato@127.0.0.1:15432/tomato \
      KUBE_CONTEXT="$CONTEXT" pnpm -s trace "${2:?usage: scripts/k8s.sh trace ID}" k8s ;;
  down) kubectl --context "$CONTEXT" delete namespace tomato ;;
esac
