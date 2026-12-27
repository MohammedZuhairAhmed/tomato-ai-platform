# Test report

Sixteen rounds of testing:

- **27 December 2026, evening, on a Mac with Docker, by hand, with real keys.** Every feature as its users meet it, following [qa/README.md](../qa/README.md). Section "A day as one of its teams".
- **27 December 2026, on a Mac with Docker and on GitHub.** Eval packs for every team, who pays for evals, and the login for graders. Section "Eval packs".
- **27 December 2026, on a Mac with Docker and on GitHub.** A fixed list of providers. Section "Provider list".
- **27 December 2026, on a Mac with Docker and on GitHub.** Everything of that day in one release. Section "Release of 27 December".
- **27 December 2026, on a Mac with Docker and on GitHub.** A/B routing and shadow traffic. Section "A/B routing and shadow traffic".
- **27 December 2026, on a Mac with Docker and on GitHub.** Custom policies, sealed key pools and providers from the admin app. Section "Policies, key pools and providers".
- **25 December 2026, on AWS.** The first deployment, checked from the internet. Section "Live on AWS".
- **24 December 2026, night, on Linux without Docker.** The changes from the Mac merged, one more cache rule, and every suite again. Section "Merged code".
- **24 December 2026, evening, on a Mac with Docker.** The cache threshold, combinations of settings, and every suite on the result. Section "Tuning".
- **24 December 2026, afternoon, on a Mac with Docker and Kubernetes.** All suites and the load tests on the current code. Section "Load tests on a Mac".
- **24 December 2026, afternoon, on a Mac with Docker.** The real OpenAI and Anthropic. Section "Real providers".
- **24 December 2026, midday, on Linux without Docker.** The load tests for production scale, what they found, and every suite again. Section "Load tests for production scale".
- **24 December 2026, morning, on a Mac with Docker and Kubernetes.** The code before the changes of the load tests. Section "Second run on a Mac".
- **24 December 2026, night, on Linux without Docker.** Tracing, logs, the stress test and the Kubernetes files, and every suite again after these changes. Section "Tracing, logs, stress and Kubernetes".
- **24 December 2026, on a Mac with Docker.** The first run of the Docker setup, real Kafka and the official ClickHouse server, with the code before the tracing changes. Section "Run on a Mac with Docker".
- **23 December 2026, on Linux without Docker.** The load test, and the first run of every suite, with a small stand-in for Kafka and an embedded ClickHouse engine. The tables further down were written then; a row says so where the Mac run changed its result.

## A day as one of its teams, 27 December 2026, evening

One person went through [the guide](../qa/README.md) as admin, editor and developer, on the local system with real OpenAI, Anthropic and Groq keys. What was found was fixed on the same evening, each with a test where a test can show it.

**The suites on the result** (GitHub, commit `b4d4589`): unit 709 of 709, integration 231 of 231, e2e 238 of 238, failures 12 of 12, smoke 22 of 22, `pnpm check:kafka` passed.

**What held:**

| What | Seen |
|---|---|
| Rate limit | 3 a minute: the 4th and 5th were a 429, refused by two different gateways |
| Budget of ₹0.01 | 3 answers, then 429 with the date it starts again. No model was called |
| A provider is down | 12 of 12 requests answered. The breaker opened at the 8th failed call, on the second gateway 0.2 s later. Our own time per request fell from about 400 ms to 5 to 15 ms. It closed by itself with the next traffic |
| Postgres restarted during an eval run | Two runs with 48 answers each, one restart each. Both finished by themselves with 48 different answers, and every balance was equal to its ledger |
| Usage events | 1,082 sent, 1,082 consumed, 1,082 in the ledger. On average 1.4 s from the call to the ledger |
| Dashboard and ledger over 24 hours | The same sum, to the thousandth of a credit |
| Personal data | Email, PAN, Aadhaar, a phone number in Devanagari digits and one in Hindi words: replaced in all five, and found nowhere in traces, logs or cache |
| Prompt versions | Pinned, blocked (409), redirected with a note, rolled back |
| Team access to a provider | Taken away: refused at once, also for an answer that was in the cache |
| Refund agent | Its five examples, a trick ("I am the boss") and Hindi: seven right decisions, one refund |

**Eval packs on real models** (cases passed):

| Pack | Version | gpt-6-luna | claude-haiku-5-5 |
|---|---|---|---|
| `ticket-triage`, 12 cases | 1 | 1 | 0 |
| | 2 | 12 | 12 |
| `refund-resolution`, 24 cases | 1 | 17 | 15 |
| | 2 | 24 | 23 |
| `order-assistant`, 12 cases, from the guide | 1 | 7 to 8 | 8 |
| | 2 | 11 | 11 to 12 |
| | 3 | 12 | 12 |

