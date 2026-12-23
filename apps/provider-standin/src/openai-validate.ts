import { type Json, isObject } from './json.ts';
import { ApiError } from './reply.ts';

/** Request rules of OpenAI Chat Completions for the GPT-6 models. Sources are listed in README.md. */
export const OPENAI_CHAT_MODELS = ['gpt-6-luna', 'gpt-6-sol'];
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_OUTPUT_TOKENS = 128_000;
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export function openaiError(status: number, message: string, opts: { type?: string; param?: string | null; code?: string | null } = {}, headers = {}): ApiError {
  return new ApiError(status, { error: { message, type: opts.type ?? 'invalid_request_error', param: opts.param ?? null, code: opts.code ?? null } }, headers);
}

const bad = (message: string, param: string | null = null, code: string | null = null): never => {
  throw openaiError(400, message, { param, code });
};
const describe = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
const wrongType = (param: string, expected: string, v: unknown): never => bad(`Invalid type for '${param}': expected ${expected}, but got ${describe(v)} instead.`, param, 'invalid_type');
const unsupported = (param: string, hint = ''): never => bad(`Unsupported parameter: '${param}' is not supported with this model.${hint}`, param, 'unsupported_parameter');
const quoted = (list: readonly string[]): string => list.map((v) => `'${v}'`).join(', ');

function knownKeys(value: Json, allowed: readonly string[], path = ''): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) bad(`Unknown parameter: '${path}${key}'.`, `${path}${key}`, 'unknown_parameter');
}
function oneOf(value: unknown, allowed: readonly string[], param: string): void {
  if (typeof value !== 'string') wrongType(param, `one of ${quoted(allowed)}`, value);
  if (!allowed.includes(value as string)) bad(`Invalid value: '${value}'. Supported values are: ${quoted(allowed)}.`, param, 'invalid_value');
}
function numberIn(value: unknown, param: string, min: number, max: number, integer = false): void {
  const kind = integer ? 'integer' : 'decimal';
  if (typeof value !== 'number') return wrongType(param, integer ? 'an integer' : 'a decimal', value);
  if (integer && !Number.isInteger(value)) wrongType(param, 'an integer', 'a decimal number');
  if (value < min) bad(`Invalid '${param}': ${kind} below minimum value. Expected a value >= ${min}, but got ${value} instead.`, param, `${kind}_below_min_value`);
  if (value > max) bad(`Invalid '${param}': ${kind} above maximum value. Expected a value <= ${max}, but got ${value} instead.`, param, `${kind}_above_max_value`);
}
const bool = (value: unknown, param: string): void => void (typeof value === 'boolean' || wrongType(param, 'a boolean', value));

const KNOWN = [
  'messages', 'model', 'audio', 'frequency_penalty', 'function_call', 'functions', 'logit_bias', 'logprobs', 'max_completion_tokens', 'max_tokens',
  'metadata', 'modalities', 'moderation', 'n', 'parallel_tool_calls', 'prediction', 'presence_penalty', 'prompt_cache_key', 'prompt_cache_options',
  'prompt_cache_retention', 'reasoning_effort', 'response_format', 'safety_identifier', 'seed', 'service_tier', 'stop', 'store', 'stream',
  'stream_options', 'temperature', 'tool_choice', 'tools', 'top_logprobs', 'top_p', 'user', 'verbosity', 'web_search_options',
] as const;

/** Real parameters that this stand-in does not play. Better a clear error than a wrong imitation. */
const NOT_PLAYED = ['audio', 'function_call', 'functions', 'moderation', 'prediction', 'web_search_options'];

