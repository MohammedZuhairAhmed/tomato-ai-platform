/**
 * The file format of an eval pack: the cases of one prompt, the rule for passing and the models to
 * test. Everything a team defines is data in this shape. Not in index.ts, because pages in the browser
 * import only its types.
 */
import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { RE2JS } from 're2js';
import { z } from 'zod';

export const PACK_LIMITS = { cases: 100, messages: 20, characters: 20_000, tools: 20, models: 4, steps: 6 } as const;

// ---------- patterns and schemas from people ----------

/** RE2 has no backtracking, so no pattern can hang a process. It reads the usual JavaScript syntax. */
export function compilePattern(pattern: string): { test: (text: string) => boolean } {
  const re = RE2JS.compile(RE2JS.translateRegExp(pattern), RE2JS.CASE_INSENSITIVE);
  return { test: (text) => re.matcher(text).find() };
}

/** `pattern` inside a JSON schema also runs on RE2, where upper and lower case count. */
const re2ForAjv = Object.assign(
  (pattern: string) => {
    const re = RE2JS.compile(RE2JS.translateRegExp(pattern));
    return { test: (text: string) => re.matcher(text).find() };
  },
  { code: 're2' },
);

export function compileSchema(schema: Record<string, unknown>): ValidateFunction {
  const { $schema: draft, ...rest } = schema;
  // ajv wants the type of RegExp, and only calls test()
  const options = { strict: false, logger: false, allErrors: false, code: { regExp: re2ForAjv as any } } as const;
  return new (/20(19-09|20-12)/.test(String(draft)) ? Ajv2020 : Ajv)(options).compile(rest);
}

const problem = (e: unknown): string => (e as Error).message.split('\n')[0]?.slice(0, 200) ?? 'unknown';
const compiles = (what: string, compile: () => unknown) => (ctx: z.RefinementCtx) => {
  try {
    compile();
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: `Not a valid ${what}: ${problem(e)}` });
  }
};

// ---------- one case ----------

const name = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u, 'Use letters, digits, spaces, dot, dash or underscore');
const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Tool names use letters, digits, dash and underscore (max 64)');
const jsonObject = z.record(z.string(), z.unknown());
const pattern = z.string().min(1).max(500).superRefine((p, ctx) => compiles('pattern', () => compilePattern(p))(ctx));
const schema = jsonObject.superRefine((s, ctx) => compiles('JSON schema', () => compileSchema(s))(ctx));
const oneOrMore = <T extends z.ZodType>(item: T) => z.union([item, z.array(item).min(1).max(20)]);
/** Plain words, or `{"pattern": "..."}` for a pattern. */
const words = oneOrMore(z.union([z.string().trim().min(1).max(500), z.strictObject({ pattern })]));

const expectSchema = z
  .strictObject({
    equals: z.string().trim().min(1).max(5000),
    must_match: words,
    must_not_match: words,
    json_schema: schema,
    json_fields: jsonObject.refine((f) => Object.keys(f).length > 0, 'Name at least one field'),
    tools_called: z.array(toolName).min(1).max(20),
    tools_forbidden: z.array(toolName).min(1).max(20),
    rubric: z.string().trim().min(1).max(2000),
  })
  .partial()
  .refine((e) => Object.values(e).some((v) => v !== undefined), 'A case needs at least one check');

/** Checks of the packs that play against the rules of our own demo agent. */
const agentExpectSchema = z.strictObject({
  decision: z.enum(['eligible', 'not_eligible', 'escalate', 'ask_for_order_id']),
  tools: z.array(toolName).max(20).optional(),
  forbidden_tools: z.array(toolName).max(20).optional(),
  must_match: z.array(pattern).max(20).optional(),
  must_not_match: z.array(pattern).max(20).optional(),
  rubric: z.string().trim().min(1).max(2000).optional(),
});

