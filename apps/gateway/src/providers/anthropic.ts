import {
  ApiError, type AssistantMessage, type ChatChunk, type ChatMessage, type ChatRequest, type ChatResult, contentText, type FinishReason, makeUsage,
  type ModelInfo, type ToolCall, type Usage,
} from '@tomato/shared';
import type { Agent } from 'undici';
import { toClaudeSchema } from './claude-schema.ts';
import { asProviderError, baseUrl, post, readJson, readSse, type ProviderResponse } from './http.ts';
import { type CallOptions, type FaultKind, type ProviderAdapter, ProviderError } from './types.ts';

const DEFAULT_MAX_TOKENS = 4096;
/** Models that always think spend output tokens on it, so a small limit would leave no answer. */
export const THINKING_HEADROOM = 2048;

type Block = Record<string, unknown> & { type: string };
interface ClaudeMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

// ---------- OpenAI request -> Claude request ----------

export function toClaudeBody(req: ChatRequest, model: ModelInfo, stream: boolean): Record<string, unknown> {
  const system = req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content));
  const messages = toClaudeMessages(req.messages.filter((m) => m.role !== 'system' && m.role !== 'developer'));
  const maxTokens = req.max_completion_tokens ?? req.max_tokens ?? DEFAULT_MAX_TOKENS;
  const body: Record<string, unknown> = { model: model.id, messages, max_tokens: maxTokens };
  const outputConfig: Record<string, unknown> = {};

  if (model.caps.alwaysThinks) {
    body.max_tokens = maxTokens + THINKING_HEADROOM;
    outputConfig.effort = 'low';
  } else body.thinking = { type: 'disabled' };

  // Temperature is sent only to models that accept it: current Claude models answer 400 to it.
  if (model.caps.sampling && req.temperature != null) body.temperature = Math.min(req.temperature, 1);
  if (model.caps.sampling && req.top_p != null && req.temperature == null) body.top_p = req.top_p;
  const stop = (typeof req.stop === 'string' ? [req.stop] : (req.stop ?? [])).filter((s) => s.trim());
  if (stop.length) body.stop_sequences = stop;

  if (req.tools?.length) {
    body.tools = req.tools.map(({ function: f }) => ({
      name: f.name,
      ...(f.description ? { description: f.description } : {}),
      input_schema: f.parameters ?? { type: 'object', properties: {} },
    }));
    const choice = toToolChoice(req, model, system);
    if (choice) body.tool_choice = choice;
  }

  if (req.response_format?.type === 'json_schema') {
    const schema = toClaudeSchema((req.response_format as { json_schema: { schema: Record<string, unknown> } }).json_schema.schema);
    if (schema) outputConfig.format = { type: 'json_schema', schema };
    // Too complex for Claude's schema rules: ask in words, and let the validation step check it.
    else system.push(`Answer with one JSON value that matches this JSON Schema, and nothing else:\n${JSON.stringify((req.response_format as { json_schema: { schema: unknown } }).json_schema.schema)}`);
  } else if (req.response_format?.type === 'json_object') {
    system.push('Answer with one valid JSON object and nothing else.');
  }
  if (Object.keys(outputConfig).length) body.output_config = outputConfig;
  const systemText = system.filter((s) => s.trim()).join('\n\n');
  if (systemText) body.system = systemText;
  if (stream) body.stream = true;
  return body;
}

function toToolChoice(req: ChatRequest, model: ModelInfo, system: string[]): Record<string, unknown> | null {
  const single = req.parallel_tool_calls === false ? { disable_parallel_tool_use: true } : {};
  const c = req.tool_choice ?? 'auto';
  if (c === 'none') return { type: 'none' };
  if (c === 'auto') return req.tool_choice || req.parallel_tool_calls === false ? { type: 'auto', ...single } : null;
  const name = typeof c === 'object' ? c.function.name : null;
  if (model.caps.forcedToolChoice) return name ? { type: 'tool', name, ...single } : { type: 'any', ...single };
  // This model refuses a forced call, so the closest thing is a clear instruction.
  system.push(name ? `You must answer by calling the tool "${name}".` : 'You must answer by calling one of the tools.');
  return { type: 'auto', ...single };
}

const text = (t: string): Block => ({ type: 'text', text: t });

