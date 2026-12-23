import type { IncomingHttpHeaders } from 'node:http';
import { type SchemaCost, claudeSchemaProblem } from './anthropic-schema.ts';
import { type Json, isObject } from './json.ts';
import { ApiError } from './reply.ts';

/** Request rules of the Claude Messages API for Sonnet 5.6 and Haiku 5.5. Sources are listed in README.md. */
export const CLAUDE_MODELS = ['claude-sonnet-5-6', 'claude-haiku-5-5'];
const SONNET = 'claude-sonnet-5-6';
const VERSIONS = ['2023-01-01', '2023-06-01', '2026-10-21'];
const MAX_OUTPUT_TOKENS = 128_000;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;
const BLOCK_ID = /^[a-zA-Z0-9_-]+$/;

/** `request_id` is added by the server, which also sends it as a header. */
export function claudeError(status: number, type: string, message: string, headers: Record<string, string> = {}, details?: Json): ApiError {
  return new ApiError(status, { type: 'error', error: { type, message, ...(details && { details }) } }, headers);
}
const bad = (message: string): never => {
  throw claudeError(400, 'invalid_request_error', message);
};

function onlyKeys(value: Json, allowed: readonly string[], path = ''): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) bad(`${path}${key}: Extra inputs are not permitted`);
}

const KNOWN = [
  'max_tokens', 'messages', 'model', 'cache_control', 'container', 'diagnostics', 'inference_geo', 'metadata', 'output_config', 'service_tier', 'speed',
  'stop_sequences', 'stream', 'system', 'temperature', 'thinking', 'tool_choice', 'tools', 'top_k', 'top_p', 'user_profile_id', 'workspace_id',
];
/** Only these may be null. An adapter that writes `temperature: null` gets a 400, as with the real API. */
const NULLABLE = ['cache_control', 'container', 'diagnostics', 'inference_geo', 'speed'];

export function validateMessagesRequest(headers: IncomingHttpHeaders, input: unknown): Json {
  const version = headers['anthropic-version'];
  if (typeof version !== 'string' || version === '') return bad('anthropic-version: header is required');
  if (!VERSIONS.includes(version)) bad(`anthropic-version: "${version}" is not a valid version for this endpoint`);
  const beta = headers['anthropic-beta'];
  const unknownBeta = beta === undefined ? undefined : String(beta).split(',').find((b) => !/-\d{4}-\d{2}-\d{2}$/.test(b.trim()));
  if (unknownBeta) bad(`Unexpected value(s) \`${unknownBeta.trim()}\` for the \`anthropic-beta\` header.`);
  if (!isObject(input)) return bad('The request body is not valid JSON');
  const body = input;

  if ('output_format' in body) bad('output_format: This field is deprecated. Use output_config.format instead.');
  onlyKeys(body, KNOWN);
  for (const name of ['model', 'max_tokens', 'messages']) if (body[name] === undefined) bad(`${name}: Field required`);
  for (const [name, value] of Object.entries(body)) if (value === null && !NULLABLE.includes(name)) bad(`${name}: Input should not be null`);

  if (typeof body.model !== 'string') return bad('model: Input should be a valid string');
  if (!CLAUDE_MODELS.includes(body.model)) throw claudeError(404, 'not_found_error', `model: ${body.model}`);
  const { model } = body;

  if (!Number.isInteger(body.max_tokens)) bad('max_tokens: Input should be a valid integer');
  // 0 is allowed: it only warms the prompt cache.
  if ((body.max_tokens as number) < 0) bad('max_tokens: Input should be greater than or equal to 0');
  if ((body.max_tokens as number) > MAX_OUTPUT_TOKENS) bad(`max_tokens: ${body.max_tokens} > ${MAX_OUTPUT_TOKENS}, which is the maximum allowed number of output tokens for ${model}`);
  if (body.stream !== undefined && typeof body.stream !== 'boolean') bad('stream: Input should be a valid boolean');

  validateSampling(body, version);
  const effort = validateOutputConfig(body, model);
  validateThinking(body, model, effort);
  validateTools(body, model);
  validateSystem(body.system);
  validateMessages(body.messages as unknown, version);
  validateCacheControl(body);

  if (body.stop_sequences !== undefined) {
    const list = body.stop_sequences;
    if (!Array.isArray(list) || list.some((s) => typeof s !== 'string')) bad('stop_sequences: Input should be a valid list of strings');
    if ((list as string[]).some((s) => s.trim() === '')) bad('stop_sequences: each stop sequence must contain non-whitespace');
  }
  if (body.metadata !== undefined) {
    if (!isObject(body.metadata)) return bad('metadata: Input should be a valid dictionary');
    onlyKeys(body.metadata, ['user_id'], 'metadata.');
    if (body.metadata.user_id !== undefined && body.metadata.user_id !== null && typeof body.metadata.user_id !== 'string') bad('metadata.user_id: Input should be a valid string');
  }
  if (body.service_tier !== undefined && !['auto', 'standard_only'].includes(String(body.service_tier))) bad("service_tier: Input should be 'auto' or 'standard_only'");
  if (body.speed === 'fast') bad(`speed: 'fast' is not supported for ${model}`);
  if (body.container) bad("The local stand-in does not play 'container'.");
  return body;
}

