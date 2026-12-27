/**
 * Eval packs: what a prompt must pass before a new version goes live. Every change goes through
 * `writePack`, whether somebody imports a file or edits one case, so the rules exist only once.
 */
import { ApiError, newUlid, PiiDetector, periodKey } from '@tomato/shared';
import {
  type AgentExpect, checkCase, checkPack, comparePacks, failsRule, isEmptyChange, type Pack, type PackCase, type PackChanges, type PackExpect, type PackIssue, type PackKind, textsOf,
} from '@tomato/shared/eval-pack';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Db, Executor, Tx } from './client.ts';
import { type Actor, audit, loadCatalogue, lockPrompt, requireReason, requireRole } from './control.ts';
import {
  type EvalCaseRow, evalCases, type EvalDatasetRow, evalDatasets, evalResults, type EvalRunRow, evalRuns, prompts, type PromptRow, promptVersions, teams,
} from './schema.ts';

const activeCases = (db: Executor, datasetId: string): Promise<EvalCaseRow[]> =>
  db.select().from(evalCases).where(and(eq(evalCases.datasetId, datasetId), isNull(evalCases.retiredAt))).orderBy(asc(evalCases.id));

const toCase = (c: EvalCaseRow): PackCase => ({
  name: c.name,
  must_pass: c.critical,
  messages: c.input.messages,
  variables: c.input.variables,
  ...(c.tags.length && { tags: c.tags }),
  ...(c.input.tool_results?.length && { tool_results: c.input.tool_results }),
  expect: c.expected as PackExpect | AgentExpect,
});

export interface StoredPack {
  dataset: EvalDatasetRow;
  cases: EvalCaseRow[];
  /** The same as the file a team would import. */
  pack: Pack;
}

/** The pack of a prompt, or null. A deleted one is found only when asked for. */
export async function loadPack(db: Executor, promptId: string, withDeleted = false): Promise<StoredPack | null> {
  const [row] = await db
    .select({ d: evalDatasets, prompt: prompts.name, critical: prompts.critical, team: teams.name })
    .from(evalDatasets)
    .innerJoin(prompts, eq(prompts.id, evalDatasets.promptId))
    .leftJoin(teams, eq(teams.id, evalDatasets.teamId))
    .where(eq(evalDatasets.promptId, promptId));
  if (!row || (row.d.deletedAt && !withDeleted)) return null;
  const { d } = row;
  const cases = await activeCases(db, d.id);
  return {
    dataset: d,
    cases,
    pack: { prompt: row.prompt, team: row.team, kind: d.kind, critical: row.critical, pass: d.pass, models: d.models, auto_run: d.autoRun, tools: d.tools, cases: cases.map(toCase) },
  };
}

// ---------- changing a pack ----------

export interface PackOptions {
  /** Shows what would change and writes nothing. */
  preview?: boolean | undefined;
  /** The person says that what looks like personal data is made up. */
  madeUpData?: boolean | undefined;
  reason?: string | undefined;
  /** The revision the person was looking at. */
  expectedRevision?: number | null | undefined;
}
export interface PackResult {
  prompt_id: string;
  revision: number;
  changes: PackChanges;
  /** An editor cannot save this: it makes the gate of a critical prompt weaker. */
  needs_admin: boolean;
  /** Kinds of personal data that were found. */
  pii: string[];
  warnings: string[];
}

export const packError = (issues: PackIssue[]): ApiError => {
  const [first] = issues;
  const more = issues.length > 1 ? ` (and ${issues.length - 1} more)` : '';
  return new ApiError('invalid_request', `${first?.path ? `${first.path}: ` : ''}${first?.message}${more}`, { ...(first?.path && { param: first.path }), extra: { issues: issues.slice(0, 100) } });
};

export const findPii = (value: unknown): string[] => {
  const detector = new PiiDetector();
  const found = new Set<string>();
  for (const text of textsOf(value)) for (const m of detector.find(text)) found.add(m.label);
  return [...found].sort();
};

/** Which cases lack a variable that a version needs. The gateway would refuse those calls. */
export function missingVariables(wanted: readonly string[], cases: readonly Pick<PackCase, 'name' | 'variables'>[]): { variable: string; cases: string[] }[] {
  return wanted
    .map((variable) => ({ variable, cases: cases.filter((c) => !Object.hasOwn(c.variables, variable)).map((c) => c.name) }))
    .filter((m) => m.cases.length > 0);
}

