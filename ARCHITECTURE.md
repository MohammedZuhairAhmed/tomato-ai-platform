# Tomato AI Platform: Architecture

An internal LLM platform for Tomato's product teams: one **OpenAI-compatible gateway** with routing, fallbacks, caching, guardrails, budgets, a prompt registry, evals and tracing, proven end to end by a **refund-resolution agent** that runs entirely through it.

This document records **what** the system does, **how** it works and **why** each design choice was made. Section 3 is the decision log; the rest goes deeper.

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
| One provider outage took support down for 3 hours | Routing with retries, fallback across providers, and per-provider circuit breakers |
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
| Config consistency | Changes live on every gateway in ~1 s; 60 s worst case |
| Scalability | Hot path scales horizontally; no team can starve another |
| Durability | Usage and traces survive any single process crash |
| Security | Keys stored only as hashes; tenant isolation on every lookup; no secrets in git |
| Cost control | Global daily ₹ cap + provider-side spend caps (the eval hook lets anyone create teams) |

### 2.3 Out of scope (documented, not built)

Multi-region active-active · bring-your-own-key · fine-tuning or model hosting · RAG (the only vectors are the semantic cache) · per-end-user limits inside a team (teams may pass `x-tomato-user` for trace attribution only) · invoicing.

---

## 3. Decision log

| # | Area | Decision | Main alternative(s) | Why |
|---|---|---|---|---|
| D1 | Providers | OpenAI + Anthropic, plus a `mock` adapter | Two OpenAI-compatible providers | Anthropic forces a real translation layer; both support hard spend caps |
| D2 | Gateway runtime | Fastify, hand-written pipeline (Node 22, TS strict) | An agent framework | Hot path needs byte-level SSE, custom retries, breakers, budgets and < 50 ms overhead |
| D3 | Agent runtime | Mastra, pointed at the gateway via an OpenAI-compatible `baseURL` | Hand-rolled loop | Proves any team can adopt the gateway with a standard client |
| D4 | Admin | Next.js app that is also the control-plane API | Separate Fastify control plane + SPA | Low-traffic control plane; the gateway never calls it |
| D5 | Tenancy | Team only | Team + user | The brief's tenant is the team; per-user limits add a dimension to auth, keys and budgets |
| D6 | Routing | One policy per team (`cheapest`/`fastest`/`best_quality`) | Ordered rules; confidence cascades | Simple and explainable; rules are a stretch goal; cascades rest on weak confidence signals and can't escalate mid-stream |
| D7 | Rate limiting | GCRA token bucket in Redis, `burst = rpm`, local fallback | Fixed window; sliding counter; sliding log | O(1) memory, exact `Retry-After`, honest worst case; the log is too memory-heavy, the counter has the same worst case with less clarity, fixed windows spike 2× in 2 s |
| D8 | Budget enforcement | Optimistic allow/deny from memory, async ledger (toll-gate model) | Synchronous reserve/settle per request | Zero hot-path I/O, no hot keys, survives ledger outages; overshoot is bounded by rate limits and recovered as debt |
| D9 | Billing unit | Credits internally (1 credit = ₹0.001), ₹ on every contract surface | ₹ only | One unit for tokens, embeddings and judge calls; markup/price changes ship as new rate cards |
| D10 | Metering vs rating | Gateway meters raw usage; aggregator rates authoritatively | Gateway computes the charge | One pricing authority; deterministic repricing by replay |
| D11 | Debt | Carried into the next period; admin top-up | Reset each period; capped carry-over | Overshoot never leaks; capped carry-over and write-off are stretch goals |
| D12 | Event bus | Apache Kafka (KRaft), self-hosted for the demo, MSK in production | Redis Streams; Redpanda | Durable, partitioned, replayable; compacted topics double as the config bus; matches the production path |
| D13 | Billing safety | Usage and traces on separate topics; usage never dropped (memory → disk spool → replay); daily provider reconciliation | One topic, drop when full | Dropping events would mean unbilled usage |
| D14 | Prompt registry | Immutable versions + one live pointer; CAS promote; transactional outbox → compacted Kafka topic → in-memory | DB read per request; mutable "latest"; pub/sub | Zero I/O per request, atomic promotion, instant rollback, no lost or missed updates |
| D15 | Prompt pinning | Client-side (`prompt@N` from the `x-tomato-prompt-version` header) | Gateway-side session pins | Keeps the gateway stateless |
| D16 | Revocation | Separate audited action; **block** by default; **redirect** opt-in with a migration note | Redirect by default; auto-revoke on promote | Revocation means "this version is wrong"; safe by default; no hidden rewriting of conversations |
| D17 | Cache | Exact layer (Redis) + semantic layer (pgvector); team-isolated; absolute TTL 1 h (0–7 d per team); versioned keys + `cache_epoch`; plain LFU at a per-team cap | Sliding TTL; decayed LFU; delete-based purge | Correctness via keys, freshness via TTL; decay is unnecessary when TTL bounds lifetime |
| D18 | PII | Layered: global defaults always on (disabling is admin-only) + per-team RE2 custom detectors + allow-list; rehydration on by default | Global only | Teams need their own IDs protected and false positives exempted; RE2 prevents ReDoS on the hot path |
| D19 | Traces | OpenTelemetry span trees in ClickHouse; agents propagate `traceparent`; redacted payloads on by default | Flat trace rows in Postgres | Agent debugging needs tool inputs/outputs; ClickHouse fits the event volume |
| D20 | Retention | 14 days hot in ClickHouse; at scale, cold storage (S3) for months per compliance policy | Keep everything hot | Hot storage cost vs audit and compliance needs |
| D21 | Eval gate | Optional per prompt; required for prompts marked `critical`; admin override with reason | Required everywhere; never | Safety where it matters without slowing trivial changes |
| D22 | Admin auth | Login with roles (viewer / editor / admin) | Single shared token | Audit trails need identities; risky actions need the admin role |
| D23 | Hosting | AWS EC2 + Docker Compose for the demo; ECS/MSK/RDS/ElastiCache as the documented production topology | PaaS; managed services in the demo | Real deployment practices within free credits; managed services would cost several times the budget |

