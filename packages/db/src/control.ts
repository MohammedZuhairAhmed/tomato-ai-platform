/**
 * Every change to platform configuration goes through this file. Each function runs in one
 * transaction that writes the change, its audit row and its outbox row together, so a change is
 * never committed without being announced, or announced without being committed.
 */
import {
  ApiError, blendedUsd, BUILT_IN, checkFingerprint, type CheckResult, EMBEDDING_MODEL, type ModelCaps, type ProviderSettings, type Catalogue, catalogueFrom, DEFAULT_CACHE, DEFAULT_PII, extractVariables, GLOBAL_KEY, type BudgetCommand, type GlobalConfig, inrToMc,
  isAllowedProvider, isPolicyId, type KeyConfig, listedModel, type ListedModel, listedProvider, type ListedProvider, newApiKey, newUlid, orderModels, type Period, PERIODS, periodKey, type PiiConfig, POLICIES, type PolicyConfig, type PolicyDefinition, policyModels,
  type PromptConfig, PiiDetector, type ProviderConfig, type RateCard, type Routing, selectCard, sha256, type ShadowConfig, type TeamConfig, TOPICS, withList,
} from '@tomato/shared';
import { cleanUrl } from '@tomato/shared/address';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db, Executor, Tx } from './client.ts';
import {
  type ApiKeyRow, apiKeys, auditLog, balances, budgets, configOutbox, evalRuns, ledgerEntries, platformSettings, type PolicyRow, type PromptRow, prompts, promptEvents,
  promptVersions, providerKeys, providerModels, providers, type ProviderModelRow, type ProviderRow, rateCards, routingPolicies, shadowTests, type ShadowTestRow, shadowVotes, type TeamRow, teams,
} from './schema.ts';

export interface Actor {
  name: string;
  role: 'viewer' | 'editor' | 'admin' | 'system';
}
export const SYSTEM: Actor = { name: 'system', role: 'system' };

// ---------- row -> config message ----------

export function toTeamConfig(t: TeamRow): TeamConfig {
  return {
    id: t.id,
    name: t.name,
    revision: t.revision,
    routing: { default: t.routing.default, routes: t.routing.routes ?? {} },
    rpm: t.rpm,
    tpm: t.tpm,
    pii: t.pii as TeamConfig['pii'],
    cache: { enabled: t.cacheEnabled, ttl_s: t.cacheTtlS, threshold: Number(t.cacheThreshold.toFixed(4)) },
    cache_epoch: t.cacheEpoch,
    blocked_topics: t.blockedTopics,
    registry_only: t.registryOnly,
    pii_rehydrate: t.piiRehydrate,
    payload_logging: t.payloadLogging,
    allowed_providers: t.allowedProviders ?? null,
    output_schema: t.outputSchema ?? null,
    max_output_tokens: t.maxOutputTokens,
    created_via_eval_hook: t.createdViaEvalHook,
    expires_at: t.expiresAt?.toISOString() ?? null,
    deleted: t.deletedAt !== null,
    shadow: t.shadow ?? null,
  };
}

export const toKeyConfig = (k: ApiKeyRow): KeyConfig => ({
  key_hash: k.keyHash,
  key_id: k.id,
  key_prefix: k.keyPrefix,
  team_id: k.teamId,
  rpm: k.rpm,
  revoked: k.revokedAt !== null,
  revision: k.revision,
});

async function toPromptConfig(db: Executor, p: PromptRow): Promise<PromptConfig> {
  const live =
    p.liveVersion === null
      ? undefined
      : (
          await db
            .select()
            .from(promptVersions)
            .where(and(eq(promptVersions.promptId, p.id), eq(promptVersions.version, p.liveVersion)))
        )[0];
  return {
    prompt_id: p.id,
    name: p.name,
    revision: p.revision,
    live: live ? { version: live.version, template: live.template, variables: live.variables } : null,
    revoked: p.revokedVersions,
  };
}

export const toPolicyConfig = (p: PolicyRow): PolicyConfig => ({ id: p.id, name: p.name, revision: p.revision, version: p.version, definition: p.definition, deleted: p.deletedAt !== null });

/** With its models and with the names of its keys. The sealed keys themselves are not read here. */
export async function toProviderConfigs(db: Executor, rows: ProviderRow[]): Promise<ProviderConfig[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((p) => p.id);
  const { id, providerId, label, org, position, enabled } = providerKeys;
  // One after the other, because a transaction has one connection.
  const models = await db.select().from(providerModels).where(and(inArray(providerModels.providerId, ids), isNull(providerModels.deletedAt))).orderBy(asc(providerModels.createdAt), asc(providerModels.id));
  const keyRows = await db.select({ id, providerId, label, org, position, enabled }).from(providerKeys).where(and(inArray(providerId, ids), isNull(providerKeys.removedAt))).orderBy(asc(position), asc(id));
  return rows.map((p) => withList({
    id: p.id, name: p.name, kind: p.kind, base_url: p.baseUrl, access: p.access, enabled: p.enabled, settings: p.settings, revision: p.revision, deleted: p.deletedAt !== null,
    models: models.filter((m) => m.providerId === p.id).map((m) => ({ id: m.id, upstream_id: m.upstreamId, quality_rank: m.qualityRank, default_ttfb_ms: m.defaultTtfbMs, caps: m.caps, enabled: m.enabled })),
    keys: keyRows.filter((k) => k.providerId === p.id).map(({ providerId: _p, ...k }) => k),
  }));
}
export const loadProviders = async (db: Executor): Promise<ProviderConfig[]> => toProviderConfigs(db, await db.select().from(providers).orderBy(asc(providers.createdAt), asc(providers.id)));
export const loadCatalogue = async (db: Executor): Promise<Catalogue> => catalogueFrom(await loadProviders(db));

const outbox = (tx: Tx, topic: string, key: string, payload: unknown) =>
  tx.insert(configOutbox).values({ topic, key, payload });

const audit = (
  tx: Tx,
  actor: Actor,
  action: string,
  target: string,
  change: { before?: unknown; after?: unknown; reason?: string } = {},
) =>
  tx.insert(auditLog).values({
    actor: actor.name,
    action,
    target,
    before: change.before ?? null,
    after: change.after ?? null,
    reason: change.reason ?? '',
  });

function requireRole(actor: Actor, roles: Actor['role'][], what: string): void {
  if (actor.role !== 'system' && !roles.includes(actor.role)) {
    throw new ApiError('forbidden', `The ${actor.role} role cannot ${what}`);
  }
}
function requireReason(reason: string | undefined, what: string): string {
  if (!reason?.trim()) throw new ApiError('invalid_request', `A reason is required to ${what}`, { param: 'reason' });
  return reason.trim();
}

// ---------- teams ----------

export interface BudgetInput {
  period: Period;
  limitInr: number | null;
  limitTokens: number | null;
}

export interface CreateTeamInput {
  id?: string;
  name: string;
  routing: Routing;
  rpm: number;
  tpm?: number | null;
  blockedTopics?: string[];
  budgets?: BudgetInput[];
  allowedProviders?: string[] | null;
  maxOutputTokens?: number | null;
  createdViaEvalHook?: boolean;
  expiresAt?: Date | null;
  cache?: { enabled: boolean; ttl_s: number; threshold: number };
  keyName?: string;
  /** Fixed key for seeded demo teams. Never used for real teams. */
  fixedKey?: string;
}

export async function createTeam(
  db: Db,
  input: CreateTeamInput,
  actor: Actor,
): Promise<{ team: TeamConfig; key: KeyConfig; apiKey: string }> {
  requireRole(actor, ['admin'], 'create teams');
  const cache = input.cache ?? DEFAULT_CACHE;
  return db.transaction(async (tx) => {
    if (input.allowedProviders) await checkAllowed(tx, input.allowedProviders);
    await checkRouting(tx, input.routing);
    const [team] = await tx
      .insert(teams)
      .values({
        id: input.id ?? `team_${newUlid()}`,
        name: input.name,
        routing: input.routing,
        rpm: input.rpm,
        tpm: input.tpm ?? null,
        pii: DEFAULT_PII,
        blockedTopics: input.blockedTopics ?? [],
        allowedProviders: input.allowedProviders ?? null,
        maxOutputTokens: input.maxOutputTokens ?? null,
        createdViaEvalHook: input.createdViaEvalHook ?? false,
        expiresAt: input.expiresAt ?? null,
        cacheEnabled: cache.enabled,
        cacheTtlS: cache.ttl_s,
        cacheThreshold: cache.threshold,
      })
      .returning()
      .catch((e: unknown) => {
        if (pgCode(e) === '23505') throw new ApiError('conflict', `A team called "${input.name}" already exists`);
        throw e;
      });
    if (!team) throw new Error('team insert returned nothing');

    // The opening balance is written here, in the same transaction, so a team with a zero budget is
    // already on deny when its key is first used. Later changes belong to the budget aggregator.
    const now = new Date();
    for (const period of PERIODS) {
      const b = input.budgets?.find((x) => x.period === period);
      const limitMc = b?.limitInr == null ? null : inrToMc(b.limitInr);
      const limitTokens = b?.limitTokens ?? null;
      await tx.insert(budgets).values({ teamId: team.id, period, limitMc, limitTokens });
      await tx
        .insert(balances)
        .values({ teamId: team.id, period, periodKey: periodKey(period, now), limitMc, limitTokens });
      await tx.insert(ledgerEntries).values({
        eventId: newUlid(),
        teamId: team.id,
        kind: 'opening',
        period,
        periodKey: periodKey(period, now),
        amountMc: limitMc ?? 0,
        actor: actor.name,
        ts: now,
        detail: { limit_mc: limitMc, limit_tokens: limitTokens },
      });
    }
    const config = toTeamConfig(team);
    await outbox(tx, TOPICS.teams, team.id, config);
    const key = await insertKey(tx, team.id, input.keyName ?? 'default', null, input.fixedKey);
    await audit(tx, actor, 'team.create', team.id, { after: { name: team.name, rpm: team.rpm } });
    return { team: config, key: key.config, apiKey: key.apiKey };
  });
}

