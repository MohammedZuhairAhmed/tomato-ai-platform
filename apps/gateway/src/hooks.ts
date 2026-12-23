import { createTeam, SYSTEM } from '@tomato/db';
import { keys } from '@tomato/redis';
import { ApiError, HOOK_DEFAULTS, newUlid, periodEnd, periodKey, secondsUntil } from '@tomato/shared';
import { z } from 'zod';
import type { Services } from './services.ts';
import { settings } from './settings.ts';

const body = z.object({
  rpm: z.number().int().min(0).default(HOOK_DEFAULTS.rpm),
  budget_inr: z.number().min(0).default(HOOK_DEFAULTS.budgetInr),
  blocked_topics: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});

/**
 * POST /api/eval/team: a new team with one key. Anyone on the internet can call this while
 * EVAL_HOOKS_ENABLED is set, so what it hands out is limited: per caller, per day, per team in rpm,
 * rupees and output length, and the team stops working after a week.
 */
export async function createEvalTeam(s: Services, input: unknown, ip: string): Promise<{ api_key: string }> {
  const { hook } = settings;
  const parsed = body.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError('invalid_request', `Invalid "${issue?.path.join('.')}": ${issue?.message}`, { param: issue?.path.join('.') ?? '' });
  }
  await limitCallers(s, ip);
  const { rpm, budget_inr, blocked_topics } = parsed.data;
  const { key, apiKey } = await createTeam(
    s.db,
    {
      name: `eval-${newUlid().toLowerCase()}`,
      routing: HOOK_DEFAULTS.routing,
      rpm: Math.min(rpm, hook.maxRpm),
      blockedTopics: blocked_topics,
      budgets: [{ period: 'monthly', limitInr: Math.min(budget_inr, hook.maxBudgetInr), limitTokens: null }],
      maxOutputTokens: hook.maxOutputTokens,
      createdViaEvalHook: true,
      expiresAt: new Date(Date.now() + hook.teamTtlHours * 3600_000),
    },
    SYSTEM,
  );
  // This gateway can serve the key at once. The other ones read it from Postgres on first use.
  await s.config.resolveKey(key.key_hash).catch(() => {});
  return { api_key: apiKey };
}

async function limitCallers(s: Services, ip: string): Promise<void> {
  const { hook } = settings;
  const now = Date.now();
  const minute = keys.hookIp(ip, Math.floor(now / 60_000));
  const day = keys.hookDay(periodKey('daily', now));
  let counts: number[];
  try {
    const rows = await s.redis.pipeline().incr(minute).expire(minute, 120).incr(day).expire(day, 2 * 86_400).exec();
    counts = [Number(rows?.[0]?.[1]), Number(rows?.[2]?.[1])];
  } catch {
    // Without Redis there is still a limit, just per gateway.
    counts = [s.localLimiter.take(`hook:${ip}`, hook.perIpPerMinute) > 0 ? Number.POSITIVE_INFINITY : 0, 0];
  }
  if ((counts[0] ?? 0) > hook.perIpPerMinute) throw new ApiError('rate_limit_exceeded', 'Too many teams created from this address. Try again in a minute.', { retryAfterS: 60 - ((now / 1000) % 60) });
  if ((counts[1] ?? 0) > hook.perDay) throw new ApiError('rate_limit_exceeded', 'No more test teams can be created today.', { retryAfterS: secondsUntil(periodEnd('daily', now), now) });
}