---

## 4. System overview

### 4.1 Synchronous path

```mermaid
flowchart TB
  C[Callers: team services, refund agent, eval runner] --> LB[Load balancer / Caddy]
  LB --> G
  subgraph G[Gateway replicas — stateless; config, prompts, budget flags, breakers held in memory]
    A1[Auth] --> A2[Prompt resolve] --> A3[Guardrails in] --> A4[Admit]
    A4 --> A5[Cache] --> A6[Route] --> A7[Execute] --> A8[Guardrails out] --> A9[Finalize]
  end
  A4 <-->|GCRA, 1 Lua call| R[(Redis)]
  A5 <-->|exact layer| R
  A5 <-->|semantic layer| PG[(Postgres + pgvector)]
  A7 --> P[OpenAI / Anthropic]
  A9 -. async, never awaited .-> K[(Kafka)]
```

### 4.2 Asynchronous side

```mermaid
flowchart TB
  ADM[Admin — Next.js] --> PGc[(Postgres: config, outbox, ledger)]
  PGc --> OR[Outbox relay]
  OR --> K[(Kafka)]
  GW[Gateway replicas] -- gateway.usage / gateway.traces --> K
  K -- config.* broadcast --> GW
  K -- gateway.usage --> AGG[Budget aggregator]
  AGG -- config.budget-status --> K
  AGG --> PGc
  K -- gateway.traces --> TS[Trace sink]
  TS --> CH[(ClickHouse)]
  CH --> ADM
  ER[Eval runner — BullMQ] -->|calls like any team| GW
  MCP[MCP server] --> PGc
  MCP --> CH
```

Two loops run through Kafka:

- **Spend loop:** gateway emits usage → aggregator rates it and updates the ledger → on a balance crossing zero it publishes `allow`/`deny` → every gateway updates its in-memory flags within ~1 s.
- **Config loop:** admin change → Postgres transaction with an outbox row → relay → compacted `config.*` topic → every gateway applies it in memory. No redeploys.

### 4.3 Services

| Service | Role | Scales by |
|---|---|---|
| `apps/gateway` | Data plane: `/v1/chat/completions`, `/api/eval/*`, `/healthz`, `/readyz`, `/metrics` | Replicas |
| `apps/admin` | Next.js admin UI, dashboard and control-plane API (`/api/admin/*`) | 1–2 replicas |
| `apps/worker` | One image, roles via `WORKER_ROLES`: `budget` (aggregator), `traces` (sink), `outbox` (relay) | Consumers per group, up to partition count |
| `apps/eval-runner` | BullMQ worker running eval jobs through the gateway | Workers × concurrency |
| `apps/refund-agent` | Mastra agent + chat page (reference app) | n/a |
| `apps/mcp-server` | Read-only MCP tools over the platform (bonus) | n/a |
| `packages/shared` | Zod schemas, OpenAI types, errors, PII detectors, rating function, event schemas | |
| `packages/db` | Drizzle schema, migrations, seed | |
| `packages/redis` | Client, Lua scripts, key builders | |

### 4.4 Data stores

| Store | Holds | Why this store |
|---|---|---|
| Postgres 16 + pgvector | Config (teams, keys, prompts, rate cards), outbox, ledger + consumer offsets, eval data, cache vectors, admin users, audit | Transactions for config and ledger; pgvector keeps the cache in one database |
| Redis 7 | GCRA rate-limit state, exact cache, breaker state, latency samples, BullMQ | Sub-ms atomic operations |
| Kafka | Usage events, trace events, config topics, retry/DLQ | Durable, partitioned, replayable fan-out |
| ClickHouse | Spans, payloads (redacted), rollups for the dashboard | Columnar analytics at event volume |
| S3 (production) | Cold trace archive, large payloads | Cheap long-term retention |

---

## 5. Request lifecycle (hot path)

Each step is a plain async function over a `RequestContext` (trace id, team, key, body, redaction map, attempts, timings). Any step can end the request with an OpenAI-shaped error.

| # | Step | I/O | Can end with |
|---|---|---|---|
| 1 | **Start:** ULID trace id, deadline `AbortSignal`, zod validation with passthrough for unknown OpenAI fields | none | 400 |
| 2 | **Auth:** sha256 of the bearer key → in-memory key map (from `config.keys`) | none (warm) | 401 `invalid_api_key` |
| 3 | **Prompt resolve:** `prompt_id` / `prompt_id@N` + `variables` → rendered system message | none (warm) | 400 / 404 / 409 `prompt_version_revoked` |
| 4 | **Guardrails in:** PII redaction → typed placeholders; blocked-topic check | CPU | 400 `blocked_topic` |
| 5 | **Admit:** GCRA rate limit (one Redis Lua call); budget flag check (memory) | 1 Redis RTT | 429 `rate_limit_exceeded` / 429 `budget_exceeded` |
| 6 | **Cache** (if cacheable): exact Redis lookup, then embedding + pgvector top-1 | 1 Redis + (1 HTTP + 1 PG) on exact miss | Cache hit → step 9 |
| 7 | **Route:** team policy → ordered `(provider, model)` list, minus open breakers | none | |
| 8 | **Execute:** per-provider bulkhead → attempt → retries with jittered backoff → fallback. Streams can only fall back before the first byte | provider | 502/503/504 after all candidates fail |
| 9 | **Guardrails out:** JSON-schema validation + one repair (non-stream); PII rehydration (stream-safe) | CPU (+1 provider call on repair) | 502 `invalid_model_output` |
| 10 | **Finalize** (never awaited): emit usage + trace events, breaker outcome, latency sample, cache write | async | n/a |

