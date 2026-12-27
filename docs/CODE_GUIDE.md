# Code guide

Where things live and how one request travels. Read the files in this order and you have seen the core.

## A request, step by step

`POST /v1/chat/completions` arrives in [`apps/gateway/src/server.ts`](../apps/gateway/src/server.ts) and is handed to [`pipeline.ts`](../apps/gateway/src/pipeline.ts). `chatCompletions()` reads from top to bottom as the whole hot path. Everything about one request sits in one object, `RequestContext` ([`context.ts`](../apps/gateway/src/context.ts)).

| Step | File in `apps/gateway/src/` | Read this for |
|---|---|---|
| 1 Auth | `steps/auth.ts`, `config-store.ts` | Keys from memory, one Postgres read on a miss |
| 2 Parse | `steps/parse.ts` | What is refused with a 400 |
| 3 Prompt | `steps/prompt.ts` | `name`, `name@3`, variables, revoked versions |
| 4 Output schema | `steps/guardrails-out.ts` `prepareOutputCheck` | Compiled first, so a broken schema costs nothing |
| 5 Redaction, topics | `steps/guardrails-in.ts`, `packages/shared/src/pii/` | After this step only placeholders exist |
| 6 Limits, budget | `steps/admit.ts`, `budget.ts`, `packages/redis/src/scripts.ts` | The one Lua call |
| 7 Cache | `steps/cache.ts`, `cache/keys.ts`, `cache/semantic.ts` | `keys.ts` is where wrong answers are prevented |
| 8 Route | `steps/route.ts`, `packages/shared/src/policy.ts` | Policy to ordered list of models. `orderModels` is shared with the preview in the admin app |
| 9 Execute | `steps/execute.ts` | Keys, retries, fallback, breaker, timeouts |
| 10 Provider | `providers/openai.ts`, `providers/anthropic.ts`, `providers/openai-compatible.ts` | Translation both ways, streaming |
| 11 Stream out | `steps/stream.ts` | SSE, placeholders split over chunks, slow readers |
| 12 Repair | `steps/guardrails-out.ts` `enforceSchema` | One repair call, then a 502 |
| 13 Settle | `steps/finalize.ts` `settleRequest` | Spend counter, before the last byte |
| 14 Finalize | `steps/finalize.ts` `finalize`, `events/publisher.ts`, `events/spool.ts` | Usage event, trace, disk spool when Kafka is away |

## What happens after the answer

| What | Where |
|---|---|
| Usage event to ledger, exactly once | `apps/worker/src/budget/aggregator.ts`, then `ledger.ts` |
| Period change, debt, top-ups | `apps/worker/src/budget/balances.ts`, `timers.ts` |
| Traces to ClickHouse | `apps/worker/src/traces.ts` |
| Config changes to gateways | `packages/db/src/control.ts` writes the change and an outbox row, `apps/worker/src/outbox.ts` publishes it, `apps/gateway/src/config-store.ts` applies it |
| Broken messages | `apps/worker/src/budget/retry.ts`, `dlq.ts` |
| Housekeeping | `apps/worker/src/maintenance.ts`, `reconcile.ts` |

## Resilience

| What | Where |
|---|---|
| Breaker rules | `packages/redis/src/breaker-rules.ts` (numbers), `scripts.ts` (Redis), `apps/gateway/src/resilience/breaker.ts` (without Redis) |
| Provider key pool | `apps/gateway/src/providers/credentials.ts` |
| Providers an admin can add, with prices and differences | `packages/shared/src/provider-list.ts`; laid over stored rows by `withList` in `provider-config.ts` |
| Which providers and models exist | `packages/shared/src/catalogue.ts` (`Catalogue`), `provider-config.ts`; replaced as a whole in `config-store.ts` |
| Locking and opening provider keys | `packages/shared/src/sealing.ts`: `seal` in the admin app, `open` in the gateway, nobody else |
| Is this address allowed? | `packages/shared/src/address.ts` |
| Adapters of added providers | `apps/gateway/src/providers/registry.ts` |
| A/B tests: who is on which side | `packages/shared/src/split.ts`; chosen in `steps/route.ts` `choosePolicy`, compared in `packages/analytics/src/queries.ts` `splitReport` |
| Shadow copies | `apps/gateway/src/shadow.ts`, called at the end of `finalize`. Reports and the blind comparison: `apps/admin/src/lib/shadow.ts` |
| Numbers and winners of A/B tests | `apps/admin/src/lib/ab-tests.ts`, read from the audit log |
| Test calls for the admin app | `apps/gateway/src/provider-check.ts` |
| Error classes: whose fault is it? | `apps/gateway/src/providers/http.ts`, `types.ts` |
| All numbers in one place | `apps/gateway/src/settings.ts` |