function validateSampling(body: Json, version: string): void {
  const sent = ['temperature', 'top_p', 'top_k'].filter((name) => body[name] !== undefined);
  for (const name of sent) {
    if (version === '2026-10-21') bad(`${name}: Extra inputs are not permitted`);
    if (typeof body[name] !== 'number') bad(`${name}: Input should be a valid number`);
    // Older versions still take the default value, and nothing else.
    const isDefault = (name === 'temperature' && body[name] === 1) || (name === 'top_p' && body[name] === 0.99);
    if (!isDefault) bad(`\`${name}\` is not supported for this model. Remove the parameter.`);
  }
  if (sent.includes('temperature') && sent.includes('top_p')) bad('`temperature` and `top_p` cannot both be specified for this model.');
}

function validateOutputConfig(body: Json, model: string): string {
  const config = body.output_config;
  if (config === undefined) return 'medium';
  if (!isObject(config)) return bad('output_config: Input should be a valid dictionary');
  onlyKeys(config, ['effort', 'format'], 'output_config.');
  const effort = config.effort ?? 'medium';
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))) bad("output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'");
  const { format } = config;
  if (format !== undefined && format !== null) {
    if (!isObject(format)) return bad('output_config.format: Input should be a valid dictionary');
    if (format.type !== 'json_schema') bad("output_config.format.type: Input should be 'json_schema'");
    // OpenAI's `name` and `strict` do not exist here.
    onlyKeys(format, ['type', 'schema'], 'output_config.format.');
    if (!isObject(format.schema)) return bad('output_config.format.schema: Field required');
    const cost: SchemaCost = { optional: 0, unions: 0 };
    const problem = claudeSchemaProblem(format.schema, model === SONNET, cost);
    if (problem) bad(`output_config.format.schema: ${problem}`);
    checkCost(cost, model);
  }
  return String(effort);
}

function checkCost(cost: SchemaCost, model: string): void {
  // Sonnet 5.6 has no published numbers for these two.
  if (model !== SONNET && (cost.optional > 24 || cost.unions > 16)) bad('Schema is too complex for compilation.');
}

function validateThinking(body: Json, model: string, effort: string): void {
  const { thinking } = body;
  if (thinking === undefined) return;
  if (!isObject(thinking)) return bad('thinking: Input should be a valid dictionary');
  switch (thinking.type) {
    case 'adaptive':
      onlyKeys(thinking, ['type', 'display'], 'thinking.adaptive.');
      if (thinking.display !== undefined && thinking.display !== null && !['summarized', 'omitted'].includes(String(thinking.display))) bad("thinking.adaptive.display: Input should be 'summarized' or 'omitted'");
      return;
    case 'enabled':
      return bad('"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.');
    case 'between_tools':
      return bad('"thinking.type.between_tools" is not supported for this model.');
    case 'disabled':
      if (model === SONNET) bad('"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and to minimize thinking, set "output_config.effort" to "low".');
      if (effort === 'xhigh' || effort === 'max') bad(`output_config.effort '${effort}' is not supported when thinking is disabled on this model. Use effort 'high' or below, or enable thinking.`);
      onlyKeys(thinking, ['type'], 'thinking.disabled.');
      return;
    default:
      return bad("thinking: Input tag does not match any of the expected tags: 'adaptive', 'disabled', 'enabled'");
  }
}

const TOOL_KEYS = ['name', 'description', 'input_schema', 'cache_control', 'strict', 'type', 'eager_input_streaming', 'defer_loading', 'input_examples', 'allowed_callers'];

