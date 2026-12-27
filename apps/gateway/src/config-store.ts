import {
  type Db, eq, inArray, loadByKeyHash, loadPrompts, loadPromptVersion, loadProviders, loadSealedKeys, loadSnapshot, loadTeams, schema, sql, type TeamBundle,
} from '@tomato/db';
import { BroadcastConsumer, type Incoming } from '@tomato/kafka';
import {
  ApiError, type BudgetStatus, budgetStatusSchema, BUILT_IN, type Catalogue, catalogueFrom, compileDetector, CONFIG_TOPICS, GLOBAL_KEY, globalConfigSchema, type KeyConfig, keyConfigSchema, type PolicyConfig, policyConfigSchema,
  type PiiDetector, type PromptConfig, type PromptVersion, promptConfigSchema, type ProviderConfig, providerConfigSchema, type RateCard, rateCardSchema, type TeamConfig, teamConfigSchema, TOPICS, withList,
} from '@tomato/shared';
import { open, sealContext } from '@tomato/shared/sealing';
import { log } from './logger.ts';
import { metrics } from './metrics.ts';
import type { Credential, ProviderCredentials } from './providers/credentials.ts';

const NEGATIVE_TTL_MS = 5000;
const EVAL_TEAM_IDLE_MS = 3600_000;
const MAX_PROMPT_VERSIONS = 2000;

/**
 * All configuration, in memory. A warm request reads it without any network call.
 *   boot       everything from Postgres, so a gateway can start while Kafka is down
 *   changes    Kafka config topics, applied only when their revision is newer
 *   safety net the same Postgres read again every minute
 *   miss       one Postgres read, so a key works on every replica the moment it exists
 */
export class ConfigStore {
  private readonly teams = new Map<string, TeamConfig>();
  private readonly keys = new Map<string, KeyConfig>();
  private readonly prompts = new Map<string, PromptConfig>();
  private readonly policies = new Map<string, PolicyConfig>();
  private readonly providers = new Map<string, ProviderConfig>();
  /** Keys of the admin app that this gateway has opened, by id. Only here and in the pool, never on disk. */
  private readonly opened = new Map<string, { key: string; address: string | null }>();
  private readonly broken = new Set<string>();
  /** Providers with keys that could not be read yet. Their revision does not count as applied. */
  private readonly incomplete = new Set<string>();
  /** Keys that are being read right now, by provider. Whoever needs them waits for the same read. */
  private readonly reading = new Map<string, { revision: number; done: Promise<void> }>();
  private readonly promptIdByName = new Map<string, string>();
  private readonly versions = new Map<string, PromptVersion>();
  private readonly budgets = new Map<string, BudgetStatus>();
  private readonly detectors = new Map<string, { revision: number; detector: PiiDetector }>();
  /** Newest first, with the time ready to compare: a price change adds a card, and every request looks one up. */
  private cards: { at: number; card: RateCard }[] = [];
  private globalConfig = { revision: 0, cache_epoch: 1 };
  private readonly unknown = new Map<string, number>();
  private readonly loading = new Map<string, Promise<unknown>>();
  private readonly lastUsed = new Map<string, number>();
  private readonly usedKeys = new Set<string>();
  private consumer: BroadcastConsumer | null = null;
  private timers: NodeJS.Timeout[] = [];
  /** Replaced as a whole on a change, never edited. */
  catalogue: Catalogue = BUILT_IN;
  /** Called when a newer budget state arrives, so local spend can start again from it. */
  onBudget: (b: BudgetStatus) => void = () => {};
  /** Called before a changed provider can be chosen, so that its adapter is there first. */
  onProviders: (all: readonly ProviderConfig[]) => void = () => {};

  /** Without `credentials` the keys of providers are ignored. */
  constructor(
    private readonly db: Db,
    private readonly secrets: { credentials?: Pick<ProviderCredentials, 'setPool' | 'notOpened'>; privateKey?: string | undefined } = {},
  ) {}

  // ---------- life cycle ----------

  async load(): Promise<void> {
    const s = await loadSnapshot(this.db);
    for (const t of s.teams) this.applyTeam(t);
    for (const k of s.keys) this.applyKey(k);
    for (const p of s.prompts) this.applyPrompt(p);
    for (const c of s.pricing) this.applyCard(c);
    for (const p of s.policies) this.applyPolicy(p);
    for (const b of s.budgets) this.applyBudget(b);
    if (s.global.revision > this.globalConfig.revision) this.globalConfig = s.global;
    // Teams that the snapshot leaves out: made by the eval hook, or deleted since.
    const fresh = new Set(s.teams.map((t) => t.id));
    const rest = await loadTeams(this.db, [...this.teams.keys()].filter((id) => !fresh.has(id)));
    for (const t of rest.teams) this.applyTeam(t);
    for (const k of rest.keys) this.applyKey(k);
    for (const b of rest.budgets) this.applyBudget(b);
    // Last, because reading the keys can fail when everything else is fine. At the start that means: try again.
    await Promise.all(s.providers.map((p) => this.applyProvider(p)));
  }