export interface TeamPatch {
  name?: string;
  routing?: Routing;
  rpm?: number;
  tpm?: number | null;
  blockedTopics?: string[];
  registryOnly?: boolean;
  piiRehydrate?: boolean;
  payloadLogging?: boolean;
  allowedProviders?: string[] | null;
  outputSchema?: Record<string, unknown> | null;
  maxOutputTokens?: number | null;
  cacheEnabled?: boolean;
  cacheTtlS?: number;
  cacheThreshold?: number;
  pii?: PiiConfig;
}

const ADMIN_ONLY: (keyof TeamPatch)[] = ['rpm', 'tpm', 'maxOutputTokens'];

export async function updateTeam(
  db: Db,
  teamId: string,
  patch: TeamPatch,
  actor: Actor,
  reason?: string,
): Promise<TeamConfig> {
  requireRole(actor, ['editor', 'admin'], 'change teams');
  if (ADMIN_ONLY.some((k) => patch[k] !== undefined)) requireRole(actor, ['admin'], 'change limits');
  return db.transaction(async (tx) => {
    const before = await lockTeam(tx, teamId);
    if (patch.pii) {
      const newlyDisabled = patch.pii.disabled.filter((d) => !before.pii.disabled.includes(d));
      const changed = newlyDisabled.length > 0 || patch.pii.disabled.length !== before.pii.disabled.length;
      if (changed) {
        requireRole(actor, ['admin'], 'switch default PII detectors on or off');
        if (newlyDisabled.length) requireReason(reason, 'switch off a default PII detector');
      }
      assertPiiConfig(patch.pii);
    }
    // Providers first and names second, as when a model is added. The other way round the two could wait for each other.
    if (patch.allowedProviders) await checkAllowed(tx, patch.allowedProviders);
    if (patch.routing) await checkRouting(tx, patch.routing);
    const [after] = await tx
      .update(teams)
      .set({ ...patch, revision: sql`${teams.revision} + 1` })
      .where(eq(teams.id, teamId))
      .returning();
    const config = toTeamConfig(after as TeamRow);
    await outbox(tx, TOPICS.teams, teamId, config);
    const keys = Object.keys(patch) as (keyof TeamPatch)[];
    await audit(tx, actor, 'team.update', teamId, {
      before: Object.fromEntries(keys.map((k) => [k, before[k]])),
      after: patch,
      reason: reason ?? '',
    });
    return config;
  });
}

/** Made-up values of every built-in kind. No useful allow pattern matches one of them. */
const ORDINARY_PII = ['2341 2341 2346', '234123412346', 'ABCPE1234F', '9812345670', '+91 76543 21098', 'someone.else@example.org', 'xq7@mail.example.net'];

/** Compiles every pattern and runs it on a hostile sample, so a bad detector fails on save. */
export function assertPiiConfig(pii: PiiConfig): void {
  // An allow pattern like ".*" would switch the detectors off, which only an admin may do.
  const broad = pii.allow.find((a) => {
    if (a.type !== 'pattern') return false;
    const only = new PiiDetector({ custom: [], disabled: [], allow: [a] });
    return ORDINARY_PII.some((v) => only.find(v).length === 0);
  });
  if (broad) throw new ApiError('invalid_request', `The allow pattern "${broad.value}" matches ordinary personal data. Make it more specific`, { param: 'pii' });
  const sample = `${'a1 '.repeat(3000)}EMP-12345 ${'9'.repeat(2000)}`;
  try {
    const detector = new PiiDetector(pii);
    const start = performance.now();
    detector.find(sample);
    if (performance.now() - start > 250) throw new Error('detectors are too slow on a 10 KB sample');
  } catch (e) {
    throw new ApiError('invalid_request', `Invalid PII settings: ${(e as Error).message}`, { param: 'pii' });
  }
}

export async function deleteTeam(db: Db, teamId: string, actor: Actor, reason?: string): Promise<void> {
  requireRole(actor, ['admin'], 'delete teams');
  await db.transaction(async (tx) => {
    await lockTeam(tx, teamId);
    // Nobody could end it later, and it would be listed as running.
    await tx.update(shadowTests).set({ enabled: false, endedAt: sql`least(${shadowTests.endsAt}, now())` }).where(and(eq(shadowTests.teamId, teamId), eq(shadowTests.enabled, true)));
    const [t] = await tx
      .update(teams)
      .set({ shadow: null, deletedAt: new Date(), revision: sql`${teams.revision} + 1` })
      .where(eq(teams.id, teamId))
      .returning();
    await outbox(tx, TOPICS.teams, teamId, toTeamConfig(t as TeamRow));
    await audit(tx, actor, 'team.delete', teamId, { reason: reason ?? '' });
  });
}

/** O(1) purge: old entries stay in place but no lookup can reach them any more. */
export async function purgeTeamCache(db: Db, teamId: string, actor: Actor, reason?: string): Promise<TeamConfig> {
  requireRole(actor, ['admin'], 'purge caches');
  return db.transaction(async (tx) => {
    await lockTeam(tx, teamId);
    const [t] = await tx
      .update(teams)
      .set({ cacheEpoch: sql`${teams.cacheEpoch} + 1`, revision: sql`${teams.revision} + 1` })
      .where(eq(teams.id, teamId))
      .returning();
    const config = toTeamConfig(t as TeamRow);
    await outbox(tx, TOPICS.teams, teamId, config);
    await audit(tx, actor, 'team.purge_cache', teamId, { after: { cache_epoch: config.cache_epoch }, reason: reason ?? '' });
    return config;
  });
}

/** The same for every team at once, for incidents. */
export async function purgeAllCaches(db: Db, actor: Actor, reason: string): Promise<GlobalConfig> {
  requireRole(actor, ['admin'], 'purge caches');
  requireReason(reason, 'purge every cache');
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(platformSettings)
      .values({ key: GLOBAL_KEY, value: { cache_epoch: 2 }, revision: 2 })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: {
          value: sql`jsonb_build_object('cache_epoch', (${platformSettings.value}->>'cache_epoch')::int + 1)`,
          revision: sql`${platformSettings.revision} + 1`,
        },
      })
      .returning();
    const config = toGlobalConfig(row);
    await outbox(tx, TOPICS.teams, GLOBAL_KEY, config);
    await audit(tx, actor, 'cache.purge_all', GLOBAL_KEY, { after: config, reason });
    return config;
  });
}

const toGlobalConfig = (row: typeof platformSettings.$inferSelect | undefined): GlobalConfig => ({
  id: GLOBAL_KEY,
  revision: row?.revision ?? 1,
  cache_epoch: (row?.value as { cache_epoch?: number } | undefined)?.cache_epoch ?? 1,
});

async function lockTeam(tx: Tx, teamId: string): Promise<TeamRow> {
  const [t] = await tx.select().from(teams).where(and(eq(teams.id, teamId), isNull(teams.deletedAt))).for('update');
  if (!t) throw new ApiError('not_found', `No team with id ${teamId}`);
  return t;
}

// ---------- keys ----------

async function insertKey(tx: Tx, teamId: string, name: string, rpm: number | null, fixedKey?: string) {
  const fresh = newApiKey();
  const key = fixedKey ? { key: fixedKey, hash: sha256(fixedKey), prefix: fixedKey.slice(0, 10) } : fresh;
  const [row] = await tx
    .insert(apiKeys)
    .values({ id: `key_${newUlid()}`, keyHash: key.hash, keyPrefix: key.prefix, teamId, name, rpm })
    .returning();
  const config = toKeyConfig(row as ApiKeyRow);
  await outbox(tx, TOPICS.keys, config.key_hash, config);
  return { config, apiKey: key.key };
}

/** Returns the raw key. It is shown once and cannot be read again. */
export async function createKey(
  db: Db,
  teamId: string,
  input: { name: string; rpm?: number | null; fixedKey?: string },
  actor: Actor,
): Promise<{ key: KeyConfig; apiKey: string }> {
  requireRole(actor, ['admin'], 'create keys');
  return db.transaction(async (tx) => {
    await lockTeam(tx, teamId);
    const { config, apiKey } = await insertKey(tx, teamId, input.name, input.rpm ?? null, input.fixedKey);
    await audit(tx, actor, 'key.create', config.key_id, { after: { team_id: teamId, prefix: config.key_prefix, rpm: config.rpm } });
    return { key: config, apiKey };
  });
}

export async function revokeKey(db: Db, keyId: string, actor: Actor, reason?: string): Promise<KeyConfig> {
  requireRole(actor, ['admin'], 'revoke keys');
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(apiKeys)
      .set({ revokedAt: new Date(), revision: sql`${apiKeys.revision} + 1` })
      .where(and(eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt)))
      .returning();
    if (!row) throw new ApiError('not_found', 'No active key with that id');
    const config = toKeyConfig(row);
    await outbox(tx, TOPICS.keys, config.key_hash, config);
    await audit(tx, actor, 'key.revoke', keyId, { reason: reason ?? '' });
    return config;
  });
}

// ---------- budgets (applied by the aggregator, in order with usage) ----------