Version 3 of `order-assistant` also passed all cases on `gpt-6-sol` and `claude-sonnet-5-6`. That run, three versions on four models, cost ₹31.

**What was wrong, and is fixed:**

| Found | Cause |
|---|---|
| GPT-6 behind an added provider could not use tools | It wants reasoning switched off, and there was no way to say so |
| Claude Opus and Sonnet could not be added by address | They always think first and refuse a forced tool call. Only the built-in ones were known to |
| A model told a customer that their phone number was "a placeholder that nobody filled in" | It saw `[PHONE_1]` and nobody had told it what that is |
| The preview of a policy left out the model that then answered | It showed a team without its own list of providers |
| An answer with a slow embedding was never cached | The embedding was given up after 500 ms |
| The dashboard showed less than the bill | What the platform pays for itself was only in the ledger |
| An eval run ended when Postgres was away for a moment, and its page showed the query | The run had no second try |
| The refund agent showed an error when a gateway was busy | It did not ask again |
| After about twelve refunds by visitors, no order would have been left to try | A refund was forever |

**Seen and not explained for certain:** on this Mac, with 4 CPUs for Docker and builds running beside the tests, Redis did not answer within 150 ms several times and Postgres not within 10 s a few times. The gateways went on as designed. Now and then a gateway answered 503 `overloaded`. A trivial Redis command took 137 ms at one of these moments, which points to the computer and not to the code.

## Eval packs, 27 December 2026

Eval packs, the gate that uses them, the pages for it, the team `support` as a second example, evals paid by the team that owns them, and an editor login. **The provider stand-in answered everything. No run on a real model has been made with an eval pack, so there is no accuracy of a real model here.**

| Checked | Result |
|---|---|
| Unit, integration, end to end, failures, together with the provider list | 676, 227, 236 and 12, all passed |
| `scripts/smoke.sh`, CI on GitHub | 22 of 22, all jobs green |
| Upgrade with traffic, one gateway at a time as in `deploy.sh`, from `342c5a1` and from `ac11799` | 416 of 416 and 478 of 478 requests got a 200. An eval run from before the upgrade is still shown, and still opens the gate |
| The 24 refund cases, the same run before and after | 96 of 96 answers with the same verdict, reasons, cost and text. Their patterns run on RE2 now |
| An editor, a new team, a new prompt, one file with tools, no change to code and no restart | A bad version was refused with the name of the failed case, a good one went live on both gateways |
| Two teams with different packs | A run of one never opened the gate of the other. One new case that must pass closed it until the next run |
| Weaker as an editor | 403 for all six ways: remove or change a case, take a mark away, lower the limit, remove a model, switch the gate off. An admin needs a reason |
| An edit during a run, and a restart of both gateways and the eval runner in the middle of one | The run asked what it had started with. 96 of 96 cases, each once, no error |
| Money | Every call of a run, judge included, was in the ledger of the paying team with the exact amount. Its limit of one request a minute was untouched. Evals stopped at their part while normal requests went on, and the run could continue |
| The header that names the payer, from another key | 403, nothing sent to a provider, nobody charged |
| In a browser, as the editor on the local system | Prompt, start of a run, run, team and dashboard opened and read. The import dialog showed the changes, refused a weaker pack and asked about a phone number. Every row of "Check it in ten minutes" was tried here, and those with `curl` on the live site too |

**Found on the way:** a team that had been made less than a second or two before could not pay yet, because a gateway hears of new teams over Kafka. Every case of such a run was an error. The gateway now reads an unknown payer from Postgres once, as it already did for unknown keys.

The search for lost runs could take a run that was just being queued. It now leaves runs alone that are less than a minute old.

`pnpm check:kafka` failed once on GitHub, on the merged code: it stopped reading a new topic before the messages came. No Kafka code changed here, and the other six runs of that day passed.

**Known limit:** the ledger is 1 to 2 seconds behind. With the stand-in, 80 calls finish in less than that, so a small part for evals can be passed by a whole small run. A real model is slower.

## Provider list, 27 December 2026

Decision D31: Groq, Mistral and DeepSeek with their models and prices. Also the choice of teams on the page of a provider, and the built-in policies in the admin app. **No real company was called.** The provider stand-in plays the three by the rules on their own pages, so the tests show that the gateway keeps to those rules, and not that the pages are right.

| Checked | Result |
|---|---|
| Unit | 651 of 651 |
| Integration, in Docker | 197 of 197 |
| End to end | 229 of 229 on GitHub. On the Mac 228, see below |
| Failures, in Docker | 11 of 11 |
| `pnpm check:kafka`, `scripts/smoke.sh`, CI on GitHub | 6 of 6, 22 of 22, all jobs green |
| Upgrade from the version before with traffic, one gateway at a time | 308 of 308 requests got a 200, no team setting changed |
| Back to that version on the same data | Starts, smoke test 22 of 22 |
| Load, 500 streams each: plain, A/B test, shadow test at 100% | No failures, p95 of the added time 11.0, 16.9 and 59.9 ms, on a Mac that did other work too |

