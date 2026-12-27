/** Live platform state kept in Redis: breakers, faults, provider keys, alerts, queues, gateways. */
import 'server-only';
import type { Actor } from '@tomato/db';
import { type Alert, BREAKER, type BreakerState, clearAlert, keys, listAlerts } from '@tomato/redis';
import { ApiError } from '@tomato/shared';
import { requireRole } from './api.ts';
import { redis } from './clients.ts';
import { writeAudit } from './data.ts';
import { refreshKnown } from './providers.ts';
import { enabledProviders, providers } from './schemas.ts';

const DLQ_KEY = 'stats:dlq';
const INSTANCE_STALE_MS = 15_000;

export interface Fault {
  by: string;
  until: string;
}
export interface ProviderHealth {
  provider: string;
  breaker: BreakerState;
  changed_at: string | null;
  /** True once an open breaker has waited long enough: the next request is a probe. */
  probe_due: boolean;
  fault: Fault | null;
}
export interface Health {
  providers: ProviderHealth[];
  alerts: Alert[];
  dlq: { topic: string; count: number }[];
  gateways: { id: string; at: string; spool_depth: number; in_flight: number }[];
}

const safeJson = <T>(s: string | null): T | null => {
  try {
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
};

async function providerHealth(provider: string): Promise<ProviderHealth> {
  const [b, fault] = await Promise.all([
    redis().hmget(keys.breaker(provider), 'state', 'opened_at', 'changed_at'),
    redis().get(keys.fault(provider)),
  ]);
  // No key means nothing has gone wrong lately. The script stores whole seconds.
  const breaker = (b[0] ?? 'closed') as BreakerState;
  return {
    provider,
    breaker,
    changed_at: b[2] ? new Date(Number(b[2]) * 1000).toISOString() : null,
    probe_due: breaker === 'open' && Date.now() / 1000 - Number(b[1] ?? 0) >= BREAKER.cooldownS,
    fault: safeJson<Fault>(fault),
  };
}

export async function health(): Promise<Health> {
  await refreshKnown();
  const [providerRows, alerts, dlq, instances] = await Promise.all([
    Promise.all(enabledProviders().map(providerHealth)),
    listAlerts(redis()),
    redis().hgetall(DLQ_KEY),
    redis().hgetall(keys.gatewayInstances),
  ]);
  return {
    providers: providerRows,
    alerts,
    dlq: Object.entries(dlq).map(([topic, n]) => ({ topic, count: Number(n) })),
    gateways: Object.entries(instances)
      .flatMap(([id, v]) => {
        const i = safeJson<{ at: string | number; spool_depth?: number; in_flight?: number }>(v);
        const at = i ? new Date(i.at) : null;
        if (!i || !at || !(Date.now() - at.getTime() < INSTANCE_STALE_MS)) return [];
        return [{ id, at: at.toISOString(), spool_depth: i.spool_depth ?? 0, in_flight: i.in_flight ?? 0 }];
      })
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

// ---------- fault injection (a drill: every gateway treats the provider as down) ----------

export async function setFault(provider: string, seconds: number, actor: Actor): Promise<Fault> {
  requireRole(actor, ['admin'], 'inject faults');
  const fault: Fault = { by: actor.name, until: new Date(Date.now() + seconds * 1000).toISOString() };
  await writeAudit(actor, 'fault.set', provider, { seconds });
  await redis().set(keys.fault(provider), JSON.stringify(fault), 'PX', seconds * 1000);
  return fault;
}
export async function clearFault(provider: string, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'clear faults');
  await redis().del(keys.fault(provider));
  await writeAudit(actor, 'fault.clear', provider);
}

// ---------- alerts ----------

export async function dismissAlert(id: string, actor: Actor): Promise<void> {
  requireRole(actor, ['editor', 'admin'], 'clear alerts');
  if ((await clearAlert(redis(), id)) === 0) throw new ApiError('not_found', 'No alert with that id');
  await writeAudit(actor, 'alert.clear', id);
}

// ---------- provider keys that a gateway took out of use ----------

export interface ProviderKeyState {
  provider: string;
  label: string;
  state: unknown;
}
export async function listProviderKeys(): Promise<ProviderKeyState[]> {
  await refreshKnown();
  const all = await Promise.all(
    providers().map(async (provider) =>
      Object.entries(await redis().hgetall(keys.providerKeys(provider))).map(([label, v]) => ({ provider, label, state: safeJson(v) ?? v })),
    ),
  );
  return all.flat();
}
export async function enableProviderKey(provider: string, label: string, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'enable provider keys');
  await refreshKnown();
  if (!providers().includes(provider)) throw new ApiError('not_found', 'Unknown provider');
  if ((await redis().hdel(keys.providerKeys(provider), label)) === 0) throw new ApiError('not_found', 'No disabled key with that label');
  await writeAudit(actor, 'provider_key.enable', `${provider}/${label}`);
}
