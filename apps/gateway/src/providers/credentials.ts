import { sha256 } from '@tomato/shared';
import { keys, raiseAlert, type Redis } from '@tomato/redis';
import { log } from '../logger.ts';

/**
 * The platform's own provider keys. This file and config-store.ts, which opens the sealed ones, are the
 * only ones that see them.
 *
 * Two sources, tried in this order:
 *   1. keys an admin added in the admin app, in the order the admin chose (setPool)
 *   2. OPENAI_API_KEYS / ANTHROPIC_API_KEYS, comma separated, each `key` or `key|organisation`
 * Providers count rate limits and credit per organisation, not per key, so keys that share one are
 * paused together. Keys without a name are assumed to share one organisation, which is the safe guess.
 * State is shared by all replicas through Redis and holds only a label, never a key.
 */
export interface Credential {
  label: string;
  org: string;
  key: string;
}
export interface KeyState {
  /** `off` waits for an admin. `paused` ends by itself at `until`. */
  state: 'off' | 'paused';
  until: number | null;
  reason: string;
  at: string;
}
export type SharedKeyStates = Record<string, Record<string, KeyState>>;

const REJECTED_PAUSE_MS = 60_000;
const NO_CREDIT_PAUSE_MS = 300_000;
const MAX_RATE_PAUSE_MS = 60_000;
const RATE_LIMITED = 'rate limited';

export function parseCredentials(provider: string, raw: string | undefined): Credential[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry, i) => {
      const [key = '', org = 'default'] = entry.split('|').map((s) => s.trim());
      // Four characters of the hash: a replaced key gets a new label and so a clean state.
      return { key, org, label: `${provider}-${i + 1}-${sha256(key).slice(0, 4)}` };
    });
}

export class ProviderCredentials {
  /** From this server's settings. The last spares. */
  private readonly fromEnv = new Map<string, Credential[]>();
  private readonly added = new Map<string, Credential[]>();
  /** Both together. Replaced as a whole, so a request sees the old pool or the new one, never a mix. */
  private readonly pools = new Map<string, Credential[]>();
  private shared: SharedKeyStates = {};
  /** Known here at once, before the shared state has been read back. */
  private readonly local = new Map<string, KeyState>();

  constructor(
    private readonly redis: Redis,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.fromEnv.set('openai', parseCredentials('openai', env.OPENAI_API_KEYS ?? env.OPENAI_API_KEY));
    this.fromEnv.set('anthropic', parseCredentials('anthropic', env.ANTHROPIC_API_KEYS ?? env.ANTHROPIC_API_KEY));
    this.fromEnv.set('mock', [{ label: 'mock', org: 'mock', key: 'mock' }]);
    for (const [provider, list] of this.fromEnv) this.pools.set(provider, list);
  }

  /** The keys from the admin app, already in order and without the paused ones. */
  setPool(provider: string, added: Credential[]): void {
    this.added.set(provider, added);
    this.pools.set(provider, [...added, ...(this.fromEnv.get(provider) ?? [])]);
  }

  /** So that the admin app can show keys it does not manage. */
  announceEnv(instance: string): void {
    const list = [...this.fromEnv].filter(([p]) => p !== 'mock').flatMap(([provider, l]) => l.map(({ label, org }) => ({ provider, label, org })));
    this.redis.pipeline().hset(keys.envKeys, instance, JSON.stringify({ at: new Date().toISOString(), keys: list })).expire(keys.envKeys, 3600).exec().catch(() => {});
  }

  /** A stored key that this gateway cannot open: another private key, or a row that was tampered with. */
  notOpened(provider: string, label: string): void {
    this.alert(`key:${label}`, 'critical', `The stored key ${label} of ${provider} cannot be opened on this server. Remove it and add it again.`);
  }

  configured = (provider: string): boolean => (this.pools.get(provider)?.length ?? 0) > 0;
  list = (provider: string): Credential[] => this.pools.get(provider) ?? [];