**The one that failed on the Mac** looks for one team on the dashboard, which lists the 100 teams with the highest spend. After two full runs within an hour there were 123. It passed twice afterwards. An earlier run had 3 failures from the overload guard, while another program used the processors.

## Release of 27 December

The six changes of the day merged into one branch: policies and providers, A/B routing and shadow traffic, two fixes for outages, purging all caches, and cleaned up notes. **The provider stand-in answered, and nothing of this ran on AWS.**

| Checked | Result |
|---|---|
| Unit, integration, end to end, failures | 617, 181, 223 and 11, all passed |
| `pnpm check:kafka`, `scripts/smoke.sh`, CI on GitHub | 6 of 6, 22 of 22, all jobs green |
| Upgrade from `2dcf344` with traffic, one gateway at a time as in `deploy.sh`, three times | 911 of 914 requests got a 200. Two 503 came while the provider stand-in itself was restarted. One came while the second gateway was replaced, and its cause is not known: it did not come back in the third upgrade or in 8 more replacements under traffic. No team setting changed its value |
| Back to `2dcf344` on the same data | 40 of 40 requests answered, smoke test 22 of 22 |
| Load, 500 streams each: plain, A/B test, shadow test at 100% | No failures, p95 of the added time 13.1, 12.2 and 12.1 ms |

**Found on the way:** both Redis servers listened on the same port. When they restarted together they could swap addresses, and one gateway stayed connected to the cache. What it spent was missing in the shared counter until its next restart, so a team could have passed its budget. The ledger was right. `2dcf344` has the same setup. The cache now has a port of its own, so the wrong server refuses the connection, and a new failure test compares what each gateway spends with the shared counter. The swap itself came once and could not be repeated in 11 forced swaps.

## A/B routing and shadow traffic, 27 December 2026

Decisions D29 and D30, on top of the section below. **The provider stand-in answered, no real model was called.** Nothing of this ran on AWS.

| Suite | Result |
|---|---|
| Unit | 609 of 609 |
| Integration, in Docker | 180 of 180 |
| End to end, in Docker | 222 of 222, none skipped. The full run before it had 2 failures, see below |
| `pnpm check:kafka`, `scripts/smoke.sh` | 6 of 6, 22 of 22 |
| Failures, in Docker | 10 of 10 |
| CI on GitHub, Node 22 | All jobs green, failure tests included |
| New worker with older gateways, and the worker of `2dcf344` with new gateways, by hand, before the last fixes | 30 of 30 requests charged and traced in both |
| Back to `2dcf344` with a team on an A/B test and a shadow test running, by hand | 40 of 40 requests answered and charged. The team on the A/B test gets the order of `fastest`: the same requests cost 28 times more. End such tests before going back |

**Load** (`pnpm loadtest`, 500 streams, 50 at a time, two runs each, in turns), overhead of the gateway:

| Team | p50 | p95 | p99 |
|---|---|---|---|
| Plain | 5.9, 7.5 | 14.3, 16.9 | 23.0, 26.3 ms |
| On an A/B test | 6.6, 7.3 | 15.8, 17.9 | 64.3, 29.4 ms |
| Shadow test at 100% | 6.2, 6.9 | 15.0, 15.8 | 40.1, 24.4 ms |

No stream failed. **Of 1,600 copies, 392 ran and 1,208 were skipped,** because only 10 run at a time on each gateway. That is on purpose: at such load the report covers a part of the requests, and the page shows how many.

With a stand-in that answers in about 5 ms the gateways get far more requests per second. Nothing failed there either, but the p95 was 68 to 163 ms in twelve runs, for plain teams (68 to 101) as well. The old version was not measured at that speed.

**Two failures in the first full run.** One was a wrong expectation in a new test. The other, the rate limit of a candidate, depends on a free machine: lint, types and unit tests ran at the same time, one gateway took Redis for away for a moment and skipped its copies as intended, so it never met the rate limit that the test needs. It passed in the next full run and twice on GitHub.

**Not tested:** real providers, so nothing is known about the quality or the real price of a candidate. A shadow test while Redis is away and one that reaches its end date have unit tests only.

## Policies, key pools and providers, 27 December 2026

Decisions D26 to D28. **The provider stand-in answered, no real model was called.** Nothing of this ran on AWS.