function toBlocks(content: ChatMessage['content']): Block[] {
  if (!content) return [];
  if (typeof content === 'string') return content.trim() ? [text(content)] : [];
  return content.flatMap((part): Block[] => {
    if (part.type === 'text') return part.text?.trim() ? [text(part.text)] : [];
    if (part.type === 'image_url') {
      const url = (part as { image_url?: { url?: string } }).image_url?.url ?? '';
      const inline = /^data:([^;]+);base64,(.+)$/s.exec(url);
      return [{ type: 'image', source: inline ? { type: 'base64', media_type: inline[1], data: inline[2] } : { type: 'url', url } }];
    }
    throw new ProviderError('caller', `Message parts of type "${part.type}" are not supported by this model`);
  });
}

function parseArguments(call: ToolCall): unknown {
  if (!call.function.arguments.trim()) return {};
  try {
    const value: unknown = JSON.parse(call.function.arguments);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  throw new ApiError('invalid_request', `The arguments of tool call ${call.id} are not a JSON object`, { param: 'messages' });
}

/** Claude accepts only these characters in a tool id. */
const toolId = (id: string | undefined): string => (id ?? 'call').replace(/[^a-zA-Z0-9_-]/g, '_');

/**
 * Claude wants turns to alternate, results directly after the calls they answer, no empty text, a
 * first turn from the user and a last turn that is not from the assistant.
 */
export function toClaudeMessages(messages: ChatMessage[]): ClaudeMessage[] {
  const out: ClaudeMessage[] = [];
  const add = (role: ClaudeMessage['role'], blocks: Block[]) => {
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else if (blocks.length) out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      const result = contentText(m.content);
      add('user', [{ type: 'tool_result', tool_use_id: toolId(m.tool_call_id), content: result.trim() ? result : '(no output)' }]);
    } else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c): Block => ({ type: 'tool_use', id: toolId(c.id), name: c.function.name, input: parseArguments(c) }));
      add('assistant', [...toBlocks(m.content), ...calls]);
    } else add('user', toBlocks(m.content));
  }
  // Within one user turn the tool results have to come first.
  for (const m of out) {
    if (m.role === 'user') m.content.sort((a, b) => Number(b.type === 'tool_result') - Number(a.type === 'tool_result'));
  }
  if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: [text('(start of conversation)')] });
  if (out.at(-1)?.role === 'assistant') out.push({ role: 'user', content: [text('Continue.')] });
  return out;
}

// ---------- Claude answer -> OpenAI answer ----------

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}
/** Claude counts cached tokens beside input_tokens. OpenAI's prompt_tokens includes them. */
export const fromClaudeUsage = (u: RawUsage): Usage => {
  const read = u.cache_read_input_tokens ?? 0;
  const written = u.cache_creation_input_tokens ?? 0;
  return makeUsage((u.input_tokens ?? 0) + read + written, u.output_tokens ?? 0, read, written);
};

export function toFinishReason(stop: string | null | undefined): FinishReason {
  if (stop === 'tool_use') return 'tool_calls';
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return 'length';
  if (stop === 'refusal') return 'content_filter';
  return 'stop'; // end_turn, stop_sequence, pause_turn and anything new
}

const CREDIT = /credit balance|spend limit|billing/i;

export function classifyClaude(status: number, body: string): { kind: FaultKind; message: string; code?: string } {
  let err: { type?: string; message?: string; details?: { error_code?: string } } = {};
  try {
    err = (JSON.parse(body) as { error?: typeof err }).error ?? {};
  } catch {
    // Not JSON: go by the status.
  }
  const message = err.message ?? `Anthropic answered ${status}`;
  const code = err.details?.error_code ?? err.type ?? '';
  const kind = ((): FaultKind => {
    if (status === 402 || err.type === 'billing_error' || /spend_limit/.test(code) || (status === 400 && CREDIT.test(message))) return 'no_credit';
    if (status === 401 || status === 403) return 'bad_key';
    if (status === 429) return 'rate_limited';
    if (status === 404) return 'model_missing';
    if (status >= 500 || status === 408) return 'unavailable'; // 529 = overloaded
    return 'caller';
  })();
  return { kind, message: kind === 'bad_key' ? `Anthropic rejected the key (${status})` : message, ...(code ? { code } : {}) };
}

interface ClaudeResponse {
  id: string;
  content: (Block & { text?: string; id?: string; name?: string; input?: unknown })[];
  stop_reason: string | null;
  usage: RawUsage;
}