  /** Called about once a second with what the replicas agreed on in Redis. */
  setShared(states: SharedKeyStates): void {
    this.shared = states;
    const known = new Set(Object.values(states).flatMap((s) => Object.keys(s)));
    // Once Redis has it, the shared state decides, so an admin can switch a key back on for everyone.
    for (const [label, s] of this.local) if (known.has(label) || Date.now() - Date.parse(s.at) > 3000) this.local.delete(label);
  }

  private stateOf(provider: string, label: string): KeyState | undefined {
    const s = this.local.get(label) ?? this.shared[provider]?.[label];
    return s && (s.until === null || s.until > Date.now()) ? s : undefined;
  }

  /**
   * The first usable key, in configured order. With `anyPaused`, a paused key is better than none:
   * used only when every other option has failed.
   */
  pick(provider: string, anyPaused = false): Credential | { blocked: 'paused' | 'unusable'; reason: string } {
    const all = this.list(provider).map((c) => ({ c, s: this.stateOf(provider, c.label) }));
    const free = all.find((x) => !x.s);
    if (free) return free.c;
    if (anyPaused) {
      const soonest = all.filter((x) => x.s?.state === 'paused').sort((a, b) => (a.s?.until ?? 0) - (b.s?.until ?? 0))[0];
      if (soonest) return soonest.c;
    }
    // One key that only waits for its rate limit means that the provider is fine.
    const why = (all.find((x) => x.s?.reason === RATE_LIMITED) ?? all[0])?.s;
    return { blocked: why?.reason === RATE_LIMITED ? 'paused' : 'unusable', reason: why?.reason ?? 'not configured' };
  }

  /** The provider refused this key. It stays off until an admin switches it back on. */
  rejected(provider: string, c: Credential, reason: string): void {
    // Switching off the only key would need a person to end what may be the provider's own glitch,
    // so a last key is only paused and tried again after a minute.
    const others = this.list(provider).some((o) => o.label !== c.label && !this.stateOf(provider, o.label));
    this.set(provider, c.label, { state: others ? 'off' : 'paused', until: others ? null : Date.now() + REJECTED_PAUSE_MS, reason });
    this.alert(`key:${c.label}`, 'critical', `${provider} rejected the key ${c.label}. ${others ? 'It is switched off.' : 'It is the only usable key and will be tried again.'}`);
  }

  noCredit(provider: string, c: Credential, reason: string): void {
    this.pauseOrg(provider, c.org, NO_CREDIT_PAUSE_MS, `out of credit: ${reason}`);
    this.alert(`credit:${provider}:${c.org}`, 'critical', `The ${provider} account "${c.org}" is out of credit or over its spend cap.`);
  }

  /** A 429 counts for the whole organisation, so its other keys are skipped too. */
  rateLimited(provider: string, c: Credential, retryAfterMs: number | undefined): void {
    this.pauseOrg(provider, c.org, Math.min(retryAfterMs ?? 1000, MAX_RATE_PAUSE_MS), RATE_LIMITED);
  }

  private pauseOrg(provider: string, org: string, ms: number, reason: string): void {
    const until = Date.now() + ms;
    for (const c of this.list(provider)) {
      const now = this.stateOf(provider, c.label);
      // A short pause must not replace "switched off" or a longer pause.
      if (c.org === org && !(now && (now.until === null || now.until > until))) this.set(provider, c.label, { state: 'paused', until, reason });
    }
  }

  private set(provider: string, label: string, s: Omit<KeyState, 'at'>): void {
    const state: KeyState = { ...s, reason: s.reason.slice(0, 200), at: new Date().toISOString() };
    this.local.set(label, state);
    this.redis.hset(keys.providerKeys(provider), label, JSON.stringify(state)).catch(() => {});
  }

  private alert(id: string, severity: 'warning' | 'critical', message: string): void {
    log.error({ alert: id }, message);
    raiseAlert(this.redis, { id, severity, message }).catch(() => {});
  }

  modelMissing(provider: string, model: string): void {
    this.alert(`model:${model}`, 'critical', `${provider} does not know the model ${model}. Update the catalogue.`);
  }
}