async function writePack(
  tx: Tx,
  prompt: PromptRow,
  next: (current: StoredPack | null) => Pack | Promise<Pack>,
  opts: PackOptions,
  actor: Actor,
  action: string,
): Promise<PackResult> {
  const stored = await loadPack(tx, prompt.id, true);
  // A deleted pack comes back as the same row. Its old cases are all retired.
  const current = stored?.dataset.deletedAt ? null : stored;
  const revision = current?.dataset.revision ?? null;
  if (opts.expectedRevision !== undefined && opts.expectedRevision !== revision) {
    throw new ApiError('conflict', 'Someone else changed this eval pack. Reload it and try again', { extra: { revision } });
  }
  const asked = await next(current);
  const pack = { ...asked, critical: asked.critical ?? prompt.critical };
  if (pack.critical && !pack.cases.some((c) => c.must_pass)) throw packError([{ path: 'critical', message: 'A critical prompt needs at least one case with "must_pass": true' }]);
  if (pack.kind !== (stored?.dataset.kind ?? 'generic')) throw packError([{ path: 'kind', message: `This pack is of the kind "${stored?.dataset.kind ?? 'generic'}", and that cannot change` }]);

  const changes = comparePacks(current?.pack ?? null, pack);
  if (!current && prompt.critical && !pack.critical) changes.weaker.push('switches the gate off');
  // A prompt that is critical only after this change was free to change until now.
  const needsAdmin = prompt.critical && changes.weaker.length > 0;
  // A model that is already in the pack may have been switched off since. That must not block other edits.
  const added = pack.models.filter((m) => !current?.pack.models.includes(m));
  const known = new Set((await loadCatalogue(tx)).policyModels.map((m) => m.id));
  const unknown = added.filter((m) => !known.has(m));
  if (unknown.length) throw packError(unknown.map((m) => ({ path: `models.${pack.models.indexOf(m)}`, message: `There is no model "${m}", or it is switched off` })));

  // Only what is new is looked at, so that one case can be added without a tick for all the others.
  const fresh = new Set([...changes.added, ...changes.changed]);
  const pii = findPii([pack.cases.filter((c) => fresh.has(c.name)), changes.settings.includes('changes the tools') || !current ? pack.tools : []]);
  const versions = await tx.select().from(promptVersions).where(eq(promptVersions.promptId, prompt.id)).orderBy(desc(promptVersions.version)).limit(1);
  const warnings = versions.flatMap((v) => missingVariables(v.variables, pack.cases).map((m) => `Version ${v.version} needs the variable "${m.variable}", which ${m.cases.length} case(s) do not have: ${m.cases.slice(0, 5).join(', ')}`));
  const result = { prompt_id: prompt.id, changes, needs_admin: needsAdmin, pii, warnings };
  if (opts.preview) return { ...result, revision: revision ?? 0 };

  if (needsAdmin) {
    requireRole(actor, ['admin'], `make the gate of a critical prompt weaker (${changes.weaker.join('; ')})`);
    requireReason(opts.reason, 'make the gate of a critical prompt weaker');
  }
  if (pii.length && !opts.madeUpData) {
    throw new ApiError('invalid_request', `This looks like personal data: ${pii.join(', ')}. Only made-up data may be stored here. Confirm that it is made up`, { param: 'made_up_data', extra: { pii } });
  }
  if (current && isEmptyChange(changes)) return { ...result, revision: current.dataset.revision };

  const id = stored?.dataset.id ?? `pack_${newUlid()}`;
  // The mark and the switch for automatic runs do not change what a run is worth. Everything else does.
  const raise = !current || changes.settings.some((s) => !s.startsWith('switches the gate') && !s.startsWith('auto_run')) || [changes.added, changes.changed, changes.removed, changes.marked, changes.unmarked, changes.tags].some((l) => l.length > 0);
  const after = (stored?.dataset.revision ?? 0) + (raise ? 1 : 0);
  const fields = { teamId: prompt.teamId, tools: pack.tools, pass: pack.pass, models: pack.models, autoRun: pack.auto_run, revision: after, deletedAt: null };
  if (stored) await tx.update(evalDatasets).set(fields).where(eq(evalDatasets.id, id));
  else {
    const [taken] = await tx.select({ id: evalDatasets.id }).from(evalDatasets).where(eq(evalDatasets.name, prompt.name));
    await tx.insert(evalDatasets).values({ id, name: taken ? `${prompt.name} (${id})` : prompt.name, promptId: prompt.id, kind: pack.kind, ...fields });
  }

  const replaced = new Set([...changes.changed, ...changes.marked, ...changes.unmarked, ...changes.tags]);
  const gone = new Set([...changes.removed, ...replaced]);
  const retired = (current?.cases ?? []).filter((c) => gone.has(c.name)).map((c) => c.id);
  if (retired.length) await tx.update(evalCases).set({ retiredAt: new Date() }).where(inArray(evalCases.id, retired));
  const now = Date.now();
  const rows = pack.cases
    .filter((c) => replaced.has(c.name) || changes.added.includes(c.name))
    .map((c, i) => ({
      // A millisecond apart, so that the ids keep the order of the file.
      id: `case_${newUlid(now + i)}`, datasetId: id, name: c.name, critical: c.must_pass, tags: c.tags ?? [], expected: c.expect,
      input: { messages: c.messages, variables: c.variables, ...(c.tool_results && { tool_results: c.tool_results }) },
    }));
  if (rows.length) await tx.insert(evalCases).values(rows);
  if (pack.critical !== prompt.critical) await tx.update(prompts).set({ critical: pack.critical }).where(eq(prompts.id, prompt.id));
  const { weaker, ...rest } = changes;
  await audit(tx, actor, action, prompt.id, {
    before: current ? { revision: current.dataset.revision } : null,
    after: { revision: after, ...Object.fromEntries(Object.entries(rest).filter(([, l]) => l.length > 0)), ...(needsAdmin && { weaker }) },
    reason: opts.reason ?? '',
  });
  return { ...result, revision: after };
}