export async function setBudget(db: Db, teamId: string, input: BudgetInput, actor: Actor, reason?: string): Promise<void> {
  requireRole(actor, ['admin'], 'change limits');
  if ((input.limitInr ?? 0) < 0 || (input.limitTokens ?? 0) < 0) {
    throw new ApiError('invalid_request', 'A budget cannot be negative');
  }
  await db.transaction(async (tx) => {
    await lockTeam(tx, teamId);
    const limitMc = input.limitInr === null ? null : inrToMc(input.limitInr);
    const limitTokens = input.limitTokens === null ? null : Math.round(input.limitTokens);
    const where = and(eq(budgets.teamId, teamId), eq(budgets.period, input.period));
    const [before] = await tx.select().from(budgets).where(where);
    await tx
      .insert(budgets)
      .values({ teamId, period: input.period, limitMc, limitTokens })
      .onConflictDoUpdate({ target: [budgets.teamId, budgets.period], set: { limitMc, limitTokens } });
    const command: BudgetCommand = {
      schema_version: 1,
      kind: 'limit_change',
      event_id: newUlid(),
      ts: new Date().toISOString(),
      team_id: teamId,
      period: input.period,
      limit_mc: limitMc,
      limit_tokens: limitTokens,
      actor: actor.name,
    };
    await outbox(tx, TOPICS.usage, teamId, command);
    await audit(tx, actor, 'budget.set', teamId, { before, after: { period: input.period, limitMc, limitTokens }, reason: reason ?? '' });
  });
}

export async function topUp(db: Db, teamId: string, period: Period, amountInr: number, actor: Actor, reason?: string): Promise<void> {
  requireRole(actor, ['admin'], 'top up budgets');
  if (!(amountInr > 0)) throw new ApiError('invalid_request', 'A top-up must be more than zero', { param: 'amount_inr' });
  await db.transaction(async (tx) => {
    await lockTeam(tx, teamId);
    const command: BudgetCommand = {
      schema_version: 1,
      kind: 'top_up',
      event_id: newUlid(),
      ts: new Date().toISOString(),
      team_id: teamId,
      period,
      amount_mc: inrToMc(amountInr),
      actor: actor.name,
    };
    await outbox(tx, TOPICS.usage, teamId, command);
    await audit(tx, actor, 'budget.top_up', teamId, { after: { period, amount_inr: amountInr }, reason: reason ?? '' });
  });
}

// ---------- prompts ----------

export async function createPrompt(
  db: Db,
  input: { name: string; description?: string; template: string; notes?: string; critical?: boolean; makeLive?: boolean },
  actor: Actor,
): Promise<PromptConfig> {
  requireRole(actor, ['editor', 'admin'], 'create prompts');
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(input.name)) {
    throw new ApiError('invalid_request', 'Prompt names use a-z, 0-9, dot, dash and underscore', { param: 'name' });
  }
  return db.transaction(async (tx) => {
    const [p] = await tx
      .insert(prompts)
      .values({
        id: `prompt_${newUlid()}`,
        name: input.name,
        description: input.description ?? '',
        critical: input.critical ?? false,
        liveVersion: input.makeLive ? 1 : null,
      })
      .returning()
      .catch((e: unknown) => {
        if (pgCode(e) === '23505') throw new ApiError('conflict', `A prompt called "${input.name}" already exists`);
        throw e;
      });
    const prompt = p as PromptRow;
    await insertVersion(tx, prompt.id, 1, input.template, input.notes ?? '', actor);
    await tx.insert(promptEvents).values({ promptId: prompt.id, action: 'create', toVersion: 1, actor: actor.name });
    const config = await toPromptConfig(tx, prompt);
    await outbox(tx, TOPICS.prompts, prompt.id, config);
    await audit(tx, actor, 'prompt.create', prompt.id, { after: { name: prompt.name } });
    return config;
  });
}

const insertVersion = (tx: Tx, promptId: string, version: number, template: string, notes: string, actor: Actor) =>
  tx.insert(promptVersions).values({
    promptId,
    version,
    template,
    variables: extractVariables(template),
    sha256: sha256(template),
    notes,
    createdBy: actor.name,
  });

/** Adds an immutable version. It is not live until promoted. */
export async function addPromptVersion(
  db: Db,
  promptId: string,
  input: { template: string; notes?: string },
  actor: Actor,
): Promise<number> {
  requireRole(actor, ['editor', 'admin'], 'add prompt versions');
  if (!input.template.trim()) throw new ApiError('invalid_request', 'The template is empty', { param: 'template' });
  return db.transaction(async (tx) => {
    await lockPrompt(tx, promptId);
    const [last] = await tx
      .select({ v: sql<number>`coalesce(max(${promptVersions.version}), 0)::int` })
      .from(promptVersions)
      .where(eq(promptVersions.promptId, promptId));
    const version = (last?.v ?? 0) + 1;
    await insertVersion(tx, promptId, version, input.template, input.notes ?? '', actor);
    await audit(tx, actor, 'prompt.add_version', promptId, { after: { version } });
    return version;
  });
}

async function lockPrompt(tx: Tx, promptId: string): Promise<PromptRow> {
  const [p] = await tx.select().from(prompts).where(eq(prompts.id, promptId)).for('update');
  if (!p) throw new ApiError('prompt_not_found', `No prompt with id ${promptId}`);
  return p;
}

export interface GateResult {
  required: boolean;
  passed: boolean;
  reason: string;
  runId: string | null;
}

/** Tolerance is 2 points or one case, whichever is larger: with 24 cases one case is 4 points. */
export const GATE_TOLERANCE = 0.02;

export async function checkEvalGate(db: Executor, prompt: PromptRow, version: number): Promise<GateResult> {
  if (!prompt.critical) return { required: false, passed: true, reason: 'This prompt has no eval gate', runId: null };
  const runs = await db
    .select()
    .from(evalRuns)
    .where(and(eq(evalRuns.promptId, prompt.id), eq(evalRuns.status, 'done')))
    .orderBy(desc(evalRuns.createdAt))
    .limit(20);
  const covering = runs.filter(
    (r) => r.summary && r.versions.includes(version) && (prompt.liveVersion === null || prompt.liveVersion === version || r.versions.includes(prompt.liveVersion)),
  );
  // The newest result for every model counts, so a failure on one model cannot be hidden by a run on another.
  const results = new Map<string, { run: (typeof runs)[number]; cand: NonNullable<(typeof runs)[number]['summary']>[number] }>();
  for (const run of covering) {
    for (const cand of run.summary ?? []) if (cand.version === version && !results.has(cand.model)) results.set(cand.model, { run, cand });
  }
  if (results.size === 0) {
    return {
      required: true,
      passed: false,
      reason: `Version ${version} has no finished eval run that also covers the live version`,
      runId: null,
    };
  }
  for (const { run, cand } of results.values()) {
    if (cand.critical_passed < cand.critical_total) {
      const failed = cand.critical_total - cand.critical_passed;
      return { required: true, passed: false, reason: `${failed} critical case(s) failed on ${cand.model}`, runId: run.id };
    }
    const live = run.summary?.find((s) => s.version === prompt.liveVersion && s.model === cand.model);
    const tolerance = Math.max(GATE_TOLERANCE, cand.total ? 1 / cand.total : 0) + 1e-9;
    if (live && cand.accuracy < live.accuracy - tolerance) {
      return {
        required: true,
        passed: false,
        reason: `Accuracy on ${cand.model} is ${cand.passed}/${cand.total}, below the live version's ${live.passed}/${live.total}`,
        runId: run.id,
      };
    }
  }
  return { required: true, passed: true, reason: 'The latest eval results passed', runId: covering[0]?.id ?? null };
}

export interface PromoteInput {
  version: number;
  expectedRevision: number;
  reason: string;
  /** Admin only: promote although the eval gate has not passed. */
  overrideGate?: boolean;
  /** Also revoke the version that was live until now. Admin only. */
  revokePrevious?: { mode: 'block' | 'redirect'; migrationNote?: string | null };
}

export async function promotePrompt(
  db: Db,
  promptId: string,
  input: PromoteInput,
  actor: Actor,
  action: 'promote' | 'rollback' = 'promote',
): Promise<PromptConfig> {
  requireRole(actor, ['editor', 'admin'], 'promote prompts');
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(prompts).where(eq(prompts.id, promptId));
    if (!p) throw new ApiError('prompt_not_found', `No prompt with id ${promptId}`);
    const [v] = await tx
      .select({ version: promptVersions.version })
      .from(promptVersions)
      .where(and(eq(promptVersions.promptId, promptId), eq(promptVersions.version, input.version)));
    if (!v) throw new ApiError('not_found', `Version ${input.version} does not exist`);
    if (p.revokedVersions.some((r) => r.version === input.version)) {
      throw new ApiError('conflict', `Version ${input.version} is revoked. Un-revoke it first`);
    }
    // Rolling back returns to a version that was already live, so it skips the gate.
    const gate = action === 'rollback' ? null : await checkEvalGate(tx, p, input.version);
    if (gate && !gate.passed) {
      if (!input.overrideGate) throw new ApiError('conflict', `Eval gate not passed: ${gate.reason}`, { extra: { gate } });
      requireRole(actor, ['admin'], 'override the eval gate');
      requireReason(input.reason, 'override the eval gate');
    }
    // Compare-and-swap: only the caller who saw the current revision wins.
    const [updated] = await tx
      .update(prompts)
      .set({ liveVersion: input.version, revision: sql`${prompts.revision} + 1` })
      .where(and(eq(prompts.id, promptId), eq(prompts.revision, input.expectedRevision)))
      .returning();
    if (!updated) {
      throw new ApiError('conflict', 'Someone else changed this prompt. Reload it and try again', { extra: { revision: p.revision } });
    }
    await tx.insert(promptEvents).values({
      promptId,
      action,
      fromVersion: p.liveVersion,
      toVersion: input.version,
      mode: gate && !gate.passed ? 'gate_overridden' : null,
      actor: actor.name,
      reason: input.reason,
      evalRunId: gate?.runId ?? null,
    });
    let row = updated;
    if (input.revokePrevious && p.liveVersion !== null && p.liveVersion !== input.version) {
      row = await applyRevoke(tx, updated, { version: p.liveVersion, reason: input.reason, ...input.revokePrevious }, actor);
    }
    const config = await toPromptConfig(tx, row);
    await outbox(tx, TOPICS.prompts, promptId, config);
    await audit(tx, actor, `prompt.${action}`, promptId, {
      before: { live_version: p.liveVersion },
      after: { live_version: input.version },
      reason: input.reason,
    });
    return config;
  });
}

