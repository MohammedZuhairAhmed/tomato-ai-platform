# Technical decisions made while building

[ARCHITECTURE.md](../ARCHITECTURE.md) section 3 lists the design decisions D1 to D32. This page records what changed while the code was written, and the facts about the providers that the code relies on.

## 1. Where the first design changed

| Decision | First idea | What the code does | Why |
|---|---|---|---|
| D6 Routing | One policy per team | Default policy plus optional named routes, picked by the `model` name | The brief asks for a policy per route |
| D7 Rate limit | GCRA token bucket | Bucket **plus** a count per minute, in the same Redis key and call | The bucket refills while calls run. At rpm 5 and 3 s per call, a sixth request passed within the minute |
| D8 Budgets | Ledger pushes allow or deny | The same, plus a shared spend counter that the rate limit call reads | The ledger is 1 to 2 s late, so the next request after the budget ran out still passed |
| D9 Credits | Whole credits | Thousandths of a credit | A ₹0.0013 request rounded up to 2 credits costs 54% too much |
| D14 Gateway start | Rebuild configuration from Kafka | Load from Postgres, then follow Kafka | A gateway could not start while Kafka was down |
| D17 Cache | HNSW index | Exact scan over the rows that match all filters | Measured: with many teams in one table the index collected 40 rows of other teams, filtered them all out and found nothing |
| D17 Cache | Temperature must be ≤ 0.3 | A request without a temperature is cacheable too | Most callers never send one. An explicit 0.7 is still never cached |
| D17 Cache | Threshold 0.95 | 0.90, and rules for look-alikes | Measured with real embeddings: at 0.95 only 4 of 110 rewordings hit, at 0.90 it is 24. Without the rules, 0.95 did not stop wrong answers either: "Mumbai to Nagpur" and "Nagpur to Mumbai" are 0.98 alike |
| D17 Cache | Compare with every entry of the team, prompt and system text | At most 1,000 of them, and an index that also covers the guard tokens | Found by `pnpm load bigdata`: with 50,000 entries a lookup took 200 ms, more than its 100 ms limit, so each of these requests waited 100 ms for nothing. Now 15 to 28 ms |
| Overload | Refuse above 1,000 requests at once | Also refuse while the event loop is late | Found by `pnpm load spike`: a gateway was far too busy with 600 streams already, and everyone waited up to 9 s |
| D18 Aadhaar | Only numbers with a valid checksum | Every 12-digit number | Nine of ten made-up numbers fail the checksum and would have reached the provider |
| D13 Usage never lost | The worker's position in a topic is in Postgres | The same, and `pnpm topics` forgets the position of a topic that had to be created again | Found by the stress test, which compares answers with charges: after Kafka lost its data, an old position skipped the first new messages |
| D24 Provider keys | One key per provider | A small ordered pool | A revoked key or an empty account should not take a provider away |
| D27 Labels | One form of label for every key | `openai-1-3f9a` for keys in the settings, `openai-9G5FAV-3f9a` for keys from the admin app | A key in the settings has no id, and alerts and tests know the old form |
| D28 First key | Checked with a call to the cheapest model | Before there is a model, with the provider's list of models | The key comes before the model in the steps, so there is nothing to call yet. A provider without such a list passes, and the check of the first model tests the key |
| D28 Keys in the settings | Shown without buttons | One button: "Switch on", only when the provider had refused the key | The table on the dashboard that had this button is gone, and somebody has to be able to end it |
| D21 Eval gate | Any finished run of the prompt counts | Only a run of its own pack, in its current revision, on every model of the pack (D32) | A run on an easy data set would have opened the gate |

## 2. Rules that are easy to miss

