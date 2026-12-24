# Load tests

How to find out what this system can carry, and what happens when it gets more than that.

All model calls go to the provider stand-in. The tests refuse to start when `USE_STANDIN` is not `true`, because real providers would bill every one of these requests.

## Run them

**1. Room.** The tests, the stand-in and the whole system share one computer. With Docker, give it at least **6 CPUs and 10 GB** (a laptop with 16 GB can do that), and close other programs. With Colima: `colima stop && colima start --cpu 6 --memory 10`. This stops every container on the computer for a moment.

**2. Settings.** In `.env`, set `DAILY_CAP_INR_EVAL=1000000`, because the tests spend more play money than test teams may in a day. Set it back to `200` afterwards.

**3. Start,** with a stand-in that answers as slowly as a real model:

```bash
export COMPOSE_PROJECT_NAME=tomato-load     # its own data, apart from your normal one
docker compose -p tomato down               # frees the ports, keeps the data
STANDIN_TTFB_MS=200 STANDIN_CHUNK_MS=20 docker compose --env-file .env -f infra/docker-compose.yml up -d --build --wait
pnpm install && mkdir -p reports
```

**4. Test.**

```bash
pnpm load all 2>&1 | tee reports/load.log   # about 35 minutes
MINUTES=60 pnpm load soak                   # an hour, by itself
```

Each test ends with `PASS` or `FAIL` and writes its numbers to `reports/<test>.json`. `mix` comes first: the others use the load it found. To skip it, set `CLAIM_RPS`.

**5. Clean up.** Hundreds of test teams would otherwise fill the dashboard, which lists the 100 that spent most. `docker compose --env-file .env -f infra/docker-compose.yml down -v` with `COMPOSE_PROJECT_NAME=tomato-load` still set removes the test data. Then `unset COMPOSE_PROJECT_NAME`, and start the normal system again.

## The tests

| `pnpm load` | What it does | It passes when |
|---|---|---|
| `mix` | 70% streams, 20% short answers, 10% tool calls. 40 teams, three of them with half of the traffic. Three prompt sizes up to 8,000 tokens. 30% repeated questions, 10% with a phone number. More and more requests per second | The highest load with overhead below 50 ms at p95 and 100 ms at p99, nothing refused, nothing broken, every answer charged once. That is the load we may claim |
| `limits` | 500 requests at once against a limit of 100 a minute, over two gateways. Then 300 against a budget for 50 | At most 105 pass. The budget is overrun by no more than what was open at once, and the next request is refused |
| `noisy` | Ten quiet teams, first alone, then beside one that sends 20 times its limit | No quiet request is refused, and their p95 rises by 20% at most |
| `spike` | A fifth of the claimed load, then ten times that within a second, then a fifth again | Nothing breaks. Requests may be refused with `Retry-After`. Normal again within 30 s |
| `worker` | 50,000 charges pile up while the worker is stopped | All are written once, and balances match the ledger. Gives the charges per second of one worker |
| `failures` | Kafka, Redis, Postgres, ClickHouse and the worker are stopped, a gateway is killed, OpenAI answers only errors. One after the other, at half the claimed load | No request fails, except those the killed gateway had open and new ones for up to 5 s. No charge is lost |
| `bigdata` | 5 million ledger lines, 10,000 teams, 150,000 cache entries, 2 million traces. Then the same mix again | A gateway starts in under 30 s, a cache lookup takes under 100 ms, the dashboard under 3 s, and the mix stays within the target. `pnpm load bigdata clean` removes the rows |
| `soak` | 60% of the claimed load for `MINUTES` | Nothing breaks, and our programs use no more than 10% more memory in the last third than in the middle one |
| `estimate` | No load. Calculates production from the measurements | Always. Each line says whether it is measured, calculated or a guess |

Scaling up and down is tested on Kubernetes: `scripts/k8s.sh load`, `roll` and `crash`, see [infra/k8s](../infra/k8s/README.md).

Useful settings: `STEPS=50,100,200` and `STEP_S` for `mix`, `ONLY=kafka,redis` and `OUTAGE_S` for `failures`, `HOLD_S` and `NORMAL` for `spike`, `LEDGER_ROWS`, `TEAMS`, `CACHE_ROWS` for `bigdata`, `GENERATORS` for more sending processes.

## How to read the numbers

- **The pace does not wait for answers.** A test that sends the next request when the last one is answered slows down together with the system, and hides the problem.
- **Overhead** is what the gateway adds: the total time minus the time spent waiting for a provider. **First byte** is what a caller sees. It includes 200 ms of the stand-in, and 200 ms for an embedding when the cache has something to compare with.
- **A result does not count when the test itself was the limit.** `mix` stops and says so when a sending process or the stand-in is more than 80% busy.
- **Something failed?** The output has a trace id. `pnpm trace <id>` shows everything about that request.
- **One computer is not production.** It shows what one gateway, one worker and one Redis can do, and whether two of them share the work correctly. It cannot show a network between machines, real providers and their limits, or 100,000 open streams. `estimate` multiplies, and a multiplication can be wrong.

