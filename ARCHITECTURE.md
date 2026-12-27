# Tomato AI Platform: Architecture

An internal LLM platform for Tomato's product teams: one **OpenAI-compatible gateway** with routing, fallbacks, caching, guardrails, budgets, a prompt registry, evals and tracing, proven end to end by a **refund-resolution agent** that runs entirely through it.

This document records **what** the system does, **how** it works and **why** each design choice was made. Section 3 is the decision log; the rest goes deeper.

It describes the code in this repository. Where building it showed that a first idea did not hold, the text gives the final form, and [docs/DECISIONS.md](docs/DECISIONS.md) says what changed and why. Parts that are designed and not built are marked **(not built)**. What was tested, and what could not be, is in [docs/TEST_REPORT.md](docs/TEST_REPORT.md).

![The Tomato AI Platform on one picture. Teams call the gateway through Caddy. The gateway checks the request against Redis, calls a provider and streams the answer back. After the answer, usage and traces go to Kafka, where workers charge the team and store the trace. Changes from the admin app travel through Kafka to every gateway.](docs/diagrams/overview.svg)

---

## Contents

1. Problem and goals
2. Requirements
3. Decision log
4. System overview
5. Request lifecycle (hot path)
6. API contract
7. Providers and the translation layer
8. Routing and resilience
9. Rate limiting
10. Budgets, credits and billing
11. Guardrails
12. Semantic cache
13. Prompt registry
14. Evals
15. Observability
16. Kafka: events and the config bus
17. Data model
18. Admin, auth and audit
19. Failure modes
20. Scaling and bottlenecks
21. Deployment
22. Security
23. Trade-offs
24. Future work
25. Walkthrough answers

---

## 1. Problem and goals

Tomato has 40 product teams calling 5 LLM providers directly:

| Pain | Platform answer |
|---|---|
| The bill is unpredictable | Per-team budgets in credits/₹, a central ledger, a semantic cache, cost per request on every trace |
| One provider outage took support down for 3 hours | Routing with retries, fallback across providers, per-provider circuit breakers, and a small pool of keys per provider |
| Nobody knows which prompt version is live | A versioned prompt registry with promote/rollback/revoke and no redeploys |
| Customer phone numbers leak into logs | PII redaction before providers **and** before any log or trace |

**Design goals, in priority order:**

1. **Exact contract:** endpoint names, headers and response shapes the automated tests depend on.
2. **Availability first:** a provider, Kafka, Postgres or Redis problem must not take the platform down.
3. **Correctness where it's cheap to be wrong is not acceptable:** never serve another team's cache entry, never send unredacted PII to a provider, never double-charge.
4. **Horizontal scale:** every hot-path component is stateless or partitioned.
5. **Explainable:** every routing, cache and billing decision is visible in headers and traces.

---

## 2. Requirements

### 2.1 Functional

1. Teams call **one OpenAI-compatible endpoint** with a team key: streaming or not, with or without tools.
2. The gateway **chooses provider and model** from team policy and **survives provider failures** (retries, fallback, circuit breaker, chaos header).
3. It **enforces per-key rate limits and per-team budgets**.
4. It **keeps PII away from providers and out of logs/traces**, blocks configured topics and validates JSON output.
5. It **caches** safe repeat questions **per team**.
6. It **serves versioned prompts** by name; promote, rollback and revoke take effect without a deploy.
7. It **records a trace per request**; a dashboard shows latency, errors, spend, cache hits, fallbacks and breaker state.
8. It **runs evals** comparing prompt versions × models on accuracy, latency and cost.
9. Admins **manage teams, keys, budgets, policies and prompts** through a UI and API.
10. A **reference refund agent** runs entirely through the gateway.

### 2.2 Non-functional

| Quality | Target |
|---|---|
| Added latency | p95 < 50 ms, p99 < 100 ms (provider time excluded) |
| Availability | Keeps serving if one provider, Kafka, the trace pipeline, admin, Postgres or Redis is down (degraded, never hard down) |
| Correctness | No cross-team cache hits; no unredacted PII to providers or storage; no double charges |
| Config consistency | Changes live on every gateway in ~1 s; 60 s worst case. A new API key works at once |
| Scalability | Hot path scales horizontally; no team can starve another |
| Durability | Usage and traces survive any single process crash |
| Security | Keys stored only as hashes; tenant isolation on every lookup; no secrets in git |
| Cost control | Global daily ₹ cap + provider-side spend caps (the eval hook lets anyone create teams) |

### 2.3 Out of scope (documented, not built)

Multi-region active-active · keys that belong to a single team (the provider key pools of §8.4 belong to the platform) · fine-tuning or model hosting · RAG (the only vectors are the semantic cache) · per-end-user limits inside a team (teams may pass `x-tomato-user` for trace attribution only) · invoicing.

---

## 3. Decision log

| # | Area | Decision | Main alternative(s) | Why |
|---|---|---|---|---|
| D1 | Providers | OpenAI + Anthropic, plus a `mock` adapter | Two OpenAI-compatible providers | Anthropic forces a real translation layer; both support hard spend caps |
| D2 | Gateway runtime | Fastify, hand-written pipeline (Node 22, TS strict) | An agent framework | Hot path needs byte-level SSE, custom retries, breakers, budgets and < 50 ms overhead |
| D3 | Agent runtime | Mastra, pointed at the gateway via an OpenAI-compatible `baseURL` | Hand-rolled loop | Proves any team can adopt the gateway with a standard client |
| D4 | Admin | Next.js app that is also the control-plane API | Separate Fastify control plane + SPA | Low-traffic control plane; the gateway never calls it |
| D5 | Tenancy | Team only | Team + user | The brief's tenant is the team; per-user limits add a dimension to auth, keys and budgets |
| D6 | Routing | One policy per team (`cheapest`/`fastest`/`best_quality`), plus optional named routes in the same JSON, picked by the `model` name | Ordered rules; confidence cascades | Simple and explainable; named routes give the brief's "per-route policy"; cascades rest on weak confidence signals and can't escalate mid-stream |
| D7 | Rate limiting | GCRA token bucket in Redis, `burst = rpm`, plus a count per minute in the same key; local fallback | Fixed window; sliding counter; sliding log | O(1) memory, exact `Retry-After`. The bucket stops the double burst at a minute's edge, the count stops a slow caller from getting refills within the minute; the log is too memory-heavy, the counter has the same worst case with less clarity, fixed windows spike 2× in 2 s |
| D8 | Budget enforcement | Optimistic allow/deny (toll-gate model), async ledger as the authority, and a shared spend counter read in the rate limiter's Lua call | Synchronous reserve/settle per request | No extra round trip, survives ledger and Redis outages; the next request sees the last one's cost; overshoot is limited to what is in flight and recovered as debt |
| D9 | Billing unit | Credits internally (1 credit = ₹0.001, stored in thousandths), ₹ on every contract surface | ₹ only | One unit for tokens, embeddings and judge calls; markup/price changes ship as new rate cards |
| D10 | Metering vs rating | Gateway meters raw usage; aggregator rates authoritatively | Gateway computes the charge | One pricing authority; deterministic repricing by replay |
| D11 | Debt | Carried into the next period; admin top-up | Reset each period; capped carry-over | Overshoot never leaks; capped carry-over and write-off are stretch goals |
| D12 | Event bus | Apache Kafka (KRaft), self-hosted for the demo, MSK in production | Redis Streams; Redpanda | Durable, partitioned, replayable; compacted topics double as the config bus; matches the production path |
| D13 | Billing safety | Usage and traces on separate topics; usage never dropped (memory → disk spool → replay); daily provider reconciliation (partly built, §10.7) | One topic, drop when full | Dropping events would mean unbilled usage |
| D14 | Prompt registry | Immutable versions + one live pointer; CAS promote; transactional outbox → compacted Kafka topic → in-memory | DB read per request; mutable "latest"; pub/sub | Zero I/O per request, atomic promotion, instant rollback, no lost or missed updates |
| D15 | Prompt pinning | Client-side (`prompt@N` from the `x-tomato-prompt-version` header) | Gateway-side session pins | Keeps the gateway stateless |
| D16 | Revocation | Separate audited action; **block** by default; **redirect** opt-in with a migration note | Redirect by default; auto-revoke on promote | Revocation means "this version is wrong"; safe by default; no hidden rewriting of conversations |
| D17 | Cache | Exact layer (Redis) + semantic layer (pgvector); team-isolated; absolute TTL 1 h (0–7 d per team); versioned keys + `cache_epoch`; plain LFU at a per-team cap; exact vector scan over the matching rows | Sliding TTL; decayed LFU; delete-based purge | Correctness via keys, freshness via TTL; decay is unnecessary when TTL bounds lifetime |
| D18 | PII | Layered: global defaults always on (disabling is admin-only; every 12-digit number counts as Aadhaar) + per-team RE2 custom detectors + allow-list; rehydration on by default | Global only | Teams need their own IDs protected and false positives exempted; RE2 prevents ReDoS on the hot path |
| D19 | Traces | OpenTelemetry span trees in ClickHouse; agents propagate `traceparent`; redacted payloads on by default | Flat trace rows in Postgres | Agent debugging needs tool inputs/outputs; ClickHouse fits the event volume |
| D20 | Retention | 14 days hot in ClickHouse; at scale, cold storage (S3) for months per compliance policy | Keep everything hot | Hot storage cost vs audit and compliance needs |
| D21 | Eval gate | Optional per prompt; required for prompts marked `critical`; admin override with reason | Required everywhere; never | Safety where it matters without slowing trivial changes |
| D22 | Admin auth | Login with roles (viewer / editor / admin) | Single shared token | Audit trails need identities; risky actions need the admin role |
| D23 | Hosting | AWS EC2 + Docker Compose for the demo; ECS/MSK/RDS/ElastiCache as the documented production topology | PaaS; managed services in the demo | Real deployment practices within free credits; managed services would cost several times the budget |
| D24 | Provider keys | A small pool per provider, in configured order; a failing key is switched off or paused and the next one takes over (§8.4) | One key per provider; spreading load over keys | Survives a revoked key or an empty account without a fallback to another provider. It does not raise rate limits: providers count those per organisation |
| D25 | Autoscaling | Kubernetes files next to Compose (`infra/k8s`): gateways as a StatefulSet that scales on CPU, workers that scale on CPU, our own Caddy as the edge that spreads requests over ready pods (§21.3) | ECS autoscaling; a Deployment behind a Service; scaling on Kafka lag | Runs the same on a laptop and in any cloud. Each gateway keeps a disk for unsent usage events, a Service would send no work to new pods, and the workers' position is in Postgres, not in Kafka. The demo stays on D23 |
| D26 | Custom policies | A policy is data: a fixed order of models, or whole-number weights for cost, speed and quality, with a hard price limit and a wish for speed. One pure function orders the models for the gateway and for the preview (§8.5) | Rules by content or size of a request; a small language for rules | Covers what teams ask for, can be explained in one sentence, and cannot widen what a team may use or replace breaker, retries and fallback |
| D27 | Sealed key pools | Admins add keys in the admin app. They are locked there with a public key (X25519, AES-256-GCM) and only gateways can open them. Stored in Postgres only (§8.4) | One shared secret for both sides; a secrets manager | Someone who breaks into the admin app or copies the database cannot read a key. A cloud secrets manager would tie the platform to one cloud |
| D28 | Providers as configuration | OpenAI and Anthropic stay built in. An admin can add providers that speak OpenAI Chat Completions: off until checked, for chosen teams only, at a public https address (§7.1) | An adapter in code for each provider; plugins | Most new providers speak this format. One with a format of its own needs a real translation, which is code |
| D29 | A/B routing | A third kind of custom policy splits callers between two models. The side is a hash of policy and caller. Only requests that both models could serve count, and an outage does not change the side (§8.6) | A random choice per request; more than two sides; an automatic winner | A customer or an agent's tool loop never changes its model halfway, every gateway agrees without asking anybody, and the numbers compare like with like |
| D30 | Shadow traffic | After the answer, a copy of some requests goes to a candidate model and is only measured. One try, no queue, no influence on breakers, keys, times, budgets or dashboards, paid by the platform with hard limits (§8.7) | Copying before the answer; a queue; a model as judge | A copy must never harm real traffic. With two providers in the comparison a judge model would grade its own family |
| D31 | A fixed list of providers | Changes D28: an admin picks a provider from a list in our code (Groq, Mistral, DeepSeek). Address, models, abilities and prices come with it (§7.1) | Typing in any address, as D28 did; a plugin per provider | Companies that call themselves compatible still differ in small ways, and an address in our own code cannot be a trap. The price: a new company needs a small code change |
| D32 | Eval packs | Every prompt has one pack: its cases, its rule for passing and the models to test, imported as one file. The team that owns it pays, from a part of its budget. The gate only counts runs of that pack in its current revision. Stricter is free, weaker needs an admin (§14) | One data set for everybody; test code of each team in our repository; a separate eval service | A team can guard its prompt without a change to our code, the platform knows nothing about any team's business, and nobody can remove the case that fails in order to go live |