const caseFields = {
  name,
  must_pass: z.boolean().default(false),
  messages: z
    .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().min(1) }))
    .min(1)
    .max(PACK_LIMITS.messages)
    .refine((m) => m.at(-1)?.role === 'user', 'The last message must be from the user'),
  variables: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Not a variable name'), z.string()).default({}),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
};
const toolResult = z.strictObject({
  tool: toolName,
  /** Fits when the call has these arguments. More arguments may be there. */
  when: jsonObject.optional(),
  result: z.unknown().refine((r) => r !== undefined, 'Required'),
});
const caseSchemas = {
  generic: z.strictObject({ ...caseFields, tool_results: z.array(toolResult).max(50).optional(), expect: expectSchema }),
  refund_agent: z.strictObject({ ...caseFields, expect: agentExpectSchema }),
};
export type PackKind = keyof typeof caseSchemas;
export type PackExpect = z.infer<typeof expectSchema>;
export type AgentExpect = z.infer<typeof agentExpectSchema>;
export type ToolResultEntry = z.infer<typeof toolResult>;
export interface PackCase {
  name: string;
  must_pass: boolean;
  messages: { role: 'user' | 'assistant'; content: string }[];
  variables: Record<string, string>;
  tags?: string[] | undefined;
  tool_results?: ToolResultEntry[] | undefined;
  expect: PackExpect | AgentExpect;
}

// ---------- the pack ----------

const toolSchema = z.strictObject({
  type: z.literal('function'),
  function: z.strictObject({ name: toolName, description: z.string().max(2000).default(''), parameters: schema.default({ type: 'object', properties: {} }) }),
});
export type PackTool = z.infer<typeof toolSchema>;

export const passRuleSchema = z.strictObject({
  min_accuracy: z.number().min(0).max(1).default(0),
  /** How much worse than the live version is still fine. 0.02 is two points. */
  tolerance: z.number().min(0).max(1).default(0.02),
  /** With few cases, one case is more than the tolerance. True allows that one case. */
  or_one_case: z.boolean().optional(),
});
export type PassRule = z.infer<typeof passRuleSchema>;

const packFields = {
  kind: z.enum(['generic', 'refund_agent']).default('generic'),
  /** Left out, it stays as it is. */
  critical: z.boolean().optional(),
  pass: passRuleSchema.default({ min_accuracy: 0, tolerance: 0.02 }),
  models: z.array(z.string().min(1).max(100)).min(1).max(PACK_LIMITS.models).refine((m) => new Set(m).size === m.length, 'Models must differ'),
  auto_run: z.boolean().default(false),
  tools: z.array(toolSchema).max(PACK_LIMITS.tools).default([]).refine((t) => new Set(t.map((x) => x.function.name)).size === t.length, 'Tool names must differ'),
};
const envelope = z.strictObject({
  prompt: z.string().min(1).max(80),
  team: z.string().min(1).max(60).nullish(),
  ...packFields,
  cases: z.array(z.unknown()).min(1).max(PACK_LIMITS.cases),
});
export const packSettingsSchema = z.strictObject({ critical: z.boolean(), pass: passRuleSchema, models: packFields.models, auto_run: z.boolean() }).partial();

export interface Pack extends Omit<z.infer<typeof envelope>, 'cases' | 'team'> {
  team?: string | null | undefined;
  cases: PackCase[];
}
export interface PackIssue {
  /** Where in the file, such as `cases.3.expect.must_match`. */
  path: string;
  message: string;
}

const issuesOf = (error: z.ZodError, prefix: string): PackIssue[] =>
  error.issues.flatMap((i) => {
    // For "one of several shapes" zod only says "Invalid input". The branch that got furthest knows more.
    const inner = i.code === 'invalid_union' ? i.errors.flat().filter((x) => x.code === 'custom' || x.path.length > 0) : [];
    const shown = inner.length > 0 ? inner.map((x) => ({ path: [...i.path, ...x.path], message: x.message })) : [i];
    return shown.map((x) => ({ path: [prefix, ...x.path.map(String)].filter(Boolean).join('.'), message: x.message }));
  });