interface StreamEvent {
  type: string;
  index?: number;
  message?: { id: string; usage: RawUsage };
  content_block?: { type: string; id?: string; name?: string; text?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  usage?: RawUsage;
  error?: { type?: string; message?: string };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly name = 'anthropic';
  private readonly baseUrl = baseUrl('ANTHROPIC_BASE_URL', 'https://api.anthropic.com', '/anthropic');
  private readonly pool: Agent;
  constructor(pool: Agent) {
    this.pool = pool;
  }

  private send(body: unknown, opts: CallOptions): Promise<ProviderResponse> {
    const headers = { 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' };
    return post(this.pool, `${this.baseUrl}/v1/messages`, headers, body, opts, classifyClaude);
  }

  async chat(req: ChatRequest, model: ModelInfo, opts: CallOptions): Promise<ChatResult> {
    const res = await this.send(toClaudeBody(req, model, false), opts);
    const raw = (await readJson(res).catch((e: unknown) => {
      throw asProviderError(e, opts.signal);
    })) as ClaudeResponse;
    if (!Array.isArray(raw.content) || !raw.usage) throw new ProviderError('unavailable', 'Anthropic returned an incomplete answer');
    // Thinking blocks can come first, so blocks are picked by type and never by position.
    const answer = raw.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    const calls = raw.content
      .filter((b) => b.type === 'tool_use')
      .map((b): ToolCall => ({ id: b.id ?? '', type: 'function', function: { name: b.name ?? '', arguments: JSON.stringify(b.input ?? {}) } }));
    const message: AssistantMessage = { role: 'assistant', content: answer || null, refusal: null, ...(calls.length ? { tool_calls: calls } : {}) };
    return {
      id: `chatcmpl-${raw.id}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model.id,
      choices: [{ index: 0, message, finish_reason: toFinishReason(raw.stop_reason), logprobs: null }],
      usage: fromClaudeUsage(raw.usage),
    };
  }

  async *chatStream(req: ChatRequest, model: ModelInfo, opts: CallOptions): AsyncGenerator<ChatChunk> {
    const res = await this.send(toClaudeBody(req, model, true), opts);
    try {
      const events = (async function* () {
        for await (const { data } of readSse(res.body)) yield JSON.parse(data) as StreamEvent;
      })();
      yield* translateStream(events, model.id);
    } catch (e) {
      throw asProviderError(e, opts.signal);
    } finally {
      res.body.destroy();
    }
  }
}

/** The streaming state machine: Claude events in, OpenAI chunks out. Pure, so fixtures can test it. */
export async function* translateStream(events: AsyncIterable<StreamEvent>, model: string): AsyncGenerator<ChatChunk> {
  let id = '';
  const created = Math.floor(Date.now() / 1000);
  let usage: RawUsage = {};
  // Claude numbers every content block. OpenAI numbers tool calls only, so they get their own index.
  const toolIndex = new Map<number, number>();
  let finished = false;
  const chunk = (delta: ChatChunk['choices'][0]['delta'], finish: FinishReason | null = null): ChatChunk => ({
    id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
  });

  try {
    for await (const e of events) {
      if (e.type === 'message_start' && e.message) {
        id = `chatcmpl-${e.message.id}`;
        usage = { ...e.message.usage };
        yield chunk({ role: 'assistant', content: '' });
      } else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
        const index = toolIndex.size;
        toolIndex.set(e.index ?? 0, index);
        yield chunk({ tool_calls: [{ index, id: e.content_block.id ?? '', type: 'function', function: { name: e.content_block.name ?? '', arguments: '' } }] });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        yield chunk({ content: e.delta.text ?? '' });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta') {
        const index = toolIndex.get(e.index ?? 0);
        if (index !== undefined && e.delta.partial_json) yield chunk({ tool_calls: [{ index, function: { arguments: e.delta.partial_json } }] });
      } else if (e.type === 'message_delta') {
        // Input tokens came with message_start; output tokens are final here.
        const known = Object.fromEntries(Object.entries(e.usage ?? {}).filter(([, v]) => v !== null));
        usage = { ...usage, ...known };
        yield chunk({}, toFinishReason(e.delta?.stop_reason));
      } else if (e.type === 'message_stop') {
        finished = true;
        yield { id, object: 'chat.completion.chunk', created, model, choices: [], usage: fromClaudeUsage(usage) };
      } else if (e.type === 'error') {
        throw new ProviderError('unavailable', e.error?.message ?? 'Anthropic ended the stream with an error');
      }
      // ping, content_block_stop and thinking deltas carry nothing a caller should see.
    }
  } catch (e) {
    // Input tokens were already billed when the stream broke, so they travel with the error.
    if (e instanceof ProviderError && !e.detail.usage && usage.input_tokens) {
      throw new ProviderError(e.kind, e.message, { ...e.detail, usage: fromClaudeUsage(usage) });
    }
    throw e;
  }
  if (!finished) throw new ProviderError('unavailable', 'The Anthropic stream ended early', usage.input_tokens ? { usage: fromClaudeUsage(usage) } : {});
}
