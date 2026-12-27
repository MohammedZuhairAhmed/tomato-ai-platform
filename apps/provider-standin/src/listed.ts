import { type Json, isObject } from './json.ts';
import { openaiError, validateChat } from './openai-validate.ts';
import { THINKING_TOKENS } from './output.ts';
import { ApiError } from './reply.ts';

/**
 * Groq, Mistral and DeepSeek, with the rules that their own pages name where they differ from OpenAI.
 * Written from the same pages as the list in packages/shared, on 27 December 2026. So it can show that the
 * gateway keeps to these rules, and not that the pages are right.
 */
export interface Played {
  body: Json;
  thinkingTokens: number;
  /** The content is a list of parts and not a text. */
  parts: boolean;
  /** The usage comes with the last chunk of the answer and not in one of its own. */
  usageWithFinish: boolean;
}

const refuse = (message: string, param: string, status = 400): never => {
  throw openaiError(status, message, { param, code: status === 404 ? 'model_not_found' : null });
};
const MODELS: Record<string, readonly string[]> = {
  groq: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
  mistral: ['mistral-small-2603'],
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
};
export const isListed = (provider: string): boolean => Object.hasOwn(MODELS, provider);

/** Mistral answers in a form of its own when a key is wrong. */
export const errorOf = (provider: string, error: ApiError): ApiError => (provider === 'mistral' && error.status === 401 ? new ApiError(401, { detail: 'Unauthorized' }) : error);

export function validateListed(provider: string, input: unknown): Played {
  if (!isObject(input)) throw openaiError(400, 'The body is not a JSON object');
  const { model, reasoning_effort: effort, include_reasoning, thinking, max_tokens, max_completion_tokens, stop, ...rest } = input;
  if (!MODELS[provider]?.includes(String(model))) refuse(`The model \`${String(model)}\` does not exist or you do not have access to it.`, 'model', 404);
  const messages = (Array.isArray(rest.messages) ? rest.messages : []) as Json[];
  if (messages.some((m) => m?.role === 'developer')) refuse('Unknown role: developer', 'messages');
  const schema = isObject(rest.response_format) && rest.response_format.type === 'json_schema';
  const tools = Array.isArray(rest.tools) && rest.tools.length > 0;
  const forced = rest.tool_choice === 'required' || isObject(rest.tool_choice);
  let level = 'none';

  if (provider === 'groq') {
    if (messages.some((m) => m?.name !== undefined)) refuse("property 'name' is unsupported", 'messages');
    if (effort !== undefined && !['low', 'medium', 'high'].includes(String(effort))) refuse('reasoning_effort must be one of low, medium, high', 'reasoning_effort');
    if (thinking !== undefined) refuse("property 'thinking' is unsupported", 'thinking');
    if (schema && (rest.stream === true || tools)) refuse('Streaming and tool use are not supported with structured outputs', 'response_format');
    if (rest.parallel_tool_calls === true) refuse('Parallel tool use is not supported with this model', 'parallel_tool_calls');
    // It always thinks.
    level = String(effort ?? 'medium');
  } else if (max_completion_tokens !== undefined) refuse('Extra inputs are not permitted: max_completion_tokens', 'max_completion_tokens');
  if (provider === 'mistral') {
    for (const [name, value] of Object.entries({ thinking, include_reasoning, seed: rest.seed })) if (value !== undefined) refuse(`Extra inputs are not permitted: ${name}`, name);
    level = String(effort ?? 'none');
  }
  if (provider === 'deepseek') {
    if (include_reasoning !== undefined || rest.seed !== undefined) refuse('Unknown field', include_reasoning !== undefined ? 'include_reasoning' : 'seed');
    if (schema) refuse('This response_format type is unavailable now', 'response_format');
    const off = isObject(thinking) ? thinking.type === 'disabled' : effort === 'none';
    if (!off && forced) refuse('Thinking mode does not support this tool_choice', 'tool_choice');
    level = off ? 'none' : 'medium';
  }

  const limit = max_completion_tokens ?? max_tokens;
  // Everything else follows the same rules as OpenAI.
  const valid = validateChat({ ...rest, model: 'gpt-6-luna', reasoning_effort: 'none', ...(limit === undefined ? {} : { max_completion_tokens: limit }) });
  return {
    body: { ...valid, model, ...(stop === undefined ? {} : { stop }) },
    thinkingTokens: THINKING_TOKENS[level] ?? 64,
    parts: provider === 'mistral' && level !== 'none',
    usageWithFinish: provider === 'deepseek',
  };
}