- **Usage events have their own id.** The trace id can come from the caller (`traceparent`). Deduplicating on it would let a caller repeat it and pay once.
- **Settling happens before the last byte.** The spend counter and the exact cache entry are written first, so the caller's very next request sees both.
- **The embedding call waits for a reason.** It starts together with a cheap "is there anything to compare with?" query. If there is nothing, the request goes on at once.
- **A request waits 500 ms for an embedding, and the call may take 2 seconds.** After the wait the request goes on without the semantic cache, but its answer is still stored when the embedding arrives. Until 27 December the call was cut off at 500 ms, so with a slow provider such answers were never found by other words.
- **`x-tomato-cache` is only `hit` or `miss`.** A request that may not use the cache says `miss`, and `x-tomato-cache-reason` says why. A caller has to know two values only.
- **`x-tomato-fallback` is true only when the provider differs** from the policy's first choice, not when a second key or a second model of the same provider answered.
- **`fastest` tries an unmeasured model 5% of the time.** Otherwise a provider that became faster would never be noticed.
- **On a price tie, `cheapest` takes the model with the higher quality rank.** Today that is `claude-haiku-5-5` before `gpt-6-luna`.
- **Caller errors never touch a breaker,** whether the provider reports them or our own translation finds them.
- **An unknown message field is not passed on.** It could carry personal data past the redaction.
- **Promotion looks at the newest eval result of every model.** A failure on one model cannot be hidden by a later run on another.
- **Any change to an eval pack except its two switches raises the revision** and so closes the gate until the next run, also a change that only makes it stricter.
- **An edit of a case keeps its name, and is still a new row.** Results point to the row, so an old run shows the old text.
- **`must_match` takes plain words.** A dot is a dot. A pattern has to be asked for with `{"pattern": "..."}`.
- **The part for evals is checked by the runner, the budget by the gateway.** A run can pass its part by what is under way. It cannot pass the team's budget by more than any other request could.
- **Lowering a budget lowers the part for evals with it,** if it would be larger. A part that somebody names and that is too large is refused.
- **A new policy does not try models outside its list.** Somebody who names two models expects those two. When both belong to one provider, the preview says that there is no fallback.
- **An A/B test has a number of its own.** The end of a test is a version of the policy too, so people saw tests 1, 3 and 5. Numbers and winners are read from the audit log. The page also says which version a trace shows.
- **The reason of a platform cost is a new field of the event, not a new value of `purpose`.** During a deploy an old worker meets events of a new gateway. It ignores a field it does not know, but a value it does not know would send the charge to the dead letters.
- **A tool of an app that sends no spans is derived when the page is shown,** and not stored. The gateway only knows when the model asked and when the result came back, and the page says so. A shadow copy gets its row in the same way.
- **An eval run waits for Postgres twice, 2 and 10 seconds.** Longer would hold up the other runs. The calls that were open are paid twice, at most four.
- **A visitor's refund counts for a day.** The demo is public. Without an end, every order would be refunded one day, and the best example would be gone.
- **A model is told what a placeholder is.** Without a word about it, models took `[PHONE_1]` for a template that nobody had filled in and said so, to a customer who had typed a real number and saw it again in the answer. The note is added only when something was replaced, after the instructions of the caller.
- **The dashboard shows money by who paid and everything else by who called.** A team that only paid for evals has a row with no requests. What the platform pays for itself (embeddings of the cache, shadow traffic, checks of providers and keys) belongs to no request and no team, so it has a row of its own from the ledger. Teams plus that row are the total bill.
- **A deleted eval pack keeps its row,** and a new import for the same prompt continues its revision numbers.
- **Quality ranks and the "fast until measured" values** in `packages/shared/src/catalogue.ts` are our own estimates, not published numbers.

- **A gateway can answer `overloaded` with few requests open.** Then its one core is busy, for example with very long prompts. `gateway_loop_lag_ms` in `/metrics` shows it, `MAX_LOOP_LAG_MS` sets the limit and `0` switches it off.
- **Providers of the list, read on their own pages on 27 December 2026.** Groq takes a JSON schema neither with streaming nor with tools, so its models count as having none. Its cached input costs half. DeepSeek's pages disagree on `reasoning_effort: "none"`, so the gateway sends `thinking: {"type": "disabled"}`, which both name. Its prices are those of peak hours: off-peak costs half, and a rate card has one price per model, so off-peak use is charged too high. Mistral's address for the OpenAI format is a public preview, and its pages do not say whether it takes `seed`, `stream_options` or a forced tool call there. `seed` is left out, the other two are part of the check. Groq was called with a real key on 27 December 2026: plain, streamed, with tools, and as the provider that is down. **Mistral and DeepSeek have not been called for real yet.** OpenAI (GPT-6) and Anthropic (Claude Opus 5.6) passed the same check on that day as providers added by address.
- **A new address of a provider deletes its keys.** They were typed in for the old one. The locked text would not open for the new one either.
- **A check counts for exactly the settings it tested.** Another upstream name, ability, address or name of the output limit switches the model off until the next check.
- **An A/B test counts only fair requests.** One with tools, when one of the two models cannot do tools, is answered and not counted.
- **`fallback` does not say that the other side answered** when both models are at one provider. The comparison and the cache look at the model.
- **A copy for a shadow test is made in `finalize`,** after everything the caller waits for, and it can only be skipped, never delayed.
- **The name of a model is used once,** also after it is deleted. Old charges carry it.
- **A gateway remembers for up to 3 seconds that it took a key out of use.** Switching it on in the very moment it failed therefore takes that long.
- **An id is never cleaned.** A trace id with ten digits in a row looks like a phone number. The gateway's log changed about one id in fifty until 24 December, and that line could no longer be found.
- **The edge in Kubernetes asks gateways in turn,** not the least busy one. A pod that crashed has nothing open and would look like the best choice until DNS forgets it.

## 3. What the platform cannot catch

