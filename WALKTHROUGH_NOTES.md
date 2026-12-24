# Walkthrough notes

Short answers first, then what to open in the code. The four questions the brief names come first.

## 1. Where does the hot path end?

At the last byte of the answer. On it: auth, prompt, redaction, one Redis call for limits and budget, cache lookup, routing, the provider, output checks, and one last Redis write (spend counter and exact cache entry). That last write is on purpose: the caller's next request has to see it.

Off it: usage events, ledger, traces, vector writes, dashboards, evals, config changes. If Kafka is away, usage events go to a file on disk and are sent later. Traces may be dropped, usage never.

*Open:* `apps/gateway/src/pipeline.ts`, from `chatCompletions` to `finalize`.

## 2. How does the circuit breaker open and close?

One breaker per provider, in Redis, so all gateways share it.

- **Opens** after at least 5 failures among at least 8 calls in 30 seconds, when half or more failed. The minimum of 8 stops two bad calls at night from opening it.
- **Half-open** after 20 seconds: two probe requests go through.
- **Closes** when a probe works, opens again when one fails.

What does not count: a caller's own bad request, a caller who hangs up, chaos tests, a bad key while another key works. If every provider is open, the one with the oldest failure is tried anyway, because a try is better than a sure 503. Chaos requests have their own breaker per team, so it can be shown without hurting anyone.

*Open:* `packages/redis/src/breaker-rules.ts`, `BREAKER_REPORT` in `scripts.ts`, `steps/execute.ts`.

## 3. How do you stop the cache from serving a wrong answer?

By making a miss the easy outcome.

1. **Not everything may use it:** no tools, no temperature above 0.3, no personal data, no pictures, no chaos.
2. **Everything except the question must be equal:** team, prompt version, system text, model or route, earlier turns, every setting.
3. **The question** must be 0.90 similar, and its numbers, signs and negations must be the same. "After 7 days" and "after 10 days" are almost the same vector. Two questions that differ in one word, or where words trade places, count as different: real embeddings put "Mumbai to Nagpur" and "Nagpur to Mumbai" at 0.98. Questions under 40 characters need the same words. Code needs the same text.
4. **Not everything is stored:** no cut-off answers, no repaired ones, none from a fallback model.
5. **Time:** one hour, counted from when the answer was made. A purge raises a number in the key.

Team isolation is checked three times: in the key, in the query, and in code before serving.

*Weak spot, say it yourself:* two long questions that differ only in a name can still be too similar. The threshold is per team, and it has only been tried with invented embeddings.

*Open:* `apps/gateway/src/cache/keys.ts`.

## 4. What breaks first at 10x traffic?

1. **Provider limits.** Tokens per minute per organisation. More keys of the same organisation do not help. Higher tiers, a second organisation, or a third provider do.
2. **Vector lookups in Postgres.** Every cacheable miss compares against the team's stored questions. Next steps: a partition and index per large team, then read replicas or a separate vector store.
3. **One very busy team in Redis.** All its counters sit in one slot. Split the counter.

Gateways scale by adding copies: one core carries about 200 streams (measured), and the Kubernetes files add pods by themselves at 60% CPU. Kafka and ClickHouse are far from their limits.

## 5. How do budgets stay accurate with streaming and many requests at once?

Two numbers with two jobs. **Redis** counts spend right before the last byte, and the rate limit call reads it, so the next request knows. **The ledger** in Postgres is the truth: one worker owns each team's events, writes the charge and the Kafka position in one transaction, and skips an event id it has seen.

The token counts are the provider's own, from the end of the stream. If the caller hangs up, the provider still bills, so we estimate and mark it.

A burst can pass a nearly empty budget, because nobody knows an answer's length beforehand. That is limited to what is in flight and comes back as debt in the next period. Reserving the worst case would refuse teams that still have money.

*Open:* `ADMIT` in `packages/redis/src/scripts.ts`, `steps/finalize.ts`, `apps/worker/src/budget/ledger.ts`.

## 6. How is personal data kept out of providers and logs?

Phone, email, Aadhaar and PAN become `[PHONE_1]` before anything else looks at the text. The real values stay in the memory of that one request and are put back into the answer, also when a placeholder arrives split over two pieces of a stream. The trace writer and the logger run the same detectors again.

**Wrong hits:** every 12-digit number counts as Aadhaar, because made-up test numbers fail the checksum. The caller does not notice, since the value comes back. Teams can exempt their own support number.
**Misses:** names and addresses are not detected.

*Open:* `packages/shared/src/pii/detectors.ts` and `redactor.ts`.

## 7. How does a prompt go live without a deploy?

Promoting changes one pointer in Postgres, and only if nobody else changed it since you looked. The same transaction writes an outbox row, so the change and its announcement cannot get separated. A worker publishes it to Kafka, and every gateway updates its memory: about a second, a minute at worst if Kafka is away. A critical prompt needs a passing eval run first.

A conversation stays on its version by sending `name@3`, which it learned from a response header.

*Open:* `promotePrompt` in `packages/db/src/control.ts`, `config-store.ts`.

## 8. Why Fastify for the gateway and Mastra for the agent?

The gateway needs control over every byte and millisecond: its own retries, breakers, stream handling. A framework would be in the way. The agent is an ordinary app with a tool loop, where a framework saves work. It uses the gateway through a standard OpenAI client, which shows that any team can.

## Also worth knowing

- **Rate limit:** a token bucket and a count per minute together. The bucket alone lets a slow caller get a sixth request at rpm 5. The count alone allows a double burst at the edge of a minute.
- **Key pool:** two keys of one organisation are safety, not speed.
- **HNSW index:** it was in the first design and came out after a measurement. With many teams in one table it found other teams' rows, filtered them out, and returned nothing.
- **What is not proven yet:** see the top of `docs/TEST_REPORT.md`. Real providers, real Kafka, Docker and a one-node cluster have been tested. A deployment with HTTPS, more than one node and 1,000 requests a second have not.
