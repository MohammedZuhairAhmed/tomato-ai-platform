# Eval runner

BullMQ worker on the queue `evals` (job `run`, data `{run_id}`). A run plays every case of a prompt's
eval pack with every prompt version on every model, through the gateway with the `eval-runner` team key.

```
pnpm --filter @tomato/eval-runner enqueue --wait     # v1 and v2 of refund-resolution on two models
pnpm --filter @tomato/eval-runner enqueue --wait --prompt ticket-triage
```

- **Two players** (`src/players`). The generic one plays the packs of all teams: tools return what the pack
  says, and the checks are the ones in ARCHITECTURE.md section 14. The one in `support-agent` plays the 24
  refund conversations with the agent's own rules over a fresh copy of the seeded orders.
- **Tools are never really called**, so an eval cannot write a refund or open an address.
- **Judge**: a model of the other provider, called through the gateway, with a versioned prompt
  (`src/judge.ts`, and one of its own for the refund conversations). If it gives no verdict, the case does not pass and the result says why.
- **Latency** is the sum of the gateway calls of a case, without waiting for rate limits. **Cost** uses
  the live rate card. Both leave the judge out.
- **Who pays**: the team that owns the pack. The runner names it in `X-Tomato-Bill-Team`, and stops when the
  part of that team's budget for evals is used up. The admin app can continue such a run.
- **Errors**: 429 waits for `Retry-After`. A case that fails for a technical reason, or that a fallback
  model answered, is recorded as an error. A used-up budget or a rejected key stops the run.
- **Database away**: the run waits 2 and then 10 seconds, and goes on where it stopped (`src/outage.ts`). After
  that it stops with the reason, and "Continue the run" asks only the rest.
- **Restart**: results are stored one by one. A run that was interrupted continues where it stopped, and
  one whose job was lost is found again within two minutes.

The `eval-runner` team has the cache switched off in the seed. Two answers to the same case give almost
the same judge prompt, and a similarity hit would return the verdict for the other answer.

Settings: `EVAL_RUNNER_API_KEY` (required), `GATEWAY_URL`, `DATABASE_URL`, `REDIS_URL`,
`EVAL_CONCURRENCY` (4), `EVAL_RUNNER_HEALTH_PORT` (9202).