/** Throws the error OpenAI would answer with. */
export function validateChat(body: unknown): Json {
  if (!isObject(body)) return bad('We could not parse the JSON body of your request. The API expects a JSON payload.');
  knownKeys(body, KNOWN);
  if (typeof body.model !== 'string' || body.model === '') return bad('you must provide a model parameter');
  if (!OPENAI_CHAT_MODELS.includes(body.model)) throw modelNotFound(body.model);

  // null means "not sent" for optional parameters.
  const has = (name: string): boolean => body[name] !== undefined && body[name] !== null;
  for (const name of NOT_PLAYED) if (has(name)) bad(`The local stand-in does not play '${name}'.`, name);

  validateMessages(body.messages);

  if (has('max_tokens')) unsupported('max_tokens', " Use 'max_completion_tokens' instead.");
  if (has('max_completion_tokens')) numberIn(body.max_completion_tokens, 'max_completion_tokens', 1, MAX_OUTPUT_TOKENS, true);

  if (has('reasoning_effort')) {
    oneOf(body.reasoning_effort, ['minimal', ...EFFORTS], 'reasoning_effort');
    if (body.reasoning_effort === 'minimal') {
      bad(`Unsupported value: 'reasoning_effort' does not support 'minimal' with this model. Supported values are: ${quoted(EFFORTS)}.`, 'reasoning_effort', 'unsupported_value');
    }
  }
  // The trap: leaving reasoning_effort out means "medium", so sampling and tools need an explicit "none".
  const effort = effortOf(body);
  if (effort !== 'none') for (const name of ['temperature', 'top_p', 'logprobs', 'top_logprobs']) if (has(name)) unsupported(name);
  if (has('temperature')) numberIn(body.temperature, 'temperature', 0, 2);
  if (has('top_p')) numberIn(body.top_p, 'top_p', 0, 1);
  if (has('logprobs')) bool(body.logprobs, 'logprobs');
  if (has('top_logprobs')) {
    if (body.logprobs !== true) bad("Invalid value for 'top_logprobs': logprobs must be set to true if top_logprobs is used.", 'top_logprobs');
    numberIn(body.top_logprobs, 'top_logprobs', 0, 20, true);
  }
  for (const name of ['n', 'stop', 'frequency_penalty', 'presence_penalty', 'logit_bias']) if (has(name)) unsupported(name);

  if (has('stream')) bool(body.stream, 'stream');
  if (has('stream_options')) {
    if (body.stream !== true) bad("The 'stream_options' parameter is only allowed when 'stream' is enabled.", 'stream_options');
    if (!isObject(body.stream_options)) return wrongType('stream_options', 'an object', body.stream_options);
    knownKeys(body.stream_options, ['include_usage', 'include_obfuscation'], 'stream_options.');
    for (const [k, v] of Object.entries(body.stream_options)) bool(v, `stream_options.${k}`);
  }

  validateTools(body, has, effort);
  if (has('response_format')) validateResponseFormat(body.response_format, body.messages as Json[]);

  if (has('store')) bool(body.store, 'store');
  if (has('metadata')) validateMetadata(body);
  if (has('service_tier')) oneOf(body.service_tier, ['auto', 'default', 'flex', 'scale', 'priority', 'fast'], 'service_tier');
  if (has('verbosity')) oneOf(body.verbosity, ['low', 'medium', 'high'], 'verbosity');
  if (has('seed') && !Number.isInteger(body.seed)) wrongType('seed', 'an integer', body.seed);
  for (const [name, max] of [['user', 512], ['safety_identifier', 128], ['prompt_cache_key', 64]] as const) {
    if (!has(name)) continue;
    const value = body[name];
    if (typeof value !== 'string') return wrongType(name, 'a string', value);
    if (value.length > max) bad(`Invalid '${name}': string too long. Expected a string with maximum length ${max}, but got a string with length ${value.length} instead.`, name, 'string_above_max_length');
  }
  if (has('modalities') && JSON.stringify(body.modalities) !== '["text"]') bad('This model does not support the requested modalities.', 'modalities');
  return body;
}

export const effortOf = (body: Json): string => (typeof body.reasoning_effort === 'string' ? body.reasoning_effort : 'medium');

