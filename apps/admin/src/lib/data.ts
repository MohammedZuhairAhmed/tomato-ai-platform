/** Reads from Postgres. Writes to configuration go through @tomato/db's control functions only. */
import 'server-only';
import {
  type Actor, type BalanceRow, checkEvalGate, defaultEvalLimitMc, loadCatalogue, exhausted, type GateResult, grantMc, grantTokens, evalBudget, evalsStopped, insertRun, payerOfDataset, periodState, PLATFORM_TEAM, rollover, schema, toTeamConfig,
} from '@tomato/db';
import { ApiError, EMBEDDING_MODEL, type Period } from '@tomato/shared';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from '@tomato/db';
import { db, evalQueue } from './clients.ts';

const { apiKeys, auditLog, balances, budgets, evalCases, evalDatasets, evalResults, evalRuns, ledgerEntries, promptEvents, prompts, promptVersions, teams } = schema;

// ---------- teams ----------

export interface BudgetView {
  period: Period;
  period_key: string;
  limit_mc: number | null;
  limit_tokens: number | null;
  top_up_mc: number;
  carried_mc: number;
  /** Spendable this period: limit + top-ups - debt carried in. Null means no limit. */
  grant_mc: number | null;
  grant_tokens: number | null;
  spent_mc: number;
  spent_tokens: number;
  debt_mc: number;
  exhausted: 'inr' | 'tokens' | null;
}

/** An idle team's row still shows its last period, so it is rolled forward to today before it is shown. */
export function toBudgetView(row: BalanceRow, now = Date.now()): BudgetView {
  const b = rollover(row, now)?.next ?? row;
  const grant = grantMc(b);
  return {
    period: b.period,
    period_key: b.periodKey,
    limit_mc: b.limitMc,
    limit_tokens: b.limitTokens,
    top_up_mc: b.topUpMc,
    carried_mc: b.carriedMc,
    grant_mc: grant,
    grant_tokens: grantTokens(b),
    spent_mc: b.spentMc,
    spent_tokens: b.spentTokens,
    debt_mc: grant === null ? 0 : Math.max(0, b.spentMc - grant),
    exhausted: exhausted(periodState(b)),
  };
}

export async function budgetsByTeam(teamIds: string[]): Promise<Map<string, BudgetView[]>> {
  if (teamIds.length === 0) return new Map();
  const rows = await db().select().from(balances).where(inArray(balances.teamId, teamIds)).orderBy(asc(balances.period));
  return new Map([...Map.groupBy(rows, (r) => r.teamId)].map(([id, r]) => [id, r.map((x) => toBudgetView(x))]));
}

/** Teams made by the public test hook can be many, so they are listed only when asked for. */
export async function listTeams(includeHookTeams = false) {
  const rows = await db()
    .select()
    .from(teams)
    .where(and(isNull(teams.deletedAt), includeHookTeams ? undefined : eq(teams.createdViaEvalHook, false)))
    .orderBy(asc(teams.createdViaEvalHook), asc(teams.name))
    .limit(500);
  const ids = rows.map((t) => t.id);
  const [budgetViews, keyCounts] = await Promise.all([
    budgetsByTeam(ids),
    ids.length
      ? db().select({ teamId: apiKeys.teamId, n: count() }).from(apiKeys).where(and(inArray(apiKeys.teamId, ids), isNull(apiKeys.revokedAt))).groupBy(apiKeys.teamId)
      : [],
  ]);
  const keysOf = new Map(keyCounts.map((k) => [k.teamId, k.n]));
  return rows.map((t) => ({ ...toTeamConfig(t), budgets: budgetViews.get(t.id) ?? [], active_keys: keysOf.get(t.id) ?? 0 }));
}

export async function getTeam(id: string) {
  const [team] = await db().select().from(teams).where(and(eq(teams.id, id), isNull(teams.deletedAt)));
  if (!team) return null;
  const [keyRows, balanceRows, limitRows] = await Promise.all([
    db().select().from(apiKeys).where(eq(apiKeys.teamId, id)).orderBy(desc(apiKeys.createdAt)),
    db().select().from(balances).where(eq(balances.teamId, id)).orderBy(asc(balances.period)),
    db().select().from(budgets).where(eq(budgets.teamId, id)).orderBy(asc(budgets.period)),
  ]);
  return {
    team: toTeamConfig(team),
    created_at: team.createdAt.toISOString(),
    keys: keyRows.map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.keyPrefix,
      rpm: k.rpm,
      created_at: k.createdAt.toISOString(),
      last_used_at: k.lastUsedAt?.toISOString() ?? null,
      revoked_at: k.revokedAt?.toISOString() ?? null,
    })),
    /** What the admin configured. `balances` follows a second or two later, once the aggregator applied it. */
    limits: limitRows.map((b) => ({ period: b.period, limit_mc: b.limitMc, limit_tokens: b.limitTokens, eval_limit_mc: b.evalLimitMc ?? defaultEvalLimitMc(b.limitMc) })),
    evals: await evalBudget(db(), id),
    balances: balanceRows.map((b) => toBudgetView(b)),
  };
}
export type TeamDetail = NonNullable<Awaited<ReturnType<typeof getTeam>>>;

