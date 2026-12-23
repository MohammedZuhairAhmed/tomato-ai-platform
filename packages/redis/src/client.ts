import { envStr } from '@tomato/shared';
import { Redis, type RedisOptions } from 'ioredis';
import { BREAKER, type BreakerState } from './breaker-rules.ts';
import { ADMIT, BREAKER_ACQUIRE, BREAKER_REPORT, SPEND } from './scripts.ts';

export interface AdmitResult {
  code: 0 | 1 | 2;
  retryAfterMs: number;
  detail: string;
}

/**
 * Fails fast instead of queueing: when Redis is down every caller must notice within `timeoutMs`
 * and use its local fallback. Reconnecting happens in the background.
 */
export function createRedis(opts: { url?: string; timeoutMs?: number } & RedisOptions = {}): Redis {
  const { url, timeoutMs = 150, ...rest } = opts;
  const client = new Redis(url ?? envStr('REDIS_URL'), {
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    commandTimeout: timeoutMs,
    connectTimeout: 2000,
    retryStrategy: (n: number) => Math.min(200 * n, 2000),
    ...rest,
  });
  client.on('error', () => {});
  return client;
}

/** For BullMQ, which needs blocking reads and its own retry behaviour. */
export const createBlockingRedis = (): Redis =>
  new Redis(envStr('REDIS_URL'), { maxRetriesPerRequest: null, retryStrategy: (n: number) => Math.min(200 * n, 2000) }).on(
    'error',
    () => {},
  ) as Redis;

type Script = (numKeys: number, ...args: (string | number)[]) => Promise<unknown>;

/** Typed wrappers around the Lua scripts. ioredis sends EVALSHA and loads the script when needed. */
export class LimiterScripts {
  private readonly run: Record<'admit' | 'spend' | 'cbReport' | 'cbAcquire', Script>;

  constructor(redis: Redis) {
    redis.defineCommand('admit', { lua: ADMIT });
    redis.defineCommand('spend', { lua: SPEND });
    redis.defineCommand('cbReport', { lua: BREAKER_REPORT });
    redis.defineCommand('cbAcquire', { lua: BREAKER_ACQUIRE });
    const r = redis as unknown as Record<string, Script>;
    const bind = (name: string): Script => (...a) => (r[name] as Script).call(redis, ...a);
    this.run = { admit: bind('admit'), spend: bind('spend'), cbReport: bind('cbReport'), cbAcquire: bind('cbAcquire') };
  }

  async admit(
    k: { rpm: string; tpm: string; daily: string; monthly: string },
    a: {
      rpm: number;
      tpm: number | null;
      tokens: number;
      daily: { mc: number | null; tokens: number | null };
      monthly: { mc: number | null; tokens: number | null };
    },
  ): Promise<AdmitResult> {
    const arg = (n: number | null) => (n === null ? '' : String(n));
    const r = (await this.run.admit(
      4, k.rpm, k.tpm, k.daily, k.monthly,
      60_000 / a.rpm, a.rpm, a.tpm ? 60_000 / a.tpm : 0, a.tpm ?? 0, a.tokens,
      arg(a.daily.mc), arg(a.daily.tokens), arg(a.monthly.mc), arg(a.monthly.tokens),
    )) as [number, number, string];
    return { code: r[0] as 0 | 1 | 2, retryAfterMs: Number(r[1]), detail: String(r[2]) };
  }

  async spend(dailyKey: string, monthlyKey: string, mc: number, tokens: number): Promise<void> {
    await this.run.spend(2, dailyKey, monthlyKey, mc, tokens, 3 * 86_400, 40 * 86_400);
  }

  async report(breakerKey: string, outcome: 'ok' | 'fail'): Promise<BreakerState> {
    return (await this.run.cbReport(
      1, breakerKey, outcome, BREAKER.windowS, BREAKER.minFailures, BREAKER.minCalls, BREAKER.errorRate,
    )) as BreakerState;
  }

  async acquire(breakerKey: string): Promise<'closed' | 'probe' | 'no'> {
    return (await this.run.cbAcquire(1, breakerKey, BREAKER.cooldownS, BREAKER.probes)) as 'closed' | 'probe' | 'no';
  }
}
