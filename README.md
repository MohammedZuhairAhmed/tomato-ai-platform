# Tomato AI Platform

One OpenAI-compatible gateway for all of Tomato's product teams: routing with fallbacks, budgets in rupees, a cache that never crosses teams, redaction of personal data, versioned prompts, evals and a trace for every request.
A refund agent runs entirely through it, as proof.
Fastify gateway · Next.js admin · Kafka, Postgres, Redis and ClickHouse behind it.

> **All data here is synthetic:** orders, customers, phone numbers, eval cases, prompts. With `USE_STANDIN=true` (the default) the model answers are invented too, by a local server that speaks the OpenAI and Anthropic wire formats. No account, no key, no cost.

| Read | For |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | What it does, how and why, with diagrams |
| [docs/CODE_GUIDE.md](docs/CODE_GUIDE.md) | Where each part lives, and one request step by step |
| [docs/DECISIONS.md](docs/DECISIONS.md) | What changed while building, provider facts, known gaps |
| [docs/TEST_REPORT.md](docs/TEST_REPORT.md) | Every requirement and decision, with the test that covers it |
| [WALKTHROUGH_NOTES.md](WALKTHROUGH_NOTES.md) | Short answers to the likely questions |
| [AI_USAGE.md](AI_USAGE.md) | What the AI wrote, and what a person checked |

## First run on a Mac

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) with at least 6 GB of memory (Settings, Resources). Nothing else has to be installed.

> The Docker setup was written on a machine that could not download Docker images, so **nobody has run it yet**. The same programs were run and tested there without Docker. If a step below behaves differently from what it says, that is the place to look first.

```bash
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d --build --wait
```

Run it from this folder. The first time it downloads images and builds eight of our own. It ends when everything is healthy:

```
 ✔ Container tomato-postgres-1      Healthy
 ✔ Container tomato-kafka-1         Healthy
 ✔ Container tomato-migrate-1       Exited
 ✔ Container tomato-gateway-1-1     Healthy
 ...
```

Then check it from outside:

```bash
scripts/smoke.sh
```

```
Smoke test of http://localhost:8000
  PASS  the gateway answers
  PASS  GET /api/eval/providers lists two or more: openai anthropic
  ...
22 passed, 0 failed
```

And the parts of Kafka that could only be tested here (needs Node, see "Tests" below): `pnpm install && pnpm check:kafka`.

| Open | What |
|---|---|
| http://localhost:8000 | Admin app |
| http://localhost:8000/agent/ | Refund agent. Try "Where is my order ORD-48213?" |

| Login | Password | Can |
|---|---|---|
| `admin@tomato.test` | `admin-local-only` | Everything |
| `editor@tomato.test` | `editor-local-only` | Prompts, evals, team policies |
| `viewer@tomato.test` | `viewer-local-only` | Look |

**If something fails:** `docker compose -f infra/docker-compose.yml ps -a` shows which service, `... logs migrate` or `... logs gateway-1` shows why. A port that is already taken (5432 and 6379 are common) is named in the error. `... down -v` removes everything, data included.

## Use it

```bash
KEY=$(curl -s -X POST http://localhost:8000/api/eval/team -H 'content-type: application/json' -d '{"rpm":60,"budget_inr":50}' | sed 's/.*"api_key":"\([^"]*\)".*/\1/')

curl -i http://localhost:8000/v1/chat/completions -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Which spices go into sambar?"}]}'
```

Any OpenAI client works with `base_url = http://localhost:8000/v1` and a team key.

| Send | To get |
|---|---|
| `"model": "auto"`, or any unknown name | The team's default policy |
| `"model": "cheapest"`, `"fastest"`, `"best_quality"` or a route name of the team | That policy |
| `"model": "gpt-6-luna"` or another known model | That model first, then the policy's order |
| `X-Tomato-Chaos: fail-provider=openai` | That provider fails for this request |
| `"prompt_id": "refund-resolution"`, `"variables": {...}` | The live version of a stored prompt; `refund-resolution@2` for a fixed one |