// ---------- prompts ----------

export const listPrompts = (teamId?: string) =>
  db()
    .select({
      id: prompts.id,
      name: prompts.name,
      description: prompts.description,
      live_version: prompts.liveVersion,
      revision: prompts.revision,
      critical: prompts.critical,
      team_id: prompts.teamId,
      team: teams.name,
      versions: count(promptVersions.version),
    })
    .from(prompts)
    .leftJoin(promptVersions, eq(promptVersions.promptId, prompts.id))
    .leftJoin(teams, eq(teams.id, prompts.teamId))
    .where(teamId ? eq(prompts.teamId, teamId) : undefined)
    .groupBy(prompts.id, teams.name)
    .orderBy(asc(prompts.name));

export async function getPrompt(id: string) {
  const [p] = await db().select().from(prompts).where(eq(prompts.id, id));
  if (!p) return null;
  const [versionRows, events] = await Promise.all([
    db().select().from(promptVersions).where(eq(promptVersions.promptId, id)).orderBy(desc(promptVersions.version)),
    db().select().from(promptEvents).where(eq(promptEvents.promptId, id)).orderBy(desc(promptEvents.id)).limit(100),
  ]);
  const revoked = new Map(p.revokedVersions.map((r) => [r.version, r]));
  // The gate only matters for versions that could be promoted; older ones are checked on promote.
  const candidates = versionRows.filter((v) => v.version !== p.liveVersion && !revoked.has(v.version)).slice(0, 10);
  const gates: Record<number, GateResult> = {};
  for (const v of candidates) gates[v.version] = await checkEvalGate(db(), p, v.version);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    critical: p.critical,
    team_id: p.teamId,
    live_version: p.liveVersion,
    revision: p.revision,
    versions: versionRows.map((v) => ({
      version: v.version,
      template: v.template,
      variables: v.variables,
      notes: v.notes,
      created_by: v.createdBy,
      created_at: v.createdAt.toISOString(),
      revoked: revoked.get(v.version) ?? null,
    })),
    gates,
    events: events.map((e) => ({
      id: e.id,
      action: e.action,
      from_version: e.fromVersion,
      to_version: e.toVersion,
      mode: e.mode,
      migration_note: e.migrationNote,
      actor: e.actor,
      reason: e.reason,
      eval_run_id: e.evalRunId,
      at: e.at.toISOString(),
    })),
  };
}
export type PromptDetail = NonNullable<Awaited<ReturnType<typeof getPrompt>>>;

// ---------- evals ----------

export const listDatasets = () =>
  db()
    .select({
      id: evalDatasets.id,
      name: evalDatasets.name,
      description: evalDatasets.description,
      prompt_id: evalDatasets.promptId,
      cases: count(evalCases.id),
    })
    .from(evalDatasets)
    .leftJoin(evalCases, and(eq(evalCases.datasetId, evalDatasets.id), isNull(evalCases.retiredAt)))
    .where(isNull(evalDatasets.deletedAt))
    .groupBy(evalDatasets.id)
    .orderBy(asc(evalDatasets.name));

const runColumns = {
  id: evalRuns.id,
  status: evalRuns.status,
  done: evalRuns.done,
  total: evalRuns.total,
  versions: evalRuns.versions,
  models: evalRuns.models,
  summary: evalRuns.summary,
  error: evalRuns.error,
  created_by: evalRuns.createdBy,
  created_at: evalRuns.createdAt,
  dataset_id: evalRuns.datasetId,
  dataset: evalDatasets.name,
  pack_revision: evalRuns.packRevision,
  automatic: isNotNull(evalRuns.autoKey).mapWith(Boolean),
  prompt_id: evalRuns.promptId,
  prompt: prompts.name,
};
const runs = () =>
  db().select(runColumns).from(evalRuns).innerJoin(evalDatasets, eq(evalDatasets.id, evalRuns.datasetId)).innerJoin(prompts, eq(prompts.id, evalRuns.promptId));

