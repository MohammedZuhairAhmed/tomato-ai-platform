/**
 * Every change to platform configuration goes through this file. Each function runs in one
 * transaction that writes the change, its audit row and its outbox row together, so a change is
 * never committed without being announced, or announced without being committed.
 */
import {
  ApiError, BUILT_IN, type Catalogue, catalogueFrom, DEFAULT_CACHE, DEFAULT_PII, extractVariables, GLOBAL_KEY, type BudgetCommand, type GlobalConfig, inrToMc,
  isPolicyId, type KeyConfig, newApiKey, newUlid, orderModels, type Period, PERIODS, periodKey, type PiiConfig, POLICIES, type PolicyConfig, type PolicyDefinition,
  type PromptConfig, PiiDetector, type ProviderConfig, type RateCard, type Routing, selectCard, sha256, type TeamConfig, TOPICS,
} from '@tomato/shared';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db, Executor, Tx } from './client.ts';
import {
  type ApiKeyRow, apiKeys, auditLog, balances, budgets, configOutbox, evalRuns, ledgerEntries, platformSettings, type PolicyRow, type PromptRow, prompts, promptEvents,
  promptVersions, providerKeys, providerModels, providers, type ProviderRow, rateCards, routingPolicies, type TeamRow, teams,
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

export const toPolicyConfig = (p: PolicyRow): PolicyConfig => ({ id: p.id, name: p.name, revision: p.revision, definition: p.definition, deleted: p.deletedAt !== null });

/** With its models and with the names of its keys. The sealed keys themselves are not read here. */
export async function toProviderConfigs(db: Executor, rows: ProviderRow[]): Promise<ProviderConfig[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((p) => p.id);
  const { id, providerId, label, org, position, enabled } = providerKeys;
  // One after the other, because a transaction has one connection.
  const models = await db.select().from(providerModels).where(and(inArray(providerModels.providerId, ids), isNull(providerModels.deletedAt))).orderBy(asc(providerModels.createdAt), asc(providerModels.id));
  const keyRows = await db.select({ id, providerId, label, org, position, enabled }).from(providerKeys).where(and(inArray(providerId, ids), isNull(providerKeys.removedAt))).orderBy(asc(position), asc(id));
  return rows.map((p) => ({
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
    const [t] = await tx
      .update(teams)
      .set({ deletedAt: new Date(), revision: sql`${teams.revision} + 1` })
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
    if (p.baseUrl !== input.baseUrl) throw new ApiError('conflict', 'The address of this provider has just been changed. Enter the key again');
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
  const unknown = definition.models?.find((id) => !known.has(id));
  if (unknown) throw new ApiError('invalid_request', `There is no model called "${unknown}"`, { param: 'definition' });
  const card = selectCard((await tx.select().from(rateCards)).map(toRateCard), Date.now());
  const { order } = orderModels({ ...definition, others: false }, catalogue.policyModels, { card, latencyMs: () => undefined });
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

export async function updatePolicy(db: Db, id: string, patch: Partial<PolicyInput>, expectedRevision: number, actor: Actor): Promise<PolicyConfig> {
  requireRole(actor, ['editor', 'admin'], 'change policies');
  if (patch.name !== undefined) checkPolicyName(patch.name);
  return db.transaction(async (tx) => {
    const before = await lockPolicy(tx, id);
    if (before.revision !== expectedRevision) throw changedMeanwhile('policy', before.revision);
    if (patch.definition) await checkDefinition(tx, patch.definition);
    const [row] = await tx
      .update(routingPolicies)
      .set({ ...patch, revision: before.revision + 1, updatedAt: new Date() })
      .where(eq(routingPolicies.id, id))
      .returning()
      .catch(policyNameTaken(patch.name ?? before.name));
    const config = toPolicyConfig(row as PolicyRow);
    await outbox(tx, TOPICS.policies, id, config);
    const fields = Object.keys(patch) as (keyof PolicyInput)[];
    await audit(tx, actor, 'policy.update', id, { before: Object.fromEntries(fields.map((k) => [k, before[k]])), after: patch });
    return config;
  });
}

/** Names of the teams whose default or named routes use one of these policies, by policy. */
export async function policyUsers(db: Executor): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await db.execute<{ policy: string; id: string; name: string }>(sql`
    select distinct p.policy, t.id, t.name
    from teams t, lateral (select t.routing->>'default' as policy union all select value from jsonb_each_text(coalesce(t.routing->'routes', '{}'::jsonb))) p
    where t.deleted_at is null and starts_with(p.policy, 'policy_')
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