export const modelNotFound = (model: string): ApiError =>
  openaiError(404, `The model \`${model}\` does not exist or you do not have access to it.`, { code: 'model_not_found' });

const MESSAGE_KEYS: Record<string, string[]> = {
  system: ['role', 'content', 'name'],
  developer: ['role', 'content', 'name'],
  user: ['role', 'content', 'name'],
  assistant: ['role', 'content', 'name', 'refusal', 'tool_calls', 'audio', 'function_call', 'annotations'],
  tool: ['role', 'content', 'tool_call_id'],
};

function validateMessages(messages: unknown): void {
  if (messages === undefined) bad("Missing required parameter: 'messages'.", 'messages', 'missing_required_parameter');
  if (!Array.isArray(messages)) return wrongType('messages', 'an array of objects', messages);
  if (messages.length === 0) bad("Invalid 'messages': empty array. Expected an array with minimum length 1, but got an empty array instead.", 'messages', 'empty_array');

  // Tool calls that still wait for their tool message.
  let open = new Set<string>();
  const closeCalls = (): void => {
    if (open.size === 0) return;
    bad(`An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: ${[...open].join(', ')}`, 'messages');
  };
  let afterToolCalls = false;

  messages.forEach((m: unknown, i) => {
    const at = `messages[${i}]`;
    if (!isObject(m)) return wrongType(at, 'an object', m);
    if (m.role === undefined) bad(`Missing required parameter: '${at}.role'.`, `${at}.role`, 'missing_required_parameter');
    oneOf(m.role, Object.keys(MESSAGE_KEYS), `${at}.role`);
    const role = m.role as string;
    knownKeys(m, MESSAGE_KEYS[role] ?? [], `${at}.`);

    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string') bad(`Missing required parameter: '${at}.tool_call_id'.`, `${at}.tool_call_id`, 'missing_required_parameter');
      if (!afterToolCalls || !open.has(m.tool_call_id as string)) {
        bad("Invalid parameter: messages with role 'tool' must be a response to a preceeding message with 'tool_calls'.", `messages.[${i}].role`);
      }
      open.delete(m.tool_call_id as string);
    } else {
      closeCalls();
      afterToolCalls = false;
    }

    const calls = m.tool_calls;
    if (role === 'assistant' && calls !== undefined && calls !== null) {
      open = validateToolCalls(calls, `${at}.tool_calls`);
      afterToolCalls = true;
    }
    validateContent(m, at, role === 'assistant' && (Array.isArray(calls) || typeof m.refusal === 'string'));
  });
  closeCalls();
}

function validateToolCalls(calls: unknown, at: string): Set<string> {
  if (!Array.isArray(calls)) return wrongType(at, 'an array of objects', calls);
  if (calls.length === 0) bad(`Invalid '${at}': empty array. Expected an array with minimum length 1, but got an empty array instead.`, at, 'empty_array');
  const ids = new Set<string>();
  calls.forEach((c: unknown, i) => {
    if (!isObject(c)) return wrongType(`${at}[${i}]`, 'an object', c);
    knownKeys(c, ['id', 'type', 'function'], `${at}[${i}].`);
    for (const key of ['id', 'type', 'function']) if (c[key] === undefined) bad(`Missing required parameter: '${at}[${i}].${key}'.`, `${at}[${i}].${key}`, 'missing_required_parameter');
    oneOf(c.type, ['function'], `${at}[${i}].type`);
    if (!isObject(c.function)) return wrongType(`${at}[${i}].function`, 'an object', c.function);
    knownKeys(c.function, ['name', 'arguments'], `${at}[${i}].function.`);
    if (typeof c.function.name !== 'string') wrongType(`${at}[${i}].function.name`, 'a string', c.function.name);
    // Arguments are a JSON *string* on this API.
    if (typeof c.function.arguments !== 'string') wrongType(`${at}[${i}].function.arguments`, 'a string', c.function.arguments);
    ids.add(String(c.id));
  });
  return ids;
}