## Tracing, logs, scaling

| What | Where |
|---|---|
| Where the trace id comes from | `packages/shared/src/ids.ts` `incomingTrace` |
| The log format, and what is cleaned | `packages/shared/src/log.ts`; the gateway writes it through `apps/gateway/src/logger.ts` |
| The line for each request | `apps/gateway/src/steps/finalize.ts` `logRequest`; for each failed provider call `steps/execute.ts` |
| The tree on the page of a trace: tool calls of apps without spans, shadow copies | `apps/admin/src/lib/conversation.ts`, `span-tree.ts` |
| Everything about one id | `scripts/trace.ts`, `packages/analytics/src/queries.ts` `findTraceId` |
| Load up to the limit | `scripts/stress.ts` |
| Tests for production scale | `scripts/load/`: `run.ts` has the tests, `generator.ts` sends, `lib.ts` measures. See [LOAD_TESTS.md](LOAD_TESTS.md) |
| Refusing work when the core is busy | `apps/gateway/src/resilience/loop-lag.ts` |
| Kubernetes | `infra/k8s/`, `scripts/k8s.sh` |

## The other apps

| App | Start reading at |
|---|---|
| `apps/admin` | `src/lib/api.ts` (login and roles for every route), `src/app/(admin)/` (pages), `packages/db/src/control.ts` (what the buttons do) |
| `apps/eval-runner` | `src/worker.ts`, `run.ts`, `play-case.ts`, `players/` (one for each kind of pack), `outage.ts` (waiting for the database). The file format is `packages/shared/src/eval-pack.ts`, changing a pack and the gate `packages/db/src/packs.ts` |
| `apps/refund-agent` | `src/tools.ts` (the server checks every refund again), `policy.ts` |
| `apps/mcp-server` | `src/server.ts` |
| `apps/provider-standin` | its `README.md` |

## Shared packages

`packages/shared` (types, errors, PII, prices, budgets in Indian time) · `packages/db` (schema, migrations, seed, control-plane actions) · `packages/redis` (keys and Lua) · `packages/kafka` (producer, consumers, topics) · `packages/analytics` (ClickHouse).

## Tests

| Command | What it runs | Needs |
|---|---|---|
| `pnpm test` | Unit tests beside each app and package | nothing |
| `pnpm test:integration` | Lua scripts, ledger, admin API, agent, against real stores | the running system |
| `pnpm test:e2e` | `tests/e2e/`: the contract and every feature through HTTP | the running system |
| `pnpm test:failures` | `tests/failures/`: stops each store and checks that requests go on | the running system |
| `pnpm loadtest` | 50 streams at a time | the running system |
| `pnpm stress` | More and more load, until the target breaks | the running system |
| `pnpm load all` | A mix of requests, spikes, outages, millions of rows | the running system, and time |
| `pnpm cache:pairs` | How close real embeddings put 42 new pairs of questions, per threshold | an OpenAI key, less than one paisa |
| `pnpm real` | The four models, personal data, fallback, cache threshold, token counts | your own provider keys, a few rupees |
| `scripts/k8s.sh load`, `roll`, `crash` | Scaling, replacing and losing gateways under load | a local cluster |
| `pnpm check:kafka` | What only a real broker can show | Docker |
| `scripts/smoke.sh` | 22 checks with curl against `$BASE_URL` | a running system anywhere |