/** Rollback is a promote of the version that was live before the current one. */
/**
 * What was live before the current version was promoted. Only promotions count (newest first): after
 * 1, 2, 3 and a rollback to 2, the next rollback leads to 1 and not back to 3. Revoked versions are skipped.
 */
export function previousVersion(promotions: { fromVersion: number | null; toVersion: number | null }[], live: number | null, revoked: ReadonlySet<number>): number | null {
  const seen = new Set<number>();
  for (let at = live; at !== null && !seen.has(at); ) {
    seen.add(at);
    const from = promotions.find((e) => e.toVersion === at)?.fromVersion ?? null;
    if (from !== null && !revoked.has(from) && from !== live) return from;
    at = from;
  }
  return null;
}

export async function rollbackPrompt(
  db: Db,
  promptId: string,
  input: { expectedRevision: number; reason: string },
  actor: Actor,
): Promise<PromptConfig> {
  const [p] = await db.select().from(prompts).where(eq(prompts.id, promptId));
  if (!p) throw new ApiError('prompt_not_found', `No prompt with id ${promptId}`);
  const events = await db
    .select()
    .from(promptEvents)
    .where(and(eq(promptEvents.promptId, promptId), eq(promptEvents.action, 'promote')))
    .orderBy(desc(promptEvents.id));
  const version = previousVersion(events, p.liveVersion, new Set(p.revokedVersions.map((r) => r.version)));
  if (version === null) throw new ApiError('conflict', 'There is no earlier live version to roll back to');
  return promotePrompt(db, promptId, { ...input, version }, actor, 'rollback');
}

export interface RevokeInput {
  version: number;
  reason: string;
  mode: 'block' | 'redirect';
  migrationNote?: string | null;
}

async function applyRevoke(tx: Tx, p: PromptRow, input: RevokeInput, actor: Actor): Promise<PromptRow> {
  requireRole(actor, ['admin'], 'revoke prompt versions');
  requireReason(input.reason, 'revoke a version');
  if (p.liveVersion === input.version) throw new ApiError('conflict', 'The live version cannot be revoked. Promote another one first');
  if (input.mode === 'redirect' && !input.migrationNote?.trim()) {
    throw new ApiError('invalid_request', 'Redirect mode needs a migration note', { param: 'migration_note' });
  }
  if (p.revokedVersions.some((r) => r.version === input.version)) throw new ApiError('conflict', `Version ${input.version} is already revoked`);
  const note = input.mode === 'redirect' ? (input.migrationNote ?? null) : null;
  const [row] = await tx
    .update(prompts)
    .set({
      revokedVersions: [...p.revokedVersions, { version: input.version, mode: input.mode, migration_note: note }],
      revision: sql`${prompts.revision} + 1`,
    })
    .where(eq(prompts.id, p.id))
    .returning();
  await tx.insert(promptEvents).values({
    promptId: p.id,
    action: 'revoke',
    fromVersion: input.version,
    toVersion: null,
    mode: input.mode,
    migrationNote: note,
    actor: actor.name,
    reason: input.reason,
  });
  await audit(tx, actor, 'prompt.revoke', p.id, { after: { version: input.version, mode: input.mode }, reason: input.reason });
  return row as PromptRow;
}

export async function revokePromptVersion(db: Db, promptId: string, input: RevokeInput, actor: Actor): Promise<PromptConfig> {
  return db.transaction(async (tx) => {
    const p = await lockPrompt(tx, promptId);
    const [v] = await tx
      .select({ version: promptVersions.version })
      .from(promptVersions)
      .where(and(eq(promptVersions.promptId, promptId), eq(promptVersions.version, input.version)));
    if (!v) throw new ApiError('not_found', `Version ${input.version} does not exist`);
    const config = await toPromptConfig(tx, await applyRevoke(tx, p, input, actor));
    await outbox(tx, TOPICS.prompts, promptId, config);
    return config;
  });
}

export async function unrevokePromptVersion(
  db: Db,
  promptId: string,
  input: { version: number; reason: string },
  actor: Actor,
): Promise<PromptConfig> {
  requireRole(actor, ['admin'], 'un-revoke prompt versions');
  requireReason(input.reason, 'un-revoke a version');
  return db.transaction(async (tx) => {
    const p = await lockPrompt(tx, promptId);
    if (!p.revokedVersions.some((r) => r.version === input.version)) throw new ApiError('conflict', `Version ${input.version} is not revoked`);
    const [row] = await tx
      .update(prompts)
      .set({ revokedVersions: p.revokedVersions.filter((r) => r.version !== input.version), revision: sql`${prompts.revision} + 1` })
      .where(eq(prompts.id, promptId))
      .returning();
    await tx.insert(promptEvents).values({ promptId, action: 'unrevoke', toVersion: input.version, actor: actor.name, reason: input.reason });
    const config = await toPromptConfig(tx, row as PromptRow);
    await outbox(tx, TOPICS.prompts, promptId, config);
    await audit(tx, actor, 'prompt.unrevoke', promptId, { after: { version: input.version }, reason: input.reason });
    return config;
  });
}

// ---------- providers and their keys ----------

async function lockProvider(tx: Tx, id: string): Promise<ProviderRow> {
  const [p] = await tx.select().from(providers).where(and(eq(providers.id, id), isNull(providers.deletedAt))).for('update');
  if (!p) throw new ApiError('not_found', `No provider with id ${id}`);
  return p;
}
/** A provider, its models and its keys are one message with one revision. Every change to any of them ends here. */
async function announceProvider(tx: Tx, id: string): Promise<ProviderConfig> {
  const rows = await tx.update(providers).set({ revision: sql`${providers.revision} + 1` }).where(eq(providers.id, id)).returning();
  const [config] = await toProviderConfigs(tx, rows);
  await outbox(tx, TOPICS.providers, id, config);
  return config as ProviderConfig;
}

export interface ProviderKeyInput {
  /** Made by the caller, because the sealed text is bound to it. */
  id: string;
  name: string;
  label: string;
  org: string;
  sealed: string;
  enabled: boolean;
  /** The address it was sealed for. */
  baseUrl: string | null;
}
const MAX_PROVIDER_KEYS = 20;
const activeKeys = (tx: Tx, providerId: string) =>
  tx.select({ id: providerKeys.id, position: providerKeys.position }).from(providerKeys).where(and(eq(providerKeys.providerId, providerId), isNull(providerKeys.removedAt))).orderBy(asc(providerKeys.position), asc(providerKeys.id));

/** The sealed text goes into this one column and nowhere else: not into the message, the audit row or the answer. */
export async function addProviderKey(db: Db, providerId: string, input: ProviderKeyInput, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'add provider keys');
  return db.transaction(async (tx) => {
    const p = await lockProvider(tx, providerId);
    if ((listedProvider(providerId)?.baseUrl ?? p.baseUrl) !== input.baseUrl) throw new ApiError('conflict', 'The address of this provider has just been changed. Enter the key again');
    const keys = await activeKeys(tx, providerId);
    if (keys.length >= MAX_PROVIDER_KEYS) throw new ApiError('conflict', `A provider can have at most ${MAX_PROVIDER_KEYS} keys`);
    const { baseUrl: _b, ...values } = input;
    await tx.insert(providerKeys).values({ ...values, providerId, position: (keys.at(-1)?.position ?? 0) + 1, createdBy: actor.name });
    const { sealed: _s, id: key_id, ...shown } = values;
    await audit(tx, actor, 'provider_key.add', providerId, { after: { key_id, ...shown } });
    return announceProvider(tx, providerId);
  });
}

async function lockKey(tx: Tx, providerId: string, keyId: string) {
  await lockProvider(tx, providerId);
  const { id, name, label, enabled } = providerKeys;
  const [k] = await tx.select({ id, name, label, enabled }).from(providerKeys).where(and(eq(id, keyId), eq(providerKeys.providerId, providerId), isNull(providerKeys.removedAt)));
  if (!k) throw new ApiError('not_found', 'No key with that id');
  return k;
}

/** Pause a key, or use it again. */
export async function switchProviderKey(db: Db, providerId: string, keyId: string, enabled: boolean, actor: Actor): Promise<{ label: string; provider: ProviderConfig }> {
  requireRole(actor, ['admin'], 'change provider keys');
  return db.transaction(async (tx) => {
    const k = await lockKey(tx, providerId, keyId);
    await tx.update(providerKeys).set({ enabled }).where(eq(providerKeys.id, keyId));
    await audit(tx, actor, enabled ? 'provider_key.enable' : 'provider_key.pause', providerId, { before: { enabled: k.enabled }, after: { key_id: keyId, label: k.label, enabled } });
    return { label: k.label, provider: await announceProvider(tx, providerId) };
  });
}

/** `ids` is the whole new order. Whoever saw an older list has to look again first. */
export async function orderProviderKeys(db: Db, providerId: string, ids: string[], expectedRevision: number, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'change provider keys');
  return db.transaction(async (tx) => {
    const p = await lockProvider(tx, providerId);
    if (p.revision !== expectedRevision) throw changedMeanwhile('provider', p.revision);
    const before = (await activeKeys(tx, providerId)).map((k) => k.id);
    if ([...ids].sort().join() !== [...before].sort().join()) throw new ApiError('invalid_request', 'The order must name every key once', { param: 'ids' });
    for (const [i, id] of ids.entries()) await tx.update(providerKeys).set({ position: i + 1 }).where(eq(providerKeys.id, id));
    await audit(tx, actor, 'provider_key.order', providerId, { before, after: ids });
    return announceProvider(tx, providerId);
  });
}