export const listRuns = () => runs().orderBy(desc(evalRuns.createdAt)).limit(100);

export async function getRun(id: string) {
  const [[run], [fixed]] = await Promise.all([runs().where(eq(evalRuns.id, id)), db().select({ ids: evalRuns.caseIds }).from(evalRuns).where(eq(evalRuns.id, id))]);
  if (!run) return null;
  // Every case of the run, also those without an answer yet. Those that must pass come first: they decide.
  const cases = await db()
    .select({ id: evalCases.id, name: evalCases.name, critical: evalCases.critical, input: evalCases.input, expected: evalCases.expected })
    .from(evalCases)
    .where(inArray(evalCases.id, fixed?.ids ?? db().select({ id: evalResults.caseId }).from(evalResults).where(eq(evalResults.runId, id))))
    .orderBy(desc(evalCases.critical), asc(evalCases.name));
  const results = await db()
    .select({ r: evalResults, name: evalCases.name, critical: evalCases.critical, tags: evalCases.tags, input: evalCases.input, expected: evalCases.expected })
    .from(evalResults)
    .innerJoin(evalCases, eq(evalCases.id, evalResults.caseId))
    .where(eq(evalResults.runId, id))
    .orderBy(asc(evalCases.name), asc(evalResults.version), asc(evalResults.model));
  return {
    ...run,
    cases: cases.map(({ input, ...c }) => ({ ...c, question: input.messages.at(-1)?.content ?? '', messages: input.messages, expected_decision: 'decision' in c.expected ? c.expected.decision : null })),
    results: results.map(({ r, name, critical, tags, input, expected }) => ({
      case_id: r.caseId,
      case_name: name,
      critical,
      tags,
      question: input.messages.at(-1)?.content ?? '',
      messages: input.messages,
      expected,
      tool_calls: r.toolCalls ?? [],
      expected_decision: 'decision' in expected ? expected.decision : null,
      version: r.version,
      model: r.model,
      passed: r.passed,
      scores: r.scores,
      decision: r.decision,
      output: r.output,
      latency_ms: r.latencyMs,
      cost_mc: r.costMc,
      tokens: r.tokens,
      trace_id: r.traceId,
      error: r.error,
    })),
  };
}
export type RunDetail = NonNullable<Awaited<ReturnType<typeof getRun>>>;

/** The team that owns the pack pays, and its prompt goes to these companies, so its list counts. */
export async function evalModels(payer: string | null): Promise<{ usable: string[]; blocked: string[] }> {
  const [catalogue, [team]] = await Promise.all([loadCatalogue(db()), db().select({ allowed: teams.allowedProviders }).from(teams).where(eq(teams.id, payer ?? PLATFORM_TEAM))]);
  const may = (provider: string) => catalogue.mayUse(team?.allowed ?? null, provider);
  return { usable: catalogue.policyModels.filter((m) => may(m.provider)).map((m) => m.id), blocked: catalogue.policyModels.filter((m) => !may(m.provider)).map((m) => m.id) };
}

export async function startRun(
  input: { dataset_id?: string | undefined; prompt_id: string; versions: number[]; models: string[] },
  actor: Actor,
): Promise<string> {
  const [own, known, prompt] = await Promise.all([
    db().select({ id: evalDatasets.id }).from(evalDatasets).where(and(eq(evalDatasets.promptId, input.prompt_id), isNull(evalDatasets.deletedAt))),
    db().select({ v: promptVersions.version }).from(promptVersions).where(eq(promptVersions.promptId, input.prompt_id)),
    db().select({ id: prompts.id }).from(prompts).where(eq(prompts.id, input.prompt_id)),
  ]);
  if (!prompt.length) throw new ApiError('prompt_not_found', 'No prompt with that id');
  // Without a dataset the prompt's own pack is used. A run on another one is allowed, but never opens the gate.
  const datasetId = input.dataset_id ?? own[0]?.id;
  if (!datasetId) throw new ApiError('invalid_request', 'This prompt has no eval pack yet. Import one first', { param: 'prompt_id' });
  const payer = await evalBudget(db(), await payerOfDataset(db(), datasetId));
  if (!payer) throw new ApiError('invalid_request', 'The team that owns this eval pack does not exist any more, so nobody can pay for the run');
  const { blocked } = await evalModels(payer.team_id);
  const refused = input.models.filter((m) => blocked.includes(m));
  if (refused.length) throw new ApiError('invalid_request', `The team "${payer.team}" may not use ${refused.join(', ')}. Allow the provider in the settings of that team`, { param: 'models' });
  const why = evalsStopped(payer);
  if (why) throw new ApiError('budget_exceeded', why);
  const missing = input.versions.filter((v) => !known.some((k) => k.v === v));
  if (missing.length) throw new ApiError('invalid_request', `Version ${missing.join(', ')} does not exist`, { param: 'versions' });

  const id = await db().transaction(async (tx) => {
    const run = await insertRun(tx, { datasetId, promptId: input.prompt_id, versions: input.versions, models: input.models, createdBy: actor.name });
    if (!run) throw new ApiError('invalid_request', 'That dataset does not exist or has no cases', { param: 'dataset_id' });
    await tx.insert(auditLog).values({ actor: actor.name, action: 'eval.start', target: run.id, after: { ...input, dataset_id: datasetId, total: run.total } });
    return run.id;
  });
  await queueRun(id);
  return id;
}