  follow(reconcileMs: number): void {
    this.consumer = new BroadcastConsumer(CONFIG_TOPICS, (m) => this.applyMessage(m));
    const every = (ms: number, what: string, fn: () => unknown) =>
      this.timers.push(setInterval(() => void Promise.resolve(fn()).catch((err) => log.warn({ err }, `${what} failed`)), ms));
    every(reconcileMs, 'config reconcile', () => this.load());
    every(reconcileMs, 'config eviction', () => this.evictIdle());
    every(10_000, 'last_used update', () => this.saveLastUsed());
    every(1000, 'config metric', () => metrics.configLag.set(this.consumer?.connected ? 1 : 0));
  }

  async close(): Promise<void> {
    this.timers.forEach(clearInterval);
    await Promise.allSettled([this.consumer?.close(), this.saveLastUsed()]);
  }

  // ---------- applying changes: only ever forwards ----------

  private applyMessage(m: Incoming): void {
    const value: unknown = JSON.parse(m.value);
    if (m.topic === TOPICS.prompts) this.applyPrompt(promptConfigSchema.parse(value));
    else if (m.topic === TOPICS.pricing) this.applyCard(rateCardSchema.parse(value));
    else if (m.topic === TOPICS.policies) this.applyPolicy(policyConfigSchema.parse(value));
    else if (m.topic === TOPICS.providers) {
      this.applyProvider(providerConfigSchema.parse(value)).catch((err: unknown) => log.warn({ err, provider: m.key }, 'provider keys could not be read, trying again with the next reconcile'));
    } else if (m.topic === TOPICS.teams && m.key === GLOBAL_KEY) {
      const g = globalConfigSchema.parse(value);
      if (g.revision > this.globalConfig.revision) this.globalConfig = g;
    } else if (m.topic === TOPICS.teams) {
      const t = teamConfigSchema.parse(value);
      // Hook teams are numerous and short-lived. They are loaded on first use instead.
      if (!t.created_via_eval_hook || this.teams.has(t.id)) this.applyTeam(t);
    } else if (m.topic === TOPICS.keys) {
      const k = keyConfigSchema.parse(value);
      if (this.teams.has(k.team_id)) this.applyKey(k);
    } else if (m.topic === TOPICS.budgetStatus) {
      const b = budgetStatusSchema.parse(value);
      if (this.teams.has(b.team_id)) this.applyBudget(b);
    }
  }

  applyBundle(b: TeamBundle): void {
    this.applyTeam(b.team);
    this.applyKey(b.key);
    if (b.budget) this.applyBudget(b.budget);
  }
  private applyTeam(t: TeamConfig): void {
    if (t.revision > (this.teams.get(t.id)?.revision ?? 0)) this.teams.set(t.id, t);
  }
  private applyKey(k: KeyConfig): void {
    if (k.revision <= (this.keys.get(k.key_hash)?.revision ?? 0)) return;
    this.keys.set(k.key_hash, k);
    this.unknown.delete(k.key_hash);
  }
  private applyPrompt(p: PromptConfig): void {
    if (p.revision <= (this.prompts.get(p.prompt_id)?.revision ?? 0)) return;
    this.prompts.set(p.prompt_id, p);
    this.promptIdByName.set(p.name, p.prompt_id);
    this.unknown.delete(`prompt:${p.name}`);
    if (p.live) this.versions.set(`${p.prompt_id}@${p.live.version}`, p.live);
  }
  private applyPolicy(p: PolicyConfig): void {
    if (p.revision > (this.policies.get(p.id)?.revision ?? 0)) this.policies.set(p.id, p);
  }
  /**
   * What is gone or paused stops at once. A key that is new here is read from Postgres, which can take a
   * moment or fail. Until then the keys that still count go on.
   */
  private async applyProvider(from: ProviderConfig): Promise<void> {
    const p = withList(from);
    const running = this.reading.get(p.id);
    // The same state again, from Kafka and from Postgres at the same moment. A second read would make the first one give up.
    if (running?.revision === p.revision) return running.done;
    const known = this.providers.get(p.id);
    if (known && (p.revision < known.revision || (p.revision === known.revision && !this.incomplete.has(p.id)))) return;
    this.providers.set(p.id, p);
    const all = [...this.providers.values()];
    this.onProviders(all);
    this.usePool(p);
    this.catalogue = catalogueFrom(all);
    for (const k of known?.keys ?? []) if (p.deleted || !p.keys.some((x) => x.id === k.id)) this.opened.delete(k.id);
    const done = this.openKeys(p).finally(() => {
      if (this.reading.get(p.id)?.done === done) this.reading.delete(p.id);
    });
    this.reading.set(p.id, { revision: p.revision, done });
    await done;
  }

