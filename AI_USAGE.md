# AI usage

I used AI (Claude) at every step of this project: discussing the design, questioning it, building, testing, finding faults and deploying. The AI wrote the code, and I read it but edited none of it by hand. I set the direction, asked the questions, chose between the trade-offs and decided what was good enough to go on.

| Step | What I did | What the AI did |
|---|---|---|
| Design | Asked questions, compared options, made the decisions D1 to D23 in [ARCHITECTURE.md](ARCHITECTURE.md) | Explained the options and their costs, wrote the document |
| Review of the design | Asked for a second AI model to check it before any code was written | Raised 42 points. 36 were taken, 4 in part, 1 not, and 1 was left to me |
| Build | Set the scope, and kept the build inside the agreed architecture | Wrote all code, tests, configuration, demo data and documents. Its technical choices are in [docs/DECISIONS.md](docs/DECISIONS.md) |
| Review of the code | Read the code | Two more AI reviewers found 18 points. 17 were fixed, 1 is written down as a known limit |
| Testing | Asked for the load, scaling, tracing and real provider tests, and started the runs on my own Mac. Set the rules: never weaken a test to make it pass, and a fixed budget for paid calls | Wrote and ran them, explained the failures and fixed them |
| Tuning | Asked for the settings to be tried in combinations, and chose the cache threshold | Measured them, and said where a difference was only noise |
| Deployment | Chose AWS and automatic deploys from `main`. My keys, accounts and spending stayed with me | Wrote the AWS files and ran the deployment from my Mac |
| Understanding | Went through the system part by part, from the first byte of a request to the deployment, and asked about single lines of code | Explained it from the code, with real requests, traces and charges as examples |
| Clean-up | Decided what belongs in the repository | Looked through all files, proposed what to remove and shorten |

The first version was written in one overnight session, on 23 and 24 December 2026.

## What the author changed

I steered the system by asking questions and making decisions, and the AI then made the change in the code. These are the ones that shaped it most.

| When | What I asked or decided | What changed, and the trade-off I accepted |
|---|---|---|
| Design | Should a request wait while its budget is reserved? A toll gate doesn't work like that | A gateway checks a list in memory and lets the request through, and the charge follows (D8). A team can go slightly over its budget. The excess is carried over as debt |
| Design | A sliding window log takes too much memory | A token bucket with one small value per key (D7). It allows a burst up to the limit |
| Design | What happens to a running conversation when the prompt changes? | A conversation stays on its version. A wrong version can be revoked: blocked by default, or redirected with a note that tells the model what changed (D14 to D16). The app has to send the version back |
| Design | Kafka and AWS, to build it the way a company would | More to run than Redis Streams and a simple host, but events are ordered per team and can be replayed (D12, D23) |
| 23 December | What if one provider key is revoked or runs out of money? | A small pool of keys per provider (D24). It adds safety, not a higher rate limit |
| 24 December | We need load tests, scaling up and down, and one id to follow a request from start to end | Nine load tests, Kubernetes files (D25), one trace id in every answer, log line and charge |
| 24 December | Tests with a stand-in aren't enough, we need the real providers | A small paid test against OpenAI and Anthropic. It showed that our time limit for embeddings was too short |
| 24 December | Keep the exchange rate at ₹90 per dollar, although the market was at 92 | A stable number to calculate with. Our figures are about 2% lower than at the market rate |
| 24 December | A list of opposite words in the cache only fixes the cases on the list | The list was taken out. One general rule compares the words of both questions, and also refuses some that mean the same |
| 24 December | Lower the cache threshold from 0.95 to 0.90 | 24 of 110 reworded questions hit, up from 4. Similarity alone is less strict now, so extra rules catch questions that only look alike |
| 27 December | I asked the MCP server about yesterday, and it showed today's budget. That is a bug | A closed day now shows its own budget, with a test. Token limits are missing for days closed before the fix |
| 27 December | An admin shouldn't type in any address, only pick a provider whose format we support | A fixed list with models and prices, ready to use in a policy (D31). A new company needs a small code change |
| 27 December | Each team has its own critical cases, so evals must be plug and play, and the platform stays stateless | A team imports one file with its cases and its rule, and the gate works at once. The refund rules left the core of the eval runner. Making a gate weaker needs an admin |
| 27 December | A shadow copy and the tools of an app belong inside the tree of a trace, not in a list of their own | The page of a trace shows one tree. For an app that reports no spans, the time of a tool is measured from outside, and the page says so |
| 27 December | What the platform itself pays confused me, so it has to be on the dashboard | A row for the platform with the reasons (cache, shadow traffic, checks), and the total bill |
| 27 December | What happens to an eval run when the database goes down in the middle? | The run waits and goes on by itself. Calls that were open are paid twice, at most four |
| 27 December | The team that runs an eval should pay for it, not a shared team | Evals are charged to the team that owns them, from a part of its budget that is set when the team is created. The rest stays for its customers |