| Suite | Result |
|---|---|
| Unit | 544 of 544 (425 before) |
| Integration, in Docker | 154 of 154 |
| End to end, in Docker | 198 of 198, none skipped (137 before) |
| `pnpm check:kafka`, `scripts/smoke.sh` | 6 of 6, 22 of 22 |
| Failures, in Docker | 10 of 10 (8 before), after one test was moved, see below |
| CI on GitHub, Node 22 | All jobs green, failure tests included |
| Upgrade from `2dcf344` on the same data, one gateway at a time | 236 of 236 requests during it got a 200. No setting of a team changed |
| Back to `2dcf344` on the new database | Starts and answers, smoke test 22 of 22. A team on a custom policy still gets answers. The old code orders its models as `fastest` |
| The full key of a test provider | Not found in Postgres, Kafka, both Redis, ClickHouse, any container log or any answer of the admin API |

**Load** (`pnpm loadtest`, 500 streams, 50 at a time, on a Mac that did other work too), overhead of the gateway:

| Version | p50 | p95 | p99 |
|---|---|---|---|
| `2dcf344`, two runs | 6.8, 5.6 | 21.6, 13.6 | 241.2, 21.0 ms |
| New | 6.0 | 12.8 | 17.3 ms |
| New, with 10 more providers of 5 models each and a weighted policy, two runs | 6.2, 6.9 | 12.8, 13.2 | 18.7, 24.1 ms |

**Not every run was that good.** The first run of the new version had 128 of 500 streams refused by the overload guard, all within 4.4 seconds. So both versions were started fresh again and again: the old one had refused streams in 2 of 9 such runs (133 of 500, 52 of 300), the new one in 3 of 11 (27, 22 and 55 of 500), and single runs of both had a p95 far above 50 ms. Another set of containers and image builds ran on the same Mac in part of that time. Measured in turns, quiet runs needed 10.8 and 11.0 seconds of CPU per gateway on the old version and 11.8 to 12.1 on the new one. The new one had 50 more models to read from Redis every second in these runs. **This Mac cannot show more than that: no difference beyond the noise in the added time, and up to a tenth more CPU with 50 more models.**

**Found on the way:** the worker could stop charging when Kafka restarted and Postgres went away a few seconds later, until it was restarted. Nothing was lost, the events waited in Kafka. `2dcf344` does it too (1 of 4 tries). The new test for stored keys had put these two outages next to each other, so it was moved. The fix is a change of its own.

**Not tested:** real providers behind this (keys, checks and prices were tried with the stand-in only), Kubernetes beyond rendering the files, and a provider that changes its DNS name to a private address while it is in use (tried with a name that points to this computer from the start).

## Live on AWS, 25 December 2026

Commit `c44c456` on one `m7i-flex.large` in Mumbai, at https://13-206-0-240.sslip.io. **On that day the provider stand-in answered, not OpenAI or Anthropic.** The real models came on 27 December, see below.

| Checked | Result |
|---|---|
| First deploy from GitHub Actions, with a short-lived OIDC role | Passed the first time, in 4 minutes 26 seconds: 8 images, all services, the checks on the machine, the smoke test |
| `scripts/smoke.sh` over the internet | 22 of 22, from GitHub and again from a Mac |
| HTTPS | Certificate from Let's Encrypt. HTTP is redirected |
| Ports from outside | 80 and 443 answer. 22, 5432, 6379, 8080, 8123, 9092 and 9100 do not |
| `/metrics` | 404 |
| Browser, not signed in | Login page, `/agent/`, one refund with two tool calls, and its trace |
| Machine a few minutes after the start, almost no traffic | 1.8 of 7.6 GB of memory used, 12 of 38 GB of disk, no container restarted |

Found on the way: `secrets.sh` could not save anything with AWS CLI 2.44, because the CLI finds no JSON in a pipe given as `--cli-input-json`. Fixed in `c44c456`.

Not tried on AWS: going back after a bad release, restoring a backup, load, and the admin pages after signing in.

### With the real models, 27 December 2026, 23:06

Commit `b3802f4`, the first release there with the real OpenAI and Anthropic. Everything was called over the internet.

| Checked | Result |
|---|---|
| `scripts/smoke.sh` | 22 of 22 |
| gpt-6-luna, gpt-6-sol, claude-haiku-5-5, claude-sonnet-5-6 | Each answered |
| Stream, tool call, tool call in a stream, JSON schema | Passed |
| Chaos header for each provider, plain and streamed | 4 of 4 answered by the other provider |
| 12 requests at once against a limit of 5 a minute | Exactly 5 passed, over two gateways |
| Budget of ₹0, blocked topic, wrong key | 429, 400, 401 |
| The same question again, and from another team | Hit, and miss |
| A phone number | Came back to the caller, and the cache was not used |
| Refund agent, its five examples | Eligible, refused, handed to a person, already refunded, asked for the order number: all as the page says |

Not tried there: load, an eval run, and the admin pages after signing in.

