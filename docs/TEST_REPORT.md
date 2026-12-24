# Test report

Five rounds of testing:

- **24 December 2026, midday, on Linux without Docker.** The load tests for production scale, what they found, and every suite again. **The code changed after the last run on the Mac:** see the next section.
- **24 December 2026, morning, on a Mac with Docker and Kubernetes.** The code before the changes of the load tests. Section "Second run on a Mac".
- **24 December 2026, night, on Linux without Docker.** Tracing, logs, the stress test and the Kubernetes files, and every suite again after these changes. Section "Tracing, logs, stress and Kubernetes".

- **24 December 2026, on a Mac with Docker.** The first run of the Docker setup, real Kafka and the official ClickHouse server, with the code before the tracing changes. Section "Run on a Mac with Docker".
- **23 December 2026, on Linux without Docker.** The load test, and the first run of every suite, with a small stand-in for Kafka and an embedded ClickHouse engine. The tables further down were written then; a row says so where the Mac run changed its result.

## Load tests for production scale, 24 December 2026, midday

Nine tests, described in [LOAD_TESTS.md](LOAD_TESTS.md). The results are in the [README](../README.md#production-scale). They ran on a 4-core Linux machine without Docker, with a stand-in for Kafka and an embedded ClickHouse engine, so they show how the gateways, workers, Redis and Postgres behave, and not how the real Kafka and ClickHouse do under load.

**What they found, all fixed**

| | Problem | Before | After | Fix |
|---|---|---|---|---|
| 1 | With three times the load it can carry, a gateway accepted everything and everyone waited | First byte up to 9.0 s at p95, nothing refused | About 1 s at p95; a third of the requests told to retry | New requests get a 503 with `Retry-After` while the event loop is more than 30 ms late (`resilience/loop-lag.ts`, 3 unit tests) |
| 2 | With 10,000 teams, a gateway compared every team with every balance, at the start and once a minute | 7.6 s to start; 132 ms overhead at p99 | 0.8 s; 18 to 21 ms at p99 | One pass over the balances (`packages/db/src/snapshot.ts`) |
| 3 | One team with 50,000 cached questions: the lookup took longer than its limit of 100 ms, so it was given up each time | 200 ms, 109 ms overhead at p95 | 15 to 28 ms, 39 to 54 ms overhead at p95 | At most 5,000 entries are compared, the index also covers the guard tokens (migration `0001`), and the worker keeps the most used entries (integration test) |

**Every suite on this code, without Docker:** unit 417 of 417, integration 77 of 77, end to end 136 of 136, failures 8 of 8.

**Not tested**

- The load tests, the new migration and the changes above **in Docker**, with real Kafka and ClickHouse, and in the cluster.
- An hour of load. The longest run was 6 minutes.
- More than two gateways under this load, and anything near 1,000 requests a second. `pnpm load estimate` calculates that, it does not prove it.

## Second run on a Mac: Docker and Kubernetes, 24 December 2026, morning

The code with tracing, new logs, the stress test and the Kubernetes files. The same Mac as below (Apple silicon, Colima with 4 CPUs and 8 GB, Node 22.16), `USE_STANDIN=true`, `REDIS_PORT=6390`.

**Docker**

| Step | Result |
|---|---|
| `docker compose --env-file .env -f infra/docker-compose.yml up -d --build --wait` | Passed. The images were built one at a time before it, see "Memory". It started on the data of the first round, so tables and topics were already there. A start from nothing was only seen in Kubernetes |
| `scripts/smoke.sh` | 22 passed, 0 failed |
| `pnpm install`, `pnpm build`, `pnpm lint`, `pnpm typecheck` | clean |
| `pnpm test` | 414 of 414 passed |
| `pnpm check:kafka` | All checks passed (6 of 6) |
| `pnpm test:integration` | 77 of 77 passed |
| `pnpm test:e2e` | 136 of 136 passed, and again after the change to a test below |
| `INFRA=compose pnpm test:failures` | 8 of 8 passed |
| `pnpm trace <id>` | One request: 8 spans, its log line and both charges in one list |
| No personal data in the logs | Checked on the 823 requests of a full e2e run |

**The positions of a topic that is made again**, on the real broker:

| | Charged |
|---|---|
| Worker stopped, `gateway.usage` deleted, `pnpm topics` ("Forgot 12 old read positions"), worker started, 5 requests sent | 5 of 5 |
| Harder: 8 requests sent while the worker was still stopped, topic made again **without** forgetting the positions | 1 of 8 |
| The same **with** `pnpm topics` | 8 of 8 |

The second row shows that the fix is needed. The first row alone would not: when an old position lies behind the end of the new topic, Kafka can start from the beginning by itself.

**Kubernetes** (k3s 1.31 in Colima, nothing else running in it). The gateways ask for a quarter of a core here, so they scale early.

| Step | Result |
|---|---|
| `scripts/k8s.sh up` | Passed from nothing, about two minutes with the images already built. `scripts/smoke.sh` against it: 22 passed, 0 failed |
| `scripts/k8s.sh load` | From 2 to 5 gateways within a minute of the load, and back to 2 about two minutes after it. 5,893 requests, none failed. At 150 streams the gateway added 27 and 20 ms at p95 (target: under 50). 5,919 of 5,919 answers charged, warm-up included |
| `scripts/k8s.sh roll` | Every gateway replaced under 60 open streams: 2,638 requests, none failed. 2,664 of 2,664 answers charged |
| `scripts/k8s.sh crash` | 30 of the 60 open streams were cut, those of the killed gateway. After that nothing failed, no 502. A new gateway was ready within about ten seconds. 1,062 of 1,062 complete answers charged; whether the cut streams were charged was not checked |
| `scripts/k8s.sh status`, `trace`, `down` | Work |

What was fixed:

| | Problem | Fix |
|---|---|---|
| 1 | `pnpm stress` named the last good step as the most a gateway carries, not the highest: "20 at a time" after 150 had passed | It keeps the highest. Checked with `LEVELS=10,20,10`: it says 20 |
| 2 | The test that personal data never reaches a trace read the trace before its texts were stored. It failed once after a cold start, and then passed four times without a change | It waits for the texts. The checks are the same |

## Run on a Mac with Docker, 24 December 2026

The machine: Mac with Apple silicon, Docker 29.2 in Colima (4 CPUs, 8 GB for the virtual machine, about 4 GB of it used by other projects), Node 22.16, pnpm 10.28. All images were built for ARM. Every model call went to the stand-in (`USE_STANDIN=true`).

| Step | Final result | On the way there |
|---|---|---|
| `docker compose ... up -d --build --wait` | Passed, all services healthy, `migrate` exited with 0 | Port 6379 was taken on this Mac, so `.env` uses `REDIS_PORT=6390`. See "Memory" below |
| `scripts/smoke.sh` | 22 passed, 0 failed | |
| `pnpm lint`, `pnpm typecheck` | clean | |
| `pnpm test` | 410 of 410 passed | |
| `pnpm check:kafka` | All checks passed (6 of 6), on the real broker | |
| `pnpm test:integration` | 77 of 77 passed, none skipped | First 34 passed, 43 skipped, one file failed. See 1, 2 and 3 |
| `pnpm test:e2e` | 124 of 124 passed | First 123 of 124. See 4 |
| `INFRA=compose pnpm test:failures` | 8 of 8 passed | See 5 |

After the last change the images were built again, and the Kafka check, integration, e2e and failure suites ran once more in this order on them: all passed. The changed worker test did not run again on the setup without Docker.

Then the commands changed to `docker compose --env-file .env ...` (see 6). With that, `scripts/smoke.sh` (22 of 22), `pnpm check:kafka` (6 of 6) and `INFRA=compose pnpm test:failures` (8 of 8) ran again and passed, as did `pnpm lint`, `pnpm typecheck` and `pnpm build`. Integration and e2e were not repeated after this change.

What had to be fixed:

| | Problem | Fix |
|---|---|---|
| 1 | The worker tests expected the broker to create topics by itself. The stand-in does, real Kafka here does not | The test creates its topics, and deletes them afterwards |
| 2 | 21 admin tests skip themselves, without failing, when the admin app is not built | Built it first: `pnpm --filter @tomato/admin build`. Now in the README, and the GitHub workflow runs `pnpm build` before these tests. `pnpm build` passed on the Mac; the workflow itself has not run |
| 3 | One trace test waited for the second of three inserts and then read the third | It waits for the last one. The checks are the same |
| 4 | The stand-in answered after 200 ms in Compose, the load test's value. One test needs more than 20 requests during a switch and got 15 | Compose now uses 5 ms and 1 ms, the stand-in's own defaults and the values in the GitHub workflow |
| 5 | "A gateway can start while Kafka is down" would have started Kafka too, because compose starts what a service depends on | Found by reading, and changed before the first run: the test uses `--no-deps` and checks that Kafka is away. Docker's event log shows the gateway restarting while Kafka was stopped |
| 6 | Compose did not read `.env` for `${...}` values, so `POSTGRES_PASSWORD`, `SITE_ADDRESS`, `HTTP_PORT` and others had no effect there | Every command now passes `--env-file .env`: README, ARCHITECTURE.md, the GitHub workflow, the Kafka check and the failure tests |
| 7 | A new log or a changed test caused all images to be built again | `.dockerignore` leaves them out |

**Memory.** When all images are built again at the same time while the system and other projects are running, 8 GB is not enough. That happened once in this round: the virtual machine ran out of memory, and Linux stopped two containers of other projects, which Docker started again. Building one image at a time (`docker compose --env-file .env -f infra/docker-compose.yml build <service>`) worked.

## Tracing, logs, stress and Kubernetes, 24 December 2026

One Linux machine with 4 cores, no Docker: Postgres and Redis as normal programs, a small stand-in for Kafka, an embedded ClickHouse engine. Every model call went to the stand-in.

| Step | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` | 414 of 414 passed |
| `pnpm test:integration` | 77 of 77 passed. Two tests had to be corrected first: one compared two error bodies that now differ in their trace id, and cleaning up after the worker tests took too long on the Kafka stand-in |
| `pnpm test:e2e` | 136 of 136 passed, 12 of them new (`e2e/tracing`) |
| `pnpm test:failures` | 8 of 8 passed |
| `scripts/smoke.sh` | 22 passed, 0 failed |

**The trace id**, all in `e2e/tracing`: it is on answers, in four kinds of errors and at the end of a broken stream; the OpenAI SDK shows it; a caller's UUID is taken over; it finds the spans, the charge in the ledger and the provider call; the provider's own id leads back to it; `pnpm trace` shows a turn of the refund agent with spans, log lines and charges in one list.

**The logs**: format, levels and cleaning in `shared/test/log` and `gateway/test/logger`; a failed call, a refused request and an agent turn in `e2e/tracing`; no personal data in `e2e/guardrails`.

**The stress test**: numbers in the [README](../README.md#how-much-one-gateway-carries). About 34,000 requests in six runs, and none failed. Every one was charged, the last ones half a second after the load ended, except for 3 in the very first run (next paragraph). Three minutes at 100 streams: memory stayed at 176 and 254 MB, and the added time did not grow.

**What the stress test found.** In its first run, 3 of 1,076 answers had no charge. The Kafka stand-in had been restarted and was empty, but Postgres still held the old reading positions, so the first messages were skipped. With a real broker the same happens after its data is lost or a topic is made again. `pnpm topics`, which runs on every deploy, now forgets the position of every topic it creates. The Kafka stand-in cannot create topics, so this fix was tested later, on a real broker: see the second run on a Mac.

**Kubernetes**: no cluster was available in this round, so this is what it proved. The run in a cluster came later, see the second run on a Mac.

| | |
|---|---|
| Proven | Every file passes the API schemas of Kubernetes 1.30 and 1.37, in strict mode. Selectors, ports, names and patches fit together, checked by a small program that does what `kubectl kustomize` does |
| Proven, with real processes instead of pods | The edge's Caddyfile (Caddy 2.6), with DNS changed by hand under 60 open streams: a third gateway got its share within seconds (20, 20 and 20 streams), one was taken out and stopped as Kubernetes does it, and **none of 540 requests failed** |
| Seen here, not in the cluster | A gateway killed without warning, while DNS still lists it: its own 30 streams are lost, and after that many requests got a 502, because this old Caddy cannot send a request a second time. The image `caddy:2` is newer, and in the cluster there was no 502 |
| Not tested | The production files |

## Still not tested

| What | Why it matters | How to close it |
|---|---|---|
| **Real OpenAI and Anthropic APIs** | Only our stand-in was called. It follows the providers' documentation as read on 23 December. Real token counts, prices, error texts and stream timing are unproven | Set keys and `USE_STANDIN=false`, then `pnpm real` and `scripts/smoke.sh`. See README, "With real providers" |
| **The cache threshold with real embeddings** | The stand-in's embeddings are word counts. 0.95 may be too strict or too loose | `pnpm real` prints the similarity of twelve pairs |
| **The admin pages in a browser** | Pages were fetched and their content checked. Nobody has looked at them | Click through once |
| **The load and stress tests in Docker Compose** | The numbers in the README are from Linux without Docker. In Kubernetes only the steps above ran | `pnpm load all`, see [LOAD_TESTS.md](LOAD_TESTS.md) |
| **Kubernetes on more than one node, `infra/k8s/production`** | One node cannot show how pods spread, or a node that fails | A test cluster |
| **Deployment, HTTPS, GitHub workflows** | Written, never run | |

**Words used below.** *Passed*: built, and the named test ran and passed. *Partly built*: a part is missing, and the row says which. *Not built*: there is no code for it. *Not tested*: the code exists and nothing has run it.

## The hackathon's contract

| Item | Result | Test |
|---|---|---|
| `POST /v1/chat/completions`, plain and `stream: true` | Passed | `e2e/contract`: plain answer with exact usage; streaming gives the same text, then usage and `[DONE]`, on both providers |
| Tools and `tool_choice`, with deltas when streaming | Passed | `e2e/contract`: a full tool loop, streamed and not, on both providers |
| `Authorization: Bearer` | Passed | `e2e/contract`: 401 without, wrong or malformed key |
| `X-Tomato-Chaos: fail-provider=<name>` | Passed | `e2e/resilience`: plain, streamed and tool requests succeed for each name |
| `POST /api/eval/team` with all, some or no fields | Passed | `e2e/contract`: works with no body, `{}` and all fields; the key works at once on both gateways |
| `GET /api/eval/providers` | Passed | `e2e/contract`: exactly the names the header accepts |
| Unknown model names follow the team's policy | Passed | `e2e/contract`: `auto`, a made-up name, `gpt-4o` |
| Over the limit is a 429 with a clear code | Passed | `e2e/limits` |
| Errors in the OpenAI shape | Passed | `e2e/contract`, and the official SDK raises its own error classes |

## Core requirements

| | Requirement | Result | Main tests |
|---|---|---|---|
| M1 | Gateway, streaming, tools, two providers, team keys | Passed | `e2e/contract`, 30 tests |
| M2 | Policies, fallback on 429, 5xx and timeouts, retries, backoff, breaker, chaos | Passed | `e2e/resilience`, 22 tests; `gateway/test/resilience` |
| M3 | Token and ₹ budgets, rpm per key, clear 429s, usage matches the provider | Passed | `e2e/limits`, 15 tests: the ledger equals what the provider reported |
| M4 | Semantic cache with threshold, TTL, isolation, hit rate | Passed | `e2e/cache`, 11 tests |
| M5 | Redaction before the provider and in logs, topics, JSON schema with one repair | Passed | `e2e/guardrails`, 19 tests. The stand-in's record of received requests is the proof |
| M6 | Versions, variables, datasets, v1 against v2 on two models, promotion without a deploy | Passed | `e2e/prompts`, 12 tests; `e2e/platform`: an eval run on two versions and two models |
| M7 | Trace per request, dashboard with p50, p95, errors, spend by team | Passed | `e2e/platform`; `admin.int` |
| M8 | Refund agent through the gateway, traces visible | Passed | `e2e/platform`; `agent.int`: pays once when called ten times at once |
| G1 | Admin app | Passed | `admin.int`, 21 tests over its API and pages |
| G2 | 50 streams, overhead p95 under 50 ms | Passed | Numbers below |
| G3 | Shadow traffic | Not built | |
| Bonus | MCP server | Passed | `e2e/mcp`: answers "which team spent the most yesterday?" |
| Bonus | Hindi personal data | Passed | `shared/test/pii`: Devanagari digits, dictated digit words |
| Bonus | A/B routing with online metrics | Not built | |
| Engineering | Tests, docs, load test | Passed | |
| Engineering | Deployment | Not built | Files exist, nothing is deployed |

## Load test

From 23 December, on Linux without Docker. Not repeated on the Mac.

| 50 streams at a time, 500 in total, 0 failed | p50 | p95 | p99 |
|---|---|---|---|
| **Added by the gateway**, streams start over 3 s | 5.8 ms | **9.5 ms** | 11.4 ms |
| Added by the gateway, all 50 start in the same instant | 6.3 ms | 31.8 ms | 36.7 ms |
| First byte straight from the stand-in | 203 ms | 205 ms | 210 ms |
| First byte through the gateway | 225 ms | 227 ms | 229 ms |
| First byte through the gateway, when the cache has something to compare with | 428 ms | 433 ms | 435 ms |

Two of these differences are waiting, not work. The gateway holds the first byte until the provider's first real text, one piece later (20 ms here), because after that a fallback is no longer possible. And when a team already has comparable questions in its cache, the new question needs an embedding first. That is a call to a provider (200 ms here, cut off at 300 ms), so it is not counted as overhead, but the caller does wait for it. A team that prefers speed can switch its cache off.

## Every design decision

| | Decision | Result | Evidence |
|---|---|---|---|
| D1 | OpenAI and Anthropic, plus a mock | Passed with the stand-in | `e2e/contract` on four models |
| D2 | Fastify, own pipeline | Passed | Load test; `e2e/contract` |
| D3 | Mastra agent through the gateway | Passed | `agent.int`, `e2e/platform` |
| D4 | Next.js admin is also the control plane | Passed | `admin.int` |
| D5 | The team is the tenant | Passed | `e2e/cache`, `e2e/limits` |
| D6 | One policy per team, plus named routes | Passed | `gateway/test/steps` routing; `e2e/contract` policy names |
| D7 | Token bucket plus a count per minute | Passed | `scripts.int`: 20 at once, slow callers, the edge of two minutes |
| D8 | Optimistic budgets, async ledger, shared counter | Passed | `e2e/limits`: the very next request is refused, also across gateways |
| D9 | Credits inside, ₹ outside | Passed | `shared/test/core`: within 1% for many tiny requests |
| D10 | The gateway meters, the worker prices | Passed | `worker/test/pure`: priced by the card in force at the time |
| D11 | Debt carries over, admin top-ups | Passed | `worker.int`: opens a new day and carries the debt; top-up ends a denial |
| D12 | Kafka as event and config bus | Passed | `pnpm check:kafka`, `integration`, `e2e` and `failures` on a real broker, 24 December |
| D13 | Usage never lost | Partly built | Spool and replay passed in `failures`. The provider comparison works on given numbers; fetching them is not built |
| D14 | Immutable versions, one live pointer, outbox | Passed | `e2e/prompts`: both gateways within seconds, a conflict for the second of two people, no failed request while switching |
| D15 | Callers pin versions | Passed | `e2e/prompts`; `agent.int`: a chat stays on its first version |
| D16 | Revoke: block by default, redirect with a note | Passed | `e2e/prompts` |
| D17 | Two cache layers, team isolation, versioned keys, TTL | Passed, changed | `e2e/cache`. No HNSW index, see DECISIONS.md |
| D18 | Built-in detectors, team patterns on RE2, allow-list, values put back | Passed | `e2e/guardrails`, `shared/test/pii` |
| D19 | Span trees in ClickHouse, agent spans, redacted payloads | Passed, on the official server too | `e2e/platform`: the agent's turn is one tree |
| D20 | 14 days hot, then cold storage | Partly built | The 14-day limit is in the table definition and was not waited for. Cold storage is not built |
| D21 | Eval gate for critical prompts, admin override with a reason | Passed | `e2e/prompts`, `e2e/platform` |
| D22 | Logins with three roles, audit | Passed | `admin.int`, `e2e/prompts` |
| D23 | AWS with Docker Compose | Partly built | The compose file runs on a Mac. Nothing is deployed, the workflows never ran |
| D24 | Provider key pool | Passed | `e2e/key-pool`, 5 tests; no key in Redis, alerts or traces |
| D25 | Kubernetes with autoscaling | Passed on one node | Second run on a Mac: up, load, roll and crash. The production files are not tested |

### Other parts of the architecture

| Part | Result | Evidence |
|---|---|---|
| Kafka down, Redis down, both down, Postgres down, ClickHouse down, worker down | Passed | `failures` |
| A gateway starts while Kafka is down | Passed | `failures` |
| Shutdown finishes open streams | Passed | `failures` |
| Caller hangs up: provider call ends, tokens are charged and marked | Passed | `e2e/resilience` |
| Broken messages go aside and do not block | Passed | `worker.int` |
| Two daily ₹ caps | Passed | `gateway/test/steps` budget guard |
| Limits on the open eval hook | Passed for input and expiry | `e2e/contract`, `worker.int`. The limits per address and per day have no test |
| Every team and user action in the audit log | Passed | `e2e/prompts` |
| Metrics, MCP and stores not public | Passed at the proxy | `scripts/smoke.sh`. The Docker network itself: not tested |

## Review of the architecture, 42 points

A second AI model read the design before the build. "Built" means that the point was accepted and its fix is in the code.

| | Point | Result | Evidence |
|---|---|---|---|
| F1 | New keys unknown to the other gateway; budget 0 not enforced | Built, passed | `e2e/contract`, `e2e/limits` |
| F2 | Budgets lag by 1 to 2 s | Built in part, passed | Shared counter: `e2e/limits`. Reservations not built, on purpose |
| F3 | The open hook can use up the daily cap | Built, passed | Separate caps: `gateway/test/steps`. Limits per address: not tested |
| F4 | Repeated trace ids give free usage | Built, passed | `e2e/limits`: a repeated trace id still pays |
| F5 | A rejected platform key reached the caller as an error | Built, passed | `e2e/key-pool`, `openai.test`, `anthropic.test` |
| F6 | Cache key used the routed model | Built, passed | `gateway/test/steps` cache keys |
| F7 | Cache ignored earlier turns, numbers, format | Built, passed | `e2e/cache`: never a wrong answer |
| F8 | Lost top-ups, denied teams never freed | Built, passed | `worker.int` |
| F9 | No start without Kafka | Built, passed | `failures` |
| F10 | 8 GB machine too small on defaults | Built in part | Limits in the compose file. Running fits; building everything at once beside other projects did not, see "Memory" |
| F11 | Wrong person's value put back, broken tool JSON | Built, passed | `shared/test/pii`, `e2e/guardrails` |
| F12 | One team can open the shared breaker | Built in part, passed | `e2e/resilience`: broken tool arguments never open it |
| F13 | No cap per team; long streams cut | Built | Stream timeouts: `e2e/resilience`. The cap of 100 per team has no test of its own |
| F14 | Retry-After in whole seconds, error fields | Built, passed | `e2e/limits` |
| F15 | Cache adds latency, late cache write | Built, passed | `e2e/cache`: a repeat is a hit at once |
| F16 | Config messages without a revision | Built, passed | `e2e/prompts`, `worker.int` |
| F17 | Schema checked against placeholders | Built, passed | `gateway/test/steps` JSON output |
| F18 | One Redis for cache and limits | Built | Two servers in every run |
| F19 | Breaker cannot be shown at low traffic | Built, passed | `e2e/resilience`, `admin.int`: simulated outage |
| F20 | Spool misses failed deliveries | Built, passed | `failures`, `worker.int` |
| F21 | MCP, metrics, traces open | Built, passed | `e2e/mcp`, `scripts/smoke.sh`, `admin/test/lib` |
| F22 | Mastra may use another API | Built, passed | `agent.int` |
| F23 | Redirect needs a session | Built, passed | `e2e/prompts` |
| F24 | Credits too coarse | Built, passed | `shared/test/core` |
| F25 | Header details on streams and fallback | Built, passed | `e2e/resilience`, `e2e/platform` |
| F26 | Gaps in the Claude translation | Built, passed | `anthropic.test` |
| F27 | Gate tolerance, side effects between cases | Built, passed | `eval-runner` tests |
| F28 | Hook input checks | Built, passed | `e2e/contract`: refuses nonsense |
| F29 | `fastest` never measures the other | Built | The 5% choice itself has no test |
| F30 | Token budgets not enforced | Built, passed | `e2e/limits`, `worker.int` |
| F31 | A plain repeated question never hit | Built, passed | `e2e/cache` |
| F32 | Hook defaults, empty body, one address | Built, passed | `e2e/contract`, `scripts/smoke.sh` |
| F33 | Made-up Aadhaar numbers not caught | Built, passed | `shared/test/pii` |
| F34 | Policy per route | Built, passed | `gateway/test/steps` routing |
| F35 | Usage can differ from the provider's | Built, passed | `e2e/contract`: exact usage |
| F36 | Personal data on side paths | Built, passed | `worker/test/pure`, `worker.int`, `logger.test` |
| F37 | Topics by keyword only | Built in part, passed | Close words: `e2e/guardrails`. Classifier not built, left to the author |
| F38 | One provider left under chaos | Built in part, passed | A second model per provider: `gateway/test/steps`. No third provider |
| F39 | Chaos on repair calls, upper and lower case | Built, passed | `e2e/guardrails`, `gateway/test/steps` |
| F40 | Trace and headers on every way out | Built, passed | `e2e/platform` |
| F41 | Missing documents and smoke script | Built | This folder |
| F42 | Extras before core parts | Not taken | Core parts were built first |

## Review of the finished code, 18 points

Two more AI reviewers read the code after the first full test run. They found real mistakes that the tests had missed. All but the last are fixed, and each fix has a test unless the row says otherwise.

| | Point | Test |
|---|---|---|
| 1 | A caller's broken tool arguments could open a provider's breaker for everyone | `e2e/resilience` |
| 2 | "2⁵" and "25", or code that differs in indentation, shared a cache entry | `gateway/test/steps` cache keys |
| 3 | "12 + 5" and "12 - 5", "C++" and "C#" passed the cache guard | same |
| 4 | An Aadhaar number right next to another number was not redacted | `shared/test/pii` |
| 5 | The repair message could contain a real phone number | `gateway/test/steps` JSON output |
| 6 | A megabyte of phone numbers froze a gateway for seconds | `shared/test/pii`: 100,000 numbers |
| 7 | JSON schemas that name draft 2020-12 were refused | `gateway/test/steps` JSON output |
| 8 | Phone numbers in picture links, refusals and schema values reached the provider | `gateway/test/steps` |
| 9 | A rate limit could bring a rejected key back, and a waiting key could look broken | `gateway/test/resilience`, 2 tests |
| 10 | A fallback model's answer was cached under the requested model | `e2e/cache` |
| 11 | Spend counted twice in Redis when the caller left at the wrong moment (the ledger was right) | `gateway/test/steps` |
| 12 | The caller's own tag went to Kafka uncleaned | `e2e/guardrails` |
| 13 | The worker image would not have built on a clean install | Clean install from the zip |
| 14 | Two services built the same Docker image at once | `docker compose up --build` on 24 December: the gateway image is built once |
| 15 | An editor could switch redaction off with an allow pattern like `.*` | `db/test/prompts` |
| 16 | A second rollback brought the newest version back | `db/test/prompts` |
| 17 | A failed eval on one model could be hidden by a run on another | `db/test/gate.int` |
| 18 | The refund agent cannot know who is asking for a refund | Not fixed: a known limit, written down in ARCHITECTURE.md section 22 |

One more change came out of this review: the rate limit now also counts per minute, because a slow caller could get a sixth request at 5 per minute.