  /** The newest state from Postgres, for a check that comes right after a change. */
  async freshProvider(id: string): Promise<ProviderConfig | undefined> {
    const p = (await loadProviders(this.db)).find((x) => x.id === id);
    if (p) await this.applyProvider(p);
    // A newer state may have come from Kafka in between, with its keys still on the way.
    await this.reading.get(id)?.done;
    return this.providers.get(id);
  }

  /** Opens a key that is not saved yet. Null when this gateway cannot. */
  openKey(p: ProviderConfig, key: { id: string; sealed: string }): string | null {
    try {
      return open(key.sealed, this.secrets.privateKey ?? '', sealContext(p.id, key.id, p.base_url));
    } catch {
      return null;
    }
  }

  private isOpen = (p: ProviderConfig, id: string): boolean => this.opened.get(id)?.address === p.base_url;

  private async openKeys(p: ProviderConfig): Promise<void> {
    const { credentials, privateKey } = this.secrets;
    const missing = p.keys.filter((k) => !p.deleted && k.enabled && !this.isOpen(p, k.id) && !this.broken.has(k.id));
    if (!credentials || missing.length === 0) {
      this.incomplete.delete(p.id);
      return;
    }
    if (!privateKey) {
      log.error({ provider: p.id }, 'PROVIDER_KEYS_PRIVATE is not set, so the keys from the admin app cannot be used');
      return;
    }
    this.incomplete.add(p.id);
    const sealed = await loadSealedKeys(this.db, missing.map((k) => k.id));
    // A newer state may have arrived while Postgres answered. It looks after its own keys.
    if (this.providers.get(p.id) !== p) return;
    for (const k of missing) {
      const text = sealed.get(k.id);
      // Removed in the meantime. The message about that is on its way.
      if (!text) continue;
      try {
        this.opened.set(k.id, { key: open(text, privateKey, sealContext(p.id, k.id, p.base_url)), address: p.base_url });
      } catch {
        // It will not open next time either, so it is reported once. The error itself could quote the text.
        this.broken.add(k.id);
        credentials.notOpened(p.id, k.label);
      }
    }
    this.incomplete.delete(p.id);
    this.usePool(p);
  }

  private usePool(p: ProviderConfig): void {
    const usable = p.deleted ? [] : p.keys.filter((k) => k.enabled && this.isOpen(p, k.id)).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
    this.secrets.credentials?.setPool(p.id, usable.map((k): Credential => ({ label: k.label, org: k.org, key: this.opened.get(k.id)?.key as string })));
  }

  private applyCard(c: RateCard): void {
    this.cards = [...this.cards.filter((x) => x.card.pricing_version !== c.pricing_version), { at: Date.parse(c.effective_from), card: c }].sort((a, b) => b.at - a.at);
  }
  private applyBudget(b: BudgetStatus): void {
    if (b.seq <= (this.budgets.get(b.team_id)?.seq ?? 0)) return;
    this.budgets.set(b.team_id, b);
    this.onBudget(b);
  }

  // ---------- reads ----------

  /** The team behind a key. A key that is not in memory is read once from Postgres. */
  async resolveKey(hash: string): Promise<{ key: KeyConfig; team: TeamConfig }> {
    let key = this.keys.get(hash);
    if (!key || !this.teams.has(key.team_id)) {
      await this.readThrough(hash, async () => {
        const bundle = await loadByKeyHash(this.db, hash);
        if (bundle) this.applyBundle(bundle);
        return bundle !== null;
      });
      key = this.keys.get(hash);
    }
    const team = key && this.teams.get(key.team_id);
    const expired = team?.expires_at && Date.parse(team.expires_at) <= Date.now();
    if (!key || !team || key.revoked || team.deleted || expired) {
      throw new ApiError('invalid_api_key', 'The API key is missing, unknown or revoked. Send it as "Authorization: Bearer <key>".');
    }
    this.lastUsed.set(team.id, Date.now());
    this.usedKeys.add(key.key_id);
    return { key, team };
  }

  /** A team by its id. A new one reaches a gateway over Kafka after about a second, so until then it is read from Postgres. */
  async resolveTeam(id: string): Promise<TeamConfig | undefined> {
    if (!this.teams.has(id)) {
      await this.readThrough(`team:${id}`, async () => {
        const { teams, budgets } = await loadTeams(this.db, [id]);
        for (const t of teams) this.applyTeam(t);
        for (const b of budgets) this.applyBudget(b);
        return teams.length > 0;
      });
    }
    return this.teams.get(id);
  }