/** Really gone: the sealed text is overwritten. The row stays, because the audit log points to it. */
export async function removeProviderKey(db: Db, providerId: string, keyId: string, actor: Actor): Promise<{ label: string; provider: ProviderConfig }> {
  requireRole(actor, ['admin'], 'remove provider keys');
  return db.transaction(async (tx) => {
    const k = await lockKey(tx, providerId, keyId);
    await tx.update(providerKeys).set({ sealed: null, enabled: false, removedAt: new Date() }).where(eq(providerKeys.id, keyId));
    await audit(tx, actor, 'provider_key.remove', providerId, { before: { key_id: keyId, name: k.name, label: k.label } });
    return { label: k.label, provider: await announceProvider(tx, providerId) };
  });
}

/** The built-in ones can only get keys. Everything else about them is in the code. */
async function lockAdded(tx: Tx, id: string, expectedRevision?: number): Promise<ProviderRow> {
  const p = await lockProvider(tx, id);
  if (p.kind === 'builtin') throw new ApiError('conflict', `${p.name} is built in. Only its keys can be changed`);
  if (expectedRevision !== undefined && p.revision !== expectedRevision) throw changedMeanwhile('provider', p.revision);
  return p;
}

const allowedUrl = (text: string): string => {
  try {
    return cleanUrl(text);
  } catch (e) {
    throw new ApiError('invalid_request', (e as Error).message, { param: 'base_url' });
  }
};

/** With an address that was typed in. Starts switched off, for chosen teams only, without a key and without a model. */
export async function createProvider(db: Db, input: { id: string; name: string; baseUrl: string; settings: ProviderSettings }, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'add providers');
  // The names have a meaning in the chaos header, in metrics and in the stand-in.
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(input.id) || ['mock', 'all', 'none'].includes(input.id)) {
    throw new ApiError('invalid_request', 'The id has 2 to 31 characters: a-z, 0-9 and dash, and starts with a letter', { param: 'id' });
  }
  if (listedProvider(input.id)) throw new ApiError('invalid_request', `"${input.id}" is on the list of providers. Add it from there`, { param: 'id' });
  const baseUrl = allowedUrl(input.baseUrl);
  return db.transaction(async (tx) => {
    await tx.insert(providers).values({ id: input.id, name: input.name, kind: 'openai_compatible', baseUrl, settings: input.settings, revision: 0 }).catch((e: unknown) => {
      if (pgCode(e) === '23505') throw new ApiError('conflict', `The id "${input.id}" is taken. The id of a deleted provider is not used again, because old charges carry it`);
      throw e;
    });
    await audit(tx, actor, 'provider.create', input.id, { after: { name: input.name, base_url: baseUrl, settings: input.settings } });
    return announceProvider(tx, input.id);
  });
}

/**
 * From the list in the code: the provider, all its models and one rate card with their prices, everything
 * switched off. After a delete it is the same provider again, so old charges and traces keep their names.
 * Nothing else comes back: no key, no check, and no team that had it on its list.
 */
export async function addListedProvider(db: Db, id: string, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'add providers');
  const l = listedProvider(id);
  if (!l) throw new ApiError('invalid_request', `There is no provider called "${id}" on the list`, { param: 'id' });
  return db.transaction(async (tx) => {
    await lockSwitches(tx);
    const had = await tx.select({ id: teams.id }).from(teams).where(and(isNull(teams.deletedAt), sql`${teams.allowedProviders} ? ${id}`));
    const [before] = await tx.select({ deletedAt: providers.deletedAt }).from(providers).where(eq(providers.id, id));
    if (before && !before.deletedAt) throw new ApiError('conflict', `${l.name} is already there`);
    if (had.length) await changeTeamLists(tx, id, await lockTeams(tx, had.map((t) => t.id)), { add: [], remove: had.map((t) => t.id) }, actor);
    const values = { name: l.name, kind: 'openai_compatible' as const, baseUrl: l.baseUrl, access: 'chosen' as const, enabled: false, settings: { max_tokens_field: l.quirks.maxTokensField }, deletedAt: null };
    const [row] = await tx.insert(providers).values({ id, ...values, revision: 0 }).onConflictDoUpdate({ target: providers.id, set: values, setWhere: sql`${providers.deletedAt} is not null` }).returning({ id: providers.id });
    // Somebody else added it at the same moment.
    if (!row) throw new ApiError('conflict', `${l.name} is already there`);
    await dropKeys(tx, id);
    await audit(tx, actor, 'provider.create', id, { after: { name: l.name, base_url: l.baseUrl, from: 'the list', again: before !== undefined } });
    await putListedModels(tx, l, l.models, actor);
    return announceProvider(tx, id);
  });
}

/** Models that the list has and the provider does not: new in the code, or deleted here. */
export async function addListedModels(db: Db, id: string, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'add models');
  return db.transaction(async (tx) => {
    await lockAdded(tx, id);
    const l = listedProvider(id);
    if (!l) throw new ApiError('invalid_request', 'This provider is not on the list');
    const have = new Set((await tx.select({ id: providerModels.id }).from(providerModels).where(and(eq(providerModels.providerId, id), isNull(providerModels.deletedAt)))).map((m) => m.id));
    const missing = l.models.filter((m) => !have.has(m.id));
    if (missing.length === 0) throw new ApiError('conflict', `${l.name} already has every model of the list`);
    await putListedModels(tx, l, missing, actor);
    return announceProvider(tx, id);
  });
}

async function putListedModels(tx: Tx, l: ListedProvider, models: readonly ListedModel[], actor: Actor): Promise<void> {
  await lockNames(tx);
  for (const m of models) {
    const [old] = await tx.select({ provider: providerModels.providerId }).from(providerModels).where(eq(providerModels.id, m.id));
    if (old?.provider !== l.id) await assertModelNameFree(tx, m.id);
    const values = { upstreamId: m.upstreamId, qualityRank: m.qualityRank, defaultTtfbMs: m.defaultTtfbMs, caps: m.caps, enabled: false, checkedAt: null, checkResult: null, deletedAt: null };
    await tx.insert(providerModels).values({ id: m.id, providerId: l.id, ...values }).onConflictDoUpdate({ target: providerModels.id, set: values });
    await audit(tx, actor, 'model.create', m.id, { after: { provider: l.id, upstream_id: m.upstreamId, from: 'the list' } });
  }
  await setPrices(tx, l.id, models.map((m) => ({ id: m.id, price: m.usd })), actor);
}

/** Every model that has passed its check, in one step. */
export async function switchOnChecked(db: Db, id: string, expectedRevision: number, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'change models');
  return db.transaction(async (tx) => {
    const p = await lockAdded(tx, id, expectedRevision);
    assertAllowed(p);
    const rows = await tx.select().from(providerModels).where(and(eq(providerModels.providerId, id), isNull(providerModels.deletedAt), eq(providerModels.enabled, false)));
    const ready = rows.filter((m) => isChecked(addressAndSettings(p), m) && onList(p, m.id)).map((m) => m.id);
    if (ready.length === 0) throw new ApiError('conflict', 'No model is waiting that has passed its check');
    await tx.update(providerModels).set({ enabled: true }).where(inArray(providerModels.id, ready));
    for (const m of ready) await audit(tx, actor, 'model.update', m, { before: { enabled: false }, after: { enabled: true } });
    return announceProvider(tx, id);
  });
}

const addressAndSettings = (p: ProviderRow) => ({ id: p.id, base_url: p.baseUrl, settings: p.settings });
/** A provider of the list only has the models of the list. */
const onList = (p: ProviderRow, model: string): boolean => !listedProvider(p.id) || listedModel(p.id, model) !== undefined;
function assertAllowed(p: ProviderRow): void {
  if (!isAllowedProvider(p)) throw new ApiError('conflict', `${p.name} is not on the list of providers, so it cannot be used on this server`);
}
/** What the code says about a provider of the list cannot be changed here. */
function assertOwn(p: ProviderRow, fields: Record<string, unknown>, names: Record<string, string>): void {
  const field = Object.keys(names).find((f) => fields[f] !== undefined);
  if (field && listedProvider(p.id)) throw new ApiError('invalid_request', `${names[field]} of ${p.name} comes from the list and cannot be changed`, { param: field });
}

/** A list names providers that exist, and at least one that is on. The lock keeps them from being deleted before the team is saved. */
async function checkAllowed(tx: Tx, ids: string[]): Promise<void> {
  const rows = await tx.select({ id: providers.id, kind: providers.kind, enabled: providers.enabled }).from(providers).where(and(inArray(providers.id, ids), isNull(providers.deletedAt))).orderBy(asc(providers.id)).for('share');
  // The mock is not in the table. It exists for load tests only.
  const unknown = ids.find((id) => id !== 'mock' && !rows.some((r) => r.id === id));
  if (unknown) throw new ApiError('invalid_request', `There is no provider called "${unknown}"`, { param: 'allowed_providers' });
  if (!rows.some((r) => r.enabled && isAllowedProvider(r)) && !ids.includes('mock')) throw new ApiError('invalid_request', 'All of these providers are switched off, so the team could not send anything', { param: 'allowed_providers' });
}