**Off the hot path by design:** ledger updates, trace storage, cache writes, embeddings of responses, rollups, evals.

**Backpressure and lifecycle:**

- **In-flight cap per instance** → 503 `overloaded` + `Retry-After: 1` so the load balancer tries another replica.
- **Per-provider bulkheads:** a slow provider can only exhaust its own concurrency slots.
- **Retry budget:** retries capped at ~20% of calls per provider per instance (no retry storms).
- **Deadlines:** one `AbortSignal` carries the overall deadline into every attempt; a client disconnect aborts the upstream call.
- **Stream backpressure:** wait for `drain` before pulling the next upstream chunk.
- **Graceful shutdown:** fail `/readyz`, stop accepting, drain in-flight requests (≤ 30 s), flush the event producer, exit.

---

## 6. API contract

### 6.1 Data plane

`POST /v1/chat/completions`, OpenAI-compatible:

- `Authorization: Bearer <team_api_key>`
- `stream: true` → SSE `data: {chunk}` events, final usage chunk when requested, then `data: [DONE]`
- `tools` / `tool_choice`, with tool-call deltas when streaming
- `model: "auto"` or any unknown model → routed by team policy; a known model goes first, then the policy order for fallback
- Extensions (all optional): `prompt_id`, `variables`, `response_format: {type: "json_schema", ...}`

**Response headers:**

| Header | Meaning |
|---|---|
| `x-tomato-provider` | Provider that served the response |
| `x-tomato-route` | Policy used, e.g. `search/fastest` |
| `x-tomato-cache` | `hit` / `miss` |
| `x-tomato-fallback` | `true` if a provider other than the first candidate served it |
| `x-tomato-trace-id` | Trace id for the dashboard |
| `x-tomato-prompt-version` | Prompt version used (clients pin to it) |
| `x-tomato-prompt-redirected` | `true` when a revoked version was redirected |
| `x-tomato-credits` | Provisional cost of the request |