  async prompt(ref: string): Promise<PromptConfig> {
    const find = () => this.prompts.get(ref) ?? this.prompts.get(this.promptIdByName.get(ref) ?? '');
    if (!find()) {
      await this.readThrough(`prompt:${ref}`, async () => {
        for (const p of await loadPrompts(this.db)) this.applyPrompt(p);
        return find() !== undefined;
      });
    }
    const p = find();
    if (!p) throw new ApiError('prompt_not_found', `There is no prompt called "${ref}"`, { param: 'prompt_id' });
    return p;
  }

  /** Versions never change, so one that was read once can stay in memory. */
  async promptVersion(p: PromptConfig, version: number): Promise<PromptVersion> {
    const id = `${p.prompt_id}@${version}`;
    if (!this.versions.has(id)) {
      await this.readThrough(id, async () => {
        const v = await loadPromptVersion(this.db, p.prompt_id, version);
        if (v && this.versions.size >= MAX_PROMPT_VERSIONS) this.versions.delete(this.versions.keys().next().value as string);
        if (v) this.versions.set(id, v);
        return v !== null;
      });
    }
    const v = this.versions.get(id);
    if (!v) throw new ApiError('prompt_not_found', `Prompt "${p.name}" has no version ${version}`, { param: 'prompt_id' });
    return v;
  }

  /** Requests for the same missing item share one query, and a miss is remembered for 5 seconds. */
  private async readThrough(id: string, load: () => Promise<boolean>): Promise<void> {
    if ((this.unknown.get(id) ?? 0) > Date.now()) return;
    const running =
      this.loading.get(id) ??
      load()
        .then((found) => {
          if (found) return;
          if (this.unknown.size > 10_000) this.unknown.clear();
          this.unknown.set(id, Date.now() + NEGATIVE_TTL_MS);
        })
        .catch((err: unknown) => {
          // Not a 401: the key may be fine, we just cannot look it up right now.
          log.error({ err }, 'config lookup failed');
          throw new ApiError('service_unavailable', 'The key or prompt could not be looked up right now. Try again shortly.', { retryAfterS: 2 });
        })
        .finally(() => this.loading.delete(id));
    this.loading.set(id, running);
    await running;
  }

  team = (id: string): TeamConfig | undefined => this.teams.get(id);
  /** Undefined for a policy that is deleted, or that this gateway has not heard of yet. */
  policy(id: string): PolicyConfig | undefined {
    const p = this.policies.get(id);
    return p?.deleted ? undefined : p;
  }
  budget = (teamId: string): BudgetStatus | undefined => this.budgets.get(teamId);
  /** The same choice as `selectCard`, which the worker uses. */
  card = (at = Date.now()): RateCard => {
    const card = (this.cards.find((c) => c.at <= at) ?? this.cards.at(-1))?.card;
    if (!card) throw new Error('no rate card loaded');
    return card;
  };
  provider = (id: string): ProviderConfig | undefined => this.providers.get(id);
  cacheEpoch = (t: TeamConfig): string => `${this.globalConfig.cache_epoch}.${t.cache_epoch}`;

  /** Compiling patterns costs milliseconds, so it happens once per team revision. */
  detector(t: TeamConfig): PiiDetector {
    const known = this.detectors.get(t.id);
    if (known?.revision === t.revision) return known.detector;
    const detector = compileDetector(t.pii);
    this.detectors.set(t.id, { revision: t.revision, detector });
    return detector;
  }

  // ---------- housekeeping ----------

  private evictIdle(): void {
    const cutoff = Date.now() - EVAL_TEAM_IDLE_MS;
    const idle = new Set([...this.teams.values()].filter((t) => t.created_via_eval_hook && (this.lastUsed.get(t.id) ?? 0) < cutoff).map((t) => t.id));
    for (const [hash, k] of this.keys) if (idle.has(k.team_id)) this.keys.delete(hash);
    for (const id of idle) {
      for (const m of [this.teams, this.budgets, this.detectors, this.lastUsed]) m.delete(id);
    }
  }

  private async saveLastUsed(): Promise<void> {
    const ids = [...this.usedKeys];
    this.usedKeys.clear();
    if (ids.length) await this.db.update(schema.apiKeys).set({ lastUsedAt: sql`now()` }).where(inArray(schema.apiKeys.id, ids));
  }

  /** Used by /readyz. */
  async ping(): Promise<boolean> {
    return this.db.select({ id: schema.teams.id }).from(schema.teams).where(eq(schema.teams.id, '')).then(() => true, () => false);
  }
}
