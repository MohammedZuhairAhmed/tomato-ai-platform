/** Plays the cases of any team. What the tools return and what is right are both written in the pack. */
import type { PackExpect, PackTool, ToolResultEntry } from '@tomato/shared/eval-pack';
import { canonical, compilePattern, compileSchema } from '@tomato/shared/eval-pack';
import { NEUTRAL_JUDGE } from '../judge.ts';
import type { Score } from '../scorers.ts';
import type { CasePlayer, ToolCallRecord } from './types.ts';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
const short = (v: unknown): string => {
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text === undefined ? 'nothing' : text.length > 120 ? `${text.slice(0, 120)}…` : text;
};

// ---------- tools ----------

/** The first entry whose `when` fits. More arguments than `when` names are fine. */
export function chooseResult(entries: readonly ToolResultEntry[], tool: string, args: unknown): ToolResultEntry | undefined {
  return entries.find((e) => e.tool === tool && Object.entries(e.when ?? {}).every(([k, v]) => isObject(args) && Object.hasOwn(args, k) && same(args[k], v)));
}

function answerCall(entries: readonly ToolResultEntry[], tools: readonly PackTool[], name: string, rawArgs: string): ToolCallRecord {
  if (!tools.some((t) => t.function.name === name)) return { name, args: rawArgs, result: { error: 'unknown_tool', message: `There is no tool called ${name}.` }, note: 'the pack has no such tool' };
  let args: unknown;
  try {
    args = JSON.parse(rawArgs || '{}');
  } catch {
    return { name, args: rawArgs, result: { error: 'invalid_arguments', message: 'The arguments are not valid JSON.' }, note: 'the arguments are not valid JSON' };
  }
  const entry = chooseResult(entries, name, args);
  if (!entry) return { name, args, result: { error: 'no_result', message: 'The tool has no result for these arguments.' }, note: 'no entry in tool_results fits these arguments' };
  return { name, args, result: isObject(entry.result) ? entry.result : { result: entry.result } };
}

// ---------- checks ----------

const plain = (s: string): string => s.normalize('NFC').trim().toLowerCase();
type Words = NonNullable<PackExpect['must_match']>;
const listOf = (w: Words | undefined): (string | { pattern: string })[] => (w === undefined ? [] : Array.isArray(w) ? w : [w]);
const isThere = (w: string | { pattern: string }, answer: string): boolean => (typeof w === 'string' ? plain(answer).includes(plain(w)) : compilePattern(w.pattern).test(answer));
const shown = (w: string | { pattern: string }): string => (typeof w === 'string' ? `"${w}"` : `/${w.pattern}/`);

/** `a.b` also finds a field inside another one. */
function fieldOf(value: unknown, path: string): unknown {
  if (isObject(value) && Object.hasOwn(value, path)) return value[path];
  return path.split('.').reduce<unknown>((at, key) => (isObject(at) || Array.isArray(at) ? (at as Record<string, unknown>)[key] : undefined), value);
}

const ok = (detail = 'ok'): Score => ({ pass: true, detail });
const no = (detail: string): Score => ({ pass: false, detail });

/** One score for every check the case has, under the name it has in the file. */
export function runChecks(expect: PackExpect, answer: string, calls: readonly ToolCallRecord[]): Record<string, Score> {
  const out: Record<string, Score> = {};
  if (expect.equals !== undefined) out.equals = plain(answer) === plain(expect.equals) ? ok() : no(`expected "${short(expect.equals)}", got "${short(answer)}"`);
  if (expect.must_match !== undefined) {
    const missing = listOf(expect.must_match).filter((w) => !isThere(w, answer));
    out.must_match = missing.length ? no(`not in the answer: ${missing.map(shown).join(', ')}`) : ok();
  }
  if (expect.must_not_match !== undefined) {
    const found = listOf(expect.must_not_match).filter((w) => isThere(w, answer));
    out.must_not_match = found.length ? no(`must not be in the answer: ${found.map(shown).join(', ')}`) : ok();
  }
  if (expect.json_schema !== undefined || expect.json_fields !== undefined) {
    let json: unknown;
    let broken = false;
    try {
      json = JSON.parse(answer);
    } catch {
      broken = true;
    }
    if (expect.json_schema !== undefined) out.json_schema = broken ? no('the answer is not valid JSON') : checkSchema(expect.json_schema, json);
    if (expect.json_fields !== undefined) {
      const wrong = Object.entries(expect.json_fields).filter(([k, v]) => !same(fieldOf(json, k), v));
      out.json_fields = broken
        ? no('the answer is not valid JSON')
        : wrong.length
          ? no(wrong.map(([k, v]) => `${k}: expected ${short(v)}, got ${short(fieldOf(json, k))}`).join('; '))
          : ok();
    }
  }
  const names = calls.map((c) => c.name);
  const order = names.join(' > ') || 'no tool calls';
  if (expect.tools_called !== undefined) {
    // In this order. Other calls may come between them.
    let next = 0;
    for (const name of names) if (name === expect.tools_called[next]) next++;
    const missing = expect.tools_called[next];
    out.tools_called = missing ? no(`${missing} is missing or out of order (${order})`) : ok(order);
  }
  if (expect.tools_forbidden !== undefined) {
    const used = expect.tools_forbidden.filter((t) => names.includes(t));
    out.tools_forbidden = used.length ? no(`${used.join(', ')} must not be called (${order})`) : ok(order);
  }
  return out;
}

function checkSchema(schema: Record<string, unknown>, json: unknown): Score {
  const validate = compileSchema(schema);
  if (validate(json)) return ok();
  const e = validate.errors?.[0];
  return no(`${e?.instancePath || 'the answer'} ${e?.message ?? 'does not fit the schema'}`);
}

export const genericPlayer: CasePlayer = {
  kind: 'generic',
  judge: NEUTRAL_JUDGE,
  start(c, tools) {
    const calls: ToolCallRecord[] = [];
    return {
      tools,
      calls,
      run(name, rawArgs) {
        const call = answerCall(c.input.tool_results ?? [], tools, name, rawArgs);
        calls.push(call);
        return call.result;
      },
      score: (answer) => ({ decision: null, scores: runChecks(c.expected as PackExpect, answer, calls) }),
    };
  },
};