- **Blocked topics** are matched by words. "Which leader is best for our country?" passes a block on "politics".
- **Names and postal addresses** are not detected as personal data.
- **A burst of simultaneous requests** can pass a nearly empty budget by what those requests cost. It is carried over as debt.
- **The semantic cache** rests on a 0.90 similarity plus guards for numbers, signs, negations, look-alikes and short questions. With real embeddings none of 130 different questions got a wrong answer, but no similarity can guarantee that. Raise the threshold per team where a wrong answer is expensive, or switch the cache off there.
- **Small A/B tests.** The page warns below 200 measured requests on a side. Above that it still does not say how sure a difference is.
- **Callers without `X-Tomato-User`** can change sides between two turns of a conversation, because each trace is placed on its own.
- **A shared account.** Copies use the same provider account as real requests, so they count towards its rate limit. After a 429 there are none for a minute.
- **The exact speed of a candidate.** A copy runs a moment after the real call and has no retries, so the comparison is close and not exact.
- **An admin who means harm.** Whoever has an admin login can add a server of their own as a provider, choose teams for it, and read their prompts. The audit log shows it afterwards.
- **A provider that counts wrong.** Charges rest on the token counts the provider reports. Impossible ones (negative, missing, not whole) are refused, too high ones are not noticed.
- **An added provider that keeps or sells prompts.** Personal data is replaced before it is sent, everything else is not.
- **The refund agent** has no login, so it cannot know whose order it is talking about.
- **An eval pack with only easy cases.** The gate checks what a team wrote down, not whether that is enough. An editor may also add easy cases to raise the percentage. `must_pass` is the protection.

## 4. Provider facts used by the code

Read on the providers' own pages on **23 December 2026**. The gateway ran against the real APIs on 24 December, see [TEST_REPORT.md](TEST_REPORT.md). The stand-in enforces the rules below as they were read.

Prices in USD per million tokens. The first rate card uses ₹90 per dollar (`FX_USD_INR`), which is a placeholder to set.

| Model | Input | Cached input | Cache write | Output | Long prompts |
|---|---|---|---|---|---|
| `gpt-6-luna` | 0.10 | 0.01 | none | 0.50 | above 272K: 0.20 / 0.02 / 0.75 |
| `gpt-6-sol` | 2.00 | 0.20 | none | 10.00 | |
| `claude-haiku-5-5` | 0.10 | 0.01 | 0.125 | 0.50 | above 100K: 0.50 / 0.05 / 0.625 / 2.50 |
| `claude-sonnet-5-6` | 2.00 | 0.10 | 2.50 | 10.00 | |
| `text-embedding-3-small` | 0.02 | | | | |

GPT-4o and GPT-4.1 models were not used because they shut down on 14 January 2027, before the link has to stay up until 31 January.

| Provider | Rule | What the gateway does |
|---|---|---|
| OpenAI | GPT-6 takes tools and `temperature` only with `reasoning_effort: "none"` | Sends that. For a provider added by address it is an ability of the model, "Switch reasoning off" |
| OpenAI | `stop`, `n`, penalties and `logit_bias` are refused | Cuts at `stop` itself; answers 400 for `n` above 1; leaves the others out and notes them on the trace |
| OpenAI | No credit is a 429 with the code `insufficient_quota` | Treats it as an empty account, not as a rate limit |
| Anthropic | `temperature` and `top_p` are refused | Leaves them out and notes them on the trace |
| Anthropic | Sonnet 5.6 refuses a forced tool call and always thinks | Sends `auto` with an instruction, low effort and 2,048 extra tokens |
| Anthropic | JSON output takes only part of JSON Schema | Sends the part it takes, checks the full schema itself |
| Anthropic | 529 means overloaded; no credit is a 400 or 402 | Retries the first; treats the second as an empty account |
| Both | Rate limits count per organisation, not per key | Pauses all keys of that organisation together |

Sources: the pricing and model pages on `developers.openai.com`; pricing, models, migration, errors, structured output, thinking and tool use pages on `platform.claude.com`.

## 5. Tools

| Choice | Reason |
|---|---|
| TypeScript, no compile step inside the workspace | Packages are read as source; each service is bundled once with esbuild |
| Fastify, zod, Drizzle, ioredis, undici | Small, common, readable |
| `@confluentinc/kafka-javascript` | Maintained by Confluent, on librdkafka, with ready-made ARM binaries |
| RE2 (`re2js`) for team patterns and schema patterns | No pattern can hang the gateway |
| Two Redis servers | The cache may evict, limits must not |
| A provider stand-in as a real server | Tests go through real HTTP and SSE, and see exactly what would have left the building |
| Biome without its formatter | Linting only; the line width follows the content |

## 6. Deployment

| Choice | Reason |
|---|---|
| CloudFormation, one file | Comes with AWS, keeps its own state, and one command removes everything |
| GitHub may start one SSM document that takes a commit id | With the general "run a shell script" document, anyone who gets into the workflow would be root on the machine |
| Both forms of the GitHub subject in the role | Repositories made after 15 July 2026 carry ids in their OIDC subject. A role with only the old form refuses them |
| The machine goes back by itself, the smoke test does not | The first uses free checks of our own services. The second calls the real models, and a bad minute at a provider is no reason to go back |
| Intel (`m7i-flex.large`) and not ARM as planned | The AWS free plan allows it. `t4g.large` costs less than half but needs the paid plan. One variable and two parameters switch over |
| Ubuntu and not Amazon Linux | Docker Compose comes from the distribution's own packages |

## 7. Not built

Rules by content or size of a request · keys that belong to one team · providers with a format of their own · prices in another currency than USD · changing the key pair on a schedule · more than two sides or an automatic winner in an A/B test · a model as judge of shadow answers · topic classifier · budget reservations · fetching the providers' usage reports for the daily reconciliation · S3 cold storage · a login that belongs to one team.
