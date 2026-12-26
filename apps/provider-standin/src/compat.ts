import { type Json, isObject } from './json.ts';
import { openaiError, validateChat } from './openai-validate.ts';

/**
 * A server that speaks the OpenAI format without being OpenAI, for providers that an admin adds. It is
 * strict where real ones differ from OpenAI, so that a wrong field shows up in a test and not in production.
 *
 * Any model name works. Some have a meaning:
 *   no-usage     never reports how many tokens it used
 *   leaks-key    fails, and repeats the whole key in the error text
 *   redirects    answers with a redirect to another address
 *   mct-...      takes max_completion_tokens. All others take max_tokens
 */
export const COMPAT_PATH = /^\/compat\/([a-z][a-z0-9-]{1,30})\/v1\/(chat\/completions|models)$/;

const bad = (message: string, param: string): never => {
  throw openaiError(400, message, { param, code: 'unsupported_parameter' });
};

/** Returns the request in the form in which the OpenAI side of the stand-in answers it. */
export function validateCompat(body: unknown): Json {
  if (!isObject(body)) throw openaiError(400, 'The body is not a JSON object');
  if (typeof body.model !== 'string' || !body.model) throw openaiError(400, 'model is required', { param: 'model' });
  if (body.reasoning_effort !== undefined) bad('Unknown field: reasoning_effort', 'reasoning_effort');
  const right = body.model.startsWith('mct-') ? 'max_completion_tokens' : 'max_tokens';
  const wrong = right === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
  if (body[wrong] !== undefined) bad(`Unknown field: ${wrong}. Use ${right}`, wrong);
  const { stop, [right]: limit, ...rest } = body;
  for (const m of Array.isArray(rest.messages) ? (rest.messages as Json[]) : []) if (m?.role === 'developer') bad('Unknown role: developer', 'messages');
  // Everything else follows the same rules as OpenAI.
  const valid = validateChat({ ...rest, model: 'gpt-6-luna', reasoning_effort: 'none', ...(limit === undefined ? {} : { max_completion_tokens: limit }) });
  return { ...valid, model: body.model, ...(stop === undefined ? {} : { stop }) };
}
