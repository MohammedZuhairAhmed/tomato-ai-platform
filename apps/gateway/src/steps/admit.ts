import { keys } from '@tomato/redis';
import { ApiError, type Period, periodKey } from '@tomato/shared';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';

/** About 4 characters per token. Good enough for the token rate limit, never used for billing. */
export const estimateTokens = (value: unknown): number => Math.ceil(JSON.stringify(value ?? '').length / 4);

/** Budget and rate limit. One Redis round trip, or none when Redis is down. */
export async function admit(ctx: RequestContext, s: Services): Promise<void> {
  const { team, payer, key, req } = ctx;
  const span = ctx.tracer.start('admit');
  try {
    s.budget.check(payer);
    const rpm = key.rpm ?? team.rpm;
    if (rpm <= 0) throw limited('This key is not allowed to send any requests (its limit is 0 per minute).', 60_000);

    const now = Date.now();
    const spend = (p: Period) => keys.spend(payer.id, periodKey(p, now));
    const grants = s.budget.grants(payer.id, now);
    const tokens = team.tpm ? Math.min(team.tpm, estimateTokens(req.messages) + (req.max_completion_tokens ?? req.max_tokens ?? 0)) : 0;
    let source = 'redis';
    try {
      const r = await s.scripts.admit(
        { rpm: keys.rateLimit(team.id, key.key_id), tpm: keys.tokenRate(team.id), daily: spend('daily'), monthly: spend('monthly') },
        { rpm, tpm: team.tpm, tokens, daily: grants.daily, monthly: grants.monthly },
      );
      if (r.code === 1) throw limited(`Rate limit reached: ${r.detail === 'tpm' ? `${team.tpm} tokens` : `${rpm} requests`} per minute for this ${r.detail === 'tpm' ? 'team' : 'key'}.`, r.retryAfterMs);
      if (r.code === 2) {
        const [period, kind] = r.detail.split(':') as [Period, 'inr' | 'tokens'];
        throw s.budget.exceeded(payer.id, period, kind, now);
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      // Redis did not answer. Refusing everyone would turn a cache outage into a full outage.
      source = 'local';
      const wait = s.localLimiter.take(key.key_id, Math.max(1, rpm / s.shared.instances));
      if (wait > 0) throw limited(`Rate limit reached: ${rpm} requests per minute for this key.`, wait);
    }
    span.end('ok', { 'tomato.limiter': source });
  } finally {
    span.end('error');
  }
}

const limited = (message: string, waitMs: number): ApiError =>
  new ApiError('rate_limit_exceeded', `${message} Try again in ${Math.max(1, Math.ceil(waitMs / 1000))} s.`, { retryAfterS: waitMs / 1000 });