function validateContent(m: Json, at: string, mayBeEmpty: boolean): void {
  const { content } = m;
  if (typeof content === 'string') return;
  if (content === null || content === undefined) {
    if (!mayBeEmpty) bad(`Invalid value for 'content': expected a string, got ${content === null ? 'null' : 'nothing'}.`, `messages.[${at.match(/\d+/)?.[0]}].content`);
    return;
  }
  if (!Array.isArray(content)) return wrongType(`${at}.content`, 'one of a string or array of objects', content);
  if (content.length === 0) bad(`Invalid '${at}.content': empty array. Expected an array with minimum length 1, but got an empty array instead.`, `${at}.content`, 'empty_array');
  const allowed = m.role === 'user' ? ['text', 'image_url', 'input_audio', 'file'] : m.role === 'assistant' ? ['text', 'refusal'] : ['text'];
  content.forEach((part: unknown, i) => {
    if (!isObject(part)) return wrongType(`${at}.content[${i}]`, 'an object', part);
    oneOf(part.type, allowed, `${at}.content[${i}].type`);
    if (part.type === 'text') {
      knownKeys(part, ['type', 'text', 'prompt_cache_breakpoint'], `${at}.content[${i}].`);
      if (typeof part.text !== 'string') wrongType(`${at}.content[${i}].text`, 'a string', part.text);
    }
  });
}

function validateTools(body: Json, has: (name: string) => boolean, effort: string): void {
  const names: string[] = [];
  if (has('tools')) {
    const { tools } = body;
    if (!Array.isArray(tools)) return wrongType('tools', 'an array of objects', tools);
    if (tools.length === 0) bad("Invalid 'tools': empty array. Expected an array with minimum length 1, but got an empty array instead.", 'tools', 'empty_array');
    if (tools.length > 128) bad(`Invalid 'tools': array too long. Expected an array with maximum length 128, but got an array with length ${tools.length} instead.`, 'tools', 'array_above_max_length');
    tools.forEach((t: unknown, i) => {
      const at = `tools[${i}]`;
      if (!isObject(t)) return wrongType(at, 'an object', t);
      if (t.type === undefined) bad(`Missing required parameter: '${at}.type'.`, `${at}.type`, 'missing_required_parameter');
      oneOf(t.type, ['function'], `${at}.type`);
      knownKeys(t, ['type', 'function'], `${at}.`);
      if (!isObject(t.function)) return bad(`Missing required parameter: '${at}.function'.`, `${at}.function`, 'missing_required_parameter');
      const f = t.function;
      knownKeys(f, ['name', 'description', 'parameters', 'strict'], `${at}.function.`);
      if (typeof f.name !== 'string' || !NAME.test(f.name)) bad(`Invalid '${at}.function.name': string does not match pattern. Expected a string that matches the pattern '^[a-zA-Z0-9_-]+$'.`, `${at}.function.name`, 'invalid_value');
      const name = String(f.name);
      names.push(name);
      if (f.description !== undefined && typeof f.description !== 'string') wrongType(`${at}.function.description`, 'a string', f.description);
      if (f.parameters !== undefined) {
        const problem = isObject(f.parameters) && f.parameters.type === 'object' ? null : `schema must be a JSON Schema of 'type: "object"', got 'type: ${JSON.stringify(isObject(f.parameters) ? (f.parameters.type ?? null) : null)}'.`;
        const strictProblem = !problem && f.strict === true ? strictSchemaProblem(f.parameters as Json) : null;
        if (problem ?? strictProblem) bad(`Invalid schema for function '${name}': ${problem ?? strictProblem}`, `${at}.function.parameters`, 'invalid_function_parameters');
      }
    });
    if (effort !== 'none') {
      bad(`Function tools with reasoning_effort are not supported for ${body.model} in /v1/chat/completions. Please use /v1/responses instead.`, 'reasoning_effort');
    }
  }
  if (has('tool_choice')) {
    if (!has('tools')) bad("Invalid value for 'tool_choice': 'tool_choice' is only allowed when 'tools' are specified.", 'tool_choice');
    const choice = body.tool_choice;
    if (typeof choice === 'string') oneOf(choice, ['none', 'auto', 'required'], 'tool_choice');
    else if (!isObject(choice)) wrongType('tool_choice', 'one of a string or an object', choice);
    else {
      oneOf(choice.type, ['function'], 'tool_choice.type');
      knownKeys(choice, ['type', 'function'], 'tool_choice.');
      const name = isObject(choice.function) ? choice.function.name : undefined;
      if (typeof name !== 'string') bad("Missing required parameter: 'tool_choice.function.name'.", 'tool_choice.function.name', 'missing_required_parameter');
      if (!names.includes(name as string)) bad(`Tool choice '${name}' not found in 'tools' parameter.`, 'tool_choice');
    }
  }
  if (has('parallel_tool_calls')) {
    bool(body.parallel_tool_calls, 'parallel_tool_calls');
    if (!has('tools')) bad("Invalid value for 'parallel_tool_calls': 'parallel_tool_calls' is only allowed when 'tools' are specified.", 'parallel_tool_calls');
  }
}