/** One case on its own. Used for a whole file and for "Add case". */
export function checkCase(input: unknown, kind: PackKind, tools: readonly PackTool[], path = ''): { ok: PackCase | null; issues: PackIssue[] } {
  const parsed = caseSchemas[kind].safeParse(input);
  if (!parsed.success) return { ok: null, issues: issuesOf(parsed.error, path) };
  const c = parsed.data as PackCase;
  const issues: PackIssue[] = [];
  const at = (...keys: (string | number)[]) => [path, ...keys].filter((k) => k !== '').join('.');
  const size = JSON.stringify(c).length;
  if (size > PACK_LIMITS.characters) issues.push({ path: at(), message: `This case has ${size} characters, at most ${PACK_LIMITS.characters} are allowed` });
  if (kind === 'generic') {
    const known = new Set(tools.map((t) => t.function.name));
    const e = c.expect as PackExpect;
    const used: [string, string][] = [
      ...(c.tool_results ?? []).map((r, i): [string, string] => [at('tool_results', i, 'tool'), r.tool]),
      ...(e.tools_called ?? []).map((t, i): [string, string] => [at('expect', 'tools_called', i), t]),
      ...(e.tools_forbidden ?? []).map((t, i): [string, string] => [at('expect', 'tools_forbidden', i), t]),
    ];
    for (const [where, tool] of used) if (!known.has(tool)) issues.push({ path: where, message: `The pack has no tool "${tool}"` });
  }
  return { ok: issues.length ? null : c, issues };
}

/** Every mistake of the file at once, each with its place. */
export function checkPack(input: unknown): { pack: Pack | null; issues: PackIssue[] } {
  const parsed = envelope.safeParse(input);
  const issues = parsed.success ? [] : issuesOf(parsed.error, '');
  const raw = (typeof input === 'object' && input !== null ? input : {}) as { cases?: unknown; tools?: unknown; kind?: unknown };
  const list = Array.isArray(raw.cases) ? raw.cases.slice(0, PACK_LIMITS.cases) : [];
  const kind: PackKind = raw.kind === 'refund_agent' ? 'refund_agent' : 'generic';
  // With a mistake in the tools, "no such tool" for every case would only hide it.
  const tools = parsed.success ? parsed.data.tools : null;
  const cases = list.map((c, i) => {
    const r = checkCase(c, kind, tools ?? [], `cases.${i}`);
    issues.push(...(tools ? r.issues : r.issues.filter((x) => !x.message.startsWith('The pack has no tool'))));
    return r.ok;
  });
  const seen = new Map<string, number>();
  for (const [i, c] of cases.entries()) {
    if (!c) continue;
    const first = seen.get(c.name);
    if (first !== undefined) issues.push({ path: `cases.${i}.name`, message: `"${c.name}" is already the name of case ${first}` });
    else seen.set(c.name, i);
  }
  if (!parsed.success || issues.length > 0) return { pack: null, issues };
  const pack: Pack = { ...parsed.data, cases: cases as PackCase[] };
  if (pack.critical && !pack.cases.some((c) => c.must_pass)) {
    return { pack: null, issues: [{ path: 'critical', message: 'A critical prompt needs at least one case with "must_pass": true' }] };
  }
  return { pack, issues };
}

// ---------- comparing two packs ----------

/** JSON with sorted keys, because Postgres does not keep their order. */
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const contentOf = ({ must_pass: _m, tags: _t, ...rest }: PackCase): string => canonical(rest);

export interface PackChanges {
  added: string[];
  changed: string[];
  removed: string[];
  /** The mark alone changed. */
  marked: string[];
  unmarked: string[];
  tags: string[];
  settings: string[];
  /** What makes the gate easier to pass, in words. On a critical prompt it needs an admin and a reason. */
  weaker: string[];
}