---

## 4. System overview

### 4.1 Synchronous path

![The path of one request through the gateway. Nine steps: auth, prompt, guardrails in, admit, cache, route, execute, guardrails out, finalize. Only four of them leave the process: admit asks Redis, cache asks Redis and Postgres, execute calls a provider, and finalize sends events to Kafka after the answer.](docs/diagrams/request-path.svg)

### 4.2 Asynchronous side

![What happens after the answer. Two loops run through Kafka. Spend loop: gateways send usage, the budget aggregator charges the team in Postgres and publishes allow or deny to every gateway. Config loop: a change in the admin app is saved in Postgres with an outbox row, the relay publishes it, and every gateway applies it in memory. Traces go through the trace sink to ClickHouse.](docs/diagrams/event-loops.svg)

Two loops run through Kafka:

- **Spend loop:** gateway emits usage → aggregator rates it and updates the ledger → on a balance crossing zero it publishes `allow`/`deny` → every gateway updates its in-memory flags within ~1 s.
- **Config loop:** admin change → Postgres transaction with an outbox row → relay → compacted `config.*` topic → every gateway applies it in memory. No redeploys.

### 4.3 Services

| Service | Role | Scales by |
|---|---|---|
| `apps/gateway` | Data plane: `/v1/chat/completions`, `/v1/models`, `/v1/traces`, `/api/eval/*`, `/healthz`, `/readyz`, `/metrics` | Replicas |
| `apps/admin` | Next.js admin UI, dashboard and control-plane API (`/api/admin/*`) | 1–2 replicas |
| `apps/worker` | One image, roles via `WORKER_ROLES`: `budget` (aggregator), `traces` (sink), `outbox` (relay) | Consumers per group, up to partition count |
| `apps/eval-runner` | BullMQ worker running eval jobs through the gateway | Workers × concurrency |
| `apps/refund-agent` | Mastra agent + chat page (reference app) | n/a |
| `apps/mcp-server` | Read-only MCP tools over the platform (bonus) | n/a |
| `apps/provider-standin` | Speaks both providers' wire formats with invented answers, for tests and keyless demos | n/a |
| `packages/analytics` | ClickHouse tables, writes and dashboard queries | |
| `packages/kafka` | Producer, group and broadcast consumers, topic definitions | |
| `packages/shared` | Zod schemas, OpenAI types, errors, PII detectors, rating function, event schemas | |
| `packages/db` | Drizzle schema, migrations, seed | |
| `packages/redis` | Client, Lua scripts, key builders | |

### 4.4 Data stores

| Store | Holds | Why this store |
|---|---|---|
| Postgres 16 + pgvector | Config (teams, keys, prompts, rate cards), outbox, ledger + consumer offsets, eval data, cache vectors, admin users, audit | Transactions for config and ledger; pgvector keeps the cache in one database |
| Redis 7, two servers | One for rate limits, spend counters, breakers, key states, latency samples and BullMQ (never evicts); one for the exact cache (evicts) | Sub-ms atomic operations. Separate, because a full cache must not push out a rate limit |
| Kafka | Usage events, trace events, config topics, retry/DLQ | Durable, partitioned, replayable fan-out |
| ClickHouse | Spans, payloads (redacted), rollups for the dashboard | Columnar analytics at event volume |
| S3 (production, not built) | Cold trace archive, large payloads | Cheap long-term retention |

---

## 5. Request lifecycle (hot path)

Each step is a plain async function over a `RequestContext` (trace id, team, key, body, redaction map, attempts, timings). Any step can end the request with an OpenAI-shaped error.

| # | Step | I/O | Can end with |
|---|---|---|---|
| 1 | **Start:** ULID trace id, deadline `AbortSignal`, zod validation with passthrough for unknown OpenAI fields | none | 400 |
| 2 | **Auth:** sha256 of the bearer key → in-memory key map (from `config.keys`) | none (warm) | 401 `invalid_api_key` |
| 3 | **Prompt resolve** (and compiling the output schema, so a broken one costs nothing): `prompt_id` / `prompt_id@N` + `variables` → rendered system message | none (warm) | 400 / 404 / 409 `prompt_version_revoked` |
| 4 | **Guardrails in:** PII redaction → typed placeholders; blocked-topic check | CPU | 400 `blocked_topic` |
| 5 | **Admit:** GCRA rate limit (one Redis Lua call); budget check, against the pushed balance in memory and the shared spend counter in the same call | 1 Redis RTT | 429 `rate_limit_exceeded` / 429 `budget_exceeded` |
| 6 | **Cache** (if cacheable): exact Redis lookup, then embedding + pgvector top-1. When nothing comparable is stored, the request does not wait for the embedding | 1 Redis + 1 PG (+ 1 HTTP + 1 PG when there is something to compare) | Cache hit → step 9 |
| 7 | **Route:** team policy → ordered `(provider, model)` list, minus open breakers | none | |
| 8 | **Execute:** per-provider bulkhead → attempt → retries with jittered backoff → fallback. Streams can only fall back before the first byte. Another key of the same provider is tried before a fallback | provider | 502/503/504 after all candidates fail |
| 9 | **Guardrails out:** JSON-schema validation + one repair (non-stream); PII rehydration (stream-safe) | CPU (+1 provider call on repair) | 502 `invalid_model_output` |
| 10 | **Settle:** shared spend counter and exact cache entry, written before the last byte so the caller's next request sees them | 1 Redis RTT | n/a |
| 11 | **Finalize** (never awaited): usage + trace events, metrics, the vector row of the cache | async | n/a |

**Off the hot path by design:** ledger updates, trace storage, vector writes, rollups, config propagation, evals.

**Backpressure and lifecycle:**

- **In-flight caps:** 1,000 per instance and 100 per team → 503 `overloaded` + `Retry-After: 1`.
- **Loop lag:** a gateway whose event loop is usually more than 30 ms late refuses new requests in the same way, and finishes those it has. Without it, three times the load it can carry made every caller wait up to 9 s; with it, two thirds were answered within about 1 s and the rest were told at once to try again (measured with `pnpm load spike`).
- **Per-provider bulkheads:** a slow provider can only exhaust its own concurrency slots.
- **Retry budget:** retries capped at 20% of calls per provider per instance, but at least 3 per 10 s so that they also work at low traffic.
- **Deadlines:** 45 s until the first byte (or the whole answer without streaming). A started stream may run as long as it keeps moving: 20 s without a new piece ends it. A client disconnect aborts the upstream call.
- **Stream backpressure:** wait for `drain` before pulling the next upstream chunk.
- **Graceful shutdown:** fail `/readyz`, stop accepting, drain in-flight requests (≤ 30 s), flush the event producer, exit.

---

## 6. API contract

### 6.1 Data plane

`POST /v1/chat/completions`, OpenAI-compatible:

- `Authorization: Bearer <team_api_key>`
- `stream: true` → SSE `data: {chunk}` events, final usage chunk when requested, then `data: [DONE]`
- `tools` / `tool_choice`, with tool-call deltas when streaming
- `model: "auto"` or any unknown model → routed by team policy; a known model goes first, then the policy order for fallback; `cheapest`, `fastest`, `best_quality` or a route name of the team picks that policy
- Extensions (all optional): `prompt_id`, `variables`, `response_format: {type: "json_schema", ...}`

**Response headers:**

| Header | Meaning |
|---|---|
| `x-tomato-provider` | Provider that served the response |
| `x-tomato-route` | Policy used, e.g. `search/fastest` |
| `x-tomato-cache` | `hit` / `miss` (also `miss` when the cache was not used) |
| `x-tomato-cache-reason` | Only when the cache was not used: `chaos`, `cache-off`, `personal-data`, `tools`, `temperature`, `attachments` or `no-question` |
| `x-tomato-fallback` | `true` if a provider other than the first candidate served it |
| `x-tomato-trace-id`, `x-request-id` | Trace id, on every answer. The second name is the one the OpenAI SDKs show as `_request_id` (§15.6) |
| `x-tomato-prompt-version` | Prompt version used (clients pin to it) |
| `x-tomato-prompt-redirected` | `true` when a revoked version was redirected |
| `x-tomato-credits` | Provisional cost of the request. On streams, where headers go out first, it is on the trace instead |