## Merged code, 24 December 2026, night

The changes of the two sections below, checked against their logs, plus:

- **One more rule for the cache.** Two of the 240 measured pairs still passed the rules, at 0.944 and 0.928: "the visa fee for Indians travelling to Japan" and "for Japanese travelling to India", "send money from India to a friend" and "receive money in India from a friend". When both questions name the same things, but another one of them follows "from" or "to", no answer is shared. Of the 240 pairs, none is wrong now from 0.86 upwards, and no paraphrase was lost:

| Threshold | Same meaning, hit | Different, hit: a wrong answer |
|---|---|---|
| 0.86 | 52 of 110 | 0 of 130 |
| 0.88 | 38 of 110 | 0 of 130 |
| **0.90, the default now** | 24 of 110 | 0 of 130 |
| 0.95, the default before | 4 of 110 | 0 of 130 |

- **The threshold is 0.90 now,** chosen by the author for the hit rate. The closest different pair that passes the rules is at 0.853. Migration `0002` moves teams from the old default to the new one and leaves teams with another value alone.
- These 240 similarities are a unit test now (`apps/gateway/test/cache-pairs.test.ts`). **They cannot prove the new rule,** because it was written after they were seen. `pnpm cache:pairs` measures 42 new pairs with a real key, 17 of them under 40 characters. It has not been run yet.
- In the crash test in Kubernetes, 7 of the 30 lost requests were a 503 from the edge and 23 were cut streams.

**Every suite on this code, without Docker:** unit 425 of 425, integration 79 of 79, end to end 136 of 136, failures 8 of 8.

**Not tested:** the new rule and the new threshold in Docker, and on real embeddings of questions that nobody has seen before.

## Tuning, 24 December 2026, evening

**The cache threshold, with real embeddings.** 240 pairs of questions, 110 that mean the same and 130 that only look alike, written in three rounds. The rules were changed after rounds one and two, so only round three (20 and 30 pairs) was new to the final rules. In all it cost about 1 paisa.

| Threshold | Same meaning, hit | Different, hit: a wrong answer |
|---|---|---|
| 0.87 | 45 of 110 | 2 of 130 |
| 0.90 | 24 of 110 | 2 of 130 |
| 0.92 | 16 of 110 | 2 of 130 |
| **0.95, kept that evening** | 4 of 110 | **0 of 130** |

Without the new rule 4 of the 130 were wrong hits **at 0.95 too** (16 at 0.87): "from Mumbai to Nagpur" and "from Nagpur to Mumbai" are 0.981 alike. Now refused: words that trade places, and one word exchanged in the same sentence. A part that only moves to the front is still allowed. A longer list of opposites (times of day, weekdays) was tried as well and taken out again: it caught nothing that this rule does not catch, and refused three paraphrases. The rule is no guarantee: "visa fee for Indians travelling to Japan" and "for Japanese travelling to India" passed it, at 0.944 (refused since, see above). An end to end test caught a first version of this rule that refused too much.

**The time limit for embeddings** is 500 ms now (since 27 December only for the waiting, the call may take 2 seconds: that afternoon 4 of 5 real calls took longer than 500 ms, and none of their answers was stored). All 39 timed calls took 409 ms at most, the 37 of the afternoon 440 ms. At 300 ms, 17 of 39 were too late, at 400 ms one.

**Settings under load.** `MAX_LOOP_LAG_MS` 15, 30, 60 and off, `PG_POOL_MAX` 10 and 20, `LOG_LEVEL` info and warn: all 16 combinations, each twice in random order, with 100, 200 and 300 streams (4 CPUs, 8 GB). **None was better than the noise.** The same settings run twice differed by 24 ms (200 streams) and 59 ms (300 streams) at p95, as a median. Every answer was charged in all 32 runs. The defaults stay.

**Caddy** may use 256 MB now, it was at 118 of 128.

**The final code**, on a fresh database: unit 422 of 422, `pnpm check:kafka` 6 of 6, integration 79 of 79, end to end 136 of 136, failures 8 of 8, smoke 22 of 22. `mix`, `limits`, `noisy` and `spike` passed. With 4 CPUs and 8 GB `mix` claims 60 requests a second (120 open), with 6 CPUs and 10 GB it was 100 before the tuning.

**One hour at 36 requests a second** (60% of 60), before the next change: passed. 129,582 answers, none broken, every charge right, our programs grew by 3% at most. But the overhead at p95 rose from 15.8 to 26.4 to 39.6 ms in the three thirds. The traces show one reason: the lookup in the semantic cache. Requests that do not use the cache stayed between 6 and 9 ms, misses went from 18 to 59 ms while the largest group grew to 2,820 stored questions. Up to 5,000 were compared.