const mayEdit = (actor: Actor) => requireRole(actor, ['editor', 'admin'], 'change eval packs');

/** All or nothing: with one mistake anywhere in the file nothing is stored. */
export async function importPack(db: Db, file: unknown, opts: PackOptions, actor: Actor): Promise<PackResult> {
  mayEdit(actor);
  const { pack, issues } = checkPack(file);
  if (!pack) throw packError(issues);
  return db.transaction(async (tx) => {
    const [found] = await tx.select({ id: prompts.id }).from(prompts).where(eq(prompts.name, pack.prompt));
    const [team] = pack.team ? await tx.select({ id: teams.id }).from(teams).where(and(eq(teams.name, pack.team), isNull(teams.deletedAt))) : [];
    const missing: PackIssue[] = [];
    if (!found) missing.push({ path: 'prompt', message: `There is no prompt "${pack.prompt}". Create it first` });
    if (pack.team && !team) missing.push({ path: 'team', message: `There is no team "${pack.team}". An admin can create it` });
    if (!found || missing.length) throw packError(missing);
    // Everybody who changes the pack or promotes takes this lock, so one waits for the other.
    let prompt = await lockPrompt(tx, found.id);
    if (team && prompt.teamId !== team.id) {
      if (prompt.teamId) throw packError([{ path: 'team', message: `The prompt "${prompt.name}" belongs to another team` }]);
      if (!opts.preview) await tx.update(prompts).set({ teamId: team.id }).where(eq(prompts.id, prompt.id));
      prompt = { ...prompt, teamId: team.id };
    }
    return writePack(tx, prompt, () => pack, opts, actor, 'pack.import');
  });
}

async function editPack(db: Db, promptId: string, opts: PackOptions, actor: Actor, action: string, edit: (pack: Pack, stored: StoredPack) => Pack): Promise<PackResult> {
  mayEdit(actor);
  return db.transaction(async (tx) => {
    const prompt = await lockPrompt(tx, promptId);
    return writePack(tx, prompt, (current) => {
      if (!current) throw new ApiError('not_found', 'This prompt has no eval pack yet');
      return edit(current.pack, current);
    }, opts, actor, action);
  });
}

const checked = (input: unknown, kind: PackKind, pack: Pack): PackCase => {
  const { ok, issues } = checkCase(input, kind, pack.tools);
  if (!ok) throw packError(issues);
  return ok;
};
const uniqueName = (pack: Pack, c: PackCase, not?: string) => {
  if (c.name !== not && pack.cases.some((x) => x.name === c.name)) throw packError([{ path: 'name', message: `There is already a case called "${c.name}"` }]);
};
const nameOf = (stored: StoredPack, caseId: string): string => {
  const row = stored.cases.find((c) => c.id === caseId);
  if (!row) throw new ApiError('not_found', 'That case does not exist, or it was changed in the meantime');
  return row.name;
};