## Where the AI was wrong

Its first answer was not always right. Tests, reviews and my own questions found these, among others:

- **Budgets:** the ledger is 1 to 2 seconds behind, so a request could still pass after the money was gone. A shared spend counter closes that gap.
- **Cache index:** with many teams in one table, the vector index found nothing for some of them. An exact scan replaced it.
- **Cache answers:** "Mumbai to Nagpur" and "Nagpur to Mumbai" are 0.98 alike, so the threshold alone would have served a wrong answer. Rules for look-alikes were added.
- **Overload:** at three times its load a gateway accepted everything and callers waited up to 9 seconds. Now it refuses early with `Retry-After`.
- **Refund agent:** it kept the text of a chat but not what its tools had done. A real model then told a customer that the refund it had just paid was never made. The stand-in had not shown this. Tool calls are part of the history now.
- **MCP server:** the AI saw that a question about yesterday returned today's budget, and called it an oddity. I asked about it, and it was a bug.

- **Personal data:** real models took the placeholder for a phone number for a template that nobody had filled in, and told the customer so. I saw it while testing by hand. The gateway now explains placeholders to the model.
- **Cache with a slow provider:** the call for an embedding was cut off after half a second, so such answers were never found again in other words. Now the answer is stored when the embedding arrives.

## What the author verified

I read the code myself. The test runs I started on my own Mac and in my own accounts, and Claude Code carried out the steps. All results, failures included, are in [docs/TEST_REPORT.md](docs/TEST_REPORT.md).

| Date | What was checked | How | Result |
|---|---|---|---|
| 24 December | Docker setup on a Mac | `docker compose ... up`, `scripts/smoke.sh` | All services healthy, 22 of 22. Seven problems were fixed on the way |
| 24 December | Real Kafka | `pnpm check:kafka` | 6 of 6 |
| 24 December | Real OpenAI and Anthropic calls | `pnpm real` | 35 of 36 on the first run: most embeddings took longer than our limit of 300 ms. 36 of 36 on the second, with a longer limit for that run. The gateway added 12.3 and 5.4 ms at p95 |
| 24 December | Load test on own machine, with the provider stand-in | `pnpm load` | 100 requests a second on two gateways, 25.7 ms added at p95. One hour at 36 a second: 129,124 answers, none broken, every charge right |
| 24 December | Scaling and a rolling update in a local Kubernetes cluster | `scripts/k8s.sh` | From 2 to 5 gateways and back to 2, and every gateway replaced under load. No request failed |
| 25 December | Live site on AWS, with the provider stand-in | `scripts/smoke.sh` over the internet | 22 of 22 |
| 26 December | The live MCP server | I ran a script that asks it five questions, such as "which team spent the most yesterday?" | All answered, and one answer showed the budget bug above |
| 27 December | The fix for it, deployed from `main` | GitHub Actions, `scripts/smoke.sh` over the internet | All tests passed, 22 of 22, live 13 minutes after the push |
| 27 December | Every feature by hand, with real OpenAI, Anthropic and Groq keys | I went through [qa/README.md](qa/README.md) as admin, editor and developer, for a day | What did not hold was fixed the same evening. Numbers: [docs/TEST_REPORT.md](docs/TEST_REPORT.md), "A day as one of its teams" |
| Before submitting | Code | Read by me | No changes by hand |