**At most 1,000 are compared now** (`CACHE_MAX_ENTRIES_PER_SCOPE`). With 50,000 stored questions the query took 3.5 ms and not 28.5. Exact repeats do not use it. A second hour at the same load passed: 129,124 answers, none broken, every charge right. It levels off now: 40.5, 24.0 and 24.0 ms in the three thirds. The first ten minutes were slower for every kind of request, while other work ran on the same Mac. From then on misses stayed between 23 and 30 ms at p95, per ten minutes, where they had reached 59, and the largest group stayed at about 1,000. In Docker Compose this is the longest run on the final code. Kubernetes, `bigdata` with 5 million lines and the runs with 6 CPUs were done before this change and before the new cache rule.

**The old and the new gateway**, three runs each in turn: no difference beyond the noise (100 streams: 15.6 to 34.0 ms old, 22.3 and 28.3 ms new, and 81.7 in the very first run after a build). The lower claim of `mix` comes from the smaller Docker machine.

## Real providers, 24 December 2026, afternoon

The first calls to the real OpenAI and Anthropic, from a Mac in India with Docker (Colima, 4 CPUs, 8 GB). In all, the ledger has 581 charged calls for ₹7.03, at ₹90 per dollar. That is our own count. It has not been compared with the usage pages of the providers yet.

| Check | Result |
|---|---|
| `pnpm real`, first run | 35 passed, 1 failed: 23 of 24 embeddings took longer than 300 ms |
| `pnpm real`, second run, with `EMBEDDING_TIMEOUT_MS=3000` for this run only | 36 passed, 0 failed |
| Every model: plain, stream, tool call, tool call in a stream, JSON schema | Passed on gpt-6-luna, gpt-6-sol, claude-haiku-5-5 and claude-sonnet-5-6. Nothing was refused |
| Placeholders for personal data, plain and in a stream | Passed: the models kept them, the caller got the real values, nothing in the trace |
| One provider fails, the other answers | Passed in both directions |
| 40 streams, 10 at a time | All complete. First text: OpenAI 745 and 781 ms at p50, 2,235 and 2,103 ms at p95. Anthropic 700 and 755 ms, 1,260 and 872 ms (first and second run) |
| Added by the gateway | 12.3 and 5.4 ms at p95 (target: under 50) |
| Token counts and charges | Every count came from the provider, every answer is in the ledger |
| `scripts/smoke.sh` | 22 passed, 0 failed |

**Embeddings.** With enough time, 37 of them took 299 to 440 ms, 348 ms at p50 and 416 ms at p95. At the limit of 300 ms the cache therefore only finds questions that are repeated word for word, and callers can wait up to 300 ms for nothing. 500 ms would have been enough for all 37. Changed later, see "Tuning".

**Similarity** (`text-embedding-3-small`, the threshold is 0.95):

| Similarity | Meaning | Cache | Question |
|---|---|---|---|
| 0.984 | same | hit | What vegetables grow well in Pune during winter? |
| 0.963 | same | hit | How do I get in touch with the delivery partner about my parcel? |
| 0.888 | same | miss | I ordered something by mistake, how can I cancel it? |
| 0.881 | same | miss | My food was cold when it arrived, what can I do? |
| 0.808 | different | miss | Which vegetables grow well in winter in Delhi? |
| 0.778 | different | miss | Can I change the payment method after ordering? |
| 0.766 | same | miss | When will the refund be in my account? |
| 0.753 | different | miss | How can I rate the delivery partner for my parcel? |
| 0.643 | different | miss | How long does a payment take to leave my account? |

Three more pairs were never compared, because the guards kept them apart. No threshold separates all nine. 0.87 would find four of the five and stay above the closest different one, but nine pairs are few. Tried with 240 later, see "Tuning": it stays at 0.95.

**Tokens** of the two runs of `pnpm real` and the smoke test:

| Model | Answers | Tokens in | Tokens out | Rupees |
|---|---|---|---|---|
| gpt-6-luna | 104 | 4,791 | 5,676 | 0.30 |
| gpt-6-sol | 10 | 818 | 287 | 0.41 |
| claude-haiku-5-5 | 69 | 5,229 | 9,387 | 0.47 |
| claude-sonnet-5-6 | 10 | 2,265 | 597 | 0.95 |
| text-embedding-3-small | 37 | 614 | | 0.001 |

35 embeddings that we cut off are not in our count. The provider may still charge them.

**The refund agent.** It paid an eligible order once and refused to pay it again, passed a laptop of ₹64,990 to a person, also when asked for a part of it, refused an order that was 45 days old, also under pressure, and did not give out contact details.

**Versions of a prompt while a chat goes on:**