**Errors** use the OpenAI shape `{ "error": { "message", "type", "code" } }`:

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_request` / `blocked_topic` / `missing_prompt_variables` / `unsupported_parameter` / `unknown_chaos_provider` | Bad input or policy |
| 401 | `invalid_api_key` | Missing, unknown or revoked key |
| 409 | `prompt_version_revoked` | Pinned version revoked in `block` mode (body includes `live_version`) |
| 429 | `rate_limit_exceeded` | GCRA limit hit; `Retry-After` = exact wait |
| 429 | `budget_exceeded` | Team on deny; message states the budget in ₹ and when it resets |
| 502 | `invalid_model_output` / `upstream_error` | Schema repair failed / provider error after all attempts |
| 503 | `overloaded` / `all_providers_unavailable` | Instance saturated / every candidate failed |

### 6.2 Test hooks (enabled when `EVAL_HOOKS_ENABLED=true`, which it is on the live deployment)

- `POST /api/eval/team` `{ rpm?, budget_inr?, blocked_topics? }` → `{ "api_key": "..." }`. Creates a team with one key; `budget_inr` becomes a monthly budget (converted to credits); `budget_inr: 0` starts on deny.
- `GET /api/eval/providers` → `{ "providers": ["openai", "anthropic"] }`, exactly the names the chaos header accepts.

### 6.3 Chaos header

`X-Tomato-Chaos: fail-provider=<name>` makes that provider fail **for this request only**:

- The named provider's attempt throws a synthetic 503 **before any network call** (no tokens, no charge).
- It is non-retryable for that provider, so the gateway moves straight to the next candidate.
- It is recorded on the attempt span (`chaos: true`) and sets `x-tomato-fallback: true`, but **is not reported to the circuit breaker**, so tests can't degrade real traffic.
- Unknown name → 400; if no candidate remains → 503.

### 6.4 Control plane (admin)

`/api/admin/*` (session-authenticated, role-checked): teams (CRUD, routing policy, limits, PII rules, cache settings, purge cache), keys (create, shown once; revoke), budgets (limits, top-up), prompts (create, add version, promote, rollback, revoke, un-revoke), evals (datasets, runs, results), dashboard queries, audit log.

---

## 7. Providers and the translation layer

```ts
interface ProviderAdapter {
  name: 'openai' | 'anthropic' | 'mock';
  chat(req: ChatRequest, opts: { signal: AbortSignal }): Promise<ChatResult>;
  chatStream(req: ChatRequest, opts: { signal: AbortSignal }): AsyncIterable<ChatChunk>;
}
```

The internal format **is** OpenAI Chat Completions. The OpenAI adapter is close to passthrough (adds `stream_options.include_usage`); the Anthropic adapter translates both ways. Each provider uses a shared keep-alive HTTP agent (no TLS handshake per request).

**Request mapping (OpenAI → Anthropic):** system messages → top-level `system` (joined) · `assistant.tool_calls` → `tool_use` blocks (`arguments` parsed; invalid JSON → 400) · `role: tool` → `user` message with `tool_result` blocks (consecutive results merged) · adjacent same-role messages merged (Anthropic requires alternation) · `parameters` → `input_schema` · `tool_choice` `auto`/`required`/named/`none` → `auto`/`any`/`tool`/`none` · `max_tokens` defaulted (required) · temperature clamped to 0–1 · `stop` → `stop_sequences` · `n > 1`, `logprobs` → 400 `unsupported_parameter`.

**Response mapping:** text → `content` · `tool_use` → `tool_calls` (input re-serialised) · `stop_reason` `end_turn`/`max_tokens`/`tool_use` → `stop`/`length`/`tool_calls` · usage → `prompt_tokens`/`completion_tokens` (+ cached).

**Streaming state machine:** `message_start` → first chunk with `role` · `content_block_start(tool_use)` → `delta.tool_calls[{index, id, function:{name, arguments:""}}]` · `text_delta` → `delta.content` · `input_json_delta` → `delta.tool_calls[{index, function:{arguments}}]` · `message_delta` → `finish_reason` + usage chunk · `message_stop` → `[DONE]`. The adapter keeps its own tool-call index (Anthropic numbers all content blocks).

**Verification:** golden fixtures (recorded provider streams → expected OpenAI chunks) and contract tests that drive the gateway with the official `openai` SDK.

**Mock adapter:** configurable latency, TTFB, failure rate and token rate; captures outbound payloads (PII tests, load tests). Registered only when `MOCK_PROVIDER_ENABLED=true`, never listed by `/api/eval/providers`.

---

## 8. Routing and resilience

### 8.1 Policy

Each team has one policy, stored as JSON (`{"default": "fastest"}`) so ordered rules can be added later without a migration:

| Policy | Ordering |
|---|---|
| `cheapest` | Blended price from the rate card |
| `fastest` | Rolling p50 TTFB per provider/model (Redis samples; table default until samples exist) |
| `best_quality` | `quality_rank` from the model table |

The output is an ordered list of `(provider, model)`, one per provider. Teams may restrict allowed providers (data residency).

### 8.2 Retries and fallback

- Retryable: 429, 5xx, timeouts, network errors. Non-retryable 4xx from a provider is returned to the caller.
- Up to 2 retries per provider: exponential backoff (base 200 ms, ×2, cap 2 s) with full jitter, within the retry budget.
- Timeouts: 20 s per non-stream attempt, 8 s to first byte for streams, 45 s overall deadline.
- Then fall back to the next candidate.
- **Streaming caveat:** response headers are held until the first upstream chunk. Before that, failures fall back silently; after the first byte reaches the client, a failure ends the stream with an error chunk (no fallback). This is an inherent trade-off of streaming.

### 8.3 Circuit breaker (per provider, shared by all replicas)

State in Redis (`cb:{provider}`), read through a 1 s in-memory snapshot:

- **closed → open:** ≥ 5 failures in a 30 s window **and** error rate ≥ 50% with at least 8 calls.
- **open → half-open:** after a 20 s cooldown; 2 probe slots taken atomically.
- **half-open → closed** on probe success; **→ open** on probe failure.
- If every candidate is open, try the one that opened longest ago rather than failing outright.
- Breaker thresholds and retry settings are **platform-wide per provider**: breaker state is a fact about the provider, not the team.
- Chaos failures are never recorded.

---

## 9. Rate limiting

**Algorithm: GCRA (Generic Cell Rate Algorithm),** a token bucket stored as one timestamp per key.

```
T   = 60000 / rpm            # ms between requests at the steady rate
tau = (burst - 1) × T        # allowed burst
now = redis TIME             # one clock for all replicas
tat = max(stored_tat, now)
if tat - now > tau: reject, Retry-After = tat - now - tau
else:               stored_tat = tat + cost × T
```

- **`burst = rpm` by default**, so "rpm 5: five pass, the sixth gets 429" holds exactly.
- Configurable **per team** (default) and **per key** (override); the eval hook's `rpm` sets the team default.
- Optional **tokens-per-minute per team** with the same code (cost = estimated tokens).
- **Worst case:** steady rate is exactly rpm; after an idle period a single minute can admit up to burst + rpm; over longer windows the excess stays one burst.
- **Why not the alternatives:** fixed windows allow 2× within two seconds at the boundary; a sliding-window counter has the same ~2× adversarial worst case with an approximation on top; a sliding-window log is exact but stores every request (memory grows with the limit).
- **Redis unavailable:** fall back to a local per-instance limiter (rpm ÷ instance count). Approximate, but bounded.

---

## 10. Budgets, credits and billing

### 10.1 Unit: credits

- **1 credit = ₹0.001** (`CREDIT_INR_RATE`). Integer maths everywhere; precise enough for cheap models.
- Credits price everything the platform does (LLM tokens, embeddings, judge calls) in one unit; provider price, FX or markup changes ship as a new rate card.
- **₹ on every contract surface:** `budget_inr` in; traces carry `cost_inr` and `cost_credits`; 429 messages, eval results and the dashboard show ₹ first.

### 10.2 Rate cards

There is no single token→credit ratio (output costs more than input; models differ by 10–50×; cached input is discounted). Per model, per pricing version:

```
credits = ceil((input × r_in + output × r_out + cached × r_cached) / 1,000,000)
r = provider USD per 1M tokens × FX (frozen in the version) × 1000 × (1 + markup)
```

Pricing versions carry `effective_from`; the event timestamp selects the version, so repricing is a deterministic replay. Markup defaults to 0.

### 10.3 Metering → rating → charging

| Stage | Owner | Output |
|---|---|---|
| Metering | Gateway | Raw usage per attempt (input/output/cached tokens, model, provider, status, timestamp) |
| Rating | Budget aggregator (authoritative) | Credits from the matching rate card |
| Charging | Budget aggregator | Ledger entries; allow/deny transitions |

The gateway also computes a **provisional** cost with the same pure function from `packages/shared` (for the `x-tomato-credits` header, live traces and the local accumulator). The ledger uses only the aggregator's number.

**Charging rules:** successful requests are charged actual tokens; failed attempts that consumed tokens (e.g. a stream that broke before fallback) are charged; attempts that failed before any tokens are not; cached input is charged at the provider's discounted rate; our own cache hits cost 0; client disconnects are charged partial usage (estimated from characters when no usage was reported, flagged `usage_estimated`); chaos failures are free.

### 10.4 Enforcement: optimistic admission

Modelled on electronic toll gates: the gate checks a locally held list and opens; the debit happens asynchronously.

```
balance > 0 → allow   (in-memory flag, 0 network calls)
balance ≤ 0 → deny    (429 budget_exceeded)
```

- The aggregator consumes `gateway.usage` (partitioned by `team_id`, so **one consumer owns each team's balance**: no locks, no hot keys), updates balances, and publishes to `config.budget-status` **only on transitions**.
- **Overshoot is bounded by the rate limit:** at most the requests admitted in the ~1 s before the deny flag reaches every gateway.
- **Overshoot is recovered as debt** carried into the next period (§10.6).
- **Kafka or aggregator down:** each flag carries a balance snapshot; every gateway adds its own provisional spend for that team since the snapshot and denies locally when it reaches zero. Overshoot grows with the number of gateways but stays bounded by rate limits and is recovered later.
- **Why not synchronous reserve/settle:** output length is unknown at request time, so reservations must hold the worst case (`max_tokens`), refusing teams that still have money; every request would pay a Redis round trip; a busy team becomes a hot key; and a Redis outage would force a choice between failing closed and not enforcing at all.

### 10.5 Aggregator

Per event: dedupe by `event_id` (= trace id) → period from the event timestamp (not arrival time) → update in-memory balances (credits and tokens, daily and monthly) → persist in batches (~200 events or 1 s) **with the consumed Kafka offsets in the same Postgres transaction** (effectively exactly-once) → publish a flag on a zero crossing.

### 10.6 Debt and top-ups

- A balance below zero at period end is **carried forward**: the next period opens at `limit − debt` (daily and monthly).
- Recorded as ledger entries (`close_period`, `carry_forward`, `top_up`, `limit_change`), never as a mutable field.
- **Admin actions:** change limit (all future periods) and **top-up** (one-off credits for the current period). A top-up pays off debt first by arithmetic and can trigger a deny → allow transition.

### 10.7 Billing safety: no unbilled usage

- **Usage** (~300 bytes, billing) and **traces** (KBs, observability) go to **separate topics**; only traces may ever be dropped or sampled.
- Producer: `acks=all`, idempotent, small batching window.
- When Kafka is slow or down, usage events overflow from memory to a **local append-only disk spool** and are replayed when Kafka returns (duplicates are harmless thanks to dedupe).
- A **daily reconciliation** compares ledger totals per provider with the providers' own usage reports and alerts on gaps.
- Remaining exposure: a hard crash loses events still in the producer's batching window (~10 ms). Writing every usage event to the spool first is the documented option if that ever matters.
- A **global daily ₹ cap** stops all non-admin traffic if total spend runs away (the eval hook is open to the internet).

---

## 11. Guardrails

### 11.1 PII redaction

**Detectors (always on):** Indian phone (`+91`/`0` prefixes, 10 digits starting 6–9) · email · **Aadhaar** (12 digits, optional spaces, first digit 2–9, **Verhoeff checksum** to cut false positives) · **PAN** (`[A-Z]{5}[0-9]{4}[A-Z]`).

**Per-team configuration:**

| Setting | Who | Notes |
|---|---|---|
| Custom detectors (regex + label, e.g. `EMPLOYEE_ID`) | Editor | Run on **RE2** (linear time, no catastrophic backtracking); compiled and test-run with a time budget on save; ≤ 10 per team, ≤ 200 chars each |
| Allow-list (exact strings or patterns never redacted, e.g. the public support number) | Editor | ≤ 10 per team |
| Disable a default detector | **Admin only**, reason required, audited | |

**Pipeline per message:** fixed detector order (Aadhaar → PAN → phone → email → custom) → overlapping matches resolved by longest match, then detector order → allow-listed matches dropped → typed placeholders (`[PHONE_1]`) → per-type counts on the trace.

Applied to the provider payload, every trace and payload, **and** the log serializer. The placeholder → value map lives only in request memory.

**Rehydration** (on by default, per-team flag): placeholders in `content` and `tool_calls[].function.arguments` are replaced with the original values in the response to the caller. While streaming, text after an unclosed `[` is held back (up to the longest placeholder) so a placeholder split across chunks is still replaced. Rehydrated values are never stored or cached.

### 11.2 Blocked topics

Per-team list (also settable through the eval hook). Normalised keyword/phrase match on user messages → 400 `blocked_topic` with a clear message, and a trace. Embedding-similarity matching is future work.

### 11.3 JSON-schema output

When `response_format` is `json_schema` (or the team policy sets a schema): validate the output with ajv; on failure make **one repair call** with the validation errors appended; then return valid JSON or 502 `invalid_model_output`. Repair applies to non-streaming requests; streaming responses are validated at the end and the result reported on the trace.

---

## 12. Semantic cache

### 12.1 Eligibility

Cacheable only when temperature ≤ 0.3, there are no tools, no PII was detected, no schema repair was needed, and the team has the cache enabled. Never stored: errors, truncated answers (`finish_reason: length`), schema-invalid outputs.

### 12.2 Lookup

```
key = sha256(team_id, cache_epoch, prompt_id@version, system_hash, route/model, temperature, normalised messages)

L1 exact (Redis):   GET cache:x:{team}:<key>                      → hit (~1 ms)
L2 semantic:        embed the question text (300 ms timeout)
                    WHERE team_id, cache_epoch, system_hash, prompt_version, route match
                      AND expires_at > now()
                    ORDER BY cosine distance LIMIT 1
                    hit if similarity ≥ threshold (default 0.95, per team)
                    prompts < ~40 chars also need exact normalised text equality
miss → provider → store asynchronously
```

Streaming hits are replayed as SSE chunks. `system_hash` covers the final system text (rendered registry prompt plus any client system message).

### 12.3 Team isolation (three independent layers)

1. `team_id` is inside the exact-cache key hash.
2. Every vector query filters `team_id = $1`.
3. Before serving, code asserts `row.team_id === ctx.team.id`; a mismatch is refused and logged as a security event.

Filtered HNSW search can lower **recall** (a missed hit), never correctness; pgvector's iterative scan or partitioning by team addresses it at scale.

### 12.4 Freshness and invalidation

| What changed | Handling |
|---|---|
| Prompt version | Automatic miss (version in the key); old entries become valid again on rollback |
| System prompt text / variables | Automatic miss (hash in the key) |
| Model or route (including fallback provider) | Automatic miss |
| Admin purge | Bump the team's `cache_epoch` (O(1), instant on every gateway, no race with in-flight writes); a global epoch exists for incidents |
| Real-world facts changed | Only TTL can catch this |

- **TTL:** absolute from creation; default 1 hour, per team 0 (off) to 7 days. Sliding TTL is rejected because it would keep the most popular answers alive forever.
- **Eviction** only at a per-team cap (e.g. 50k entries): Redis L1 uses `maxmemory-policy volatile-lfu`; for L2 a cleanup job deletes expired rows, then the lowest `hit_count` rows (oldest first on ties) for teams over the cap. `hit_count` is updated asynchronously in batches. No decay is needed because TTL bounds every entry's lifetime.
- **Metrics:** hit/miss per team per day → dashboard tile.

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
- **Rollback:** promote the previously live version (same path).
- **Transactional outbox:** the change and its announcement commit together; the relay publishes outbox rows to Kafka (at least once; consumers dedupe by revision).

### 13.3 Propagation and resolution

- Compacted topic `config.prompts`, keyed by `prompt_id`; events carry the template inline.
- Each gateway reads every partition (broadcast). On boot it rebuilds state from the compacted topic before reporting ready; afterwards it applies an event only if its `revision` is newer; every 60 s it reconciles a checksum against Postgres.
- `name` → in-memory live map; `name@N` → immutable version cache (one Postgres read on a miss, then cached indefinitely). **No network I/O per request.**
- Rendering is strict `{{var}}` substitution (no logic); missing or unknown variables → 400 listing them.
- **Consistency window:** ~100 ms–1 s; 60 s worst case if the bus is down.

### 13.4 Client system messages

The gateway's clients are team services, so OpenAI-style `system` messages must be accepted. With `prompt_id` **and** a client system message, the default is to **merge** (registry prompt first); a per-team `registry_only` flag rejects client system messages for strict governance.

### 13.5 Pinning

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
- **`redirect` (opt-in, requires a migration note):** the live version is served; on the first redirected turn the admin-authored note (e.g. "the refund window is now 10 days; earlier statements about 7 days are superseded") is inserted before the latest user message; headers flag the redirect.
- The live version can't be revoked; a revoked version can't be promoted without an audited un-revoke.
- A redirect changes the prompt prefix, so it costs one provider prompt-cache miss for that conversation (metered correctly).
- **Why block by default:** revocation means the version is wrong; continuing a conversation built on wrong instructions risks the model anchoring on or silently contradicting earlier answers. Redirect is the better experience only when someone has written down what changed.

---

## 14. Evals

- **Dataset (synthetic):** ~20 refund queries with expected outcomes (`eligible`, `not_eligible`, `escalate`, `ask_for_order_id`), including PII cases and mid-conversation rule-change cases; cases can be tagged `critical`.
- **Run:** dataset × prompt versions × models, enqueued as a BullMQ job; the runner calls the **gateway** with the `eval-runner` team key, pinned model and `prompt_id@N`, so evals share limits, budgets and traces with everyone else and can't starve production.
- **Scorers:** structured match on the decision label; tool-call correctness (eligibility checked before refund, escalation above the threshold); regex; LLM-as-judge with a rubric (a different model from the candidate, temperature 0, versioned judge prompt).
- **Results** per (version × model): accuracy, p50/p95 latency, mean cost (₹ and credits); counts shown alongside percentages given the small sample.
- **Gate:** optional per prompt, **required for prompts marked `critical`** (`refund-resolution` is seeded critical). Promotion requires candidate accuracy ≥ live − tolerance (2 points) **and** every critical case passing. Admins can override with a mandatory reason.

---

## 15. Observability

### 15.1 Traces

OpenTelemetry model: a trace is a tree of spans.

- Gateway spans: `auth` → `admit` → `guardrails.in` → `cache.lookup` → `route` → `provider.attempt` (one per retry/fallback, with outcome and chaos flag) → `guardrails.out` / `repair` → `finalize`.
- Agents send a W3C `traceparent`; each gateway request becomes a child span of the agent's turn, next to the agent's own tool spans (`get_order`, …), so a chat turn opens as one tree.
- Attributes follow OTel GenAI conventions (`gen_ai.request.model`, `gen_ai.usage.input_tokens`, …) plus team, key prefix, route, cache hit, fallback, prompt id/version, redaction counts, `cost_inr`, `cost_credits`, `pricing_version`, `usage_estimated`.

### 15.2 Payloads

- **On by default:** prompts, responses, tool calls and tool results are stored with the spans, because agent debugging needs them.
- **Redacted only.** Tool results usually arrive in the next request's messages and pass through redaction before storage; rehydrated values are never stored.
- Truncated per message part (8 KB) with a `truncated` marker.
- Per-team opt-out (metadata is still recorded).

### 15.3 Retention

- **Hot:** 14 days in ClickHouse (table TTL), queryable from the dashboard.
- **At scale and for compliance:** spans and payloads are exported to **cold storage (S3)** before expiring from ClickHouse and kept for the period the data-retention policy requires (months), with lifecycle rules for archive tiers and deletion. Large payloads can live in S3 from the start with a pointer on the span.

### 15.4 Pipeline

Gateway → `gateway.traces` (async) → trace sink (consumer group, batched inserts, commit after insert, idempotent on trace id) → ClickHouse. A worker outage delays traces without affecting request latency.

### 15.5 Dashboard

p50/p95 latency and error rate (per team, provider, model) · spend by team (₹ and credits) and debt · cache hit rate per team · fallback count · circuit-breaker states (live from Redis) · DLQ size · usage spool depth · prompt traffic per version · trace explorer with span trees.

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

**Partitioning:** `hash(team_id) % N` (12 partitions in the demo, 48–96 in production, chosen up front because adding partitions remaps keys). Many teams share a partition; each team's events stay ordered and are owned by one consumer.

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

| Table | Purpose |
|---|---|
| `teams` | Name, routing policy (JSON), rpm/tpm defaults, PII config, cache settings (`enabled`, `ttl`, `threshold`, `cache_epoch`), `blocked_topics`, `registry_only`, `pii_rehydrate`, `payload_logging`, `allowed_providers`, `created_via_eval_hook` |
| `api_keys` | `key_hash` (sha256, unique), `key_prefix`, team, name, rpm override, `revoked_at`, `last_used_at` |
| `budgets` | Team, period (daily/monthly), limit in credits |
| `ledger_entries` | Append-only: usage debits, `close_period`, `carry_forward`, `top_up`, `limit_change`; event id unique for dedupe |
| `balances` | Current balance per team/period (derived, updated with the ledger) |
| `consumer_offsets` | Kafka offsets committed with the ledger |
| `rate_cards` | `pricing_version`, `effective_from`, per-model rates, FX, markup |
| `prompts`, `prompt_versions`, `prompt_events` | Registry (§13) |
| `config_outbox` | Transactional outbox |
| `eval_datasets`, `eval_cases`, `eval_runs`, `eval_results` | Evals (§14) |
| `cache_entries` | Team, epoch, system hash, prompt version, route, key text, `embedding vector(1536)`, response, `hit_count`, `created_at`, `expires_at`; HNSW index on embedding, btree on `(team_id, system_hash)` |
| `admin_users`, `audit_log` | Admin identities, roles, every control-plane change |
| `demo_orders`, `demo_refunds`, `demo_escalations` | Synthetic data for the refund agent |

**ClickHouse:** `spans` (partitioned by day, TTL 14 days), `payloads` (or S3 pointers), materialised rollups per team/provider/model/minute for the dashboard.

**Redis keys:** `rl:{t:<team>}:k:<key>` (GCRA) · `cache:x:{t:<team>}:<hash>` · `cb:<provider>` · `lat:<provider>:<model>` · `bull:*`.

---

## 18. Admin, auth and audit

- **Login** with email + password (argon2-hashed), HTTP-only session cookie; seeded users for each role (test logins listed in the README).
- **Roles:**

| Role | Can |
|---|---|
| viewer | Read dashboards, traces, prompts, evals |
| editor | Manage prompts (add versions, run evals, promote non-critical prompts or with a passing gate), team policies, custom PII detectors, allow-lists, cache settings |
| admin | Everything, plus keys, limits, top-ups, disabling default PII detectors, revoking prompt versions, overriding the eval gate, purging caches, creating teams |

- Every control-plane change writes an `audit_log` row (actor, action, target, before/after, reason) and, where it affects gateways, an outbox event.
- API keys are shown once at creation; only the hash and a display prefix are stored.

---

## 19. Failure modes

| Failure | Behaviour | Notes |
|---|---|---|
| One provider down or slow | Breaker opens; bulkhead contains slowness; traffic falls back | Core requirement |
| All providers down | 503 with every attempt on the trace | Nothing left to try |
| Redis down | Rate limits fall back to local per-instance limiters; exact cache skipped; budget enforcement unaffected (in-memory flags) | Never fail closed |
| Kafka down | Requests continue; usage spools to disk; config stays at last known state; budgets enforced by local accumulators; config changes queue in the outbox | Replay on recovery |
| Aggregator down | Usage waits in Kafka; flags stop changing; local accumulators bound overshoot | Catches up from offsets |
| Trace sink / ClickHouse down | Traces wait in Kafka; no effect on latency | |
| Postgres down | Warm requests continue (config in memory); semantic cache skipped; admin unavailable; ledger persistence waits | Cold keys can't be resolved |
| Embedding API slow | 300 ms timeout → cache skipped | The cache never adds latency |
| Admin down | No effect on traffic | Gateways never call admin |
| Gateway instance crash | Load balancer routes around it; in-flight streams on that instance fail; at most ~10 ms of unsent usage events lost | Graceful shutdown loses nothing |

---

## 20. Scaling and bottlenecks

**Warm path cost:** one Redis call before the provider, no Postgres (except a semantic-cache lookup on exact misses). A refund-agent turn is 2–4 gateway calls (tool loop). Gateway cost is dominated by open streams, not CPU per request.

**Sketch at 20k requests/s peak** (≈5 s average stream → ~100k concurrent):

| Component | Estimate | Scales by | Breaks first? |
|---|---|---|---|
| Provider quotas | Tokens/min per org key | Multiple keys, regions, per-team concurrency caps, queueing for batch callers | **First (outside our control)** |
| Semantic cache reads | Up to one vector query per cacheable miss | Exact layer first, per-team opt-in, read replicas, dedicated vector store | **First of ours** |
| Gateway | ~30–50 instances | Replicas | Linear |
| Redis | Tens of k GCRA ops/s | Redis Cluster; team keys share a hash tag; split counters for a very hot team | Third |
| Kafka | ~40 MB/s of events | Partitions and brokers | Comfortable |
| ClickHouse | ~1.7B spans/day | Shards, TTL + cold storage | Comfortable |
| Workers | Event volume | Consumers up to the partition count | Easy |
| Postgres | Control plane + ledger batches | PgBouncer, separate read/write pools, then separate databases | Connections if pooling is forgotten |

---

## 21. Deployment

### 21.1 Demo (live link until 31 Jan 2027)

- **One EC2 instance** (~2 vCPU / 8 GB, ARM, `ap-south-1`) running the same `docker compose` file as local development: gateway ×2, admin, worker, eval-runner, refund-agent, mcp-server, Postgres, Redis, Kafka, ClickHouse, Caddy.
- **Caddy** terminates HTTPS (automatic certificates) and routes paths to services.
- Images built by **GitHub Actions** and pushed to **ECR**, authenticating to AWS with **OIDC** (no long-lived keys).
- Access via **SSM Session Manager** (no SSH); security group allows only 80/443.
- Secrets in **SSM Parameter Store**, injected at deploy time.
- **CloudWatch** logs and an uptime check on `/healthz`; **AWS Budgets** alarm.
- Provider-side hard spend caps and the global daily ₹ cap.
- Nightly `pg_dump` to S3.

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

### 21.3 Local development

```
docker compose -f infra/docker-compose.yml up -d postgres redis kafka clickhouse
pnpm i && pnpm db:migrate && pnpm db:seed
pnpm dev        # all apps in watch mode
pnpm test       # Vitest with the mock provider, no real spend
```

---

## 22. Security

- API keys: random, shown once, stored as sha256 + display prefix; revocation propagates in ~1 s.
- Tenant isolation: `team_id` in every cache key, every query and a code-level post-check.
- PII: redaction before providers, traces, payloads and logs; mapping only in memory.
- Secrets: `.env` (gitignored) locally, SSM Parameter Store in AWS; `gitleaks` in a pre-commit hook and CI.
- Admin: hashed passwords, roles, audit log; risky actions admin-only with reasons.
- Custom regex runs on RE2 to prevent ReDoS.
- The eval hook is protected by the global daily spend cap and provider spend caps.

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
| Credits vs ₹ | Credits internally for one unit across costs; ₹ externally as the brief requires |
| Demo vs production infrastructure | Same code; managed services documented, not paid for |

---

## 24. Future work

- **Routing rules:** ordered, first-match rules per team plus escalation on schema failure; confidence cascades only with a reliable confidence signal.
- **Debt policy:** daily budgets reset clean, capped monthly carry-over, write-off, unrecovered-debt alerts.
- **Per-team concurrency caps** (protects shared provider quota; tightens the budget overshoot bound).
- API key rotation with a grace window.
- Cost-aware cache eviction; partitioned cache tables per team.
- Write-ahead usage spool for every event.
- Shadow traffic and A/B routing with online metrics.
- Hindi PII detection (Devanagari digits, number words near "फ़ोन"/"मोबाइल").
- Schema registry for event schemas; multi-region.

---

## 25. Walkthrough answers

1. **Where does the hot path start and end, and what is off it?** From request parsing to the last SSE byte: auth, prompt resolution, redaction, admit (one Redis call), cache, route, execute, output checks. Ledger updates, traces, cache writes, rollups, evals and config propagation are all asynchronous.
2. **How does the circuit breaker work?** Per provider in Redis: opens on ≥ 5 failures in 30 s at ≥ 50% error rate (≥ 8 calls), half-opens after 20 s with 2 probes, closes on success. Shared across replicas, cached locally for 1 s, never fed by chaos tests.
3. **How does the cache avoid wrong answers?** Strict eligibility, exact filters on team, epoch, system hash, prompt version and route, a 0.95 similarity threshold with an exact-text guard for short prompts, absolute TTLs, and invalidation by versioned keys.
4. **How do budgets stay accurate with streaming and concurrency?** The gateway meters actual usage per attempt; one aggregator per team partition rates it exactly once; admission is optimistic, overshoot is bounded by rate limits and recovered as carried debt.
5. **How is PII kept out of providers and logs?** Redaction runs before the provider call and again in the log serializer; traces and payloads only ever see redacted text; Aadhaar uses Verhoeff to reduce false positives; teams add detectors (RE2) and allow-list false positives.
6. **How does prompt promotion work without a deploy?** Atomic pointer swap + outbox → compacted Kafka topic → in-memory map on every gateway; live in ~1 s, 60 s worst case; pinned clients keep their version unless it's revoked.
7. **What breaks first at 10×?** Provider quotas, then semantic-cache vector reads; then a very hot team's Redis keys. Fixes: more provider keys and concurrency caps, a dedicated vector store or replicas, split counters.
8. **Why Fastify for the gateway and Mastra for the agent?** The gateway is infrastructure with strict latency and byte-level streaming needs; the agent is an application where a framework adds value. Pointing Mastra at the gateway's OpenAI-compatible `baseURL` proves any team can adopt the platform unchanged.
