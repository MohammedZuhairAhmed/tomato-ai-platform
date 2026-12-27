# Finding out what happened

One key follows a request through everything: the **trace id**, 32 hex characters.

## Where the key is

| Who | Where they see it |
|---|---|
| A caller | Header `x-request-id` (and `x-tomato-trace-id`) on every answer, errors included. The OpenAI SDKs show it as `response._request_id`, and as `request_id` on their errors |
| A caller with an error | `error.trace_id` in the body, also in the error at the end of a broken stream |
| A customer in the refund chat | The link under each answer, and "Reference: …" under an error |
| Every log line about a request | `trace_id` |
| ClickHouse | `trace_id` on requests, spans and payloads |
| The ledger in Postgres | `trace_id` on every charge |
| OpenAI | We send `x-client-request-id: <trace id>-<number of the attempt>`, so their support can find a call that never answered |

**A caller can bring their own.** A W3C `traceparent` is continued, so our spans hang under theirs. Without one, an `x-request-id` that is a UUID or 32 hex characters becomes the trace id. Anything else is ignored, and we make one. Billing never depends on this id: a repeated trace id still pays.

**The other direction works too.** Each provider call stores the id that OpenAI or Anthropic gave it (`tomato.provider_request_id` on the span, `provider_request_id` in the log). Search for that id and you get our trace.

## From a key to the whole story

```bash
pnpm trace 01a2a4a6bffc3636cae77e851f2b0526
```

prints everything in the order it happened: spans from ClickHouse, charges from Postgres, and the log lines of all services. Shortened, from a real run of the refund agent:

```
      0  refund-agent  span agent.turn                       221.0 ms
     81  gateway       span gateway.request                   40.2 ms cache=bypass team=refund-agent
     85  gateway       span provider.attempt                  12.9 ms model=claude-haiku-5-5 key=anthropic-1-33fe provider_request_id=req_013D…
    121  gateway-1     INFO request                           status=200 attempts=1 tokens_in=792 tokens_out=14 latency_ms=40 overhead_ms=6.7
    142  refund-agent  span get_order                         6.0 ms
    222  refund-agent  INFO chat turn                         tools=["get_order"] provider=anthropic
    555  worker        charged in the ledger                  ₹0.007758 for 806 tokens
```

It takes the trace id, a UUID, a `request_id` from a log line, or the provider's own id. In Kubernetes: `scripts/k8s.sh trace <id>`. In the browser: Admin, Traces, paste any of these ids into the search field; the page shows the spans as a tree, and what was charged.

## Logs

Every service writes one JSON object per line to its standard output, with the same names:

| Field | Meaning |
|---|---|
| `ts`, `level` | UTC time; `debug`, `info`, `warn`, `error` or `fatal` |
| `service`, `instance` | `gateway`, `worker`, `admin`, `refund-agent`, `eval-runner`, `mcp-server`; which copy of it |
| `msg` | A fixed text, so it can be counted. Details are in fields, not in the text |
| `trace_id` | On every line about a request |

`level` says who has to act:

| Level | Means | Examples |
|---|---|---|
| `error` | Something of ours or of a provider is broken | `circuit breaker changed` to open, `Kafka is not reachable`, `request failed` with a 5xx |
| `warn` | It was handled, or the caller has to change something | `provider call failed` and a fallback answered, `request failed` with a 4xx, `usage event failed, trying again later` |
| `info` | Normal | `request`, `chat turn`, `eval run finished` |
| `debug` | Details, off by default | `provider answered`, `usage charged`. `LOG_LEVEL=debug` in `.env` |

What is never in a log: request or answer texts (a provider's own error message may quote a few words of one, cleaned), API keys (a provider key has a short label, a team key its first ten characters), and personal data. Every text goes through the same detectors that clean requests.

**Questions the logs answer.** `$LOGS` is `docker compose --env-file .env -f infra/docker-compose.yml logs --no-log-prefix`, or `kubectl -n tomato logs -l app.kubernetes.io/part-of=tomato --tail=-1`:

```bash
$LOGS | grep '^{' | jq -c 'select(.level=="error" or .level=="fatal")'                                    # what is broken
$LOGS | grep '^{' | jq -c 'select(.trace_id=="…")'                                                        # one request
$LOGS | grep '^{' | jq -r 'select(.msg=="provider call failed") | "\(.provider) \(.kind) \(.provider_status)"' | sort | uniq -c
$LOGS | grep '^{' | jq -r 'select(.msg=="request failed") | "\(.team) \(.status) \(.code)"' | sort | uniq -c | sort -rn
$LOGS | grep '^{' | jq -c 'select(.msg=="request" and .overhead_ms>100)'                                  # slow because of us
```

Lines that do not start with `{` are Next.js starting, or a program that crashed before it could write a proper line: `$LOGS | grep -v '^{'`.

## From a complaint to the cause

| They say | Look at | It usually is |
|---|---|---|
| "I got an error" | `pnpm trace <error.trace_id>`: the `request failed` line has `code` and `reason` | The reason is in plain words |
| "I got a 429" | `code`: `rate_limit_exceeded` is requests per minute, `budget_exceeded` is money | Admin, Teams: raise the limit or top up |
| "I got a 503 overloaded" | `reason` on the `request failed` line, `gateway_loop_lag_ms` and `gateway_in_flight` in `/metrics` | Too few gateways for the moment, or one team with 100 requests open |
| "It is slow" | `latency_ms`, `ttfb_ms` and `overhead_ms` on the `request` line. Overhead is our part | High overhead: too few gateways, see `gateway_overhead_ms` in `/metrics`. Low overhead: the provider, look at its `provider.attempt` spans |
| "The answer came from another model" | `fallback: true`, and the `provider call failed` or `provider skipped` line before it | `kind` says why: `rate_limited`, `timeout`, `bad_key`, `no_credit`, `unavailable` |
| "The cache is never used" | The header `x-tomato-cache-reason` on the answer | It is there when the request may not use the cache, and says why: `personal-data`, `tools`, `temperature`, `cache-off`, … |
| "It answers with old text" | `cache: hit` on the `request` line | Admin, Teams: purge the cache |
| "The bill is wrong" | The charges of the trace, with tokens and price version | One line per provider call. A failed attempt that used tokens is billed too |
| "Our provider wants the request id" | `provider_request_id` on the attempt | Give them that, or our `x-client-request-id` |
| Nothing is found | Traces need about two seconds. They are dropped while Kafka is away; charges and logs are not | Search the logs for the id |