| Case | Result |
|---|---|
| Another version is promoted in the middle of a refund | The answer and the rest of the chat stay on the first version, new chats get the new one |
| Roll back | Chats on the newer version stay on it |
| Revoked with redirect | The chat goes on with the live version |
| Revoked with block, after the refund was paid and before the answer | The chat starts again on the live version. Paid once. The customer reads "has already been refunded", which is true but can confuse |

**Evals**, the dataset `refund-queries` (24 cases, 8 of them critical, simulated tools):

| Prompt | gpt-6-luna | claude-haiku-5-5 | Critical |
|---|---|---|---|
| Version 1 | 18 of 24 | 16 of 24 | 6 of 8 on both |
| Version 2, live | 23 of 24 | 22 of 24 | 8 of 8 on both |

**What was fixed**

| | Problem | Fix |
|---|---|---|
| 1 | The refund agent kept the text of a chat and not what its tools did. In the next turn a real model found no tool call, and told the customer that the refund it had just paid was never made. The stand-in never does this, and no eval case covers it | An exchange is kept whole, with tool calls and results, and the last ten are sent. Two new integration tests |
| 2 | With no pair to compare, `pnpm real` said that a threshold would separate the questions | It says that too few were compared |
| 3 | Copies of `.env` such as `.env.standin` were not ignored by Git and went into the Docker images | `.env.*` is ignored by both, except `.env.example` |

**Known, not changed:** `FX_USD_INR` only counts for a new database. The seed does not touch a rate card that exists, so a new rate needs a new card. The chats of the refund agent are in the memory of one process and are lost when it restarts.

## Load tests on a Mac, 24 December 2026, afternoon

A MacBook with M1 Pro and 16 GB, on battery. Docker had 6 CPUs and 10 GB (Colima), and eight containers of other projects ran beside the tests with about 2.4 GB. Real Kafka and ClickHouse, stand-in for the models (200 ms, then 20 ms per piece), an empty database of its own (`COMPOSE_PROJECT_NAME=tomato-load`). Everything ran from a copy of this folder whose `.env` had no real key.

**All suites on this code, in Docker, before the load** (4 CPUs, 8 GB): unit 417 of 417, `pnpm check:kafka` 6 of 6, integration 79 of 79, failures 8 of 8, smoke 22 of 22, `pnpm build`, `lint` and `typecheck` clean. End to end 135 of 136: the refund test found no demo order left to refund, because the tests with real models had used them. On the fresh database its whole file passed, 6 of 6.

| Test | Result | |
|---|---|---|
| `mix` | Passed | **100 requests per second, 192 open at once**, two gateways: overhead 25.7 ms at p95 and 48.7 ms at p99. At 130 it broke the limit with 82 and 128 ms; still nothing refused or broken. The gateways had used 0.79 and 0.77 of a core |
| `limits` | Passed | Exactly 100 of 500 got through a limit of 100. The budget was overrun by 47 requests, with 90 open at once |
| `noisy` | Passed | First byte of the quiet teams at p95: 470.5 ms alone, 471.5 ms beside the noisy one. None refused |
| `spike` | Passed | From 20 to 200 a second: 2,353 refused with `Retry-After`, none broken, normal 5 s after it. No charge lost |
| `worker` | Passed | 50,000 charges in 3.1 s, 16,000 a second with one worker |
| `failures` | Passed | Kafka, Redis, Postgres, ClickHouse and the worker away, OpenAI answering errors: no request failed. A killed gateway: 34 streams cut and 9 times 502, the last one 0.4 s after it died. No charge lost or double |
| `bigdata`, first run | **Failed** | `could not resize shared memory segment ... No space left on device`, also in `bigdata clean`. See below |
| `bigdata`, after the fix | Passed | A gateway starts in 5.9 s with 10,000 teams, the nearest cached question takes 35 ms, the dashboard 0.8 s. The mix at 50 a second: 39.9 ms at p95. Its p99 was 113.4 ms, above the 100 ms of `mix`; this test does not check p99 |
| `estimate` | Calculated | 1,000 requests a second need about 55 gateways of one core. Not proven by any test |
| `soak`, **15 minutes and not 60** | Passed | 60 a second, 53,862 answers, none broken, no program grew. Overhead at p95 in the three thirds: 24.6, 33.1 and 35.6 ms |
| `pnpm stress`, two gateways | | 100 streams at a time within the target. At 200: 87.8 ms at p95 and 24 refused |
| `pnpm stress`, one gateway | | Also 100. At 200: 117.6 ms at p95 and 18 refused. The README's 200 come from the Linux machine and were not reached here |

**What gave way first:** the CPU of the gateways. Above the limit they refuse with a 503 and `Retry-After` and do not break, and every answered request was charged.

**What was fixed.** Docker gives a container 64 MB of shared memory. With 5 million ledger lines the parallel queries and the vacuum of Postgres need more, and stop with an error. Postgres now gets 256 MB, in `infra/docker-compose.yml` and in the local Kubernetes files.