/** Held by whoever may switch something off, so that two providers of one team cannot go at the same moment. Always the first lock. */
const lockSwitches = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('tomato:switches'))`);

/** Teams that could reach nothing any more if this provider were off. A team without a list always has the built-in ones. */
async function assertTeamsKeepOne(tx: Tx, off: string, what: string): Promise<void> {
  const on = new Set((await loadProviders(tx)).filter((p) => p.id !== off && p.enabled && !p.deleted && (p.kind === 'builtin' || p.models.some((m) => m.enabled))).map((p) => p.id));
  const rows = await tx.select({ name: teams.name, allowed: teams.allowedProviders }).from(teams).where(and(isNull(teams.deletedAt), sql`${teams.allowedProviders} ? ${off}`));
  const stuck = rows.filter((t) => t.allowed && !t.allowed.some((p) => on.has(p)));
  if (stuck.length) throw new ApiError('conflict', `These teams would have no provider left: ${stuck.map((t) => t.name).join(', ')}. Allow them another one before you ${what}`);
}

/** Keys were typed in for one address. They are not sent to another one, so they are gone with the old address. */
const dropKeys = (tx: Tx, providerId: string) =>
  tx.update(providerKeys).set({ sealed: null, enabled: false, removedAt: new Date() }).where(and(eq(providerKeys.providerId, providerId), isNull(providerKeys.removedAt)));

/** Which teams get the provider on their own list, and which lose it. Everybody else's list stays as it is. */
export interface TeamAccess {
  add: string[];
  remove: string[];
}

/** In one order, and before any provider: whoever saves a team also takes the team first and its providers second. */
const lockTeams = async (tx: Tx, ids: string[]): Promise<TeamRow[]> => {
  const rows: TeamRow[] = [];
  for (const id of [...new Set(ids)].sort()) rows.push(await lockTeam(tx, id));
  return rows;
};

/** Writes what the form of the team would write: exactly the usual providers means "no list", so one that is opened to all teams later is allowed too. */
async function changeTeamLists(tx: Tx, providerId: string, rows: TeamRow[], change: TeamAccess, actor: Actor): Promise<void> {
  const all = (await loadProviders(tx)).filter((p) => !p.deleted);
  const usual = all.filter((p) => p.access === 'all' && p.enabled && p.id !== providerId).map((p) => p.id);
  const on = new Set(all.filter((p) => p.enabled && p.id !== providerId).map((p) => p.id));
  for (const t of rows) {
    const add = change.add.includes(t.id);
    if (t.createdViaEvalHook) throw new ApiError('invalid_request', 'Teams made by the test hook have no list of their own', { param: 'teams' });
    const has = t.allowedProviders?.includes(providerId) ?? false;
    if (add === has) continue;
    const list = add ? [...(t.allowedProviders ?? usual), providerId] : (t.allowedProviders ?? []).filter((p) => p !== providerId);
    if (!add && !list.some((p) => on.has(p))) throw new ApiError('conflict', `${t.name} would have no provider left. Allow it another one first`, { param: 'teams' });
    const allowedProviders = list.length === usual.length && usual.every((p) => list.includes(p)) ? null : list;
    const [after] = await tx.update(teams).set({ allowedProviders, revision: sql`${teams.revision} + 1` }).where(eq(teams.id, t.id)).returning();
    await outbox(tx, TOPICS.teams, t.id, toTeamConfig(after as TeamRow));
    await audit(tx, actor, 'team.update', t.id, { before: { allowedProviders: t.allowedProviders }, after: { allowedProviders } });
  }
}

export interface ProviderPatch {
  name?: string;
  baseUrl?: string;
  settings?: ProviderSettings;
  access?: 'chosen' | 'all';
  enabled?: boolean;
  teams?: TeamAccess;
}

export async function updateProvider(db: Db, id: string, patch: ProviderPatch, expectedRevision: number, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'change providers');
  const { teams: access, ...own } = patch;
  const next: Omit<ProviderPatch, 'teams'> = { ...own, ...(patch.baseUrl === undefined ? {} : { baseUrl: allowedUrl(patch.baseUrl) }) };
  const both = access?.add.find((t) => access.remove.includes(t));
  if (both) throw new ApiError('invalid_request', `Team ${both} is on both lists`, { param: 'teams' });
  return db.transaction(async (tx) => {
    await lockSwitches(tx);
    const changed = access ? await lockTeams(tx, [...access.add, ...access.remove]) : [];
    const p = await lockAdded(tx, id, expectedRevision);
    assertOwn(p, next, { name: 'The name', baseUrl: 'The address', settings: 'The format' });
    if (patch.enabled || next.baseUrl !== undefined || next.settings !== undefined) assertAllowed(p);
    const moved = next.baseUrl !== undefined && next.baseUrl !== p.baseUrl;
    const models = await tx.select().from(providerModels).where(and(eq(providerModels.providerId, id), isNull(providerModels.deletedAt)));
    if (moved) {
      if (patch.enabled) throw new ApiError('invalid_request', 'A new address needs its keys and a check first. Save it, then switch the provider on', { param: 'enabled' });
      next.enabled = false;
      await dropKeys(tx, id);
    }
    // A model whose check does not fit the new settings goes off until it is checked again. Any other change
    // leaves it alone, also when a new release has changed the list: the page then asks for a new check.
    const format = next.baseUrl !== undefined || next.settings !== undefined;
    const now = { id, base_url: next.baseUrl ?? p.baseUrl, settings: next.settings ?? p.settings };
    const outdated = models.filter((m) => format && m.enabled && !isChecked(now, m)).map((m) => m.id);
    if (outdated.length) await tx.update(providerModels).set({ enabled: false }).where(inArray(providerModels.id, outdated));
    const left = models.filter((m) => m.enabled && !outdated.includes(m.id));
    if (patch.enabled && left.length === 0) throw new ApiError('conflict', 'Switch on a model first. That needs a check that has passed');
    if (p.enabled && (next.enabled === false || left.length === 0)) await assertTeamsKeepOne(tx, id, 'switch it off');
    if (access) await changeTeamLists(tx, id, changed, access, actor);
    const fields = Object.keys(next) as (keyof typeof next)[];
    if (fields.length) await tx.update(providers).set(next).where(eq(providers.id, id));
    if (fields.length) await audit(tx, actor, 'provider.update', id, { before: Object.fromEntries(fields.map((k) => [k, p[k]])), after: { ...next, ...(moved ? { keys: 'removed, because the address changed' } : {}), ...(outdated.length ? { models_switched_off: outdated } : {}) } });
    return announceProvider(tx, id);
  });
}

/** Its row, its models and their prices stay, because old charges and traces point to them. */
export async function deleteProvider(db: Db, id: string, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'delete providers');
  await db.transaction(async (tx) => {
    await lockSwitches(tx);
    const p = await lockAdded(tx, id);
    await assertTeamsKeepOne(tx, id, 'delete it');
    await dropKeys(tx, id);
    await tx.update(providerModels).set({ enabled: false, deletedAt: new Date() }).where(and(eq(providerModels.providerId, id), isNull(providerModels.deletedAt)));
    await tx.update(providers).set({ enabled: false, deletedAt: new Date() }).where(eq(providers.id, id));
    await audit(tx, actor, 'provider.delete', id, { before: { name: p.name, base_url: p.baseUrl } });
    await announceProvider(tx, id);
  });
}

// ---------- models of added providers ----------

/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cached?: number | undefined;
  cacheWrite?: number | undefined;
}
export interface ModelInput {
  upstreamId: string;
  qualityRank: number;
  defaultTtfbMs: number;
  caps: ModelCaps;
  price: ModelPrice;
}
const MAX_MODELS = 50;

const isChecked = (p: { id: string; base_url: string | null; settings: ProviderSettings }, m: Pick<ProviderModelRow, 'id' | 'upstreamId' | 'caps' | 'checkResult'>): boolean =>
  m.checkResult?.ok === true && m.checkResult.fingerprint === checkFingerprint(p, { id: m.id, upstream_id: m.upstreamId, caps: m.caps });

async function assertModelNameFree(tx: Tx, id: string): Promise<void> {
  const taken = (why: string) => new ApiError('conflict', `"${id}" ${why}`, { param: 'id' });
  if (BUILT_IN.find(id) || id === EMBEDDING_MODEL.id) throw taken('is already a model');
  if (id === 'auto' || (POLICIES as readonly string[]).includes(id.toLowerCase().replaceAll('-', '_'))) throw taken('is a built-in name');
  const [used] = await tx.select({ id: providerModels.id }).from(providerModels).where(eq(providerModels.id, id));
  if (used) throw taken('is or was already a model. Names are not used again, because old charges carry them');
  // A real model name wins over a route, so the route of that team would silently lose its traffic.
  const routes = await tx.select({ name: teams.name }).from(teams).where(and(isNull(teams.deletedAt), sql`${teams.routing}->'routes' ? ${id}`)).limit(5);
  if (routes.length) throw taken(`is a named route of: ${routes.map((t) => t.name).join(', ')}`);
}

export async function addModel(db: Db, providerId: string, input: ModelInput & { id: string }, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'add models');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input.id)) throw new ApiError('invalid_request', 'Model names use letters, digits, dot, dash and underscore, and no slash', { param: 'id' });
  return db.transaction(async (tx) => {
    const p = await lockAdded(tx, providerId);
    if (listedProvider(providerId)) throw new ApiError('invalid_request', `The models of ${p.name} come from the list`);
    await lockNames(tx);
    await assertModelNameFree(tx, input.id);
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(providerModels).where(and(eq(providerModels.providerId, providerId), isNull(providerModels.deletedAt)));
    if ((n?.n ?? 0) >= MAX_MODELS) throw new ApiError('conflict', `A provider can have at most ${MAX_MODELS} models`);
    const { price, ...values } = input;
    await tx.insert(providerModels).values({ ...values, providerId });
    await setPrices(tx, providerId, [{ id: input.id, price }], actor);
    await audit(tx, actor, 'model.create', input.id, { after: { provider: providerId, ...values } });
    return announceProvider(tx, providerId);
  });
}

async function lockModel(tx: Tx, providerId: string, modelId: string, expectedRevision?: number): Promise<{ p: ProviderRow; m: ProviderModelRow }> {
  const p = await lockAdded(tx, providerId, expectedRevision);
  const [m] = await tx.select().from(providerModels).where(and(eq(providerModels.id, modelId), eq(providerModels.providerId, providerId), isNull(providerModels.deletedAt)));
  if (!m) throw new ApiError('not_found', `No model called ${modelId}`);
  return { p, m };
}
const providerOnOnlyThrough = async (tx: Tx, p: ProviderRow, modelId: string): Promise<boolean> =>
  p.enabled && (await tx.select({ id: providerModels.id }).from(providerModels).where(and(eq(providerModels.providerId, p.id), eq(providerModels.enabled, true), sql`${providerModels.id} <> ${modelId}`)).limit(1)).length === 0;

export async function updateModel(db: Db, providerId: string, modelId: string, patch: Partial<ModelInput> & { enabled?: boolean }, expectedRevision: number, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'change models');
  return db.transaction(async (tx) => {
    await lockSwitches(tx);
    const { p, m } = await lockModel(tx, providerId, modelId, expectedRevision);
    const { price, ...fields } = patch;
    assertOwn(p, fields, { upstreamId: 'The name at the provider', caps: 'The abilities' });
    if (fields.enabled) {
      assertAllowed(p);
      if (!onList(p, modelId)) throw new ApiError('conflict', 'This model is not on the list any more');
    }
    if (price) await setPrices(tx, providerId, [{ id: modelId, price }], actor);
    const checked = isChecked(addressAndSettings(p), { ...m, ...fields });
    if (fields.enabled && !checked) throw new ApiError('conflict', 'This model has not passed a check with its current settings');
    const untouched = fields.enabled === undefined && fields.upstreamId === undefined && fields.caps === undefined;
    const enabled = untouched ? m.enabled : (fields.enabled ?? m.enabled) && checked;
    if (m.enabled && !enabled && (await providerOnOnlyThrough(tx, p, modelId))) await assertTeamsKeepOne(tx, providerId, 'switch it off');
    await tx.update(providerModels).set({ ...fields, enabled }).where(eq(providerModels.id, modelId));
    if (Object.keys(fields).length || enabled !== m.enabled) {
      const names = Object.keys(fields) as (keyof typeof fields)[];
      await audit(tx, actor, 'model.update', modelId, { before: { ...Object.fromEntries(names.map((k) => [k, m[k]])), enabled: m.enabled }, after: { ...fields, enabled } });
    }
    return announceProvider(tx, providerId);
  });
}

export async function deleteModel(db: Db, providerId: string, modelId: string, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'delete models');
  await db.transaction(async (tx) => {
    await lockSwitches(tx);
    const { p, m } = await lockModel(tx, providerId, modelId);
    if (m.enabled && (await providerOnOnlyThrough(tx, p, modelId))) await assertTeamsKeepOne(tx, providerId, 'delete it');
    await tx.update(providerModels).set({ enabled: false, deletedAt: new Date() }).where(eq(providerModels.id, modelId));
    await audit(tx, actor, 'model.delete', modelId, { before: { provider: providerId } });
    await announceProvider(tx, providerId);
  });
}

/** What the gateway found. It carries the fingerprint of what was tested, so a late result for older settings counts for nothing. */
export async function recordModelCheck(db: Db, providerId: string, modelId: string, result: CheckResult, actor: Actor): Promise<ProviderConfig> {
  requireRole(actor, ['admin'], 'check models');
  return db.transaction(async (tx) => {
    await lockModel(tx, providerId, modelId);
    await tx.update(providerModels).set({ checkedAt: new Date(), checkResult: result }).where(eq(providerModels.id, modelId));
    await audit(tx, actor, 'model.check', modelId, { after: { ok: result.ok, failed: result.steps.filter((s) => !s.ok).map((s) => s.step) } });
    return announceProvider(tx, providerId);
  });
}

/**
 * A price is never changed, it is followed by a new rate card. The new card has every model of the last
 * one, deleted ones too, because a late event or a trace may still need them. Several prices make one card.
 */
async function setPrices(tx: Tx, provider: string, prices: { id: string; price: ModelPrice }[], actor: Actor): Promise<void> {
  const wanted = prices.map(({ id, price }) => ({ id, usd: { input: price.input, cached: price.cached ?? price.input, cacheWrite: price.cacheWrite ?? price.input, output: price.output } }));
  if (!wanted.every((w) => Object.values(w.usd).every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000))) throw new ApiError('invalid_request', 'A price is between 0 and 10,000 USD per million tokens', { param: 'price' });
  // Two changes at the same moment: the second waits here and then copies the card of the first.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tomato:prices'))`);
  const now = Date.now();
  const last = selectCard((await tx.select().from(rateCards)).map(toRateCard), now);
  const text = (usd: object | undefined) => usd && JSON.stringify(Object.entries(usd).sort());
  const changed = wanted.filter((w) => text(last.models[w.id]?.usd) !== text(w.usd));
  if (changed.length === 0) return;
  const at = new Date(Math.max(now, Date.parse(last.effective_from) + 1));
  const card: RateCard = {
    ...last, pricing_version: `${at.toISOString().slice(0, 10)}-${newUlid()}`, effective_from: at.toISOString(),
    models: { ...last.models, ...Object.fromEntries(changed.map((w) => [w.id, { provider, usd: w.usd }])) },
  };
  await tx.insert(rateCards).values({ pricingVersion: card.pricing_version, effectiveFrom: at, fxUsdInr: card.fx_usd_inr, markup: card.markup, models: card.models });
  await outbox(tx, TOPICS.pricing, card.pricing_version, card);
  for (const w of changed) await audit(tx, actor, 'pricing.model', w.id, { before: last.models[w.id]?.usd, after: { usd: w.usd, blended: blendedUsd(w.id, card), pricing_version: card.pricing_version } });
}

