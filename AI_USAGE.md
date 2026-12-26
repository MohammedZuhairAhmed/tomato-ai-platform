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
| Fixes after those runs | AI, 24 December. Each is listed in `docs/TEST_REPORT.md` with its cause |

## How the author worked with AI

The author used AI (Claude) in every step, from the first design discussion to the live deployment. The author did not write code by hand. Their part was to ask, decide, test and correct.

| Step | What the author did | What the AI did |
|---|---|---|
| Design | Discussed the options, chose, and accepted the trade-offs (D1 to D23, and "Trade-offs" in `ARCHITECTURE.md`) | Laid out alternatives, wrote the decisions down |
| Making it robust | Kept asking what happens when something fails: providers, keys, Kafka, budgets, a revoked prompt in the middle of a conversation | Answered from the code, fixed what was missing |
| Building | Set the scope and the rules, such as "never weaken a test to make it pass" | Wrote the code, tests and documents |
| Testing | Had it tested with Docker, Kubernetes, real providers and heavy load, and set how much the paid test may cost | Ran the tests, reported results and gaps |
| Going live | Had it deployed to AWS, and approved what goes to `main` | Wrote the templates and workflows, checked the live site |
| Understanding | Went through the whole system part by part, with questions about single lines of code | Explained it from the code |

## Where the author decided or corrected the AI

| Date | What | Result |
|---|---|---|
| 24 December 2026 | The rate is ₹90 per dollar, although the market was at 92 | `FX_USD_INR=90` |
| 24 December 2026 | The AI had stopped wrong cache matches with a list of words. The author refused it: it fixed one case, not the general problem | The list was removed, a general rule compares the words of both questions |
| 27 December 2026 | The author asked the MCP server about yesterday and got today's budget. The AI had called this an oddity; the author insisted that it was a bug | Fixed with a test, in `2dcf344` |

What was tested, on which machine, and what was not: `docs/TEST_REPORT.md`.