Response headers: `x-tomato-provider`, `x-tomato-route`, `x-tomato-cache`, `x-tomato-fallback`, `x-tomato-trace-id`, and more in [ARCHITECTURE.md](ARCHITECTURE.md#6-api-contract).

**MCP server** (`http://localhost:8000/mcp`, token `MCP_TOKEN` from `.env`), read only:

```bash
claude mcp add --transport http tomato http://localhost:8000/mcp --header "Authorization: Bearer local-only-mcp-token"
```

Then ask "Which team spent the most yesterday?". Tools: `top_spending_teams`, `team_usage`, `provider_health`, `prompt_versions`.

## With real providers

In `.env`: set `USE_STANDIN=false`, put your keys into `OPENAI_API_KEYS` and `ANTHROPIC_API_KEYS`, set `FX_USD_INR`, then run the `up` command again. Set a hard spend cap at both providers first: with `EVAL_HOOKS_ENABLED=true` anyone who can reach the gateway can create a team. Our own caps are `DAILY_CAP_INR_EVAL` and `DAILY_CAP_INR_SEEDED`.

Several keys per provider are allowed: `OPENAI_API_KEYS="key-1|org-a,key-2|org-b"`. The first usable one is taken. This is protection against a revoked key or an empty account. It does **not** raise rate limits, because providers count those per organisation.

## Status

| | Requirement | Status | Notes |
|---|---|---|---|
| M1 | Gateway: streaming, tool calls, two providers, team keys | ✅ | Real provider APIs not called yet, only the stand-in |
| M2 | Routing, retries, fallback, circuit breaker, chaos header | ✅ | |
| M3 | Budgets in ₹ and tokens, rpm per key, clear 429s | ✅ | A burst can overshoot by what is in flight, carried over as debt |
| M4 | Semantic cache: threshold, TTL, per team, hit rate | ✅ | Threshold not yet tried with real embeddings |
| M5 | Redaction, blocked topics, JSON schema with one repair | ✅ | Topics are matched by words |
| M6 | Prompt versions, eval runs, promotion without a deploy | ✅ | |
| M7 | A trace per request, dashboard | ✅ | |
| M8 | Refund agent through the gateway | ✅ | |
| G1 | Admin app | ✅ | |
| G2 | Load test | ✅ | Numbers below |
| G3 | Shadow traffic | ❌ | Not built |
| Bonus | MCP server | ✅ | |
| Bonus | Hindi personal data | ✅ | Devanagari digits and dictated digit words |
| Bonus | A/B routing | ❌ | Not built |
| | Live link | ❌ | Not deployed yet. The files are ready, see below |

✅ means built and covered by passing tests, on the setup described in [docs/TEST_REPORT.md](docs/TEST_REPORT.md).

## Load test

| 50 streams at a time, 500 in total, 0 failed | p50 | p95 | p99 |
|---|---|---|---|
| **Added by the gateway**, streams start over 3 s | 5.8 ms | **9.5 ms** | 11.4 ms |
| Added by the gateway, all 50 start in the same instant | 6.3 ms | 31.8 ms | 36.7 ms |
| First byte straight from the stand-in | 203 ms | 205 ms | 210 ms |
| First byte through the gateway | 225 ms | 227 ms | 229 ms |
| First byte through the gateway, when the cache has something to compare with | 428 ms | 433 ms | 435 ms |

Two of these differences are waiting, not work. The gateway holds the first byte until the provider's first real text, one piece later (20 ms here), because after that a fallback is no longer possible. And when a team already has comparable questions in its cache, the new question needs an embedding first. That is a call to a provider (200 ms here, cut off at 300 ms), so it is not counted as overhead, but the caller does wait for it. A team that prefers speed can switch its cache off.

**Method.** Measured on 23 December 2026 on one 4-core Linux machine without Docker. `pnpm loadtest` keeps 50 streams open against one gateway while two gateways, the workers and all stores run on the same machine. The provider is the stand-in, set to 200 ms until the first token and 20 ms between pieces. Every question is new, so nothing is answered from the cache. Half of the requests go through the cache lookup, half cannot use it. Overhead is the total time minus the time spent waiting for a provider, measured inside the gateway for every request and stored on its trace.

To repeat it: `STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20 docker compose -f infra/docker-compose.yml up -d provider-standin`, then `pnpm loadtest`. `RAMP_MS=0` starts all streams in the same instant. In the first second after a gateway starts, a burst sees 60 to 100 ms, until connections are open and the code is compiled; the script warms up first.

## Tests

You need Node 22 and pnpm 10 (`npm install -g pnpm@10.28.0`).

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test     # needs nothing running
pnpm test:integration                        # these three need the running system
pnpm test:e2e
INFRA=compose pnpm test:failures             # stops and starts the stores one by one
```

### Develop

```bash
docker compose -f infra/docker-compose.yml up -d --wait postgres redis redis-cache kafka clickhouse
pnpm install && pnpm db:migrate && pnpm topics && pnpm db:seed
pnpm dev                                     # everything in watch mode, gateway on 8080, admin on 3000
```

**Without Docker** (this is how it was tested): `scripts/native/infra.sh` runs the stores as normal programs, with a small stand-in for Kafka and an embedded ClickHouse, and `scripts/native/apps.sh` runs the built apps. The top of each script says what it needs. This is for Linux.

## Deploy

Planned for one ARM machine on AWS with the same compose file; see [ARCHITECTURE.md](ARCHITECTURE.md#21-deployment). `.github/workflows/images.yml` builds ARM images and pushes them to ECR. On the machine, set in `.env`:

| | |
|---|---|
| `SITE_ADDRESS=your.domain`, `PUBLIC_URL=https://your.domain` | Caddy then gets a certificate by itself |
| `HTTP_PORT=80`, `HTTPS_PORT=443` | |
| `SEED_NODE_ENV=production` and `SEED_*_PASSWORD` | Without a password a login is not created. Decide which logins you want to publish: an admin login lets anyone change prompts and budgets |
| New values for the four `*_API_KEY` of the demo teams and `MCP_TOKEN` | The ones in `.env.example` are public |
| `POSTGRES_PASSWORD`, `CLICKHOUSE_PASSWORD` | Before the first start |

Nothing of this has been tried yet.
