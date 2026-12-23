import { startAggregator } from './budget/aggregator.ts';
import { startRetry } from './budget/retry.ts';
import { refreshRound, rollDueTeams } from './budget/timers.ts';
import type { Deps } from './deps.ts';
import { RoleStates } from './health.ts';
import { type Role, startLoop } from './loop.ts';
import { runMaintenance } from './maintenance.ts';
import { relayOutbox } from './outbox.ts';
import { startTraceSink } from './traces.ts';

export const ROLES = ['outbox', 'budget', 'traces', 'maintenance'] as const;
export type RoleName = (typeof ROLES)[number];

export function parseRoles(raw: string): RoleName[] {
  const names = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.find((n) => !(ROLES as readonly string[]).includes(n));
  if (unknown || names.length === 0) throw new Error(`WORKER_ROLES: "${unknown ?? raw}" is not one of ${ROLES.join(', ')}`);
  return names as RoleName[];
}

const START: Record<RoleName, (d: Deps, s: RoleStates) => Role[]> = {
  outbox: (d, s) => [startLoop(s, 'outbox', 100, () => relayOutbox(d))],
  budget: (d, s) => [
    startAggregator(d, s),
    startRetry(d, s),
    startLoop(s, 'budget-rollover', 3000, () => rollDueTeams(d)),
    startLoop(s, 'budget-refresh', 30_000, refreshRound(d)),
  ],
  traces: (d, s) => [startTraceSink(d, s)],
  maintenance: (d, s) => [startLoop(s, 'maintenance', 60_000, () => runMaintenance(d))],
};

export function startWorker(d: Deps, roles: readonly RoleName[]): { states: RoleStates; stop: () => Promise<void> } {
  const states = new RoleStates();
  const running = roles.flatMap((r) => START[r](d, states));
  return {
    states,
    stop: async () => {
      await Promise.all(running.map((r) => r.stop()));
    },
  };
}