function validateTools(body: Json, model: string): void {
  const names: string[] = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return bad('tools: Input should be a valid list');
    const cost: SchemaCost = { optional: 0, unions: 0 };
    let strictTools = 0;
    body.tools.forEach((tool: unknown, i) => {
      const at = `tools.${i}`;
      if (!isObject(tool)) return bad(`${at}: Input should be a valid dictionary`);
      if (tool.type === 'function') bad(`${at}: Input tag 'function' found using 'type' does not match any of the expected tags: 'custom', 'bash_20250124', ...`);
      if (tool.type !== undefined && tool.type !== null && tool.type !== 'custom') bad(`The local stand-in does not play the tool type '${tool.type}'.`);
      onlyKeys(tool, TOOL_KEYS, `${at}.custom.`);
      if (tool.name === undefined) bad(`${at}.custom.name: Field required`);
      if (typeof tool.name !== 'string' || !TOOL_NAME.test(tool.name)) bad(`${at}.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'`);
      names.push(String(tool.name));
      if (tool.description !== undefined && typeof tool.description !== 'string') bad(`${at}.custom.description: Input should be a valid string`);
      if (!isObject(tool.input_schema)) return bad(`${at}.custom.input_schema: Field required`);
      if (tool.input_schema.type === undefined) bad(`${at}.custom.input_schema.type: Field required`);
      if (tool.input_schema.type !== 'object') bad(`${at}.custom.input_schema.type: Input should be 'object'`);
      if (tool.strict === true) {
        strictTools++;
        const problem = claudeSchemaProblem(tool.input_schema, model === SONNET, cost);
        if (problem) bad(`${at}.custom: ${problem}`);
      }
    });
    if (new Set(names).size !== names.length) bad('tools: Tool names must be unique.');
    if (strictTools > (model === SONNET ? 256 : 20)) bad(`Too many strict tools (${strictTools}).`);
    checkCost(cost, model);
  }

  const choice = body.tool_choice;
  if (choice === undefined) return;
  if (!isObject(choice)) return bad('tool_choice: Input should be a valid dictionary');
  if (!['auto', 'any', 'tool', 'none'].includes(String(choice.type))) bad(`tool_choice: Input tag '${choice.type}' found using 'type' does not match any of the expected tags: 'auto', 'any', 'tool', 'none'`);
  onlyKeys(choice, choice.type === 'none' ? ['type'] : choice.type === 'tool' ? ['type', 'name', 'disable_parallel_tool_use'] : ['type', 'disable_parallel_tool_use'], `tool_choice.${choice.type}.`);
  if (model === SONNET && (choice.type === 'any' || choice.type === 'tool')) bad('tool_choice: type "tool" and "any" are not supported for this model.');
  if (names.length === 0) bad('tool_choice: `tool_choice` may only be specified while providing `tools`.');
  if (choice.type === 'tool') {
    if (typeof choice.name !== 'string') bad('tool_choice.tool.name: Field required');
    if (!names.includes(String(choice.name))) bad(`Tool '${choice.name}' not found in provided tools`);
  }
}

function checkText(text: unknown, where: string, at: string): void {
  if (typeof text !== 'string') bad(`${at}.text: Input should be a valid string`);
  if (text === '') bad(`${where}: text content blocks must be non-empty`);
  if ((text as string).trim() === '') bad(`${where}: text content blocks must contain non-whitespace text`);
}

function validateSystem(system: unknown): void {
  if (system === undefined || typeof system === 'string') return;
  if (!Array.isArray(system)) return bad('system: Input should be a valid string or list');
  system.forEach((block: unknown, i) => {
    if (!isObject(block) || block.type !== 'text') return bad(`system.${i}: Input should be a text block`);
    onlyKeys(block, ['type', 'text', 'cache_control', 'citations'], `system.${i}.`);
    checkText(block.text, 'system', `system.${i}`);
  });
}

const BLOCK_KEYS: Record<string, string[]> = {
  text: ['type', 'text', 'cache_control', 'citations'],
  image: ['type', 'source', 'cache_control'],
  document: ['type', 'source', 'cache_control', 'citations', 'context', 'title'],
  tool_use: ['type', 'id', 'name', 'input', 'cache_control', 'caller'],
  tool_result: ['type', 'tool_use_id', 'content', 'is_error', 'cache_control'],
  thinking: ['type', 'thinking', 'signature'],
  redacted_thinking: ['type', 'data'],
};
const ALLOWED_BLOCKS: Record<string, string[]> = {
  user: ['text', 'image', 'document', 'tool_result'],
  assistant: ['text', 'tool_use', 'thinking', 'redacted_thinking'],
  system: ['text'],
};