export function comparePacks(before: Pack | null, after: Pack): PackChanges {
  const old = new Map((before?.cases ?? []).map((c) => [c.name, c]));
  const now = new Map(after.cases.map((c) => [c.name, c]));
  const out: PackChanges = { added: [], changed: [], removed: [], marked: [], unmarked: [], tags: [], settings: [], weaker: [] };
  for (const c of after.cases) {
    const was = old.get(c.name);
    if (!was) out.added.push(c.name);
    else {
      if (contentOf(was) !== contentOf(c)) out.changed.push(c.name);
      if (was.must_pass && !c.must_pass) out.unmarked.push(c.name);
      else if (!was.must_pass && c.must_pass) out.marked.push(c.name);
      else if (contentOf(was) === contentOf(c) && canonical(was.tags ?? []) !== canonical(c.tags ?? [])) out.tags.push(c.name);
    }
  }
  out.removed = [...old.keys()].filter((n) => !now.has(n));
  if (!before) return out;

  const setting = (text: string, weaker: boolean) => {
    out.settings.push(text);
    if (weaker) out.weaker.push(text);
  };
  if (out.removed.length) out.weaker.push(`removes ${out.removed.join(', ')}`);
  if (out.changed.length) out.weaker.push(`changes ${out.changed.join(', ')}`);
  if (out.unmarked.length) out.weaker.push(`takes the "must pass" mark from ${out.unmarked.join(', ')}`);
  const [a, b] = [before.pass, after.pass];
  if (a.min_accuracy !== b.min_accuracy) setting(`min_accuracy ${a.min_accuracy} to ${b.min_accuracy}`, b.min_accuracy < a.min_accuracy);
  if (a.tolerance !== b.tolerance) setting(`tolerance ${a.tolerance} to ${b.tolerance}`, b.tolerance > a.tolerance);
  if ((a.or_one_case ?? false) !== (b.or_one_case ?? false)) setting(`or_one_case ${a.or_one_case ?? false} to ${b.or_one_case ?? false}`, b.or_one_case === true);
  const gone = before.models.filter((m) => !after.models.includes(m));
  const extra = after.models.filter((m) => !before.models.includes(m));
  if (gone.length) setting(`removes the model ${gone.join(', ')}`, true);
  if (extra.length) setting(`adds the model ${extra.join(', ')}`, false);
  // Tools are part of every request, and the model reads their descriptions, so any change alters every case.
  if (canonical(before.tools) !== canonical(after.tools)) setting('changes the tools', true);
  if (before.critical !== after.critical) setting(after.critical ? 'switches the gate on' : 'switches the gate off', !after.critical);
  if (before.auto_run !== after.auto_run) setting(`auto_run ${before.auto_run} to ${after.auto_run}`, false);
  return out;
}

export const isEmptyChange = (c: PackChanges): boolean => [c.added, c.changed, c.removed, c.marked, c.unmarked, c.tags, c.settings].every((l) => l.length === 0);

/** Every text and number in a pack, for the detectors of personal data. */
export function* textsOf(v: unknown): Generator<string> {
  if (typeof v === 'string') yield v;
  else if (typeof v === 'number') yield String(v);
  else if (Array.isArray(v)) for (const x of v) yield* textsOf(x);
  else if (typeof v === 'object' && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      yield k;
      yield* textsOf(x);
    }
  }
}

// ---------- the rule for passing ----------

export interface Outcome {
  passed: number;
  total: number;
  accuracy: number;
  critical_passed: number;
  critical_total: number;
}

/** Null when the numbers are good enough, otherwise why not. */
export function failsRule(rule: PassRule, candidate: Outcome, live: Outcome | null): string | null {
  const dust = 1e-9;
  if (candidate.critical_passed < candidate.critical_total) return `${candidate.critical_total - candidate.critical_passed} critical case(s) failed`;
  if (candidate.accuracy < rule.min_accuracy - dust) return `accuracy is ${candidate.passed}/${candidate.total}, below the minimum of ${Math.round(rule.min_accuracy * 1000) / 10}%`;
  const tolerance = Math.max(rule.tolerance, rule.or_one_case && candidate.total ? 1 / candidate.total : 0);
  if (live && candidate.accuracy < live.accuracy - tolerance - dust) return `accuracy is ${candidate.passed}/${candidate.total}, below the live version's ${live.passed}/${live.total}`;
  return null;
}
