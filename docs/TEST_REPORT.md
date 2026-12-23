# Test report

Result of testing on **23 December 2026**, from a clean copy unpacked from the zip and installed by following the README (the "without Docker" way). The suites ran one after the other on one fresh database. A few tests that were added or changed late ran again afterwards, together with their whole file. The failure suite first stopped at one test because the test shell did not know where the ClickHouse engine was installed; the start script now remembers that, and all eight passed.

## Read this first

**Not tested, because it could not be done on the build machine:**

| What | Why it matters | How to close it |
|---|---|---|
| **The Docker setup** (`docker compose up`, all Dockerfiles, ARM images) | It is the first thing you will run. The compose file was read by `docker compose config` without errors, and the build steps inside the Dockerfiles were tried one by one without Docker. No image was built and no container started | `docker compose ... up -d --build --wait`, then `scripts/smoke.sh` |
| **Real Kafka** | Tests used the mock broker built into librdkafka. It keeps messages in memory, never compacts and forgets everything on a restart | `pnpm check:kafka`, six checks against the real broker |
| **The official ClickHouse server** | Tests used the same engine embedded in Python (chDB) behind a small HTTP server. The queries are real, the server is not | Open the dashboard after some requests |
| **Real OpenAI and Anthropic APIs** | Only our stand-in was called. It follows the providers' documentation as read on 23 December. Real token counts, prices, error texts and stream timing are unproven | Set keys, `USE_STANDIN=false`, run `scripts/smoke.sh` |
| **The cache threshold with real embeddings** | The stand-in's embeddings are word counts. 0.95 may be too strict or too loose | Try some real question pairs |
| **The admin pages in a browser** | Pages were fetched and their content checked. Nobody has looked at them | Click through once |
| **Deployment, HTTPS, GitHub workflows** | Written, never run | |

The machine: 4 cores, Linux on Intel, Node 22, Postgres 16 with pgvector 0.6 (compose uses a newer one), Redis 7, Caddy 2.6 for the proxy rules.

**Words used below.** *Passed*: built, and the named test ran and passed. *Partly built*: a part is missing, and the row says which. *Not built*: there is no code for it. *Not tested*: the code exists and nothing has run it.

## Totals

| Suite | Result | What it is |
|---|---|---|
| `pnpm lint`, `pnpm typecheck` | clean | |
| `pnpm test` | 410 of 410 passed | Unit tests |
| `pnpm test:integration` | 77 of 77 passed | Against running Postgres, Redis, Kafka stand-in, ClickHouse engine |
| `pnpm test:e2e` | 124 of 124 passed | HTTP against two gateways and all services |
| `pnpm test:failures` | 8 of 8 passed | Each store and process stopped while requests run |
| `scripts/smoke.sh` | 22 of 22 | Through the Caddy proxy, on one address |
| `pnpm loadtest` | 500 streams, 0 failed, 9.5 ms added at p95 (target: under 50) | |

Memory in use by everything together (two gateways, all apps, all stores) after these runs: about 1.4 GB (1.4 GB used on the whole machine; 2.1 GB when each process is counted alone, shared parts twice). Docker will need more: the limits in the compose file add up to 7.9 GB, which is a ceiling and not what is used.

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
| D12 | Kafka as event and config bus | Partly tested | All flows ran on the stand-in broker. Real broker: not tested |
| D13 | Usage never lost | Partly built | Spool and replay passed in `failures`. The provider comparison works on given numbers; fetching them is not built |
| D14 | Immutable versions, one live pointer, outbox | Passed | `e2e/prompts`: both gateways within seconds, a conflict for the second of two people, no failed request while switching |
| D15 | Callers pin versions | Passed | `e2e/prompts`; `agent.int`: a chat stays on its first version |
| D16 | Revoke: block by default, redirect with a note | Passed | `e2e/prompts` |
| D17 | Two cache layers, team isolation, versioned keys, TTL | Passed, changed | `e2e/cache`. No HNSW index, see DECISIONS.md |
| D18 | Built-in detectors, team patterns on RE2, allow-list, values put back | Passed | `e2e/guardrails`, `shared/test/pii` |
| D19 | Span trees in ClickHouse, agent spans, redacted payloads | Passed on the embedded engine | `e2e/platform`: the agent's turn is one tree |
| D20 | 14 days hot, then cold storage | Partly built | The 14-day limit is in the table definition and was not waited for. Cold storage is not built |
| D21 | Eval gate for critical prompts, admin override with a reason | Passed | `e2e/prompts`, `e2e/platform` |
| D22 | Logins with three roles, audit | Passed | `admin.int`, `e2e/prompts` |
| D23 | AWS with Docker Compose | Not built | Compose file and workflows are written and not tested |
| D24 | Provider key pool | Passed | `e2e/key-pool`, 5 tests; no key in Redis, alerts or traces |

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
| F10 | 8 GB machine too small on defaults | Built in part, not tested | Limits in the compose file |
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
| 14 | Two services built the same Docker image at once | Not tested, needs Docker |
| 15 | An editor could switch redaction off with an allow pattern like `.*` | `db/test/prompts` |
| 16 | A second rollback brought the newest version back | `db/test/prompts` |
| 17 | A failed eval on one model could be hidden by a run on another | `db/test/gate.int` |
| 18 | The refund agent cannot know who is asking for a refund | Not fixed: a known limit, written down in ARCHITECTURE.md section 22 |

One more change came out of this review: the rate limit now also counts per minute, because a slow caller could get a sixth request at 5 per minute.
