# AI usage

## What the AI wrote

**All code, tests, configuration and documents in the first version of this repository were written by an AI (Claude) in one overnight session, on 23 and 24 December 2026.** It worked from an architecture document that the author had developed with AI help over the days before, and in which the author made the main decisions (D1 to D23 in `ARCHITECTURE.md`).

| Part | How |
|---|---|
| Architecture | Decided by the author, written down with AI |
| Review of the architecture | A second AI model read it before any code was written and raised 42 points. The building AI checked each one: 36 taken, 4 in part, 1 left to the author, 1 not taken |
| Code and tests | AI |
| Technical choices during the build | AI, listed in `docs/DECISIONS.md` |
| Review of the finished code | Two more AI reviewers, 18 findings. 17 were fixed, most with a test, and 1 is written down as a known limit |
| Test runs | By AI: first on its own machine, without Docker and without real provider keys, then on the author's Mac with Docker, Kubernetes and the real OpenAI and Anthropic, started by the author. Results and gaps are in `docs/TEST_REPORT.md` |
| Custom policies, key pools and providers in the admin app | 27 December. The author wrote the requirements and decided what may be built, AI wrote the code and the tests, see D26 to D28 |
| A/B routing and shadow traffic | 27 December. The author wrote the requirements, AI wrote the code and the tests, see D29 and D30 |
| Fixes after those runs | AI, 24 December. Each is listed in `docs/TEST_REPORT.md` with its cause |

## What the author changed

> **To be filled in by the author.** Nothing is listed here because nothing had been changed by hand when the AI finished.

| Date | File or feature | What and why |
|---|---|---|
| | | |

## What the author verified

> **To be filled in by the author.** Leave a line out if you did not do it.

| Date | What was checked | How | Result |
|---|---|---|---|
| | Docker setup on a Mac | `docker compose ... up`, `scripts/smoke.sh` | |
| | Real Kafka | `pnpm check:kafka` | |
| | Real OpenAI and Anthropic calls | | |
| | Load test on own machine | `pnpm loadtest` | |
| | Code read and understood | | |
