import { type ChatRequest, listedProvider, type ModelInfo, type ProviderQuirks, type ProviderSettings } from '@tomato/shared';
import type { Agent } from 'undici';
import { THINKING_HEADROOM } from './anthropic.ts';
import { type classifyOpenAi, OpenAiFormatAdapter } from './openai.ts';

/**
 * Fields that servers with the OpenAI format commonly know. What only OpenAI's own models understand is
 * left out, and what a model cannot do is said by its abilities in the admin app.
 */
export function toCompatibleBody(req: ChatRequest, model: ModelInfo, stream: boolean, settings: ProviderSettings, quirks?: ProviderQuirks): Record<string, unknown> {
  const { caps } = model;
  const body: Record<string, unknown> = {
    model: model.upstreamId ?? model.id,
    // `developer` is OpenAI's newer word for `system`.
    messages: req.messages.map((m) => {
      const { name, ...rest } = m as typeof m & { name?: string };
      const message = quirks?.dropMessageNames || name === undefined ? rest : m;
      return m.role === 'developer' ? { ...message, role: 'system' } : message;
    }),
  };
  if (req.tools?.length) {
    body.tools = req.tools;
    if (req.tool_choice != null) body.tool_choice = req.tool_choice;
    // This model refuses a forced call, so the closest thing is a clear instruction.
    if (!caps.forcedToolChoice && req.tool_choice && req.tool_choice !== 'auto' && req.tool_choice !== 'none') {
      const name = typeof req.tool_choice === 'object' ? req.tool_choice.function.name : null;
      body.tool_choice = 'auto';
      body.messages = [{ role: 'system', content: name ? `You must answer by calling the tool "${name}".` : 'You must answer by calling one of the tools.' }, ...(body.messages as object[])];
    }
    if (req.parallel_tool_calls != null) body.parallel_tool_calls = req.parallel_tool_calls;
  }
  if (req.response_format != null) body.response_format = req.response_format;
  if (req.seed != null) body.seed = req.seed;
  if (caps.reasoningEffort && req.reasoning_effort != null) body.reasoning_effort = req.reasoning_effort;
  // As for OpenAI itself: always with tools and sampling settings, otherwise unless the caller asks for reasoning.
  if (caps.reasoningOff && (req.tools?.length || req.temperature != null || req.top_p != null || body.reasoning_effort === undefined)) body.reasoning_effort = 'none';
  if (caps.sampling && req.temperature != null) body.temperature = req.temperature;
  if (caps.sampling && req.top_p != null) body.top_p = req.top_p;
  if (caps.stop && req.stop) body.stop = req.stop;
  const limit = req.max_completion_tokens ?? req.max_tokens;
  // Its thinking counts against the limit, so a small one would leave no answer.
  if (limit) body[quirks?.maxTokensField ?? settings.max_tokens_field ?? 'max_tokens'] = limit + (caps.alwaysThinks ? THINKING_HEADROOM : 0);
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  for (const field of quirks?.drop ?? []) delete body[field];
  // Last, so that a caller cannot switch its reasoning on by accident.
  return { ...body, ...model.always };
}

/** A provider that an admin added. */
export class OpenAiCompatibleAdapter extends OpenAiFormatAdapter {
  constructor(
    provider: { id: string; name: string; settings: ProviderSettings },
    baseUrl: string,
    pool: Agent,
  ) {
    super(provider.id, provider.name, baseUrl, pool);
    this.settings = provider.settings;
    this.quirks = listedProvider(provider.id)?.quirks;
  }
  private readonly settings: ProviderSettings;
  private readonly quirks: ProviderQuirks | undefined;

  protected body(req: ChatRequest, model: ModelInfo, stream: boolean): Record<string, unknown> {
    return toCompatibleBody(req, model, stream, this.settings, this.quirks);
  }
  protected override classify(status: number, text: string): ReturnType<typeof classifyOpenAi> {
    // Following it would send the key and the prompt to an address that nobody has checked.
    if (status >= 300 && status < 400) return { kind: 'unavailable', message: `${this.name} answered with a redirect, which is not followed` };
    return super.classify(status, text);
  }
}