/** A run that stopped, for example because the money for evals was used up, goes on with the cases that are left. */
export async function continueRun(id: string, actor: Actor): Promise<void> {
  const [run] = await db().select({ status: evalRuns.status, datasetId: evalRuns.datasetId }).from(evalRuns).where(eq(evalRuns.id, id));
  if (!run) throw new ApiError('not_found', `No eval run with id ${id}`);
  if (run.status !== 'failed') throw new ApiError('conflict', 'Only a run that stopped can go on');
  const payer = await evalBudget(db(), await payerOfDataset(db(), run.datasetId));
  const why = payer && evalsStopped(payer);
  if (why) throw new ApiError('budget_exceeded', why);
  await db().transaction(async (tx) => {
    await tx.update(evalRuns).set({ status: 'queued', error: null, finishedAt: null }).where(eq(evalRuns.id, id));
    await tx.insert(auditLog).values({ actor: actor.name, action: 'eval.continue', target: id });
  });
  // The old job still has this id.
  await evalQueue().remove(id).catch(() => {});
  await queueRun(id);
}

async function queueRun(id: string): Promise<void> {
  try {
    await evalQueue().add('run', { run_id: id }, { jobId: id });
  } catch {
    const error = 'The job queue was not reachable, so the run never started';
    await db().update(evalRuns).set({ status: 'failed', error, finishedAt: new Date() }).where(eq(evalRuns.id, id));
    throw new ApiError('service_unavailable', error);
  }
}

// ---------- audit ----------

export async function listAudit(opts: { before?: number | undefined; target?: string | undefined; limit?: number } = {}) {
  const rows = await db()
    .select()
    .from(auditLog)
    .where(and(opts.before ? lt(auditLog.id, opts.before) : undefined, opts.target ? eq(auditLog.target, opts.target) : undefined))
    .orderBy(desc(auditLog.id))
    .limit(opts.limit ?? 50);
  return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
}

/** For actions whose effect is in Redis (faults, alerts, provider keys), which control.ts does not cover. */
export async function writeAudit(actor: Actor, action: string, target: string, after: unknown = null): Promise<void> {
  await db().insert(auditLog).values({ actor: actor.name, action, target, after });
}

export interface PlatformCost {
  cache_mc: number;
  shadow_mc: number;
  check_mc: number;
  /** From before the charges had a label. */
  other_mc: number;
  total_mc: number;
}
/**
 * What the platform paid for itself, from the ledger: these calls answer nobody, so they are no requests.
 * `askedMc` is what the platform spent on requests of its own, which have no label either.
 */
export async function platformOwnCost(range: { from: Date; to: Date }, askedMc: number): Promise<PlatformCost> {
  const l = ledgerEntries;
  const kind = sql<string>`coalesce(${l.purpose}, case when ${l.model} = ${EMBEDDING_MODEL.id} then 'cache' else 'other' end)`;
  const rows = await db()
    .select({ kind, mc: sql<string>`-sum(${l.amountMc})` })
    .from(l)
    .where(and(eq(l.teamId, PLATFORM_TEAM), eq(l.kind, 'usage'), gte(l.ts, range.from), lt(l.ts, range.to)))
    .groupBy(sql`1`);
  const of = (k: string) => Number(rows.find((r) => r.kind === k)?.mc ?? 0);
  const c = { cache_mc: of('cache'), shadow_mc: of('shadow'), check_mc: of('check'), other_mc: Math.max(0, of('other') - askedMc) };
  return { ...c, total_mc: c.cache_mc + c.shadow_mc + c.check_mc + c.other_mc };
}