/** The first case makes the pack, so a team can also start without a file. */
export async function addCase(db: Db, promptId: string, input: unknown, opts: PackOptions, actor: Actor): Promise<PackResult> {
  mayEdit(actor);
  return db.transaction(async (tx) => {
    const prompt = await lockPrompt(tx, promptId);
    const firstModels = (await loadCatalogue(tx)).policyModels.slice(0, 2).map((m) => m.id);
    return writePack(tx, prompt, (current) => {
      const pack: Pack = current?.pack ?? { prompt: prompt.name, kind: 'generic', pass: { min_accuracy: 0, tolerance: 0.02 }, models: firstModels, auto_run: false, tools: [], cases: [] };
      const c = checked(input, pack.kind, pack);
      uniqueName(pack, c);
      if (pack.cases.length >= 100) throw packError([{ path: 'cases', message: 'A pack has at most 100 cases' }]);
      return { ...pack, cases: [...pack.cases, c] };
    }, opts, actor, 'pack.add_case');
  });
}
export const editCase = (db: Db, promptId: string, caseId: string, input: unknown, opts: PackOptions, actor: Actor) =>
  editPack(db, promptId, opts, actor, 'pack.edit_case', (pack, stored) => {
    const old = nameOf(stored, caseId);
    const c = checked(input, pack.kind, pack);
    uniqueName(pack, c, old);
    return { ...pack, cases: pack.cases.map((x) => (x.name === old ? c : x)) };
  });
export const retireCase = (db: Db, promptId: string, caseId: string, opts: PackOptions, actor: Actor) =>
  editPack(db, promptId, opts, actor, 'pack.retire_case', (pack, stored) => {
    const old = nameOf(stored, caseId);
    if (pack.cases.length === 1) throw new ApiError('conflict', 'This is the last case. Delete the pack instead');
    return { ...pack, cases: pack.cases.filter((c) => c.name !== old) };
  });
export const updatePackSettings = (db: Db, promptId: string, patch: Partial<Pick<Pack, 'critical' | 'pass' | 'models' | 'auto_run'>>, opts: PackOptions, actor: Actor) =>
  editPack(db, promptId, opts, actor, 'pack.settings', (pack) => ({ ...pack, ...patch }));

/** Hidden, not removed: old runs still point to it. */
export async function deletePack(db: Db, promptId: string, actor: Actor, reason?: string): Promise<void> {
  mayEdit(actor);
  await db.transaction(async (tx) => {
    const prompt = await lockPrompt(tx, promptId);
    const stored = await loadPack(tx, promptId);
    if (!stored) throw new ApiError('not_found', 'This prompt has no eval pack');
    if (prompt.critical) throw new ApiError('conflict', 'This pack guards a critical prompt, so it cannot be deleted. An admin can switch the gate off first');
    const at = new Date();
    await tx.update(evalCases).set({ retiredAt: at }).where(and(eq(evalCases.datasetId, stored.dataset.id), isNull(evalCases.retiredAt)));
    await tx.update(evalDatasets).set({ deletedAt: at }).where(eq(evalDatasets.id, stored.dataset.id));
    await audit(tx, actor, 'pack.delete', promptId, { before: { revision: stored.dataset.revision, cases: stored.cases.length }, reason: reason ?? '' });
  });
}

// ---------- runs ----------

/** Fixes what will be asked: the cases, the tools and the revision. An edit during the run changes nothing. */
export async function insertRun(
  tx: Tx,
  input: { datasetId: string; promptId: string; versions: number[]; models: string[]; createdBy: string; autoKey?: string },
): Promise<{ id: string; total: number } | null> {
  const [d] = await tx.select().from(evalDatasets).where(and(eq(evalDatasets.id, input.datasetId), isNull(evalDatasets.deletedAt))).for('share');
  if (!d) return null;
  const cases = await activeCases(tx, d.id);
  if (cases.length === 0) return null;
  const id = `run_${newUlid()}`;
  const total = cases.length * input.versions.length * input.models.length;
  const made = await tx
    .insert(evalRuns)
    .values({ id, ...input, total, packRevision: d.revision, caseIds: cases.map((c) => c.id), tools: d.tools })
    .onConflictDoNothing({ target: evalRuns.autoKey })
    .returning({ id: evalRuns.id });
  return made.length ? { id, total } : null;
}

export const MAX_AUTO_RUNS_PER_DAY = 10;