function validateMessages(messages: unknown, version: string): void {
  if (!Array.isArray(messages)) return bad('messages: Input should be a valid list');
  if (messages.length === 0) bad('messages: at least one message is required');

  messages.forEach((m: unknown, i) => {
    if (!isObject(m)) return bad(`messages.${i}: Input should be a valid dictionary`);
    if (m.role === undefined) bad(`messages.${i}.role: Field required`);
    // "tool" and "developer" are OpenAI roles.
    if (!['user', 'assistant', 'system'].includes(String(m.role))) bad(`messages.${i}.role: Input should be 'user', 'assistant' or 'system'`);
    onlyKeys(m, ['role', 'content'], `messages.${i}.`);
    if (m.content === undefined) bad(`messages.${i}.content: Field required`);
    if (typeof m.content !== 'string' && !Array.isArray(m.content)) bad(`messages.${i}.content: Input should be a valid string or list`);
    if (m.content === '' || (Array.isArray(m.content) && m.content.length === 0)) bad(`messages.${i}: all messages must have non-empty content except for the optional final assistant message`);
    if (Array.isArray(m.content)) m.content.forEach((b: unknown, j) => validateBlock(b, String(m.role), `messages.${i}.content.${j}`, version));
    else checkText(m.content, 'messages', `messages.${i}`);
  });

  const list = messages as Json[];
  if (list[0]?.role !== 'user') bad(`messages.0: the first message must have the role 'user'${list[0]?.role === 'system' ? '; use the top-level `system` parameter for the initial system prompt' : ''}`);
  list.forEach((m, i) => {
    if (m.role !== 'system') return;
    if (list[i - 1]?.role !== 'user') bad(`messages.${i}: a 'system' message must follow a 'user' message`);
    if (list[i + 1] && list[i + 1]?.role !== 'assistant') bad(`messages.${i}: a 'system' message must be the last message or be followed by an 'assistant' message`);
  });
  if (list.at(-1)?.role === 'assistant') bad('This model does not support assistant message prefill. The conversation must end with a user message.');
  validateToolPairs(list);
}

function validateBlock(block: unknown, role: string, at: string, version: string): void {
  if (!isObject(block)) return bad(`${at}: Input should be a valid dictionary`);
  const type = String(block.type);
  if (!(type in BLOCK_KEYS)) bad(`${at}: Input tag '${type}' found using 'type' does not match any of the expected tags: ${Object.keys(BLOCK_KEYS).map((k) => `'${k}'`).join(', ')}`);
  if (!ALLOWED_BLOCKS[role]?.includes(type)) bad(`${at}: \`${type}\` blocks are not permitted in \`${role}\` messages`);
  onlyKeys(block, BLOCK_KEYS[type] ?? [], `${at}.${type}.`);

  if (type === 'text') {
    checkText(block.text, 'messages', at);
    if (version === '2026-10-21' && role === 'user' && Array.isArray(block.citations) && block.citations.length > 0) bad(`${at}.text.citations: citations are not permitted in \`user\` messages`);
  }
  if ((type === 'image' || type === 'document') && !isObject(block.source)) bad(`${at}.${type}.source: Field required`);
  if (type === 'tool_use') {
    if (typeof block.id !== 'string' || !BLOCK_ID.test(block.id)) bad(`${at}.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'`);
    if (typeof block.name !== 'string' || !TOOL_NAME.test(block.name)) bad(`${at}.tool_use.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'`);
    // The classic adapter mistake: OpenAI's arguments are a string, here it must be an object.
    if (!isObject(block.input)) bad(`${at}.tool_use.input: Input should be a valid dictionary`);
  }
  if (type === 'tool_result') {
    if (typeof block.tool_use_id !== 'string') bad(`${at}.tool_result.tool_use_id: Field required`);
    if (block.is_error !== undefined && typeof block.is_error !== 'boolean') bad(`${at}.tool_result.is_error: Input should be a valid boolean`);
    const { content } = block;
    if (content !== undefined && typeof content !== 'string' && !Array.isArray(content)) bad(`${at}.tool_result.content: Input should be a valid string or list`);
    if (Array.isArray(content)) {
      content.forEach((part: unknown, k) => {
        if (!isObject(part) || !['text', 'image', 'document'].includes(String(part.type))) return bad(`${at}.tool_result.content.${k}: Input should be a text, image or document block`);
        if (part.type === 'text') checkText(part.text, 'messages', `${at}.tool_result.content.${k}`);
      });
    }
  }
  if (type === 'thinking') {
    if (typeof block.thinking !== 'string') bad(`${at}.thinking.thinking: Field required`);
    if (typeof block.signature !== 'string') bad(`${at}.thinking.signature: Field required`);
  }
}