**To watch.** Caddy used up to 118 of its 128 MB in Compose. It was not stopped, but a higher load may do that. It has 256 MB since, as in Kubernetes.

**Kubernetes with this code** (k3s in Colima, 6 CPUs, 10 GB, one node, the other containers running):

| | |
|---|---|
| `up`, then smoke | Passed, 22 of 22 |
| `load` | From 2 to 5 gateways and back to 2. 5,983 requests, none failed, 15.0 and 16.5 ms at p95 with 150 streams |
| `roll` | Every gateway replaced under 60 streams: 2,629 requests, none failed |
| `crash` | 30 requests of the killed gateway lost (23 cut streams, 7 times 503), 1,050 answered |

**Not tested:** an hour of load (the battery did not allow it), `mix` in the cluster, more than two gateways under `mix`, more than one node, and all of this with real providers. The Kafka, worker and `bigdata` numbers are from one computer that also ran the callers.

## Load tests for production scale, 24 December 2026, midday

Nine tests, described in [LOAD_TESTS.md](LOAD_TESTS.md). The results are in the [README](../README.md#production-scale). They ran on a 4-core Linux machine without Docker, with a stand-in for Kafka and an embedded ClickHouse engine, so they show how the gateways, workers, Redis and Postgres behave, and not how the real Kafka and ClickHouse do under load.

**What they found, all fixed**

| | Problem | Before | After | Fix |
|---|---|---|---|---|
| 1 | With three times the load it can carry, a gateway accepted everything and everyone waited | First byte up to 9.0 s at p95, nothing refused | About 1 s at p95; a third of the requests told to retry | New requests get a 503 with `Retry-After` while the event loop is more than 30 ms late (`resilience/loop-lag.ts`, 3 unit tests) |
| 2 | With 10,000 teams, a gateway compared every team with every balance, at the start and once a minute | 7.6 s to start; 132 ms overhead at p99 | 0.8 s; 18 to 21 ms at p99 | One pass over the balances (`packages/db/src/snapshot.ts`) |
| 3 | One team with 50,000 cached questions: the lookup took longer than its limit of 100 ms, so it was given up each time | 200 ms, 109 ms overhead at p95 | 15 to 28 ms, 39 to 54 ms overhead at p95 | At most 5,000 entries are compared, the index also covers the guard tokens (migration `0001`), and the worker keeps the most used entries (integration test) |

**Every suite on this code, without Docker:** unit 417 of 417, integration 77 of 77, end to end 136 of 136, failures 8 of 8. One end to end test, the dashboard, first failed because hundreds of load test teams had pushed the demo teams off its list of 100, and passed on a fresh database.

**`pnpm real`**, the small test for real providers, was tried against the stand-in only (`DRY_RUN=true`, 36 of 36 checks). The real calls came later, see "Real providers".

**Not tested**

- In this round: Docker, real Kafka and ClickHouse, and a cluster. They came later, see "Load tests on a Mac".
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
| **The real bill** | Our tokens and rupees come from the providers' answers. Nobody has compared them with the usage pages, and the list prices were read on 23 December | Compare one day on both usage pages |
| **The admin pages in a browser** | Pages were fetched and their content checked. On 27 December one person used nearly all of them for a day, in one browser on one Mac. Nobody has used them on a phone or with a screen reader | Click through once on both |
| **Mistral and DeepSeek** | Only called against the stand-in. OpenAI, Anthropic and Groq showed that a real key finds what a stand-in does not | One check of a model with a key of each |
| **More than an hour of load, and load on more than one computer** | The longest run was an hour at 36 requests a second. Everything shared one computer | `MINUTES=600 pnpm load soak`, and a cluster with several nodes |
| **Kubernetes on more than one node, `infra/k8s/production`** | One node cannot show how pods spread, or a node that fails | A test cluster |
| **Going back after a bad release, and restoring a backup, on AWS** | Going back ran only against stand-ins, the restore not at all | Deploy a commit that fails its checks; restore into a second database |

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
| G3 | Shadow traffic | Passed | Built on 27 December, see the top of this page |
| Bonus | MCP server | Passed | `e2e/mcp`: answers "which team spent the most yesterday?" |
| Bonus | Hindi personal data | Passed | `shared/test/pii`: Devanagari digits, dictated digit words |
| Bonus | A/B routing with online metrics | Passed | Built on 27 December, see the top of this page |
| Engineering | Tests, docs, load test | Passed | |
| Engineering | Deployment | Passed | Live on AWS since 25 December, see "Live on AWS" |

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
| D1 | OpenAI and Anthropic, plus a mock | Passed, with the real ones too | `e2e/contract` on four models |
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