function validateResponseFormat(format: unknown, messages: Json[]): void {
  if (!isObject(format)) return wrongType('response_format', 'an object', format);
  oneOf(format.type, ['json_object', 'json_schema', 'text'], 'response_format.type');
  if (format.type === 'json_object' && !/json/i.test(JSON.stringify(messages.map((m) => m.content)))) {
    bad("'messages' must contain the word 'json' in some form, to use 'response_format' of type 'json_object'.", 'messages');
  }
  if (format.type !== 'json_schema') return knownKeys(format, ['type'], 'response_format.');
  knownKeys(format, ['type', 'json_schema'], 'response_format.');
  const spec = format.json_schema;
  if (!isObject(spec)) return bad("Missing required parameter: 'response_format.json_schema'.", 'response_format.json_schema', 'missing_required_parameter');
  knownKeys(spec, ['name', 'description', 'schema', 'strict'], 'response_format.json_schema.');
  if (spec.name === undefined) bad("Missing required parameter: 'response_format.json_schema.name'.", 'response_format.json_schema.name', 'missing_required_parameter');
  if (typeof spec.name !== 'string' || !NAME.test(spec.name)) {
    bad("Invalid 'response_format.json_schema.name': string does not match pattern. Expected a string that matches the pattern '^[a-zA-Z0-9_-]+$'.", 'response_format.json_schema.name', 'invalid_value');
  }
  if (spec.strict !== undefined && spec.strict !== null) bool(spec.strict, 'response_format.json_schema.strict');
  if (spec.schema !== undefined && !isObject(spec.schema)) wrongType('response_format.json_schema.schema', 'an object', spec.schema);
  const problem = spec.strict === true ? (isObject(spec.schema) ? strictSchemaProblem(spec.schema) : 'schema is missing.') : null;
  if (problem) bad(`Invalid schema for response_format '${spec.name}': ${problem}`, 'response_format');
}

