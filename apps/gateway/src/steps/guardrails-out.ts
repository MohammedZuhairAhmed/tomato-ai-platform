import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formatsPlugin from 'ajv-formats';
import { ApiError, addUsage, type ChatRequest, type ChatResult, sha256 } from '@tomato/shared';
import { RE2JS } from 're2js';
import type { RequestContext } from '../context.ts';
import type { Services } from '../services.ts';
import { execute, type ProviderCall } from './execute.ts';

/** Caller-supplied `pattern`s run on RE2, which cannot be made to hang by a crafted input. */
const linearRegExp = Object.assign((pattern: string) => {
  const re = RE2JS.compile(pattern);
  return { test: (s: string) => re.matcher(s).find(), source: pattern } as unknown as RegExp;
}, { code: 'linearRegExp' });

const MAX_SCHEMAS = 500;
const compiled = new Map<string, ValidateFunction>();

function compileSchema(schema: object): ValidateFunction {
  const id = sha256(JSON.stringify(schema));
  const known = compiled.get(id);
  if (known) return known;
  // A new instance per schema: two callers may use the same `$id` for different schemas.
  const { $schema: draft, ...rest } = schema as { $schema?: unknown };
  const ajv = new (/20(19-09|20-12)/.test(String(draft)) ? Ajv2020 : Ajv)({ strict: false, allErrors: true, code: { regExp: linearRegExp } });
  (formatsPlugin as unknown as (a: Ajv) => void)(ajv as Ajv);
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(rest);
  } catch (e) {
    throw new ApiError('invalid_request', `The JSON schema is not valid: ${(e as Error).message}`, { param: 'response_format' });
  }
  if (compiled.size >= MAX_SCHEMAS) compiled.delete(compiled.keys().next().value as string);
  compiled.set(id, validate);
  return validate;
}

/** Returns what is wrong with an answer, or null. */
export type OutputCheck = (value: unknown) => string | null;

/** Runs before anything is spent, so a broken schema is a 400 and not a wasted call. */
export function prepareOutputCheck(ctx: RequestContext): OutputCheck | null {
  if (!ctx.req.response_format && ctx.team.output_schema && !ctx.req.tools?.length) {
    ctx.req = { ...ctx.req, response_format: { type: 'json_schema', json_schema: { name: 'team_output', schema: ctx.team.output_schema } } };
  }
  return checkFor(ctx.req.response_format);
}

/** The check that belongs to a `response_format`, or null when no JSON was asked for. */
export function checkFor(format: ChatRequest['response_format']): OutputCheck | null {
  if (format?.type === 'json_object') return (v) => (v && typeof v === 'object' && !Array.isArray(v) ? null : 'the answer must be a JSON object');
  if (format?.type !== 'json_schema') return null;
  const validate = compileSchema((format as { json_schema: { schema: object } }).json_schema.schema);
  return (v) => (validate(v) ? null : (validate.errors ?? []).slice(0, 8).map((e: ErrorObject) => `${e.instancePath || '(root)'} ${e.message}`).join('; '));
}

/** Models like to wrap JSON in a Markdown code block. */
export const stripFences = (t: string): string => /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(t)?.[1] ?? t.trim();

/** Checks the real values, not the placeholders: "[PHONE_1]" would fail a phone number pattern. */
export function checkOutput(ctx: RequestContext, check: OutputCheck, content: string): string | null {
  const text = stripFences(content);
  try {
    JSON.parse(text);
  } catch {
    return 'the answer is not valid JSON';
  }
  const problem = check(JSON.parse(ctx.redaction.rehydrate(text, true)));
  // The message can name a key of the answer, and this text goes to the provider and into the trace.
  return problem && ctx.redaction.redact(problem);
}

/** Valid JSON or an error, never something in between. One repair call, then 502. */
export async function enforceSchema(
  ctx: RequestContext, s: Services, check: OutputCheck, result: ChatResult, call: ProviderCall<ChatResult>,
): Promise<ChatResult> {
  const message = result.choices[0]?.message;
  if (!message || message.tool_calls?.length || message.refusal) return result;
  const span = ctx.tracer.start('guardrails.out');
  const problem = checkOutput(ctx, check, message.content ?? '');
  if (!problem) {
    ctx.outputValid = true;
    span.end('ok', { 'tomato.schema_valid': true });
    return withContent(result, stripFences(message.content ?? ''));
  }
  span.end('error', { 'tomato.schema_valid': false, 'error.message': problem });

  const repair = ctx.tracer.start('repair', { 'tomato.problem': problem });
  try {
    const req: ChatRequest = {
      ...ctx.req,
      messages: [
        ...ctx.req.messages,
        { role: 'assistant', content: message.content || '(empty)' },
        { role: 'user', content: `Your answer failed validation: ${problem}. Reply again with only the corrected JSON, and nothing else.` },
      ],
    };
    // The same model first: it has just shown that it is up. Chaos still applies to this call.
    const { value: second, model } = await execute(ctx, s, req, call, ctx.served ?? undefined);
    ctx.repaired = true;
    ctx.served = model;
    const content = second.choices[0]?.message.content ?? '';
    const still = checkOutput(ctx, check, content);
    ctx.redactedOutput = content;
    ctx.outputValid = still === null;
    if (still) throw new ApiError('invalid_model_output', `The model did not return JSON that matches the schema, even after one repair: ${still}`, { param: 'response_format' });
    repair.end('ok');
    return withContent({ ...second, usage: addUsage(result.usage, second.usage) }, stripFences(content));
  } finally {
    repair.end('error');
  }
}

const withContent = (r: ChatResult, content: string): ChatResult => ({
  ...r, choices: r.choices.map((c) => ({ ...c, message: { ...c.message, content } })),
});

/** Puts the caller's own values back into the text and into tool arguments. */
export function rehydrate(ctx: RequestContext, r: ChatResult): ChatResult {
  if (!ctx.team.pii_rehydrate || ctx.redaction.size === 0) return r;
  const json = ctx.req.response_format?.type === 'json_schema' || ctx.req.response_format?.type === 'json_object';
  return {
    ...r,
    choices: r.choices.map((c) => ({
      ...c,
      message: {
        ...c.message,
        content: c.message.content && ctx.redaction.rehydrate(c.message.content, json),
        ...(c.message.tool_calls
          ? { tool_calls: c.message.tool_calls.map((t) => ({ ...t, function: { ...t.function, arguments: ctx.redaction.rehydrate(t.function.arguments, true) } })) }
          : {}),
      },
    })),
  };
}

