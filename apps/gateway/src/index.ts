import { join } from 'node:path';
import { createDb } from '@tomato/db';
import { createRedis, LimiterScripts } from '@tomato/redis';
import { envNum, envStr } from '@tomato/shared';
import { BudgetGuard } from './budget.ts';
import { SemanticCache } from './cache/semantic.ts';
import { ConfigStore } from './config-store.ts';
import { EventPublisher } from './events/publisher.ts';
import { UsageSpool } from './events/spool.ts';
import { log } from './logger.ts';
import { ProviderCredentials } from './providers/credentials.ts';
import { Adapters } from './providers/registry.ts';
import { Breakers } from './resilience/breaker.ts';
import { LocalLimiter, RetryBudget, Slots } from './resilience/limiter.ts';
import { metrics } from './metrics.ts';
import { LoopLag } from './resilience/loop-lag.ts';
import { SharedState } from './resilience/shared-state.ts';
import { buildServer } from './server.ts';
import type { Services } from './services.ts';
import { ShadowRunner } from './shadow.ts';
import { settings } from './settings.ts';

const { db, pool } = createDb({ name: 'gateway', max: envNum('PG_POOL_MAX', 20), connectTimeoutMs: 1000, statementTimeoutMs: 5000, idleTimeoutMs: 600_000 });
const redis = createRedis();
// The cache has its own Redis: it is allowed to evict keys, and rate limits must never be evicted.
const cacheRedis = createRedis({ url: envStr('REDIS_CACHE_URL', envStr('REDIS_URL')), timeoutMs: 100 });
const scripts = new LimiterScripts(redis);

const credentials = new ProviderCredentials(redis);
const config = new ConfigStore(db, { credentials, privateKey: process.env.PROVIDER_KEYS_PRIVATE || undefined });
const adapters = new Adapters();
config.onProviders = (all) => adapters.sync(all);
const budget = new BudgetGuard(config.budget);
config.onBudget = (b) => budget.onStatus(b);

const spool = new UsageSpool(join(settings.spoolDir, settings.instanceId));
await spool.open();
const events = new EventPublisher(spool);
const breakers = new Breakers(scripts);
const slots = new Slots();
const shared = new SharedState(redis, {
  breakers, credentials, budget, catalogue: () => config.catalogue, instanceId: settings.instanceId,
  stats: () => ({ spool_depth: spool.depth, in_flight: slots.count('all') }),
});
const { retry } = settings;
const services: Services = {
  db, redis, cacheRedis, scripts, config, budget, events, credentials, breakers, slots, shared,
  loopLag: new LoopLag(settings.limits.loopLagMs, (ms) => metrics.loopLag.set(ms)),
  semantic: new SemanticCache(db),
  adapters: adapters.all,
  localLimiter: new LocalLimiter(),
  retries: new RetryBudget({ ratio: retry.budgetRatio, floor: retry.budgetFloor, windowMs: retry.budgetWindowMs }),
};

services.shadow = new ShadowRunner(services);

const state = { loaded: false, ready: false };
const app = buildServer(services, state);
await app.listen({ port: settings.port, host: settings.host });
log.info({ port: settings.port, instance: settings.instanceId }, 'gateway listening');

// Postgres is the source of truth for configuration, so a gateway is ready once it has read it.
for (;;) {
  try {
    await config.load();
    break;
  } catch (err) {
    log.warn({ err }, 'waiting for Postgres');
    await new Promise((r) => setTimeout(r, 1000));
  }
}
// Opened now, so the first burst of requests does not wait for connections.
await Promise.allSettled(Array.from({ length: 10 }, () => pool.query('select 1')));
await shared.refresh();
shared.start();
config.follow(settings.reconcileMs);
state.loaded = true;
state.ready = true;
log.info('gateway ready');

let stopping = false;
async function shutDown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  state.ready = false;
  // Give the load balancer a moment to notice, then finish what is running.
  await new Promise((r) => setTimeout(r, 1000));
  void app.close();
  const until = Date.now() + settings.timeouts.drainMs;
  while (slots.count('all') > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  shared.stop();
  // Before the events are closed: what the copies used until now still has to be charged.
  await services.shadow?.stop();
  await services.semantic.close();
  await events.close();
  await config.close();
  redis.disconnect();
  cacheRedis.disconnect();
  await pool.end();
  log.info('gateway stopped');
  process.exit(0);
}
process.on('SIGTERM', () => void shutDown());
process.on('SIGINT', () => void shutDown());

// Work after a response is not awaited. A bug there must show up in the logs, not end every open stream.
process.on('unhandledRejection', (err) => log.fatal({ err }, 'unhandled rejection'));
