# Kubernetes

The platform with autoscaling: more gateways when there is work, fewer when it is quiet, and no stream cut off by either.

> **State on 24 December 2026.** Ran on a Mac, in Colima with one node: start, scaling from 2 to 5 gateways and back, replacing every gateway under load, and a crash. The files in `production/` have only been checked against the API schemas (1.30 and 1.37). Results: [docs/TEST_REPORT.md](../../docs/TEST_REPORT.md).

## Try it on your computer

```bash
docker compose --env-file .env -f infra/docker-compose.yml down     # there is no room for both
# Restarting Colima stops all other containers, and there is no room for them during the test: stop them first.
colima stop && colima start --cpu 4 --memory 8 --kubernetes         # or another local cluster with metrics-server
scripts/k8s.sh up        # builds the images, starts everything
scripts/k8s.sh load      # up from 2 gateways under load, and down again. About ten minutes
scripts/k8s.sh roll      # replaces every gateway while 60 streams are open: none may fail
scripts/k8s.sh crash     # kills one without warning
scripts/k8s.sh open      # http://localhost:8000
scripts/k8s.sh down      # removes everything
```

The script refuses a cluster that is not on this computer.

## What scales, and how

```
callers ─► edge (Caddy) ─► gateway-0 … gateway-n ─► providers
                              │ 1 disk each, for usage events while Kafka is away
                              └─► Kafka ─► worker-budget (1 to 6) ─► Postgres
                                       └─► worker-traces (1 to 6) ─► ClickHouse
```

| | Copies | Scales on | Why |
|---|---|---|---|
| `gateway` | 2 to 12 | CPU, 60 % of one core | Measured: one gateway carries 200 streams with 0.8 of a core and adds under 50 ms at p95. At 60 % it carries about 150, which leaves room until new pods are ready |
| `worker-budget`, `worker-traces` | 1 to 6 each | CPU, 70 % | Separate, so that a flood of traces cannot slow down billing. More than 12 would be idle: a topic has 12 partitions |
| `edge`, `admin`, `mcp-server`, `eval-runner` | Fixed | | Little load |
| `refund-agent` | 1 | | The demo keeps its conversations in memory |

**Up:** at once, and at most double every 30 seconds. **Down:** after five quiet minutes, one pod a minute (locally one minute and 30 seconds, so that you can watch it).

**How a gateway leaves without cutting a stream:**

1. Kubernetes marks the pod as leaving and takes it out of DNS. The edge asks DNS every two seconds.
2. The pod waits ten seconds and still answers everything that arrives.
3. It stops accepting, and finishes the open streams for up to 100 seconds.
4. It hands its last usage events to Kafka. If Kafka is away, they stay on its disk, and the disk stays too: the next pod with that name sends them. `kubectl -n tomato get pvc` shows the disks.

**When a gateway crashes** its own open streams are lost, as with any server. The dead pod stays in DNS for a few seconds, and requests that meet it there are tried on another gateway. `scripts/k8s.sh crash` shows how many still fail; the OpenAI SDKs repeat those by themselves.

## Why it is built like this

- **StatefulSet, not Deployment, for the gateway.** Its usage events wait on a disk while Kafka is away. Each pod needs its own, and has to find it again.
- **Our own edge, not only an Ingress.** A Service spreads connections, not requests. Streams are long and connections are reused, so a new gateway would get nothing to do. The edge spreads every request over all ready pods. In production an Ingress in front of it adds TLS.
- **CPU, not "streams per pod".** CPU needs only metrics-server. `gateway_in_flight` is in `/metrics` for anyone who runs the Prometheus adapter and prefers it.
- **Not on Kafka lag (KEDA).** The workers keep their position in Postgres, in one transaction with the money, so Kafka does not know their lag.
- **No CPU limits.** A gateway that is slowed down by a limit answers late, and the autoscaler would not see it.

## Limits to know before raising the numbers

| Limit | Now | Rule |
|---|---|---|
| Postgres connections | 200 locally | Gateways × `PG_POOL_MAX` (10) + 10 for each other pod must fit into `max_connections`. Beyond about 15 gateways, put PgBouncer or RDS Proxy in between |
| Requests per gateway | 1000 open, 400 per provider, 100 per team | `MAX_IN_FLIGHT…` in `apps/gateway/src/settings.ts`. The limit per team counts on each gateway |
| Provider rate limits | Theirs | More gateways do not raise them |

## Production

`production/` is a starting point for managed Postgres, Redis, Kafka and ClickHouse. Replace every `CHANGE-ME`, then:

```bash
kubectl apply -k infra/k8s/production/config
kubectl -n tomato create secret generic tomato-secrets --from-env-file=<a file outside the repository>    # or your secret store
kubectl apply -k infra/k8s/migrate          # with your image name, and wait for it
kubectl apply -k infra/k8s/production
```

It needs metrics-server, a storage class for small disks, ingress-nginx and cert-manager. The live demo does not use this: it is one server with Docker Compose (ARCHITECTURE.md, D23), because a cluster and managed stores cost several times as much.
