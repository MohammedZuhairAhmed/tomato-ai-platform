# Tomato AI Platform

One OpenAI-compatible gateway for all of Tomato's product teams: routing with fallbacks, budgets in rupees, a cache that never crosses teams, redaction of personal data, versioned prompts, evals and a trace for every request.
A refund agent runs entirely through it, as proof.
Fastify gateway · Next.js admin · Kafka, Postgres, Redis and ClickHouse behind it.

![The Tomato AI Platform on one picture. Teams call the gateway through Caddy. The gateway checks the request against Redis, calls a provider and streams the answer back. After the answer, usage and traces go to Kafka, where workers charge the team and store the trace. Changes from the admin app travel through Kafka to every gateway.](docs/diagrams/overview.svg)

**Live until 31 January 2027:** [refund agent](https://13-206-0-240.sslip.io/agent/) · [admin app](https://13-206-0-240.sslip.io/) · API at `https://13-206-0-240.sslip.io/v1`. The real OpenAI and Anthropic answer there, with a daily limit on what they may cost.

> **All data here is synthetic:** orders, customers, phone numbers, eval cases, prompts. With `USE_STANDIN=true` (the default) the model answers are invented too, by a local server that speaks the OpenAI and Anthropic wire formats. No account, no key, no cost.

[![Watch the walkthrough, 14 minutes](docs/walkthrough.jpg)](https://mohammedzuhairahmed.github.io/tomato-ai-platform/walkthrough.mp4)

**[Watch the walkthrough](https://mohammedzuhairahmed.github.io/tomato-ai-platform/walkthrough.mp4)** (14 minutes, with sound and subtitles, plays in the browser; the file is [here](docs/walkthrough.mp4)): the problem, every part of the platform, one request from start to end, and what happens when things break.

| Read | For |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | What it does, how and why, with diagrams |
| [docs/CODE_GUIDE.md](docs/CODE_GUIDE.md) | Where each part lives, and one request step by step |
| [docs/DECISIONS.md](docs/DECISIONS.md) | What changed while building, provider facts, known gaps |
| [docs/DEBUGGING.md](docs/DEBUGGING.md) | From a trace id to the cause: tracing and logs |
| [infra/k8s/README.md](infra/k8s/README.md) | Kubernetes with autoscaling |
| [docs/TEST_REPORT.md](docs/TEST_REPORT.md) | Every requirement and decision, with the test that covers it |
| [qa/README.md](qa/README.md) | Test every feature by hand, step by step, as admin, editor and developer |
| [AI_USAGE.md](AI_USAGE.md) | Where AI was used, what I decided, and where the AI was wrong |

## Check it in ten minutes

For graders, on the live link. The logins are in the submission, not here: `admin`, `editor` and `viewer`. The editor can write prompts, run evals, promote a version that passed, change policies and read every trace. Budgets, keys, providers and outage drills need the admin. Others use the same site, so please end a drill and undo a changed limit.

Paste this first. It makes a team of your own with a key and a budget of ₹50:

```bash
URL=https://13-206-0-240.sslip.io
new_key() { curl -s -X POST $URL/api/eval/team -H 'content-type: application/json' -d "$1" | sed 's/.*"api_key":"\([^"]*\)".*/\1/'; }
ask() { curl -s -i $URL/v1/chat/completions -H "authorization: Bearer $1" -H 'content-type: application/json' -d "$2" "${@:3}"; echo; }
KEY=$(new_key '{"rpm":60,"budget_inr":50}')
```

**Your own request in the admin app:** every answer has the header `x-tomato-trace-id`. Sign in, open Traces, paste the id into the search.

| | Do this | You should see |
|---|---|---|
| M1 | `ask $KEY '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Say hello"}]}'` and `curl -s $URL/api/eval/providers` | Pieces of an answer that end with `data: [DONE]`, and two providers |
| M2 | `ask $KEY '{"model":"auto","messages":[{"role":"user","content":"Which dal cooks fastest?"}]}' -H 'X-Tomato-Chaos: fail-provider=anthropic'` | 200 with `x-tomato-provider: openai` and `x-tomato-fallback: true`. The other way round with `fail-provider=openai` |
| M3 | `K=$(new_key '{"rpm":2}'); for i in 1 2 3; do ask $K "{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"Count to $i\"}]}"; done` | Two answers, then a 429 `rate_limit_exceeded` with `retry-after` |
| M3 | `ask $(new_key '{"budget_inr":0}') '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'` | 429 `budget_exceeded`, with the limit and when it starts again |
| M4 | Twice: `ask $KEY '{"model":"auto","messages":[{"role":"user","content":"Which vegetables grow in winter in Pune?"}]}'` | `x-tomato-cache: miss`, then `hit`. With a new key it is a `miss` again, because teams share nothing |
| M5 | `ask $(new_key '{"blocked_topics":["politics"]}') '{"model":"auto","messages":[{"role":"user","content":"Tell me about politics"}]}'` | 400 `blocked_topic` |
| M5 | `ask $KEY '{"model":"auto","messages":[{"role":"user","content":"Is paneer vegetarian?"}],"response_format":{"type":"json_schema","json_schema":{"name":"r","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}}}'` | The content is `{"ok":true}` or `{"ok":false}`, nothing else |
| M5 | `ask $KEY '{"model":"auto","messages":[{"role":"user","content":"Repeat my number: +91 98765 43210"}]}'`, then open its trace | The stored request says `[PHONE_1]`. That is what the provider got |
| M6 | Prompts → `ticket-triage` → "What must pass", then "Run now" → Start run | 12 cases, 4 of them must pass. The run fills in while you watch. Version 1 fails cases that must pass, version 2 passes. "Open prompt" leads back, where "Promote" makes version 2 live without a deploy, unless somebody before you has done that already |
| M6 | Same prompt → "Add version", take out the line that begins with "The category is one of", save, then try to promote it | A run starts by itself, at most 10 a day. After that press "Run now". The promotion is refused with the names of the cases that failed |
| M7 | Dashboard, then Traces → your trace | Spend, p50 and p95, cache hits and errors. One request as a tree: auth, redaction, budget, cache, provider |
| M8 | [Refund agent](https://13-206-0-240.sslip.io/agent/): "Where is my order ORD-48213?", then "I want a refund for it" | It calls its tools and answers. Under each answer are the provider, the prompt version and "View trace", which shows the whole turn with every tool and model call. Orders are shared by all visitors, so this one may be refunded already |
| G1 | Teams → `refund-agent` and → `support` | Two teams with their own prompts, eval packs and budgets. Each page shows what the team's evals cost and which part of the budget is for them |
| G2 | [Load test](#load-test) | The numbers and how to run it again. It is not run against the live link |
| G3 | Policies → Shadow tests | The page and its reports. Starting one needs an admin, because it sends a team's prompts to a second company |
| Bonus | Policies → new policy → A/B test, and [MCP server](#use-it) | Two models side by side with a comparison. The MCP server is live at `https://13-206-0-240.sslip.io/mcp`, and its token is in the submission too: ask "Which team spent the most yesterday?" |

## First run on a Mac

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) with at least 6 GB of memory (Settings, Resources). Nothing else has to be installed.

> First run on 24 December 2026 on a Mac with Apple silicon; see [docs/TEST_REPORT.md](docs/TEST_REPORT.md). If other containers are running, give Docker more than 8 GB or build the images one at a time (`docker compose --env-file .env -f infra/docker-compose.yml build <service>`): building all of them at once can use up the memory.

```bash
cp .env.example .env
docker compose --env-file .env -f infra/docker-compose.yml up -d --build --wait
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
| `editor@tomato.test` | `editor-local-only` | Prompts, evals, team policies, custom routing policies |
| `viewer@tomato.test` | `viewer-local-only` | Look |

**If something fails:** `docker compose --env-file .env -f infra/docker-compose.yml ps -a` shows which service, `... logs migrate` or `... logs gateway-1` shows why. A port that is already taken (5432 and 6379 are common) is named in the error; for 6379, change `REDIS_PORT` and `REDIS_URL` in `.env`. `... down -v` removes everything, data included.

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

**Follow one request.** Every answer, errors included, has its trace id in `x-request-id` (the OpenAI SDKs show it as `_request_id`), and errors also have it in `error.trace_id`. That one key finds the spans, the provider's own id, the charge and the log lines of every service:

```bash
pnpm trace 01a2a4a6bffc3636cae77e851f2b0526
```

You can send your own: a `traceparent`, or a UUID as `x-request-id`. More in [docs/DEBUGGING.md](docs/DEBUGGING.md).

**MCP server** (`http://localhost:8000/mcp`, token `MCP_TOKEN` from `.env`), read only:

```bash
claude mcp add --transport http tomato http://localhost:8000/mcp --header "Authorization: Bearer local-only-mcp-token"
```

Then ask "Which team spent the most yesterday?". Tools: `top_spending_teams`, `team_usage`, `provider_health`, `prompt_versions`.

## Policies, tests, keys and providers without a deploy

In the admin app, and live on every gateway in about a second:

- **Policies:** the built-in ones with their order right now, and your own: a fixed order of models, or a weighted mix of cost, speed and quality, with limits and a live preview. Choose one in the settings of a team.
- **Policies → A/B test:** two models side by side for real callers, each caller always on the same side, with a comparison of speed, errors and cost. Send `X-Tomato-User` to keep a customer on one side over several turns.
- **Policies → shadow tests:** after the answer, copies of some requests go to a second model and are only measured. Callers notice nothing, and the platform pays, up to a limit.
- **Providers → keys:** add, order, pause and remove keys. They are locked in the admin app and only the gateways can open them. `.env.example` has a key pair for local use. For a server, make your own with `infra/aws/secrets.sh PROVIDER_KEYS`.
- **Providers → add provider:** Groq, Mistral or DeepSeek, with their models and prices. Enter a key, check, switch on, and choose the teams on the same page. Another company needs an entry in `packages/shared/src/provider-list.ts`.

- **Prompts → import a pack:** the test cases of a team for its own prompt, as one JSON file. A new version of a critical prompt goes live only after it has passed them. "Export" gives you a file to start from, and [ticket-triage.json](packages/db/src/seed-data/ticket-triage.json) is one.

With `USE_STANDIN=true` the stand-in plays every added provider, so this can be tried without an account. How it works: [ARCHITECTURE.md](ARCHITECTURE.md) sections 7.1 and 8.4 to 8.7.

## With real providers

In `.env`: set `USE_STANDIN=false`, put your keys into `OPENAI_API_KEYS` and `ANTHROPIC_API_KEYS`, set `FX_USD_INR`, then run the `up` command again. Set a hard spend cap at both providers first: with `EVAL_HOOKS_ENABLED=true` anyone who can reach the gateway can create a team. Our own caps are `DAILY_CAP_INR_EVAL` and `DAILY_CAP_INR_SEEDED`.

Several keys per provider are allowed: `OPENAI_API_KEYS="key-1|org-a,key-2|org-b"`. The first usable one is taken. This is protection against a revoked key or an empty account. It does **not** raise rate limits, because providers count those per organisation.

Then run the small test for real providers:

```bash
MAX_INR=20 pnpm real     # about 90 short calls. MAX_INR is the budget our own gateway enforces
scripts/smoke.sh         # and the usual checks from outside
```

It checks each of the four models (plain, stream, tool call, JSON schema), whether placeholders for personal data survive a real model, fallback in both directions, and the waiting time of 40 streams. It prints how similar real embeddings find questions that mean the same and questions that do not, which is what the cache threshold should be set by. "Not compared" means that the guards for numbers and negations kept the two apart. At the end it lists tokens and rupees per model, to compare with the usage pages of both providers. Results go to `reports/real.json`.

The load tests (`pnpm load`) never use real providers. Thousands of calls would cost money and stop at the providers' rate limits, long before ours.

## Status

| | Requirement | Status | Notes |
|---|---|---|---|
| M1 | Gateway: streaming, tool calls, two providers, team keys | ✅ | Also with the real OpenAI and Anthropic, 24 December |
| M2 | Routing, retries, fallback, circuit breaker, chaos header | ✅ | |
| M3 | Budgets in ₹ and tokens, rpm per key, clear 429s | ✅ | A burst can overshoot by what is in flight, carried over as debt |
| M4 | Semantic cache: threshold, TTL, per team, hit rate | ✅ | Threshold 0.90, tried on 240 pairs with real embeddings: 24 of 110 rewordings hit, 0 of 130 different questions. Exact repeats always hit |
| M5 | Redaction, blocked topics, JSON schema with one repair | ✅ | Topics are matched by words |
| M6 | Prompt versions, eval runs, promotion without a deploy | ✅ | Every team brings its own cases as one file |
| M7 | A trace per request, dashboard | ✅ | |
| M8 | Refund agent through the gateway | ✅ | |
| G1 | Admin app | ✅ | |
| G2 | Load test | ✅ | Numbers below |
| G3 | Shadow traffic | ✅ | Copies to a second model with a comparison report. Tried with real models |
| Bonus | MCP server | ✅ | |
| Bonus | Hindi personal data | ✅ | Devanagari digits and dictated digit words |
| Bonus | A/B routing | ✅ | Two models per policy, with online metrics. Tried with real models |
| | Live link | ✅ | https://13-206-0-240.sslip.io, with the real OpenAI and Anthropic. Setup: [infra/aws](infra/aws/README.md) |

✅ means built and covered by passing tests, on the setup described in [docs/TEST_REPORT.md](docs/TEST_REPORT.md).

## Load test

| 50 streams at a time, 500 in total, 0 failed | p50 | p95 | p99 |
|---|---|---|---|
| **Added by the gateway**, streams start over 3 s | 5.8 ms | **9.5 ms** | 11.4 ms |
| Added by the gateway, all 50 start in the same instant | 6.3 ms | 31.8 ms | 36.7 ms |
| First byte straight from the stand-in | 203 ms | 205 ms | 210 ms |
| First byte through the gateway | 225 ms | 227 ms | 229 ms |
| First byte through the gateway, when the cache has something to compare with | 428 ms | 433 ms | 435 ms |

Two of these differences are waiting, not work. The gateway holds the first byte until the provider's first real text, one piece later (20 ms here), because after that a fallback is no longer possible. And when a team already has comparable questions in its cache, the new question needs an embedding first. That is a call to a provider (200 ms here, cut off at 500 ms), so it is not counted as overhead, but the caller does wait for it. A team that prefers speed can switch its cache off.

**Method.** Measured on 23 December 2026 on one 4-core Linux machine without Docker. `pnpm loadtest` keeps 50 streams open against one gateway while two gateways, the workers and all stores run on the same machine. The provider is the stand-in, set to 200 ms until the first token and 20 ms between pieces. Every question is new, so nothing is answered from the cache. Half of the requests go through the cache lookup, half cannot use it. Overhead is the total time minus the time spent waiting for a provider, measured inside the gateway for every request and stored on its trace.

### How much one gateway carries

`pnpm stress` raises the load step by step, on the same machine, with the same stand-in. Half of the requests go to each provider, and half use the cache path. All 24 December 2026, no request failed in any step, and every answered request was charged in the ledger.

| Streams open, 1 gateway | Added at p50 / p95 | CPU of the gateway | Memory |
|---|---|---|---|
| 100 | 6.5 / 15.6 ms | 0.46 cores | 189 MB |
| **200** | 9.7 / **28.7 ms** | 0.78 cores | 241 MB |
| 300 | 29.0 / 107.2 ms | 1.12 cores | 274 MB |

| Streams open, 2 gateways | Added at p50 / p95 | CPU of each | Memory of each |
|---|---|---|---|
| 200 | 7.3 / 16.9 ms | 0.51 cores | 175 MB |
| 400 | 13.1 / 55.4 ms | 0.84 cores | 189 MB |
| 600 | 38.4 / 154.9 ms | 0.89 cores | 214 MB |

| Short answers without streaming | Requests per second | Added at p50 / p95 | CPU of each |
|---|---|---|---|
| 1 gateway, 50 at a time | 243 | 4.2 / 15.8 ms | 0.55 cores |
| 1 gateway, 100 at a time | 432 | 13.5 / 64.0 ms | 0.82 cores |
| 2 gateways, 100 at a time | 515 | 2.6 / 11.5 ms | 0.54 cores |
| 2 gateways, 200 at a time | 922 | 13.4 / 58.7 ms | 0.72 cores |

So on this Linux machine one gateway carries **about 200 streams, or about 250 short requests a second**, within the target. In Docker on a MacBook it was about 100 streams. The next limit is its one CPU core: a gateway is one Node process, and writing 50 small pieces a second to every stream is most of the work. Beyond that, nothing fails, it gets slower. The answer is another gateway, which is what the [Kubernetes setup](infra/k8s/README.md) does by itself. Two gateways with 400 streams were just over the target (55 ms). From there on, the two gateways, the stand-in, the test and all stores were competing for the four cores of this machine.

### Production scale

`pnpm load` runs nine larger tests, described in [docs/LOAD_TESTS.md](docs/LOAD_TESTS.md). Results of 24 December 2026 **in Docker, with real Kafka and ClickHouse**, on a MacBook (M1 Pro) that also ran the callers. Docker had 6 CPUs and 10 GB, other containers ran beside it, and the models were the stand-in:

| Test | Result |
|---|---|
| Mix of streams, short answers and tool calls | **100 requests a second**, 192 open at once, with two gateways: overhead 26 ms at p95, 49 ms at p99. With 4 CPUs and 8 GB: 60 a second |
| Ten times the load for a minute, twice what it can carry | None broken. 2,353 requests were told to retry. Normal again after 5 s |
| 500 requests at once against a limit of 100 a minute | Exactly 100 passed, over two gateways |
| 300 requests against a budget for 50, 90 at once | 97 were served. The 47 too many are carried over as debt |
| One team at 20 times its limit | The other ten teams noticed nothing: same p95, none refused |
| Kafka, Redis, Postgres, ClickHouse, worker or OpenAI away for 30 s | No request failed, no charge lost. Only a key that a gateway has never seen cannot be checked while Postgres is away: a 503 |
| A gateway killed | Its 34 open streams were cut, and 9 new requests failed within 0.4 s |
| One worker after a pile-up of 50,000 charges | 16,000 a second, balances match the ledger |
| 10,000 teams, 5 million ledger lines, 150,000 cache entries, 2 million traces | A gateway starts in 5.9 s. The usual mix: overhead 40 ms at p95. The nearest of 5,000 comparable questions in 35 ms; now at most 1,000 are compared, in 3.5 ms |
| **One hour** at 36 requests a second (4 CPUs) | 129,124 answered, none broken, every charge right, our programs' memory flat |

What gives way first is the CPU of the gateways. Above the limit they refuse with a 503 and `Retry-After`, and nothing breaks. In Kubernetes the same load starts more gateways: 2 to 5 and back, with 5,983 requests and none failed. `pnpm load estimate` calculates about 55 gateways of one core for 1,000 requests a second. No test has proven that.

These tests found three problems, all fixed: a gateway with too much to do made everyone wait up to 9 s, a gateway with 10,000 teams took 7.6 s to start and stopped for a moment every minute, and a lookup among 50,000 cached questions took 200 ms. The hour of load found a fourth: the cache lookup became slower as the cache grew, until its limit went from 5,000 to 1,000 entries.

### Run the stress test

Set `DAILY_CAP_INR_EVAL=100000` in `.env`, because the test spends more play money than test teams may in a day. Then:

```bash
STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20 docker compose --env-file .env -f infra/docker-compose.yml up -d provider-standin gateway-1 gateway-2
pnpm stress                    # streams.  SHAPE=short pnpm stress  for short answers
```

To repeat the first test: `STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20 docker compose --env-file .env -f infra/docker-compose.yml up -d provider-standin`, then `pnpm loadtest`. `RAMP_MS=0` starts all streams in the same instant. In the first second after a gateway starts, a burst sees 60 to 100 ms, until connections are open and the code is compiled; the script warms up first.

## Tests

You need Node 22 and pnpm 10 (`npm install -g pnpm@10.28.0`).

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test     # needs nothing running
pnpm --filter @tomato/admin build            # without it the admin tests are skipped
pnpm test:integration                        # these three need the running system
pnpm test:e2e
INFRA=compose pnpm test:failures             # stops and starts the stores one by one
```

### Develop

```bash
docker compose --env-file .env -f infra/docker-compose.yml up -d --wait postgres redis redis-cache kafka clickhouse
pnpm install && pnpm db:migrate && pnpm topics && pnpm db:seed
pnpm dev                                     # everything in watch mode, gateway on 8080, admin on 3000
```

**Without Docker** (this is how it was tested): `scripts/native/infra.sh` runs the stores as normal programs, with a small stand-in for Kafka and an embedded ClickHouse, and `scripts/native/apps.sh` runs the built apps. The top of each script says what it needs. This is for Linux.

## Kubernetes

`scripts/k8s.sh up` starts the whole platform in a cluster on your computer, and `scripts/k8s.sh load` shows it scale up under load and down again. How it works, and what is proven so far: [infra/k8s/README.md](infra/k8s/README.md).

## Deploy

One machine on AWS runs the same Compose file. After the first setup, every push to `main` that passes CI goes live by itself, and goes back by itself if the new version is not healthy. No AWS key is stored in GitHub. The setup, the costs and how to take it down: [infra/aws/README.md](infra/aws/README.md). First deployed on 25 December 2026; what was checked is in [docs/TEST_REPORT.md](docs/TEST_REPORT.md).

Decide which admin logins you want to publish: an admin login lets anyone change prompts and budgets. The setup makes one for `admin`, one for `editor` and one for `viewer`. The `editor` one is enough for most checks.