/** Called with a new version, in the same transaction. The prompt is locked, so the count is exact. */
export async function startAutoRun(tx: Tx, prompt: PromptRow, version: number, actor: Actor): Promise<string | null> {
  const stored = await loadPack(tx, prompt.id);
  if (!stored?.dataset.autoRun) return null;
  const dayStart = new Date(`${periodKey('daily', Date.now())}T00:00:00+05:30`);
  const [today] = await tx.select({ n: count() }).from(evalRuns).where(and(eq(evalRuns.promptId, prompt.id), isNotNull(evalRuns.autoKey), gte(evalRuns.createdAt, dayStart)));
  if ((today?.n ?? 0) >= MAX_AUTO_RUNS_PER_DAY) return null;
  const versions = [...new Set([prompt.liveVersion ?? version, version])];
  const { id: datasetId, revision, models } = stored.dataset;
  const run = await insertRun(tx, { datasetId, promptId: prompt.id, versions, models, createdBy: actor.name, autoKey: `${datasetId}/${revision}/${version}` });
  if (run) await audit(tx, actor, 'eval.auto_start', run.id, { after: { prompt_id: prompt.id, versions, models, total: run.total } });
  return run?.id ?? null;
}

// ---------- the gate ----------

export interface GateResult {
  required: boolean;
  passed: boolean;
  reason: string;
  runId: string | null;
  /** The cases to look at when it did not pass. */
  failed?: { case: string; model: string }[];
}

/** Checked at the moment of promotion, in the control plane only. A gateway never sees any of this. */
export async function checkEvalGate(db: Executor, prompt: PromptRow, version: number): Promise<GateResult> {
  if (!prompt.critical) return { required: false, passed: true, reason: 'This prompt has no eval gate', runId: null };
  const closed = (reason: string, runId: string | null = null, failed?: GateResult['failed']): GateResult => ({ required: true, passed: false, reason, runId, ...(failed?.length && { failed }) });
  const stored = await loadPack(db, prompt.id);
  if (!stored) return closed('This prompt is critical but has no eval pack. Import one with at least one case that must pass');
  const { dataset, pack } = stored;
  if (!pack.cases.some((c) => c.must_pass)) return closed('The eval pack has no case that must pass');
  if (dataset.models.length === 0) return closed('The eval pack names no model');

  const runs = await db
    .select()
    .from(evalRuns)
    .where(and(eq(evalRuns.promptId, prompt.id), eq(evalRuns.datasetId, dataset.id), eq(evalRuns.status, 'done')))
    .orderBy(desc(evalRuns.createdAt))
    .limit(50);
  const { liveVersion: live } = prompt;
  // Runs from before packs have no revision. The cases they used are what the migration called revision 1.
  const covering = runs.filter((r) => r.summary && (r.packRevision ?? 1) === dataset.revision && r.versions.includes(version) && (live === null || live === version || r.versions.includes(live)));
  let newest: string | null = null;
  // The newest result for every model counts, so a failure on one model cannot be hidden by a run on another.
  for (const model of dataset.models) {
    const run = covering.find((r) => r.summary?.some((s) => s.version === version && s.model === model));
    const candidate = run?.summary?.find((s) => s.version === version && s.model === model);
    if (!run || !candidate) {
      return closed(`Version ${version} has no finished eval run on ${model} with the current eval pack${live === null || live === version ? '' : ' that also covers the live version'}`);
    }
    const why = failsRule(dataset.pass, candidate, run.summary?.find((s) => s.version === live && s.model === model) ?? null);
    if (why) {
      const failed = await failedCases(db, run, version, model, why.includes('critical'));
      const names = failed.slice(0, 3).map((f) => f.case).join(', ');
      return closed(`${why} on ${model}${names ? `: ${names}${failed.length > 3 ? ` and ${failed.length - 3} more` : ''}` : ''}`, run.id, failed);
    }
    newest ??= run.id;
  }
  return { required: true, passed: true, reason: 'The latest eval results passed', runId: newest };
}

async function failedCases(db: Executor, run: EvalRunRow, version: number, model: string, criticalOnly: boolean): Promise<{ case: string; model: string }[]> {
  const rows = await db
    .select({ case: evalCases.name })
    .from(evalResults)
    .innerJoin(evalCases, eq(evalCases.id, evalResults.caseId))
    .where(and(eq(evalResults.runId, run.id), eq(evalResults.version, version), eq(evalResults.model, model), eq(evalResults.passed, false), criticalOnly ? eq(evalCases.critical, true) : undefined))
    .orderBy(asc(evalCases.name));
  return rows.map((r) => ({ case: r.case, model }));
}