// ---------- routing policies ----------

/** Held by whoever adds a route name or a model name, so that the same name cannot appear as both at once. */
const lockNames = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('tomato:names'))`);

/** The custom policies of a team exist, and none of its route names is the name of a model. */
async function checkRouting(tx: Tx, routing: Routing): Promise<void> {
  const names = Object.keys(routing.routes);
  if (names.length) {
    await lockNames(tx);
    const [added] = await tx.select({ id: providerModels.id }).from(providerModels).where(inArray(providerModels.id, names)).limit(1);
    const taken = names.find((n) => BUILT_IN.find(n)) ?? added?.id;
    // A real model name always wins over a route, so this route would silently never be used.
    if (taken) throw new ApiError('invalid_request', `"${taken}" is the name of a model, so it cannot be a route`, { param: 'routing' });
  }
  const wanted = [...new Set([routing.default, ...Object.values(routing.routes)].filter(isPolicyId))];
  if (wanted.length === 0) return;
  // The lock keeps a policy from being deleted before this team is saved.
  const found = await tx.select({ id: routingPolicies.id }).from(routingPolicies).where(and(inArray(routingPolicies.id, wanted), isNull(routingPolicies.deletedAt))).orderBy(asc(routingPolicies.id)).for('share');
  if (found.length < wanted.length) throw new ApiError('invalid_request', 'That routing policy does not exist any more', { param: 'routing' });
}

export interface PolicyInput {
  name: string;
  description: string;
  definition: PolicyDefinition;
}

function checkPolicyName(name: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new ApiError('invalid_request', 'Policy names use a-z, 0-9, dot, dash and underscore', { param: 'name' });
  if (name === 'auto' || (POLICIES as readonly string[]).includes(name.replaceAll('-', '_'))) throw new ApiError('invalid_request', `"${name}" is a built-in name`, { param: 'name' });
}

/** Its models exist, and at least one of them is on, has a price and is within the price limit. */
async function checkDefinition(tx: Tx, definition: PolicyDefinition): Promise<void> {
  const all = await loadProviders(tx);
  const catalogue = catalogueFrom(all);
  const known = new Set([...catalogue.policyModels.map((m) => m.id), ...all.filter((p) => !p.deleted).flatMap((p) => p.models.map((m) => m.id))]);
  const unknown = policyModels(definition)?.find((id) => !known.has(id));
  if (unknown) throw new ApiError('invalid_request', `There is no model called "${unknown}"`, { param: 'definition' });
  const card = selectCard((await tx.select().from(rateCards)).map(toRateCard), Date.now());
  const { order } = orderModels({ ...definition, others: false }, catalogue.policyModels, { card, latencyMs: () => undefined });
  if (definition.kind === 'split' && order.length < 2) throw new ApiError('invalid_request', 'Both models of an A/B test must be switched on and have a price', { param: 'definition' });
  if (order.length === 0) throw new ApiError('invalid_request', 'No model can be used with this policy. Choose other models or a higher price limit', { param: 'definition' });
}

const policyNameTaken = (name: string) => (e: unknown): never => {
  if (pgCode(e) === '23505') throw new ApiError('conflict', `A policy called "${name}" already exists`);
  throw e;
};

export async function createPolicy(db: Db, input: PolicyInput, actor: Actor): Promise<PolicyConfig> {
  requireRole(actor, ['editor', 'admin'], 'create policies');
  checkPolicyName(input.name);
  return db.transaction(async (tx) => {
    await checkDefinition(tx, input.definition);
    const [row] = await tx.insert(routingPolicies).values({ id: `policy_${newUlid()}`, ...input, createdBy: actor.name }).returning().catch(policyNameTaken(input.name));
    const config = toPolicyConfig(row as PolicyRow);
    await outbox(tx, TOPICS.policies, config.id, config);
    await audit(tx, actor, 'policy.create', config.id, { after: input });
    return config;
  });
}

async function lockPolicy(tx: Tx, id: string): Promise<PolicyRow> {
  const [p] = await tx.select().from(routingPolicies).where(and(eq(routingPolicies.id, id), isNull(routingPolicies.deletedAt))).for('update');
  if (!p) throw new ApiError('not_found', `No policy with id ${id}`);
  return p;
}
const changedMeanwhile = (what: string, revision: number) => new ApiError('conflict', `Someone else changed this ${what}. Reload it and try again`, { extra: { revision } });

/** Postgres gives the fields of a JSON value back in an order of its own. */
const sameJson = (a: unknown, b: unknown): boolean => {
  const sorted = (_: string, v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v);
  return JSON.stringify(a, sorted) === JSON.stringify(b, sorted);
};

/** Ends an A/B test: everyone gets `model`, and the other one stays as the first spare. No team has to be changed. */
export async function endSplit(db: Db, id: string, model: string, expectedRevision: number, actor: Actor): Promise<PolicyConfig> {
  requireRole(actor, ['editor', 'admin'], 'end A/B tests');
  const [p] = await db.select().from(routingPolicies).where(and(eq(routingPolicies.id, id), isNull(routingPolicies.deletedAt)));
  if (!p) throw new ApiError('not_found', `No policy with id ${id}`);
  const models = p.definition.kind === 'split' ? p.definition.arms.map((a) => a.model) : [];
  if (!models.includes(model)) throw new ApiError('conflict', 'This policy is not an A/B test with that model');
  const definition: PolicyDefinition = { kind: 'ordered', models: [model, ...models.filter((m) => m !== model)], others: p.definition.others, max_usd_per_m: null, max_first_byte_ms: null };
  // The revision is compared under the lock, so nothing can have changed since the read above.
  return updatePolicy(db, id, { definition }, expectedRevision, actor, 'policy.end_test');
}

export async function updatePolicy(db: Db, id: string, patch: Partial<PolicyInput>, expectedRevision: number, actor: Actor, action = 'policy.update'): Promise<PolicyConfig> {
  requireRole(actor, ['editor', 'admin'], 'change policies');
  if (patch.name !== undefined) checkPolicyName(patch.name);
  return db.transaction(async (tx) => {
    const before = await lockPolicy(tx, id);
    if (before.revision !== expectedRevision) throw changedMeanwhile('policy', before.revision);
    if (patch.definition) await checkDefinition(tx, patch.definition);
    const version = before.version + (patch.definition && !sameJson(patch.definition, before.definition) ? 1 : 0);
    const [row] = await tx
      .update(routingPolicies)
      .set({ ...patch, version, revision: before.revision + 1, updatedAt: new Date() })
      .where(eq(routingPolicies.id, id))
      .returning()
      .catch(policyNameTaken(patch.name ?? before.name));
    const config = toPolicyConfig(row as PolicyRow);
    await outbox(tx, TOPICS.policies, id, config);
    const fields = Object.keys(patch) as (keyof PolicyInput)[];
    await audit(tx, actor, action, id, { before: Object.fromEntries(fields.map((k) => [k, before[k]])), after: patch });
    return config;
  });
}

/** Names of the teams whose default or named routes use one of these policies, by policy. */
/** Teams per policy, the standard ones included. Those of the test hook are only named for a custom policy, because they come and go by themselves. */
export async function policyUsers(db: Executor): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await db.execute<{ policy: string; id: string; name: string }>(sql`
    select distinct p.policy, t.id, t.name
    from teams t, lateral (select t.routing->>'default' as policy union all select value from jsonb_each_text(coalesce(t.routing->'routes', '{}'::jsonb))) p
    where t.deleted_at is null and (starts_with(p.policy, 'policy_') or not t.created_via_eval_hook)
    order by t.name`);
  const out = new Map<string, { id: string; name: string }[]>();
  for (const { policy, id, name } of rows.rows) out.set(policy, [...(out.get(policy) ?? []), { id, name }]);
  return out;
}

export async function deletePolicy(db: Db, id: string, actor: Actor): Promise<void> {
  requireRole(actor, ['editor', 'admin'], 'delete policies');
  await db.transaction(async (tx) => {
    const before = await lockPolicy(tx, id);
    const users = (await policyUsers(tx)).get(id) ?? [];
    if (users.length) throw new ApiError('conflict', `This policy is still used by: ${users.map((t) => t.name).join(', ')}`);
    const [row] = await tx.update(routingPolicies).set({ deletedAt: new Date(), revision: before.revision + 1, updatedAt: new Date() }).where(eq(routingPolicies.id, id)).returning();
    await outbox(tx, TOPICS.policies, id, toPolicyConfig(row as PolicyRow));
    await audit(tx, actor, 'policy.delete', id, { before: { name: before.name } });
  });
}

// ---------- shadow tests ----------

export interface ShadowInput {
  teamId: string;
  modelId: string;
  percent: number;
  dailyLimitInr: number;
  endsAt: Date;
}
const MAX_SHADOW_DAYS = 7;

/** Copies a share of a team's requests to another model, to measure it. Only for admins: it costs extra and sends prompts to a second company. */
export async function startShadowTest(db: Db, input: ShadowInput, actor: Actor): Promise<{ id: string; team: TeamConfig }> {
  requireRole(actor, ['admin'], 'start shadow tests');
  const bad = (message: string, param: string) => new ApiError('invalid_request', message, { param });
  if (!Number.isInteger(input.percent) || input.percent < 1 || input.percent > 100) throw bad('The share is a whole number from 1 to 100', 'percent');
  if (!(input.dailyLimitInr > 0)) throw bad('A daily limit above zero is needed', 'daily_limit_inr');
  const ahead = input.endsAt.getTime() - Date.now();
  if (!(ahead > 0) || ahead > MAX_SHADOW_DAYS * 86_400_000 + 60_000) throw bad(`A shadow test ends within ${MAX_SHADOW_DAYS} days`, 'ends_at');
  return db.transaction(async (tx) => {
    const team = await lockTeam(tx, input.teamId);
    if (team.createdViaEvalHook) throw new ApiError('conflict', 'Teams made by the test hook have no shadow tests');
    if (team.shadow && Date.parse(team.shadow.ends_at) > Date.now()) throw new ApiError('conflict', 'This team already has a running shadow test. End it first');
    const catalogue = await loadCatalogue(tx);
    const model = catalogue.policyModels.find((m) => m.id === input.modelId);
    const card = selectCard((await tx.select().from(rateCards)).map(toRateCard), Date.now());
    // A model of an added provider can only be switched on after its check has passed.
    if (!model || !card.models[input.modelId]) throw bad(`"${input.modelId}" is not a model that is switched on and has a price`, 'model');
    // An explicit list is a promise about where the data of this team goes.
    if (team.allowedProviders && !team.allowedProviders.includes(model.provider)) throw bad(`${team.name} may not send anything to ${model.provider}. Its list of allowed providers says so`, 'model');
    // One whose time was over is only closed now, because nobody was there.
    if (team.shadow) await tx.update(shadowTests).set({ enabled: false, endedAt: sql`least(${shadowTests.endsAt}, now())` }).where(eq(shadowTests.id, team.shadow.id));
    const id = `shadow_${newUlid()}`;
    const dailyLimitMc = inrToMc(input.dailyLimitInr);
    await tx.insert(shadowTests).values({ id, teamId: team.id, modelId: input.modelId, percent: input.percent, dailyLimitMc, endsAt: input.endsAt, createdBy: actor.name });
    const config = await setShadow(tx, team.id, { id, model: input.modelId, percent: input.percent, daily_limit_mc: dailyLimitMc, ends_at: input.endsAt.toISOString() });
    await audit(tx, actor, 'shadow.start', id, { after: { team: team.id, model: input.modelId, provider: model.provider, percent: input.percent, daily_limit_inr: input.dailyLimitInr, ends_at: input.endsAt.toISOString() } });
    return { id, team: config };
  });
}

async function setShadow(tx: Tx, teamId: string, shadow: ShadowConfig | null): Promise<TeamConfig> {
  const [row] = await tx.update(teams).set({ shadow, revision: sql`${teams.revision} + 1` }).where(eq(teams.id, teamId)).returning();
  const config = toTeamConfig(row as TeamRow);
  await outbox(tx, TOPICS.teams, teamId, config);
  return config;
}

export async function endShadowTest(db: Db, id: string, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'end shadow tests');
  await db.transaction(async (tx) => {
    const [found] = await tx.select().from(shadowTests).where(eq(shadowTests.id, id));
    if (!found) throw new ApiError('not_found', `No shadow test with id ${id}`);
    const team = await lockTeam(tx, found.teamId);
    const [ended] = await tx.update(shadowTests).set({ enabled: false, endedAt: new Date() }).where(and(eq(shadowTests.id, id), eq(shadowTests.enabled, true))).returning();
    if (!ended) throw new ApiError('conflict', 'This shadow test has already ended');
    if (team.shadow?.id === id) await setShadow(tx, team.id, null);
    await audit(tx, actor, 'shadow.end', id, { after: { team: team.id, model: found.modelId } });
  });
}

/** One vote per person and pair. The first one counts, because it was given without knowing the names. */
export async function voteShadow(db: Db, testId: string, traceId: string, choice: 'real' | 'shadow' | 'same', actor: Actor): Promise<void> {
  requireRole(actor, ['editor', 'admin'], 'compare answers');
  const saved = await db.insert(shadowVotes).values({ testId, traceId, voter: actor.name, choice }).onConflictDoNothing().returning();
  if (saved.length === 0) throw new ApiError('conflict', 'You have already compared these two answers');
}

/** It can also have ended by itself, when its time was over. */
export const isShadowRunning = (t: Pick<ShadowTestRow, 'enabled' | 'endsAt'>): boolean => t.enabled && t.endsAt.getTime() > Date.now();

// ---------- pricing ----------

export const toRateCard = (r: typeof rateCards.$inferSelect): RateCard => ({
  pricing_version: r.pricingVersion,
  effective_from: r.effectiveFrom.toISOString(),
  fx_usd_inr: r.fxUsdInr,
  markup: r.markup,
  models: r.models,
});

export async function addRateCard(db: Db, card: RateCard, actor: Actor): Promise<void> {
  requireRole(actor, ['admin'], 'change prices');
  await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(rateCards)
      .values({
        pricingVersion: card.pricing_version,
        effectiveFrom: new Date(card.effective_from),
        fxUsdInr: card.fx_usd_inr,
        markup: card.markup,
        models: card.models,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted.length === 0) throw new ApiError('conflict', `Pricing version ${card.pricing_version} already exists`);
    await outbox(tx, TOPICS.pricing, card.pricing_version, card);
    await audit(tx, actor, 'pricing.add', card.pricing_version, { after: { fx: card.fx_usd_inr, markup: card.markup } });
  });
}

export const pgCode = (e: unknown): string | undefined =>
  (e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code;
