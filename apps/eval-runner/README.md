# Eval runner

BullMQ worker on the queue `evals` (job `run`, data `{run_id}`). A run plays every case of a dataset
with every prompt version on every model, through the gateway with the `eval-runner` team key.

```
pnpm --filter @tomato/eval-runner enqueue --wait     # v1 and v2 of refund-resolution on two models
```

- **Tools are simulated**: the refund agent's own tool definitions and rules over a fresh copy of the
  seeded orders. An eval never writes a refund and does not depend on what happened in the live demo.
- **Scorers**: the decision (read from the tool calls), tool order and forbidden tools, text patterns,
  and an LLM judge for cases with a rubric. A case passes when all of them pass.
- **Judge**: a model of the other provider, called through the gateway, with a versioned prompt
  (`src/judge.ts`). If it gives no verdict, the case does not pass and the result says why.
- **Latency** is the sum of the gateway calls of a case, without waiting for rate limits. **Cost** uses
  the live rate card. Both leave the judge out.
- **Errors**: 429 waits for `Retry-After`. A case that fails for a technical reason, or that a fallback
  model answered, is recorded as an error. A used-up budget or a rejected key stops the run.
- **Restart**: results are stored one by one. A run that was interrupted continues where it stopped.

The `eval-runner` team has the cache switched off in the seed. Two answers to the same case give almost
the same judge prompt, and a similarity hit would return the verdict for the other answer.

Settings: `EVAL_RUNNER_API_KEY` (required), `GATEWAY_URL`, `DATABASE_URL`, `REDIS_URL`,
`EVAL_CONCURRENCY` (4), `EVAL_RUNNER_HEALTH_PORT` (9202).