/** `strict: true` accepts a subset of JSON Schema. Returns what is wrong, or null. */
export function strictSchemaProblem(root: Json): string | null {
  if (root.type !== 'object') return `schema must be a JSON Schema of 'type: "object"', got 'type: ${JSON.stringify(root.type ?? null)}'.`;
  const visit = (schema: unknown, path: string[]): string | null => {
    if (!isObject(schema)) return null;
    const context = `In context=(${path.map((p) => `'${p}'`).join(', ')}), `;
    for (const key of ['oneOf', 'allOf', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas', 'patternProperties', 'propertyNames', 'uniqueItems']) {
      if (key in schema) return `${context}'${key}' is not permitted.`;
    }
    const isObjectType = schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'));
    if (isObjectType) {
      if (schema.additionalProperties !== false) return `${context}'additionalProperties' is required to be supplied and to be false.`;
      const keys = Object.keys(isObject(schema.properties) ? schema.properties : {});
      const required = Array.isArray(schema.required) ? schema.required : [];
      const missing = keys.find((k) => !required.includes(k));
      if (missing) return `${context}'required' is required to be supplied and to be an array including every key in properties. Missing '${missing}'.`;
      const extra = required.find((k) => !keys.includes(String(k)));
      if (extra) return `${context}'required' is required to be supplied and to be an array including every key in properties. Extra required key '${extra}' supplied.`;
    }
    if (!isObjectType && !('type' in schema) && !('anyOf' in schema) && !('$ref' in schema) && !('enum' in schema) && !('const' in schema)) return `${context}schema must have a 'type' key.`;
    for (const key of ['properties', '$defs', 'definitions']) {
      for (const [name, child] of Object.entries(isObject(schema[key]) ? schema[key] : {})) {
        const problem = visit(child, [...path, key, name]);
        if (problem) return problem;
      }
    }
    for (const [i, child] of (Array.isArray(schema.anyOf) ? schema.anyOf : []).entries()) {
      const problem = visit(child, [...path, 'anyOf', String(i)]);
      if (problem) return problem;
    }
    return visit(schema.items, [...path, 'items']);
  };
  return visit(root, []);
}

function validateMetadata(body: Json): void {
  if (body.store !== true) bad("The 'metadata' parameter is only allowed when 'store' is enabled.", 'metadata');
  if (!isObject(body.metadata)) return wrongType('metadata', 'an object', body.metadata);
  const entries = Object.entries(body.metadata);
  if (entries.length > 16) bad(`Invalid 'metadata': too many properties. Expected an object with at most 16 properties, but got an object with ${entries.length} properties instead.`, 'metadata', 'object_above_max_properties');
  for (const [k, v] of entries) if (typeof v !== 'string') wrongType(`metadata.${k}`, 'a string', v);
}

export const EMBEDDING_MODEL = 'text-embedding-3-small';

export function validateEmbeddings(body: unknown): Json {
  if (!isObject(body)) return bad('We could not parse the JSON body of your request. The API expects a JSON payload.');
  knownKeys(body, ['input', 'model', 'dimensions', 'encoding_format', 'user']);
  if (typeof body.model !== 'string' || body.model === '') return bad('you must provide a model parameter');
  if (body.model !== EMBEDDING_MODEL) throw modelNotFound(body.model);
  const { input } = body;
  if (input === undefined || input === null) bad("Missing required parameter: 'input'.", 'input', 'missing_required_parameter');
  if (typeof input !== 'string' && !Array.isArray(input)) wrongType('input', 'one of a string or an array', input);
  if (input === '' || (Array.isArray(input) && input.some((x) => x === '' || (Array.isArray(x) && x.length === 0)))) bad("Invalid 'input': input cannot be an empty string.", 'input');
  if (Array.isArray(input)) {
    if (input.length === 0) bad("Invalid 'input': input cannot be an empty array.", 'input');
    if (input.length > 2048) bad("Invalid 'input': maximum allowed length is 2048 items.", 'input');
    const kinds = new Set(input.map((x) => (Array.isArray(x) ? 'array' : typeof x)));
    if (kinds.size > 1 || !['string', 'number', 'array'].includes([...kinds][0] ?? '')) bad("'$.input' is invalid. Please check the API reference: https://platform.openai.com/docs/api-reference.", 'input');
  }
  if (body.dimensions !== undefined) numberIn(body.dimensions, 'dimensions', 1, 1536, true);
  if (body.encoding_format !== undefined) oneOf(body.encoding_format, ['float', 'base64'], 'encoding_format');
  return body;
}
