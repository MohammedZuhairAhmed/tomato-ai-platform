import { type BreakerState, keys, latencyKey, p50, type Redis } from '@tomato/redis';
import { type Catalogue, periodKey } from '@tomato/shared';
import type { BudgetGuard } from '../budget.ts';
import { log } from '../logger.ts';
import { metrics } from '../metrics.ts';
import type { KeyState, ProviderCredentials, SharedKeyStates } from '../providers/credentials.ts';
import type { Breakers } from './breaker.ts';

const LATENCY_SAMPLES = 50;
/** Old samples expire, so a provider that was slow this morning gets another chance. */
const LATENCY_TTL_S = 600;
const ANNOUNCE_EVERY_MS = 10_000;
export type Mode = 'stream' | 'full';

/**
 * Once a second, one pipelined read brings this gateway's copy of the shared state up to date:
 * breakers, provider key states, injected faults, latency samples and the platform's spend today.
 * The same round trip reports that this gateway is alive.
 */
export class SharedState {
  private readonly p50 = new Map<string, number>();
  private readonly faults = new Map<string, boolean>();
  private timer: NodeJS.Timeout | null = null;
  private announcedAt = 0;
  /** How many gateways reported in during the last 10 seconds. */
  instances = 1;

  constructor(
    private readonly redis: Redis,
    private readonly deps: { breakers: Breakers; credentials: ProviderCredentials; budget: BudgetGuard; catalogue: () => Catalogue; instanceId: string; stats: () => { spool_depth: number; in_flight: number } },
  ) {}

  start(): void {
    const loop = async () => {
      await this.refresh();
      this.timer = setTimeout(loop, 1000);
    };
    void loop();
  }
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.redis.pipeline().hdel(keys.gatewayInstances, this.deps.instanceId).hdel(keys.envKeys, this.deps.instanceId).exec().catch(() => {});
  }

  async refresh(): Promise<void> {
    const { breakers, credentials, budget, instanceId, stats } = this.deps;
    const day = periodKey('daily', Date.now());
    if (Date.now() - this.announcedAt >= ANNOUNCE_EVERY_MS) {
      this.announcedAt = Date.now();
      credentials.announceEnv(instanceId);
    }
    // One look at the list for the whole round: the answers below are read by position, and a provider
    // that appears in the middle would give one breaker the state of another.
    const catalogue = this.deps.catalogue();
    const providers = catalogue.providers.map((p) => p.id);
    const models = catalogue.policyModels.flatMap((m) => (['stream', 'full'] as const).map((mode) => ({ m, mode })));
    try {
      const p = this.redis.pipeline();
      for (const name of providers) {
        p.hmget(keys.breaker(name), 'state', 'opened_at');
        p.hgetall(keys.providerKeys(name));
        p.exists(keys.fault(name));
      }
      p.mget(keys.poolSpend('eval', day), keys.poolSpend('seeded', day));
      p.hset(keys.gatewayInstances, instanceId, JSON.stringify({ at: new Date().toISOString(), ...stats() }));
      p.hgetall(keys.gatewayInstances);
      for (const { m, mode } of models) p.lrange(latencyKey(m.provider, m.id, mode), 0, -1);
      const rows = ((await p.exec()) ?? []).map(([err, value]) => {
        if (err) throw err;
        return value;
      });

      const states: SharedKeyStates = {};
      providers.forEach((name, i) => {
        const [state, openedAt] = rows[i * 3] as (string | null)[];
        breakers.setSeen(name, (state ?? 'closed') as BreakerState, Number(openedAt ?? 0));
        states[name] = Object.fromEntries(Object.entries(rows[i * 3 + 1] as Record<string, string>).map(([k, v]) => [k, JSON.parse(v) as KeyState]));
        this.faults.set(name, rows[i * 3 + 2] === 1);
      });
      credentials.setShared(states);
      const rest = rows.slice(providers.length * 3);
      const [evalMc, seededMc] = rest[0] as (string | null)[];
      budget.setPools(day, Number(evalMc ?? 0), Number(seededMc ?? 0));
      this.countInstances(rest[2] as Record<string, string>);
      models.forEach(({ m, mode }, i) => {
        const ms = p50(rest[3 + i] as string[]);
        const id = `${m.id}:${mode}`;
        if (ms !== undefined) this.p50.set(id, ms);
        else this.p50.delete(id);
      });
      if (!breakers.redisUp) log.info('Redis is back');
      breakers.redisUp = true;
    } catch (err) {
      if (breakers.redisUp) log.error({ err }, 'Redis is unavailable: using local limits and breakers');
      breakers.redisUp = false;
    }
    metrics.spoolDepth.set(stats().spool_depth);
    budget.prune();
  }

  private countInstances(all: Record<string, string>): void {
    const ages = Object.entries(all).map(([id, v]) => ({ id, age: Date.now() - Date.parse((JSON.parse(v) as { at: string }).at) }));
    this.instances = Math.max(1, ages.filter((a) => a.age < 10_000).length);
    const gone = ages.filter((a) => a.age > 3600_000).map((a) => a.id);
    if (gone.length) this.redis.hdel(keys.gatewayInstances, ...gone).catch(() => {});
  }

  /** An admin can switch a provider "off" for a while to show the breaker working. */
  hasFault = (provider: string): boolean => this.faults.get(provider) ?? false;

  /** Median time to first byte (streams) or total time. Undefined until there are recent samples. */
  latencyMs = (model: string, mode: Mode): number | undefined => this.p50.get(`${model}:${mode}`);

  recordLatency(provider: string, model: string, mode: Mode, ms: number): void {
    const key = latencyKey(provider, model, mode);
    this.redis.pipeline().lpush(key, Math.round(ms)).ltrim(key, 0, LATENCY_SAMPLES - 1).expire(key, LATENCY_TTL_S).exec().catch(() => {});
  }
}