const blocksOf = (m: Json | undefined): Json[] => (Array.isArray(m?.content) ? (m.content as Json[]) : []);

/** Every tool_use needs its tool_result at the start of the very next user turn, and nothing else may refer to it. */
function validateToolPairs(messages: Json[]): void {
  // The API joins neighbours with the same role into one turn before it checks.
  const turns: { role: string; at: number; blocks: { block: Json; at: string }[] }[] = [];
  messages.forEach((m, i) => {
    const blocks = typeof m.content === 'string' ? [{ block: { type: 'text' }, at: `messages.${i}` }] : blocksOf(m).map((block, j) => ({ block, at: `messages.${i}.content.${j}` }));
    const last = turns.at(-1);
    if (last && last.role === m.role) last.blocks.push(...blocks);
    else turns.push({ role: String(m.role), at: i, blocks });
  });

  const seen = new Set<string>();
  turns.forEach((turn, t) => {
    const calls = turn.blocks.filter((b) => b.block.type === 'tool_use').map((b) => String(b.block.id));
    for (const id of calls) {
      if (seen.has(id)) bad(`messages.${turn.at}: \`tool_use\` ids must be unique`);
      seen.add(id);
    }
    const next = turns[t + 1]?.role === 'user' ? (turns[t + 1]?.blocks ?? []) : [];
    const firstOther = next.findIndex((b) => b.block.type !== 'tool_result');
    const answered = (firstOther === -1 ? next : next.slice(0, firstOther)).map((b) => String(b.block.tool_use_id));
    const missing = calls.filter((id) => !answered.includes(id));
    if (missing.length > 0) {
      bad(`messages.${turn.at}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${missing.join(', ')}. Each \`tool_use\` block must have a corresponding \`tool_result\` block in the next message.`);
    }

    const previous = turns[t - 1]?.role === 'assistant' ? (turns[t - 1]?.blocks ?? []).filter((b) => b.block.type === 'tool_use').map((b) => String(b.block.id)) : [];
    const used = new Set<string>();
    for (const { block, at } of turn.blocks) {
      if (block.type !== 'tool_result') continue;
      const id = String(block.tool_use_id);
      if (!previous.includes(id)) bad(`${at}: unexpected \`tool_use_id\` found in \`tool_result\` blocks: ${id}. Each \`tool_result\` block must have a corresponding \`tool_use\` block in the previous message.`);
      if (used.has(id)) bad(`${at}: each \`tool_use\` must have a single result. Found multiple \`tool_result\` blocks with id: ${id}`);
      used.add(id);
    }
  });
}

/** cache_control may sit on tools, system blocks, content blocks or the request itself, four in all. */
function validateCacheControl(body: Json): void {
  const holders: [string, unknown][] = [['cache_control', body.cache_control]];
  for (const [name, list] of [['tools', body.tools], ['system', body.system]] as const) {
    if (Array.isArray(list)) list.forEach((b: Json, i) => holders.push([`${name}.${i}.cache_control`, b.cache_control]));
  }
  (body.messages as Json[]).forEach((m, i) => blocksOf(m).forEach((b, j) => holders.push([`messages.${i}.content.${j}.cache_control`, b.cache_control])));
  const used = holders.filter(([, c]) => c !== undefined && c !== null);
  for (const [at, control] of used) {
    if (!isObject(control)) return bad(`${at}: Input should be a valid dictionary`);
    onlyKeys(control, ['type', 'ttl'], `${at}.`);
    if (control.type !== 'ephemeral') bad(`${at}.type: Input should be 'ephemeral'`);
    if (control.ttl !== undefined && control.ttl !== '5m' && control.ttl !== '1h') bad(`${at}.ttl: Input should be '5m' or '1h'`);
  }
  if (used.length > 4) bad(`A maximum of 4 blocks with cache_control may be provided. Found ${used.length}.`);
}