**Errors** use the OpenAI shape `{ "error": { "message", "type", "code" } }`, with the trace id added as `error.trace_id`:

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_request` / `blocked_topic` / `missing_prompt_variables` / `unsupported_parameter` / `unknown_chaos_provider` / `system_message_not_allowed` | Bad input or policy |
| 404 | `prompt_not_found` | Unknown prompt or version |
| 413 | `request_too_large` | Body above 4 MB |
| 401 | `invalid_api_key` | Missing, unknown or revoked key |
| 409 | `prompt_version_revoked` | Pinned version revoked in `block` mode (body includes `live_version`) |
| 429 | `rate_limit_exceeded` | GCRA limit hit; `Retry-After` = exact wait |
| 429 | `budget_exceeded` | Team on deny; message states the budget in ₹ and when it resets |
| 502 | `invalid_model_output` / `upstream_error` | Schema repair failed / provider error after all attempts |
| 503 | `overloaded` / `all_providers_unavailable` | Instance or team saturated / every candidate failed |
| 504 | `upstream_timeout` | Every candidate was too slow |

### 6.2 Test hooks (enabled when `EVAL_HOOKS_ENABLED=true`, which it is on the live deployment)

- `POST /api/eval/team` `{ rpm?, budget_inr?, blocked_topics? }` → `{ "api_key": "tmt_..." }`. Creates a team with one key; `budget_inr` becomes a monthly budget (converted to credits); `budget_inr: 0` starts on deny. An empty body works. Because anyone can call this, it is limited: 60 teams per minute and address, 5,000 a day, rpm ≤ 2,000, budget ≤ ₹1,000, 4,096 output tokens per answer, and a team ends after 7 days.
- `GET /api/eval/providers` → `{ "providers": ["openai", "anthropic"] }`, exactly the names the chaos header accepts.

### 6.3 Chaos header

`X-Tomato-Chaos: fail-provider=<name>` makes that provider fail **for this request only**:

- The named provider's attempt throws a synthetic 503 **before any network call** (no tokens, no charge).
- It is non-retryable for that provider, so the gateway moves straight to the next candidate.
- It is recorded on the attempt span (`chaos: true`) and sets `x-tomato-fallback: true` when that provider was the first choice. It counts on a breaker that only this team's chaos requests see, so the breaker can be shown opening and tests can't degrade real traffic.
- It bypasses the cache, and also applies to the schema repair call.
- Unknown name → 400; if no candidate remains → 503.

### 6.4 Control plane (admin)

`/api/admin/*` (session-authenticated, role-checked): teams (CRUD, routing policy, limits, PII rules, cache settings, purge cache), keys (create, shown once; revoke), budgets (limits, top-up), provider keys (state, switch back on), provider faults (for demos, end by themselves), prompts (create, add version, promote, rollback, revoke, un-revoke), evals (runs, results), eval packs (import with a preview, export, add, edit and retire a case, change the rule), continuing a run that stopped, dashboard queries, audit log.

---

## 7. Providers and the translation layer

```ts
interface ProviderAdapter {
  name: string; // openai, anthropic, mock or an added provider
  chat(req: ChatRequest, opts: { signal: AbortSignal }): Promise<ChatResult>;
  chatStream(req: ChatRequest, opts: { signal: AbortSignal }): AsyncIterable<ChatChunk>;
}
```

The internal format **is** OpenAI Chat Completions. The OpenAI adapter is close to passthrough (adds `stream_options.include_usage`, and sends `reasoning_effort: "none"` because current models only accept tools and temperature that way); the Anthropic adapter translates both ways. Each provider uses a shared keep-alive HTTP agent (no TLS handshake per request).

**Request mapping (OpenAI → Anthropic):** system messages → top-level `system` (joined) · `assistant.tool_calls` → `tool_use` blocks (`arguments` parsed; invalid JSON → 400) · `role: tool` → `user` message with `tool_result` blocks (consecutive results merged) · adjacent same-role messages merged (Anthropic requires alternation) · `parameters` → `input_schema` · `tool_choice` `auto`/`required`/named/`none` → `auto`/`any`/`tool`/`none` · `max_tokens` defaulted (required) · `response_format` → `output_config.format`, with keywords Claude refuses taken out and checked by us instead · `stop` → `stop_sequences` · `n > 1`, `logprobs` → 400 `unsupported_parameter`.

**Settings a model does not accept** (temperature on current Claude models, `stop` and penalties on GPT-6) are left out rather than refused, because the caller did not choose the model. `stop` is applied by the gateway itself; the others are listed on the trace as `tomato.dropped_params`.

**Response mapping:** text → `content` · `tool_use` → `tool_calls` (input re-serialised) · `stop_reason` `end_turn`/`max_tokens`/`tool_use` → `stop`/`length`/`tool_calls` · usage → `prompt_tokens`/`completion_tokens` (+ cached).

**Streaming state machine:** `message_start` → first chunk with `role` · `content_block_start(tool_use)` → `delta.tool_calls[{index, id, function:{name, arguments:""}}]` · `text_delta` → `delta.content` · `input_json_delta` → `delta.tool_calls[{index, function:{arguments}}]` · `message_delta` → `finish_reason` + usage chunk · `message_stop` → `[DONE]`. The adapter keeps its own tool-call index (Anthropic numbers all content blocks).

**Verification:** golden fixtures (recorded provider streams → expected OpenAI chunks) and contract tests that drive the gateway with the official `openai` SDK.

**Provider stand-in** (`apps/provider-standin`, on with `USE_STANDIN=true`): a separate server that speaks both wire formats, rejects what the real APIs reject, fails on command and keeps the requests it received, which is the proof for redaction. It was written from the providers' documentation, not from the adapters, so that it finds their mistakes. A small `mock` adapter inside the gateway remains for load tests; it is never listed by `/api/eval/providers`.

### 7.1 Providers from the admin app

![An admin adds a provider in the app: its key is tested before it is saved, each model passes a check before it is switched on, and only allowed teams can use it.](docs/diagrams/add-provider.svg)

Every list of providers and models comes from one `Catalogue` object: the built-in models plus those from the configuration. A change makes a new object, so a request sees one consistent list from start to end.

**From nothing to traffic:** pick a provider from the list → a key, which has to work → check its models → switch on → choose the teams.

**The list** is `packages/shared/src/provider-list.ts` (D31): address, names at the provider, abilities, prices, and how each company differs from OpenAI's format.

- **The code wins over the database.** `withList` lays the list over every stored provider, in the admin app and again in each gateway. A changed row or message can therefore never send a key or a prompt to another address. A model that is not on the list is off.
- **Small differences** are data: the name of the output limit, fields to leave out (`messages[].name`, `seed`, `parallel_tool_calls`), and fields that go with every request, such as the ones that switch reasoning off. Those are added last, so a caller cannot change them. A model that always thinks gets 2,048 tokens on top of the caller's limit, like Claude.
- **A provider added by address has no list to read them from,** so they are abilities of each model: "Switch reasoning off" (GPT-6 refuses tools without it), "Always thinks first" and "A tool call can be forced" (Claude Sonnet and Opus). The check of a model refuses an empty answer, and names the ability to change when a provider says no.
- **Adding** writes the provider, its models and one rate card in one transaction, all switched off. After a delete, the same provider can be added again under its old name, with new keys and new checks. Teams that had it on their list lose it, so nobody gets access back without a word.
- **When the list changes** in a new release, nothing changes by itself. The page offers new models and other prices, and after a changed format it marks the last check as outdated. A model that is no longer on the list is off. An admin may change price, quality and expected speed.
- **`CUSTOM_PROVIDERS=true`** also allows providers with an address that an admin types in. It is for tests only. Without it such a provider is off everywhere and can only be deleted.
- **Going back to a version without the list:** switch these providers off first. The old code does not send the extra fields, so DeepSeek would think and Groq would refuse some requests. The points below about addresses and names are for those.


- **The check** is a few tiny real calls by a gateway: a plain answer, a stream, a tool call, a JSON schema. An answer without token counts fails it, because it could not be charged. The result carries a fingerprint of what was tested. A model can only be switched on while that still matches its settings. At most 10 a minute, 16 tokens each (512 for a model that always thinks), 15 seconds in all, paid by the team `platform`. It leaves breakers, key states and measured times alone.
- **Who may use it:** a team without a list of its own gets the built-in providers and those that are open to all teams. A list means exactly that list. It can be changed on the page of the team and on the page of the provider. New providers start with chosen teams only. Otherwise a cheap new one would at once receive the prompts of every team on `cheapest`.
- **Prices** are rows in the rate card. A new price makes a new card in the same transaction, with every model of the last one, deleted ones too. A model without a price in the card of the request is never routed to.
- **Abilities:** a request with tools or a JSON schema only goes to models that can do it.
- **What is sent** leaves out what only OpenAI's own models understand. `max_tokens` or `max_completion_tokens` is a setting of the provider.
- **The address is hostile input.** An admin types it and the gateway then sends secrets there: https on port 443 only, no login or query, public addresses only. Checked when saved, before a connection pool is made, and at every new connection, because a name can change what it points to. Redirects are not followed. Errors, answers and stream lines have a size limit. A new address switches the provider off and deletes its keys.
- **Nothing is deleted for good,** because charges, traces and the audit log point to it. The name of a model is never given to another one.

---

## 8. Routing and resilience

### 8.1 Policy

Each team has a default policy and may add named routes, stored as JSON (`{"default": "cheapest", "routes": {"chat": "fastest"}}`). A caller picks a route with the `model` name:

| Policy | Ordering |
|---|---|
| `cheapest` | Blended price from the rate card |
| `fastest` | Rolling p50 TTFB per provider/model (Redis samples of the last 10 minutes, streams and full answers apart; table default until samples exist; 5% of requests try a model nobody measured lately) |
| `best_quality` | `quality_rank` from the model table |

A team can also choose a custom policy (§8.5).

The output is an ordered list of `(provider, model)`: the best model of each provider first, then the others, so that one provider alone still has a second model to offer. Teams may restrict allowed providers (data residency).

### 8.2 Retries and fallback

- Retryable: 429, 5xx, timeouts, network errors. Another 4xx means the request itself is bad: the next provider may still accept it, otherwise it is returned to the caller. It never counts against the provider.
- A provider's rejection of **our key** (401, no credit) is never the caller's error: another key or provider takes over (§8.4).
- Up to 2 retries per provider: exponential backoff (base 200 ms, ×2, cap 2 s) with full jitter, within the retry budget.
- Timeouts: 20 s per non-stream attempt, 8 s to first byte for streams, 45 s in total before the first byte.
- Then fall back to the next candidate.
- **Streaming caveat:** response headers are held until the first upstream chunk. Before that, failures fall back silently; after the first byte reaches the client, a failure ends the stream with an error chunk (no fallback). This is an inherent trade-off of streaming.

### 8.3 Circuit breaker (per provider, shared by all replicas)

![Fallback and the circuit breaker. Calls go to Anthropic while the breaker is closed. When five of eight calls fail within 30 seconds, it opens and calls go to OpenAI at once. After 20 seconds two test calls go through. If one works, the breaker closes.](docs/diagrams/circuit-breaker.svg)

State in Redis (`cb:{provider}`), read through a 1 s in-memory snapshot:

- **closed → open:** ≥ 5 failures in a 30 s window **and** error rate ≥ 50% with at least 8 calls.
- **open → half-open:** after a 20 s cooldown; 2 probe slots taken atomically.
- **half-open → closed** on probe success; **→ open** on probe failure.
- If every candidate is open, try the one that opened longest ago rather than failing outright.
- Breaker thresholds and retry settings are **platform-wide per provider**: breaker state is a fact about the provider, not the team.
- Chaos failures, caller errors and callers who hang up are never recorded.
- When Redis is down, every gateway runs the same rules on its own numbers.

### 8.4 Provider key pool

![A provider has three keys tried in order: when key 1 is refused, key 2 takes over in the same request, and another provider answers only when no key is left.](docs/diagrams/key-pool.svg)

Each provider has one or more platform keys, in order. The first usable key is always taken; the others are spares. They come from two places:

1. **The admin app,** in the order the admin chose. Tried first.
2. **The server's settings:** `OPENAI_API_KEYS="key-1|org-a,key-2|org-b"`. The last spares. The admin app shows their labels and cannot change them.

**How a key gets there.** The admin app has a public key and locks what is typed in. The locked text is bound to the provider, the row and the address, so it does not open anywhere else. It is stored in Postgres and nowhere else: Kafka carries only id, label, organisation, position and state. A gateway that hears of a key it does not have reads the locked text from Postgres and opens it with the private key. If that read fails, the known keys go on and the next reconcile tries again. A key that is paused or removed is dropped at once, and removing it overwrites the locked text. Without a key pair (`PROVIDER_KEYS_PUBLIC`, `PROVIDER_KEYS_PRIVATE`) only the settings are used, as before.

| The provider says | What happens |
|---|---|
| 401, or 403 about the key | The key is switched **off** until an admin switches it back on. If it is the only usable one it is paused for 60 s instead, because nobody may be there to press the button |
| No credit, spend cap reached | All keys of that organisation pause for 5 minutes |
| 429 | All keys of that organisation pause for the `Retry-After` time (at most 60 s) |

The next usable key takes over within the same request, without a new attempt on another provider. The state lives in Redis, so all gateways agree within about a second, and it raises an alert on the dashboard. Only when no key is left does the provider count as failing, which feeds the breaker and starts the fallback. Keys never appear in logs, traces or Redis: they go by a label like `openai-1-3f9a` (settings) or `openai-9G5FAV-3f9a` (admin app). Some providers repeat the key in an error, so the key and every part of it with 8 or more characters are cut out of provider errors before anything else sees them.

**What this does not do:** providers count rate limits per organisation. Two keys of one organisation share the same limit, so a pool adds safety, not throughput. More throughput needs a second organisation or a higher tier.

### 8.5 Custom policies

![One request passes through a team's policy, which picks the model by a fixed order, by a weighted mix of cost, speed and quality, or under a price limit, and moves on to the next model when one fails.](docs/diagrams/policy-routing.svg)

An editor or admin makes one, and any team can use it as its default or on a named route. A caller cannot name one: `model: "auto"` and every unknown name keep their meaning.

| Kind | Order |
|---|---|
| Fixed order | Exactly as written, 1 to 10 models |
| Weighted | `cost = cheapest price / price`, `speed = fastest time / time`, `quality = rank / best rank`, each 0 to 1 among the models left after the limits. The weights add up to 100. Ties go to the higher rank, then to the name, so every gateway gets the same order |

- **`max_usd_per_m`** is hard, for 3 input tokens to 1 output token. **`max_first_byte_ms`** is a wish: if no model meets it, it is ignored for that request and the `route` span says so.
- **`others`** (off for a new policy) adds every other model the team may use, cheapest first, after the policy's own. Without it a policy can be tied to one provider, and the preview warns about that. The preview is for one team, first the one that uses the policy: the list of allowed providers decides which models are left.
- **A caller who names a model** gets it first, whatever the policy's price limit says, as with the standard policies. The limit is for models that the policy chooses.
- The best-of-each-provider rule of §8.1 does not apply: the written order is kept.
- A policy that a gateway does not know yet never fails a request. It uses `cheapest` and says so in the log and on the span.
- The cache key holds the policy's id and revision, so an edited policy starts without old answers.
- **Going back to a version without custom policies:** such a team is still answered, but in the order of `fastest`. Give these teams a standard policy first. A team that lists only added providers has no model there. For an A/B test between two cheap models this is expensive: in a try the same requests cost 28 times more.
- A policy in use cannot be deleted, and one that no model can satisfy cannot be saved.

### 8.6 A/B routing

![An A/B test between two models. Ninety percent of the customers stay on the old model and ten percent get the new one. The side is a hash of the policy and the customer, so a customer never changes sides and every gateway agrees.](docs/diagrams/ab-test.svg)

A policy of the kind `split` has two models and two whole percentages. A team uses it like any other policy, and callers change nothing.

- **The side** is `sha256(policy id, unit) % 10000`, compared with the share. `unit` is the `X-Tomato-User` header, else `user` in the body, else the trace id. So a caller stays on its side on every gateway, a new share moves callers one way only, and two tests split independently. The unit is used for this and never stored for it. **A team that wants a customer to keep one model over several turns has to send `X-Tomato-User`.** The refund agent sends its conversation id.
- **The order:** the model of the side, then the other one, then all others if the policy says so. Retries, breaker, keys and fallback work as always.
- **Only fair requests count.** Both models must be allowed for the team, have a key and a price, and be able to do what the request needs. Others are routed in the order of the list and are not part of the comparison. Otherwise all requests with tools could land on one side.
- **An outage does not change the side.** The request counts on its side as answered by another model, or an unreliable model would look better than it is.
- **The cache** keeps the sides apart, and only stores what the side's own model answered.
- **The comparison** belongs to one version of the policy. A new share or model starts a new version, a new name does not. It shows requests, failures, fallbacks, cache hits, p50 and p95, tokens and cost. Speed, tokens and cost count only what the side's own model answered without the cache. It names no winner: whether the answers are good needs an eval run.
- One button ends the test and turns the policy into a fixed order, with one model for everyone. Another starts the next test. People see tests 1, 2, 3, each with its own winner. That comes from the audit log, because the end of a test uses up a version as well.

### 8.7 Shadow traffic

![Shadow traffic. The customer gets the whole answer from the real model first. Only then a copy of the request, without personal data, goes to the candidate. A slow or failed copy changes nothing for anybody.](docs/diagrams/shadow-traffic.svg)

An admin starts a test for one team: a candidate model, a share, a daily limit and an end within 7 days. It travels in the team's own configuration message, so it is live in about a second. One running test per team, and never for teams of the test hook.

**The rule above all others: a copy must never harm real traffic.**

- **When:** after the caller has the whole answer. Copied are answers with status 200 from a provider, text only, under 256 KB, not from the cache, without the chaos header, and not by the candidate itself.
- **What:** the request as the real provider got it, with placeholders in place of personal data. The copy has no way to the real values. A proposed tool call is compared by name and never run.
- **How:** in the same mode as the real one, with one try. It reports to no breaker, retry budget, key state or latency sample. Otherwise a bad candidate would open the breaker for everyone and change the order of `fastest`.
- **Left out and counted as skipped** when 10 copies are running on this gateway, its event loop is behind, it is stopping, Redis is away, or the candidate's provider has a breaker that is not closed, a simulated outage, no usable key, a rate limit in the last minute or half of its calls in use. There is no queue.
- **Who pays:** the team `platform`, with a usage event of its own. Two limits: the daily limit of the test, and half of the daily cap that the platform shares with all normal teams. Without the second one, copies could use up that cap and real teams would be refused.
- **Where data goes:** a team with an explicit list of allowed providers is only copied to those. This is checked when the test starts and again for every copy. A team without a list can also be copied to a provider that is open to chosen teams only, because an admin confirms exactly this team and this company.
- **Results** are a row of their own in `shadow_results`, never in `requests` and never a stored span. The page of the trace puts them into the tree after the real answer. The report compares time, tokens, cost, valid JSON and called tools.
- **Quality is judged by people.** "Compare answers" shows both answers without names, in an order the server picks for each pair and person. The names come after the vote, and the next pair follows by itself.
- **The daily limit** can be passed by what the running copies cost, at most 10 per gateway. A copy that is too slow is charged on an estimate.
- **During a deploy** an old worker drops what it does not know: the side of an A/B test and the results of copies are missing for these seconds. Usage and traces are not. An old gateway that meets a policy of the kind `split` still answers, but orders the models in its own way.

---

## 9. Rate limiting

**Algorithm: GCRA (Generic Cell Rate Algorithm),** a token bucket stored as one timestamp per key.

```
T    = 60000 / rpm            # ms between requests at the steady rate
tau  = (burst - 1) × T        # allowed burst
now  = redis TIME             # one clock for all replicas
tat  = max(stored_tat, now)
start, count = stored minute  # begins with the first request, starts again after 60 s
wait = tat - now - tau
if count >= burst: wait = max(wait, start + 60000 - now)
if wait > 0: reject, Retry-After = wait
else:        store tat + T, start, count + 1
```

- **`burst = rpm`**, so "rpm 5: five pass, the sixth gets 429" holds exactly.
- **Why the extra count:** the bucket alone refills while calls are running. At rpm 5 and 3 s per call, a sixth call within the same minute would pass, which is not what "5 per minute" says. **Why not only the count:** that is a fixed window, which lets twice the limit through at the edge of two minutes. The bucket stops that.
- Configurable **per team** (default) and **per key** (override); the eval hook's `rpm` sets the team default.
- Optional **tokens-per-minute per team** with the bucket alone (cost = estimated tokens).
- **Worst case:** never more than rpm requests in a minute that starts with a request, and after a full burst the next minute's burst is spread out by the bucket.
- **Why not the alternatives:** fixed windows allow 2× within two seconds at the boundary; a sliding-window counter has the same ~2× adversarial worst case with an approximation on top; a sliding-window log is exact but stores every request (memory grows with the limit).
- **Redis unavailable:** fall back to a local per-instance limiter (rpm ÷ instance count). Approximate, but bounded.

---

## 10. Budgets, credits and billing

### 10.1 Unit: credits

- **1 credit = ₹0.001.** The ledger counts in **thousandths of a credit** with integer maths: a request for ₹0.0013 would otherwise round up to 2 credits, 54% too much.
- Credits price everything the platform does (LLM tokens, embeddings, judge calls) in one unit; provider price, FX or markup changes ship as a new rate card.
- **₹ on every contract surface:** `budget_inr` in; traces carry `cost_inr` and `cost_credits`; 429 messages, eval results and the dashboard show ₹ first.

### 10.2 Rate cards

There is no single token→credit ratio (output costs more than input; models differ by 10–50×; cached input is discounted). Per model, per pricing version:

```
millicredits = ceil((input × r_in + output × r_out + cached × r_cached + cache_write × r_write) / 1,000,000)
r = provider USD per 1M tokens × FX (frozen in the version) × 1,000,000 × (1 + markup)
```

Pricing versions carry `effective_from`; the event timestamp selects the version, so repricing is a deterministic replay. Markup defaults to 0. A price from the admin app copies the newest card with all its models, under a lock, so that two changes at the same moment both survive.

### 10.3 Metering → rating → charging

| Stage | Owner | Output |
|---|---|---|
| Metering | Gateway | Raw usage per attempt (input/output/cached tokens, model, provider, status, timestamp) |
| Rating | Budget aggregator (authoritative) | Credits from the matching rate card |
| Charging | Budget aggregator | Ledger entries; allow/deny transitions |

The gateway also computes a **provisional** cost with the same pure function from `packages/shared` (for the `x-tomato-credits` header, live traces and the local accumulator). The ledger uses only the aggregator's number.

**Charging rules:** successful requests are charged actual tokens; failed attempts that consumed tokens (e.g. a stream that broke before fallback) are charged; attempts that failed before any tokens are not; cached input is charged at the provider's discounted rate; our own cache hits cost 0; client disconnects are charged partial usage (estimated from characters when no usage was reported, flagged `usage_estimated`); chaos failures are free.

### 10.4 Enforcement: optimistic admission

![Budgets work like a toll gate. While the team has credit, the gate is open and nobody waits. Every answer lowers the balance. At zero the next request gets error 429 with the time of the reset. What is still running may finish, and what it costs extra is carried over as debt.](docs/diagrams/budget-gate.svg)

Modelled on electronic toll gates: the gate checks a locally held list and opens; the debit happens asynchronously.

```
balance > 0 → allow
balance ≤ 0 → deny    (429 budget_exceeded)
```

The balance is known from three sources, and any of them can refuse:

1. **The ledger's balance,** pushed over Kafka into memory. Exact, 1 to 2 s old.
2. **A shared spend counter** per team and period in Redis, read in the same Lua call as the rate limit, so it costs no extra round trip. Every request adds its cost before its last byte, so the caller's next request already sees it, on any gateway.
3. **What this gateway spent** since the last pushed balance, for when Redis and Kafka are down.

- The aggregator consumes `gateway.usage` (partitioned by `team_id`, so **one consumer owns each team's balance**: no locks, no hot keys), updates balances, and publishes to `config.budget-status` when a team changes between allow and deny, gets a new grant, or comes close to its limit; a timer repeats recent states in case a publish was lost.
- **Overshoot is bounded by what is in flight:** requests that started before the budget ran out finish. At most 100 run at once per team, fewer with a lower rpm.
- **Overshoot is recovered as debt** carried into the next period (§10.6).
- **Kafka or aggregator down:** each flag carries a balance snapshot; every gateway adds its own provisional spend for that team since the snapshot and denies locally when it reaches zero. With Redis down as well, overshoot grows with the number of gateways, stays bounded by rate limits and is recovered later.
- **Why not synchronous reserve/settle:** output length is unknown at request time, so reservations must hold the worst case (`max_tokens`), refusing teams that still have money; every request would pay a Redis round trip; a busy team becomes a hot key; and a Redis outage would force a choice between failing closed and not enforcing at all.

### 10.5 Aggregator

Per event: dedupe by `event_id` (made by the gateway; the trace id can come from the caller, who could repeat it to get free usage) → period from the event timestamp (not arrival time) → update in-memory balances (credits and tokens, daily and monthly) → persist in batches (~200 events or 1 s) **with the consumed Kafka offsets in the same Postgres transaction** (effectively exactly-once) → publish a flag on a zero crossing.

### 10.6 Debt and top-ups

- A balance below zero at period end is **carried forward**: the next period opens at `limit − debt` (daily and monthly).
- Recorded as ledger entries (`close_period`, `carry_forward`, `top_up`, `limit_change`), never as a mutable field.
- **Admin actions:** change limit (all future periods) and **top-up** (one-off credits for the current period). A top-up pays off debt first by arithmetic and can trigger a deny → allow transition.

### 10.7 Billing safety: no unbilled usage

![The gateway sends the answer first, then the charge travels through Kafka to the worker, which saves the ledger line, the balance and its place in Kafka in one transaction, so every charge is counted once.](docs/diagrams/billing-safety.svg)

- **Usage** (~300 bytes, billing) and **traces** (KBs, observability) go to **separate topics**; only traces may ever be dropped or sampled.
- Producer: `acks=all`, idempotent, small batching window.
- When Kafka is slow or down, usage events overflow from memory to a **local append-only disk spool** and are replayed when Kafka returns (duplicates are harmless thanks to dedupe).
- **Reconciliation:** every hour a job compares each open balance with the ledger lines it was built from, and raises an alert on any difference. The daily comparison with the providers' own usage reports is prepared (the comparison is written and tested), but **fetching those reports is not built**: the APIs need a provider admin key.
- Remaining exposure: a hard crash loses events still in the producer's batching window (~10 ms). Writing every usage event to the spool first is the documented option if that ever matters.
- Two **global daily ₹ caps**, one for teams from the eval hook and one for all other teams, so that a flood of test teams cannot stop the real ones.

---

## 11. Guardrails

### 11.1 PII redaction

![Personal data stays inside. A phone number in the message becomes a placeholder before any provider or log sees it. The link between the two lives only in the memory of this one request. The real number goes back into the answer for the caller.](docs/diagrams/redaction.svg)

**Detectors (always on):** Indian phone (`+91`/`0` prefixes, 10 digits starting 6–9) · email · **Aadhaar** (any 12 digits, plain or in groups of four; the **Verhoeff checksum** decides whether it is also found right next to other numbers) · **PAN** (`[A-Z]{5}[0-9]{4}[A-Z]`). Devanagari and full-width digits count as digits, and ten dictated Hindi digit words ("नौ आठ सात …") as a phone number.

Made-up Aadhaar numbers fail the checksum nine times in ten. Requiring it would have let most test numbers, and typos of real ones, reach the provider, so an unverified 12-digit number is redacted as well. The price is a false positive on other 12-digit numbers, which the caller does not notice because the value is put back into the answer.

**Per-team configuration:**

| Setting | Who | Notes |
|---|---|---|
| Custom detectors (regex + label, e.g. `EMPLOYEE_ID`) | Editor | Run on **RE2** (linear time, no catastrophic backtracking); compiled and test-run with a time budget on save; ≤ 10 per team, ≤ 200 chars each |
| Allow-list (exact strings or patterns never redacted, e.g. the public support number) | Editor | ≤ 10 per team; a pattern that matches ordinary personal data, like `.*`, is refused |
| Disable a default detector | **Admin only**, reason required, audited | |

**Pipeline per message:** fixed detector order (Aadhaar → PAN → phone → email → custom) → overlapping matches resolved by longest match, then detector order → allow-listed matches dropped → typed placeholders (`[PHONE_1]`) → per-type counts on the trace.

Applied to messages, tool calls and results, refusals, links to pictures, prompt variables, and the descriptions and listed values of tools and schemas. The trace sink and the log serializer run the detectors again. The placeholder → value map lives only in request memory.

**Rehydration** (on by default, per-team flag): placeholders in `content` and `tool_calls[].function.arguments` are replaced with the original values in the response to the caller. While streaming, text after an unclosed `[` is held back (up to the longest placeholder) so a placeholder split across chunks is still replaced. Rehydrated values are never stored or cached.

**A note for the model:** when something was replaced, one system message after the caller's own says that such a text stands for a real value. Without it, models told customers that their phone number was "a placeholder that nobody filled in". Requests without personal data are sent unchanged.

### 11.2 Blocked topics

Per-team list (also settable through the eval hook). Normalised phrase match on user messages, with plurals and a short list of close words for common topics ("politics" also stops "who should I vote for") → 400 `blocked_topic` with a clear message, and a trace. It is a keyword policy: a question that uses none of the words gets through. A classifier is future work.

### 11.3 JSON-schema output

When `response_format` is `json_schema` (or the team policy sets a schema): validate the output with ajv, on the real values and not the placeholders; on failure make **one repair call** with the validation errors appended; then return valid JSON or 502 `invalid_model_output`. Repair applies to non-streaming requests; streaming responses are validated at the end and the result reported on the trace.

---

## 12. Semantic cache

### 12.1 Eligibility

Cacheable only when temperature is ≤ 0.3 or not sent, there are no tools and no pictures, no PII was detected in the question, no chaos header is set, and the team has the cache enabled. Never stored: errors, truncated answers (`finish_reason: length`), schema-invalid or repaired outputs, answers that contain PII, and **answers from a fallback model**, which would live on under the name of the model that was asked for.

A request without a temperature counts as cacheable because most callers never send one, and a platform where a repeated question never hits would be no cache at all. `CACHE_MISSING_TEMPERATURE=false` turns that off.

### 12.2 Lookup

![The cache in two layers. The same question comes straight from Redis. The same question in other words is found by meaning in Postgres. A question that only looks similar, with another number in it, is never answered from the cache and goes to a model.](docs/diagrams/semantic-cache.svg)

```
scope = cache_epoch, prompt_id@version, system_hash, route (with the model or policy asked for, and the side of an A/B test),
        context_hash (earlier turns), params_hash (temperature, max_tokens, response_format, stop, …)
key   = sha256(team_id, scope, the question exactly as written)

L1 exact (Redis):   GET cache:x:{team}:<key>                      → hit (~1 ms)
L2 semantic:        embed the question text (500 ms timeout)
                    WHERE team_id, every part of the scope and guard_tokens match
                      AND expires_at > now()
                    ORDER BY cosine distance LIMIT 1
                    hit if similarity ≥ threshold (default 0.90, per team)
                    questions < 40 chars also need the same words
                    indented text and code need the exact same text
miss → provider → exact entry before the last byte, vector row in the background
```

**Guard tokens** are the parts of a question that change its answer while hardly moving its embedding: numbers, signs (`+ - * / < >`, currency), negations and opposites ("before"/"after", "nahi"). They must be equal. "Can I return it after 7 days?" and "… after 10 days?" are nearly the same vector and never share an answer.

**Look-alikes** are refused as well, because real embeddings put them above 0.90: words that trade places ("from Mumbai to Nagpur", "from Nagpur to Mumbai"), one word exchanged in the same sentence ("the train to Goa", "the bus to Goa"), and the same names in other roles ("Indians travelling to Japan", "Japanese travelling to India"). The threshold of 0.90 was tried on 240 pairs of questions with `text-embedding-3-small`: 24 of 110 paraphrases hit and none of 130 different ones. At 0.95, the first default, it was 4 and none. The closest different pair that passes the rules is at 0.853. The last rule was written after these pairs were seen, so `pnpm cache:pairs` tries it on new ones.

Streaming hits are replayed as SSE chunks. `system_hash` covers the final system text (rendered registry prompt plus any client system message).

### 12.3 Team isolation (three independent layers)

1. `team_id` is inside the exact-cache key hash.
2. Every vector query filters `team_id = $1`.
3. Before serving, code asserts `row.team_id === ctx.team.id`; a mismatch is refused and logged as a security event.

**No approximate index.** The first design had an HNSW index. Measured with many teams in one table, a filtered HNSW search collected its 40 nearest rows over all teams, filtered them by team and was often left with none. An ordinary index on the filter columns finds a team's comparable rows, and the distance is computed exactly for those: about 5 microseconds a row. At most 1,000 rows are compared (`CACHE_MAX_ENTRIES_PER_SCOPE`); the worker keeps the most used ones of each group and drops the rest. With 50,000 entries of one team, `pnpm load bigdata` measured 15 to 28 ms for a lookup, and 200 ms before this limit and before the index covered the guard tokens. For more than that the next step is a partition per team with its own HNSW index, or pgvector's iterative scan.

### 12.4 Freshness and invalidation

| What changed | Handling |
|---|---|
| Prompt version | Automatic miss (version in the key); old entries become valid again on rollback |
| System prompt text / variables | Automatic miss (hash in the key) |
| Model or route | Automatic miss. Answers from a fallback are never stored |
| Admin purge | Bump the team's `cache_epoch` (O(1), instant on every gateway, no race with in-flight writes); for incidents, "Purge all caches" bumps the global epoch, with a required reason |
| Real-world facts changed | Only TTL can catch this |

- **TTL:** absolute from creation; default 1 hour, per team 0 (off) to 7 days. Sliding TTL is rejected because it would keep the most popular answers alive forever.
- **Eviction** only at a per-team cap (e.g. 50k entries): Redis L1 uses `maxmemory-policy volatile-lfu`; for L2 a cleanup job deletes expired rows, then the lowest `hit_count` rows (oldest first on ties) for teams over the cap. `hit_count` is updated asynchronously in batches. No decay is needed because TTL bounds every entry's lifetime.
- **Metrics:** hit rate per team → dashboard tile, over requests that could have used the cache.

Note: tool-using requests (such as the refund agent's) are never cached, by design.

---

## 13. Prompt registry

### 13.1 Model

```
prompts          id, name (unique), description, live_version, revision,
                 revoked_versions, critical (bool), created_at
prompt_versions  prompt_id, version, template, variables[], sha256, notes,
                 created_by, created_at                      PK(prompt_id, version), immutable
prompt_events    id, prompt_id, action (create|promote|rollback|revoke|unrevoke),
                 from_version, to_version, mode, migration_note, actor, reason, eval_run_id, at
config_outbox    id, topic, key, payload, created_at, published_at
```

An agent is **prompt + routing + tools + loop**. Changing behaviour means promoting a prompt version (no redeploy of the app); changing tools or code is a normal app deploy. Example: team `refund-agent` uses prompt `refund-resolution`.

### 13.2 Write path

- **Add version:** a new immutable row; version number assigned inside a transaction (unique constraint as backstop); **not live**.
- **Promote:** one transaction: `UPDATE prompts SET live_version = $v, revision = revision + 1 WHERE id = $id AND revision = $expected` (409 on conflict) + `prompt_events` row + **outbox row**.
- **Rollback:** promote the version that was live before (same path, no eval gate). A second rollback goes one more step back.
- **Transactional outbox:** the change and its announcement commit together; the relay publishes outbox rows to Kafka (at least once; consumers dedupe by revision).

### 13.3 Propagation and resolution

![A new prompt version goes live without a deploy. Promoting version 3 moves the live pointer and writes a message to the outbox in one Postgres transaction. The relay sends it to Kafka, and every gateway swaps the version in memory within about a second. A rollback takes the same path.](docs/diagrams/prompt-release.svg)

- Compacted topic `config.prompts`, keyed by `prompt_id`; events carry the template inline.
- Each gateway reads every partition (broadcast). On boot it loads everything from Postgres, so it can start while Kafka is down, and then follows the topic; it applies an event only if its `revision` is newer; every 60 s it reads the state from Postgres again.
- `name` → in-memory live map; `name@N` → immutable version cache (one Postgres read on a miss, then cached indefinitely). **No network I/O per request.**
- Rendering is strict `{{var}}` substitution (no logic); missing or unknown variables → 400 listing them.
- **Consistency window:** ~100 ms–1 s; 60 s worst case if the bus is down.

### 13.4 Client system messages

The gateway's clients are team services, so OpenAI-style `system` messages must be accepted. With `prompt_id` **and** a client system message, the default is to **merge** (registry prompt first); a per-team `registry_only` flag rejects client system messages for strict governance.

### 13.5 Pinning

![An old chat stays on prompt version 1 while a new chat gets version 2; if version 1 is blocked the old chat gets 409 and starts again, or it is redirected to version 2 with a note about what changed.](docs/diagrams/prompt-pinning.svg)

Every turn of a conversation re-sends `prompt_id`. To keep a conversation on one version, clients pin: the first turn uses `name`, the response header returns the version, later turns send `name@N`. New conversations pick up the live version. The gateway holds no session state.

### 13.6 Versions and revocation

| State | Served for `name` | Served for `name@N` |
|---|---|---|
| live (exactly one) | yes | yes |
| available | no | yes |
| revoked | no | no, see mode |

- Promoting **never** revokes older versions (pinned sessions, evals and rollback need them).
- **Revoke** is a separate, audited action with a reason; the promote dialog offers "promote and revoke the previous live version".
- **`block` (default):** 409 `prompt_version_revoked` with `live_version`; a well-behaved client summarises the conversation and restarts on the live version.
- **`redirect` (opt-in, requires a migration note):** the live version is served; on every redirected turn (the gateway keeps no session, so it cannot know which one is the first) the admin-authored note (e.g. "the refund window is now 10 days; earlier statements about 7 days are superseded") is inserted before the latest user message; headers flag the redirect.
- The live version can't be revoked; a revoked version can't be promoted without an audited un-revoke.
- A redirect changes the prompt prefix, so it costs one provider prompt-cache miss for that conversation (metered correctly).
- **Why block by default:** revocation means the version is wrong; continuing a conversation built on wrong instructions risks the model anchoring on or silently contradicting earlier answers. Redirect is the better experience only when someone has written down what changed.

---

## 14. Evals

### 14.1 Eval packs

One prompt has one **eval pack**: its cases, its rule for passing and the models to test. A team writes it as one file and imports it. Nothing about a team is in our code.

```json
{
  "prompt": "ticket-triage",
  "team": "support",
  "critical": true,
  "pass": {"min_accuracy": 0.9, "tolerance": 0.02},
  "models": ["gpt-6-luna", "claude-haiku-5-5"],
  "auto_run": true,
  "cases": [
    {"name": "late-delivery", "must_pass": true, "messages": [{"role": "user", "content": "My parcel is five days late, where is it?"}], "variables": {"brand": "Tomato"}, "expect": {"json_fields": {"category": "delivery"}, "must_not_match": ["refund issued"]}},
    {"name": "looks-up-the-order", "must_pass": true, "messages": [{"role": "user", "content": "Where is order ORD-10001?"}], "variables": {"brand": "Tomato"}, "tool_results": [{"tool": "get_order", "when": {"order_id": "ORD-10001"}, "result": {"status": "in_transit"}}], "expect": {"tools_called": ["get_order"], "tools_forbidden": ["issue_refund"]}}
  ],
  "tools": [
    {"type": "function", "function": {"name": "get_order", "description": "Looks up an order", "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]}}},
    {"type": "function", "function": {"name": "issue_refund", "description": "Refunds an order", "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]}}}
  ]
}
```

A case passes when all its checks pass:

| Check | Passes when |
|---|---|
| `equals` | The answer is this text. Case and outer spaces do not matter |
| `must_match`, `must_not_match` | The words are there, or not there. `{"pattern": "..."}` instead of words is a pattern |
| `json_schema`, `json_fields` | The answer is valid JSON for this schema, or has these values. `a.b` is a field inside another one |
| `tools_called`, `tools_forbidden` | These tools were called in this order, or never |
| `rubric` | A model of the other provider says so |

- **Tools are never called.** The pack says what they return: the first entry of `tool_results` whose `when` fits the arguments. A call without one gets an error as its result, and the run says so.
- **Patterns run on RE2,** also those inside a JSON schema, so none can hang the runner. Schemas are compiled when the pack is saved.
- **Import is all or nothing.** A file with mistakes changes nothing, and the answer names the place of each one. A preview shows what would change. Limits: 100 cases, 20 messages and 20,000 characters per case, 20 tools, 4 models, 6 steps.
- **Personal data:** our own detectors read every new case. If they find something, the person has to confirm that it is made up.

### 14.2 The gate

![The eval gate. A new version of a critical prompt runs through the test cases of its team. If a case that must pass fails, the version is not promoted and the page names the case. When all pass and the accuracy is as good as before, the version goes live.](docs/diagrams/eval-gate.svg)

Checked in the control plane at the moment of promotion, and nowhere else. A gateway only learns which version is live, as before.

- **Needed:** a finished run of the prompt's own pack, in its current revision, with the candidate and the live version, on every model of the pack. The newest result of each model counts.
- **Rule:** every `must_pass` case passes, accuracy is at least `min_accuracy`, and it is not worse than the live version by more than `tolerance`. A refusal names the cases that failed.
- **`critical`** switches it on. It needs a pack with at least one `must_pass` case. A critical prompt without a pack stays closed.
- **Stricter is free, weaker needs an admin and a reason.** On a critical prompt an editor may add cases, mark more of them and raise the limit. Removing or changing a case, taking a mark away, lowering a limit, removing a model, changing the tools or switching the gate off is a 403.
- **Two ways around it,** both as before: an admin passes over it with a reason, and a rollback returns to a version that was live already. The first version of a new prompt can also be made live when the prompt is created.
- **Not covered:** an editor may add easy cases, which raises the accuracy. Cases that must pass are the protection against that, not the percentage.

### 14.3 Runs

- **Fixed at the start:** the revision, the ids of the cases and the tools. A case never changes. An edit adds a row and retires the old one, so a running run is not touched and an old run still shows what was asked.
- **Path:** a BullMQ job. The runner calls the gateway with the key of the `eval-runner` team, a pinned model and `prompt_id@N`. An answer from a fallback model is an error of the case, not a result.
- **`auto_run`:** a new version writes its run in the same transaction, against the live version. At most 10 per prompt and day, and one for each version and revision.
- **State** is in Postgres and Redis only. Results are stored one by one, so any eval runner continues where another one stopped. A run whose job was lost is found again within two minutes. When Postgres is away for a moment, the run waits 2 and then 10 seconds and goes on by itself. After that it stops, and "Continue the run" asks only the rest.
- **Two players.** The generic one plays the packs of all teams. The refund rules are a second one in a folder of its own (`apps/eval-runner/src/players/support-agent`), with the 24 conversations from before. A test fails when the word "refund" appears in the gateway, or in the runner outside that folder.
- **Judge:** a fixed prompt with a version, one for the refund agent (unchanged, so old scores stay comparable) and a neutral one for everybody else. What a case says is material inside tags that it cannot close.
- **Results** per version and model: accuracy with counts, p50 and p95, mean cost, errors. For every case the question, the tool calls, the answer and each check with its reason.

### 14.4 Who pays

The team that owns the pack, judge included. A pack without a team is paid by the team `platform`.

- **Header:** the runner keeps its own key and sends `X-Tomato-Bill-Team: <team id>`. The gateway takes it only from keys of `team_eval_runner`. From any other key it is a 403, never ignored: a caller could spend another team's money, or believe that somebody else had paid.
- **Payer and caller:** the budget check, the spend counters, the daily pool, the list of allowed providers and the usage event belong to the payer. Rate limits, cache settings, redaction and the trace belong to the caller. So evals do not use up a team's requests per minute and do not change its p95 or error rate.
- **One charge, one place:** the usage event and the ledger line carry `purpose: "eval"`. Everything else is as for every other request (§10.3). What the platform pays for itself has its reason in the same column of the ledger: `cache`, `shadow` or `check`. On the event it is a field of its own, `own_cost`, because a worker of an older release ignores a field it does not know and would refuse a new `purpose`.
- **A part of the budget:** `budgets.eval_limit_mc` says how much of a limit evals may use, a tenth if nobody says otherwise. It is a ceiling, not money that is set aside, so what evals leave is there for customers. 0 switches evals off. A team without a limit in rupees gets ₹25 a day. Teams of the test hook get none.
- **Stopping:** the runner adds up the team's `eval` lines before each case. When the part is used up, the run stops and says how much, of how much and when it starts again. Finished cases are kept, and "Continue the run" asks only the rest. The ledger is 1 to 2 seconds behind, so a run can pass the part by what is under way.
- **The judge** follows the payer's list of providers. If only the candidate's own provider is left, it is used and the result says so.

**What is not there:** a login has a role and not a team. An editor can work on the prompts and packs of every team.

---

## 15. Observability

### 15.1 Traces

![A trace of one conversation shows each model call and tool call in order with its time, and a shadow copy that starts only after the customer has the answer.](docs/diagrams/trace-tree.svg)

OpenTelemetry model: a trace is a tree of spans.

- Gateway spans: `auth` → `admit` → `guardrails.in` → `cache.lookup` → `route` → `provider.attempt` (one per retry/fallback, with outcome and chaos flag) → `guardrails.out` / `repair` → `finalize`.
- Agents send a W3C `traceparent`, and their own spans to `POST /v1/traces` (OTLP as JSON) with their team key; each gateway request becomes a child span of the agent's turn, next to the agent's own tool spans (`get_order`, …), so a chat turn opens as one tree.
- An app that reports no spans still gets its tools into the tree, as long as its calls share a trace: the gateway saw the model ask and the result come back in the next request. The page says that the time is measured from outside.
- Attributes follow OTel GenAI conventions (`gen_ai.request.model`, `gen_ai.usage.input_tokens`, …) plus team, key prefix, route, cache hit, fallback, prompt id/version, redaction counts, `cost_inr`, `cost_credits`, `pricing_version`, `usage_estimated`.

### 15.2 Payloads

- **On by default:** prompts, responses, tool calls and tool results are stored with the spans, because agent debugging needs them.
- **Redacted only.** Tool results usually arrive in the next request's messages and pass through redaction before storage; rehydrated values are never stored.
- Truncated per message part (8 KB) with a `truncated` marker.
- Per-team opt-out (metadata is still recorded).

### 15.3 Retention

- **Hot:** 14 days in ClickHouse (table TTL), queryable from the dashboard.
- **At scale and for compliance (not built):** spans and payloads are exported to **cold storage (S3)** before expiring from ClickHouse and kept for the period the data-retention policy requires (months), with lifecycle rules for archive tiers and deletion. Large payloads can live in S3 from the start with a pointer on the span.

### 15.4 Pipeline

Gateway → `gateway.traces` (async) → trace sink (consumer group, batched inserts, commit after insert, idempotent on trace id) → ClickHouse. A worker outage delays traces without affecting request latency.

### 15.5 Dashboard

p50/p95 latency, gateway overhead and error rate (per team, provider, model) · spend by team (₹ and credits) and debt · the platform's own cost by reason, and the total bill: teams plus platform, the same sum as the ledger · cache hit rate per team · fallback count · circuit-breaker and provider key states (live from Redis) · alerts · DLQ size · usage spool depth · prompt traffic per version · trace explorer with span trees.

### 15.6 One key from end to end

The **trace id** is the only id a person needs. It comes from the caller's `traceparent`, else from an `x-request-id` that is a UUID, else the gateway makes it. It is on every answer and in every error body, on every span, log line and ledger entry, and in the `x-client-request-id` sent to OpenAI. The provider's own request id is stored on the attempt, so a search works from their side too. `pnpm trace <any of these ids>` prints spans, charges and log lines in the order they happened, and the search field in the admin app takes the same ids. Billing never relies on it (§10.7), because a caller can repeat it.

### 15.7 Logs

One JSON object per line from every service, with the same field names (`ts`, `level`, `service`, `instance`, `msg`, `trace_id`, …). The gateway writes one line per request with status, reason, route, model, tokens and the split between our time and the provider's, and one for every provider call that failed or was skipped. Changes of state (breaker, provider key, Kafka, Redis) are logged once, not per request. All text passes the PII detectors; ids do not, because ten digits inside a hex id look like a phone number. Levels, queries and a table from complaint to cause: [docs/DEBUGGING.md](docs/DEBUGGING.md).

---

## 16. Kafka: events and the config bus

### 16.1 Cluster

| | Demo | Production |
|---|---|---|
| Brokers | 1 (KRaft, combined broker + controller), official Apache Kafka image | 3+ on Amazon MSK across AZs |
| Replication | RF 1 | RF 3, `min.insync.replicas = 2` |
| Access | Internal Docker network | VPC-private, TLS + IAM |

Client: `@confluentinc/kafka-javascript`. Event payloads carry a `schema_version`; schemas live in `packages/shared` (a schema registry belongs to the production design).

### 16.2 Topics

![Twelve partitions, in order for every team. The hash of the team id picks one of twelve partitions. All events of one team are in the same partition, in order, and one worker owns its balance. A hundred teams share the same twelve.](docs/diagrams/partitions.svg)

| Topic | Key | Kind | Producer → consumer |
|---|---|---|---|
| `gateway.usage` | `team_id` | stream, 7 d | gateway → budget aggregator |
| `gateway.traces` | `team_id` | stream, 7 d | gateway → trace sink |
| `*.retry`, `*.dlq` | same | stream, 7 d / 30 d | failed processing → retry → dead letter |
| `config.prompts` | `prompt_id` | compacted | outbox relay → all gateways |
| `config.teams` | `team_id` | compacted | outbox relay → all gateways |
| `config.keys` | `key_hash` | compacted | outbox relay → all gateways |
| `config.pricing` | `pricing_version` | compacted | outbox relay → gateways, aggregator |
| `config.budget-status` | `team_id` | compacted | aggregator → all gateways |
| `config.policies` | `policy_id` | compacted | outbox relay → all gateways |
| `config.providers` | `provider_id` | compacted | outbox relay → all gateways. The provider, its models and the names of its keys, never a key |

**Partitioning:** `hash(team_id) % N` for the event topics (12 partitions in the demo, 48–96 in production, chosen up front because adding partitions remaps keys). Config topics have one partition: they are small, and every gateway reads all of them. Retention is limited by size as well as by age, so a small disk cannot fill up. Many teams share a partition; each team's events stay ordered and are owned by one consumer.

**Read patterns:** work-sharing consumer groups (`budget-aggregator`, `trace-sink`) for events; broadcast (no group, every partition) for config topics, because every gateway needs every change.

### 16.3 Guarantees

- Producers: `acks=all`, `enable.idempotence=true`.
- Aggregator: dedupe + offsets committed with the ledger in one Postgres transaction.
- Trace sink: commit after insert; idempotent writes.
- Gateways: apply config only if `revision` is newer.
- Poison messages never block a partition (retry topic, then DLQ with the error attached).

### 16.4 What Kafka is not used for

Nothing on the synchronous request path waits for Kafka. Postgres, not Kafka, is the source of truth for config (the outbox can republish). Eval jobs use BullMQ.

---

## 17. Data model

**Postgres:**

![The data model. A team has API keys, budgets, balances, ledger entries and cache entries, and may own prompts. A prompt has versions, events, one eval pack and eval runs. A pack has cases and runs, and results belong to a run and a case. A provider has models and keys. Admin users have sessions. The shop of the demo has orders with refunds and escalations.](docs/diagrams/data-model.svg)

<details>
<summary>The same with the most important columns</summary>

```mermaid
erDiagram
  teams ||--o{ api_keys : has
  teams ||--o{ budgets : has
  teams ||--o{ balances : has
  teams ||--o{ ledger_entries : "is charged by"
  teams ||--o{ cache_entries : owns
  providers ||--o{ provider_models : has
  providers ||--o{ provider_keys : has
  prompts ||--o{ prompt_versions : has
  prompts ||--o{ prompt_events : records
  prompts ||--o| eval_datasets : "has one pack"
  teams |o--o{ prompts : owns
  prompts ||--o{ eval_runs : "is tested by"
  eval_datasets ||--o{ eval_cases : has
  eval_datasets ||--o{ eval_runs : "is used by"
  eval_runs ||--o{ eval_results : has
  eval_cases ||--o{ eval_results : has
  admin_users ||--o{ admin_sessions : has
  demo_orders ||--o| demo_refunds : "is refunded once"
  demo_orders ||--o{ demo_escalations : has
  teams {
    text id PK
    jsonb routing
    int rpm
    jsonb pii
    int cache_epoch
    int revision
  }
  api_keys {
    text id PK
    text key_hash UK
    text team_id FK
    timestamptz revoked_at
  }
  ledger_entries {
    text event_id PK
    int line PK
    text team_id
    text kind
    bigint amount_mc
    text pricing_version
  }
  balances {
    text team_id PK
    text period PK
    text period_key PK
  }
  prompts {
    text id PK
    text name UK
    int live_version
    int revision
  }
  prompt_versions {
    text prompt_id PK
    int version PK
    text template
  }
  cache_entries {
    text id PK
    text team_id
    text guard_tokens
    vector embedding
    timestamptz expires_at
  }
```

</details>

Tables without a relation: `routing_policies` (teams name one by its id inside their routing JSON), `config_outbox`, `consumer_offsets`, `rate_cards`, `platform_settings`, `audit_log`. `ledger_entries` and `cache_entries` keep the team id without a foreign key, because they are written in bulk and off the request path.

| Table | Purpose |
|---|---|
| `teams` | Name, routing policy (JSON), rpm/tpm defaults, PII config, cache settings (`enabled`, `ttl`, `threshold`, `cache_epoch`), `blocked_topics`, `registry_only`, `pii_rehydrate`, `payload_logging`, `allowed_providers`, `created_via_eval_hook` |
| `api_keys` | `key_hash` (sha256, unique), `key_prefix`, team, name, rpm override, `revoked_at`, `last_used_at` |
| `budgets` | Team, period (daily/monthly), limit in credits, and the part of it that evals may use |
| `ledger_entries` | Append-only: usage debits, `close_period`, `carry_forward`, `top_up`, `limit_change`; event id unique for dedupe; `purpose` is `eval` for calls of the eval runner, and `cache`, `shadow` or `check` for what the platform pays for itself |
| `balances` | Current balance per team/period (derived, updated with the ledger) |
| `consumer_offsets` | Kafka offsets committed with the ledger |
| `rate_cards` | `pricing_version`, `effective_from`, per-model rates, FX, markup |
| `prompts`, `prompt_versions`, `prompt_events` | Registry (§13) |
| `providers`, `provider_models` | Added providers and their models with abilities and the last check (§7.1). The two built-in providers have a row too, for their keys |
| `provider_keys` | Name, label, organisation, position, and the locked key. Null once it is removed |
| `routing_policies` | Custom policies (§8.5), with a `version` that counts changes of the definition |
| `shadow_tests`, `shadow_votes` | Shadow tests, old ones included, and what people preferred (§8.7) |
| `config_outbox` | Transactional outbox |
| `eval_datasets` | Eval packs (§14): prompt, team, kind, tools, rule, models, `auto_run`, `revision`, `deleted_at` |
| `eval_cases` | Never changed: an edit adds a row and sets `retired_at` on the old one |
| `eval_runs`, `eval_results` | A run with the revision, the case ids and the tools it started with, and one row per case, version and model |
| `cache_entries` | Team, epoch, system hash, prompt version, route, key text, `embedding vector(1536)`, response, `hit_count`, `created_at`, `expires_at`; btree on the filter columns, no vector index (§12.3) |
| `admin_users`, `admin_sessions`, `audit_log` | Admin identities, roles, logins, every control-plane change |
| `platform_settings` | Values for all teams, such as the global cache epoch |
| `demo_orders`, `demo_refunds`, `demo_escalations` | Synthetic data for the refund agent. Every hour the dates move on, and a refund by a visitor is taken back after a day, so that there is always an order to try |

**ClickHouse:** `requests` (one row per request, with policy, version and side of an A/B test), `shadow_results` (one row per copy, apart from the requests), `spans` (partitioned by day, TTL 14 days), `payloads` (or S3 pointers), materialised rollups per team/provider/model/minute for the dashboard.

**Redis keys:** `rl:{t:<team>}:k:<key>` (rate limit) · `bg:{t:<team>}:<period>` (spend) · `pk:<provider>` (key states) · `pk:env` (labels of the keys in the settings) · `check:<minute>` (checks of providers) · `shadow:<test>:<day>` (what copies cost) · `cache:x:{t:<team>}:<hash>` · `cb:<provider>` · `lat:<provider>:<model>` · `bull:*`.

---

## 18. Admin, auth and audit

- **Login** with email + password (argon2-hashed), HTTP-only session cookie; seeded users for each role (test logins listed in the README).
- **Roles:**

| Role | Can |
|---|---|
| viewer | Read dashboards, traces, prompts, evals |
| editor | Manage prompts (add versions, run evals, promote non-critical prompts or with a passing gate), import eval packs and make them stricter, team policies, custom routing policies, custom PII detectors, allow-lists, cache settings |
| admin | Everything, plus providers, models, prices and provider keys, keys, limits, top-ups, disabling default PII detectors, revoking prompt versions, overriding the eval gate or making it weaker, purging caches, creating teams |

- Every control-plane change writes an `audit_log` row (actor, action, target, before/after, reason) and, where it affects gateways, an outbox event.
- API keys are shown once at creation; only the hash and a display prefix are stored.

---

## 19. Failure modes

![What happens when a part goes down. Without Kafka, usage waits on the disk of the gateway. Without Redis, each gateway counts the limits itself. Without Postgres, teams, keys and prompts are still in memory. Without ClickHouse, traces wait in Kafka. Requests keep flowing every time.](docs/diagrams/failure-modes.svg)

| Failure | Behaviour | Notes |
|---|---|---|
| One provider down or slow | Breaker opens; bulkhead contains slowness; traffic falls back | Core requirement |
| A provider key revoked or out of credit | The next key takes over in the same request; alert on the dashboard | §8.4 |
| A key cannot be read while Postgres is away | The known keys go on; the new one arrives with the next reconcile | §8.4 |
| The private key does not fit | Those keys are not used and raise an alert; the keys in the settings go on | §8.4 |
| An added provider starts to redirect, or its name points to a private address | The call fails like an outage: breaker, then the next provider | §7.1 |
| All providers down | 503 with every attempt on the trace | Nothing left to try |
| Redis down | Rate limits fall back to local per-instance limiters; exact cache skipped; budgets enforced from the pushed balance and each gateway's own count; breakers run per gateway | Never fail closed |
| Kafka down | Requests continue; usage spools to disk; config stays at last known state; budgets enforced by the shared counter; config changes queue in the outbox and reach gateways with the 60 s read from Postgres | Replay on recovery. A gateway can start without Kafka |
| The candidate of a shadow test fails | Only its copies fail. Real requests, breakers and keys do not notice | §8.7 |
| Aggregator down | Usage waits in Kafka; flags stop changing; local accumulators bound overshoot | Catches up from offsets |
| Trace sink / ClickHouse down | Traces wait in Kafka; no effect on latency | |
| Postgres down | Warm requests continue (config in memory); semantic cache skipped; admin unavailable; ledger persistence waits | Keys this gateway has never seen can't be resolved |
| Embedding API slow | After 500 ms the request goes on without the semantic layer. The embedding may finish within 2 s in the background, so that the answer is stored | Adds at most 500 ms, and only when there is something to compare with |
| Admin down | No effect on traffic | Gateways never call admin |
| Gateway instance crash | Load balancer routes around it; in-flight streams on that instance fail; at most ~10 ms of unsent usage events lost | Graceful shutdown loses nothing |

---

## 20. Scaling and bottlenecks

**Warm path cost:** one Redis call before the provider and one after it, no Postgres (except a semantic-cache lookup on exact misses of cacheable requests). A refund-agent turn is 2–4 gateway calls (tool loop). Gateway cost is dominated by writing the pieces of open streams, not by the work per request.

**Sketch at 20k requests/s peak** (≈5 s average stream → ~100k concurrent):

| Component | Estimate | Scales by | Breaks first? |
|---|---|---|---|
| Provider quotas | Tokens/min per org key | Higher tiers, more organisations (more keys of the same one do not help), per-team caps, queueing for batch callers | **First (outside our control)** |
| Semantic cache reads | Up to one vector query per cacheable miss | Exact layer first, per-team opt-in, read replicas, dedicated vector store | **First of ours** |
| Gateway | 650 to 1,000 instances of one core, at 100 to 150 open streams each (measured, see below) | Replicas, up to hundreds; then several tokens per write | Linear, but the largest bill |
| Redis | ~13 nodes of one core, at 60% use: 0.4 ms of its core per request (measured) | Redis Cluster; team keys share a hash tag; split counters for a very hot team. Keys that all teams share (daily cap, breakers) stay on one node each, so gateways would have to add them up for 100 ms before writing | Third |
| Kafka | ~40 MB/s of events | Partitions and brokers | Comfortable |
| ClickHouse | ~1.7B spans/day | Shards, TTL + cold storage | Comfortable |
| Workers | ~10: one writes 7,800 charges a second (measured) | Consumers up to the partition count | Easy |
| Postgres | Control plane + ledger batches | PgBouncer, separate read/write pools, then separate databases | Connections if pooling is forgotten |

**Measured on 24 December 2026** (`pnpm stress`, README): one gateway, one core, streams of 50 pieces a second. 200 open streams add 28.7 ms at p95 with 0.78 cores; 300 add 107 ms. Short answers: about 250 a second within the target, 430 at the limit. No request failed and no charge was lost in any step. The first sketch of this section guessed 30 to 50 gateways; the measurement says hundreds, because each token is a write to the network. Sending two or three tokens per write would halve that, for a slightly less smooth stream.

**With a realistic mix** (`pnpm load`, [docs/LOAD_TESTS.md](docs/LOAD_TESTS.md)): two gateways on the same machine carry 100 requests a second with 180 open, at 26 ms p95 and 48 ms p99, together with the stores, the stand-in and the test itself. `pnpm load estimate` turns the measurements of any machine into this table, and says for each line whether it is measured, calculated or a guess.

---

## 21. Deployment

### 21.1 Demo (live link until 31 Jan 2027)

The files are in `infra/aws`, with a [README](infra/aws/README.md), and in `.github/workflows/deploy.yml`. First deployed on 25 December 2026.

- **One EC2 instance** (`m7i-flex.large`, 2 vCPU / 8 GB, `ap-south-1`) running the same `docker compose` file as local development: gateway ×2, admin, worker, eval-runner, refund-agent, mcp-server, Postgres, Redis, Kafka, ClickHouse, Caddy.
- **Caddy** terminates HTTPS (automatic certificates) and routes paths to services.
- Images built by **GitHub Actions** and pushed to **ECR**, authenticating to AWS with **OIDC** (no long-lived keys).
- Access via **SSM Session Manager** (no SSH); security group allows only 80/443.
- Secrets in **SSM Parameter Store**, injected at deploy time.
- **Every push to `main` that passes CI goes live by itself:** GitHub starts one SSM document that accepts only a commit id. The machine replaces one gateway at a time, checks itself over HTTPS and goes back to the release before if that fails.
- **CloudWatch** logs; an uptime check on `/healthz` every 15 minutes from GitHub Actions; **AWS Budgets** alarm.
- Provider-side hard spend caps and the global daily ₹ cap.
- `pg_dump` to S3 every night and before every deploy.

### 21.2 Production topology (documented)

| Demo | Production |
|---|---|
| Compose services | ECS services (or EKS) behind an ALB, autoscaled |
| Kafka container | Amazon MSK (3 AZs, RF 3) |
| Postgres container | RDS Postgres (Multi-AZ) + read replica for the semantic cache |
| Redis container | ElastiCache Redis (Multi-AZ, cluster mode) |
| ClickHouse container | ClickHouse Cloud or a dedicated cluster; S3 cold storage |
| Caddy | ALB + ACM certificates |

The application code is unchanged; only endpoints and credentials differ.

### 21.3 Kubernetes, with autoscaling

![Gateways scale with the traffic. On Kubernetes the gateways scale on CPU, from 2 to 12 pods. In our test traffic rose, 2 gateways became 5, and they went back to 2 when it was quiet. A leaving pod finishes its open streams first.](docs/diagrams/autoscaling.svg)

`infra/k8s` runs the same images in any cluster; its [README](infra/k8s/README.md) has the commands. It ran on one node on 24 December 2026: from 2 to 5 gateways and back under load, every gateway replaced under 60 open streams, and a crash. The files in `production/` have not been run.

- **Gateway:** 2 to 12 pods, at 60% of one core each. That number comes from the stress test: one gateway carries about 200 streams with 0.8 of a core and stays under 50 ms at p95.
- **Up** at once and by at most double every 30 seconds, **down** by one pod a minute after five quiet minutes. A leaving pod gets no new requests, finishes its streams for up to 100 seconds and sends its last usage events.
- **StatefulSet:** each gateway keeps unsent usage events on its own disk (§10.7), and the disk stays when the pod goes.
- **Edge:** Caddy asks DNS for the ready pods every two seconds and spreads requests, not connections. Without it, a new pod would get no work, because callers reuse their connections.
- **Workers:** billing and traces scale separately. More copies are safe: Kafka gives each partition to one of them, and jobs that must run alone take a lock in Postgres.
- **First limit after that:** Postgres connections, about 15 gateways with 10 each. Then PgBouncer.

### 21.4 Local development

```
cp .env.example .env
docker compose --env-file .env -f infra/docker-compose.yml up -d --build --wait     # everything, on http://localhost:8000
scripts/smoke.sh
```

`README.md` has the variants: only the stores in Docker with `pnpm dev`, or no Docker at all.

---

## 22. Security

- API keys: random, shown once, stored as sha256 + display prefix; revocation propagates in ~1 s.
- Tenant isolation: `team_id` in every cache key, every query and a code-level post-check.
- PII: redaction before providers, traces, payloads and logs; mapping only in memory.
- Provider keys from the admin app: locked with a public key, opened by gateways only (§8.4). Every other container gets empty values for the private key and for the keys in the settings, because Compose and Kubernetes hand out the whole file.
- Addresses of added providers: https and public addresses only, checked three times (§7.1).
- `/internal/provider-check` needs a token and is not passed on by Caddy.
- **What this does not cover:** an admin with a login can add a server of their own, choose teams for it and so read their prompts. The audit log shows it, nothing prevents it. The admin login must stay private.
- **Losing the private key** means entering every stored key again.
- Secrets: `.env` (gitignored) locally, SSM Parameter Store in AWS; `gitleaks` in a pre-commit hook and CI.
- Admin: hashed passwords, roles, audit log; risky actions admin-only with reasons.
- Custom regex runs on RE2 to prevent ReDoS.
- **Known package warnings:** on 27 December 2026 `pnpm audit --prod` names one package, `tar`, 22 times. It comes with the Kafka client, which uses it to unpack its own download while the images are built. No running service calls it. The fixed version is a new major one that the client does not allow yet.
- The eval hook is protected by its own limits (§6.2), its own daily spend cap and provider spend caps.
- Not public: `/metrics`, health details and all stores are only reachable inside the Docker network; the MCP server needs a token.
- The refund agent is a public demo without a login. Whoever knows an order id can ask for its refund. The server checks window, amount and earlier refunds itself and pays each order at most once, but it cannot know who is asking. A real one would sit behind the customer's login.

![A customer asks the refund agent, but the server checks three rules in code (delivered in the last 7 days, at most ₹5,000, not refunded before) and refunds, refuses or passes the case to a person.](docs/diagrams/agent-rules.svg)

---

## 23. Trade-offs

| Trade-off | Choice and reasoning |
|---|---|
| Fallback vs streaming | Fall back only before the first byte; after that, end the stream with an error |
| Exact budgets vs availability | Optimistic admission with bounded, recoverable overshoot; an internal platform's worst case is a few rupees of debt, its outage is the brief's core complaint |
| Cache correctness vs hit rate | Strict eligibility and exact filters on everything except the question text; misses are cheaper than wrong answers |
| Config TTL vs push | Push over Kafka with a 60 s reconcile, instead of polling or short TTLs |
| Postgres vs ClickHouse for traces | ClickHouse: traces are append-heavy analytics at event volume |
| Block vs redirect on revoke | Block by default; defaults follow the cost of being wrong |
| Redis vs Postgres for counters | Both, for different jobs. Redis counts on the request path: one atomic Lua call for rate limit and spend, under a millisecond. Postgres keeps the ledger: durable, exactly once, able to explain every rupee. The Redis number may be lost, and then the ledger's pushed balance still limits the team; the ledger may be a second or two late, and the Redis number covers that gap. Counting in Postgres alone would put a row lock per team on every request |
| Credits vs ₹ | Credits internally for one unit across costs; ₹ externally as the brief requires |
| Demo vs production infrastructure | Same code; managed services documented, not paid for |

---

## 24. Future work

- **Routing rules:** ordered, first-match rules per team plus escalation on schema failure; confidence cascades only with a reliable confidence signal.
- **Debt policy:** daily budgets reset clean, capped monthly carry-over, write-off, unrecovered-debt alerts.
- **Budget reservations:** a small hold per request would stop a burst of simultaneous requests from passing a nearly empty budget, for one more write per request.
- **Topic classifier** for blocked topics: a cheap model call that also catches questions without the keywords.
- **Fetching the providers' usage reports** for the daily reconciliation.
- API key rotation with a grace window.
- Cost-aware cache eviction; partitioned cache tables per team.
- Write-ahead usage spool for every event.
- More than two sides in an A/B test, and a statement about how sure a difference is.
- Names and postal addresses as PII, which needs a model rather than patterns.
- Schema registry for event schemas; multi-region.

---

## 25. Walkthrough answers

1. **Where does the hot path start and end, and what is off it?** From request parsing to the last SSE byte: auth, prompt resolution, redaction, admit (one Redis call), cache, route, execute, output checks, and one last Redis write for the spend counter and the exact cache entry. Ledger, traces, vector writes, rollups, evals and config propagation are all asynchronous.
2. **How does the circuit breaker work?** Per provider in Redis: opens on ≥ 5 failures in 30 s at ≥ 50% error rate (≥ 8 calls), half-opens after 20 s with 2 probes, closes on success. Shared across replicas, cached locally for 1 s, never fed by chaos tests, caller errors or a bad key while another key works.
3. **How does the cache avoid wrong answers?** Strict eligibility, exact filters on team, epoch, system text, prompt version, route, earlier turns and settings, equal numbers, signs and negations, a 0.90 similarity threshold with a same-words guard for short questions, no storing of fallback answers, absolute TTLs, and invalidation by versioned keys.
4. **How do budgets stay accurate with streaming and concurrency?** The gateway meters actual usage per attempt; the cost is in a shared counter before the last byte, so the next request sees it; one aggregator per team partition writes the ledger exactly once; overshoot is limited to what was in flight and recovered as carried debt.
5. **How is PII kept out of providers and logs?** Redaction runs before the provider call and again in the log serializer; traces and payloads only ever see redacted text; every 12-digit number is treated as Aadhaar; teams add detectors (RE2) and allow-list false positives.
6. **How does prompt promotion work without a deploy?** Atomic pointer swap + outbox → compacted Kafka topic → in-memory map on every gateway; live in ~1 s, 60 s worst case; pinned clients keep their version unless it's revoked.
7. **What breaks first at 10×?** Provider quotas, then semantic-cache vector reads; then a very hot team's Redis keys. Fixes: higher tiers or more organisations, a dedicated vector store or replicas, split counters.
8. **Why Fastify for the gateway and Mastra for the agent?** The gateway is infrastructure with strict latency and byte-level streaming needs; the agent is an application where a framework adds value. Pointing Mastra at the gateway's OpenAI-compatible `baseURL` proves any team can adopt the platform unchanged.
