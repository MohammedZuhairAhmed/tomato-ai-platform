import type { ChatRequest, ModelInfo, ProviderSettings } from '@tomato/shared';
import type { Agent } from 'undici';
import { classifyOpenAi, OpenAiFormatAdapter } from './openai.ts';

/**
 * Fields that servers with the OpenAI format commonly know. What only OpenAI's own models understand is
 * left out, and what a model cannot do is said by its abilities in the admin app.
 */
export function toCompatibleBody(req: ChatRequest, model: ModelInfo, stream: boolean, settings: ProviderSettings): Record<string, unknown> {
  const { caps } = model;
  const body: Record<string, unknown> = {
    model: model.upstreamId ?? model.id,
    // `developer` is OpenAI's newer word for `system`.
    messages: req.messages.map((m) => (m.role === 'developer' ? { ...m, role: 'system' } : m)),
  };
  if (req.tools?.length) {
    body.tools = req.tools;
    if (req.tool_choice != null) body.tool_choice = req.tool_choice;
    if (req.parallel_tool_calls != null) body.parallel_tool_calls = req.parallel_tool_calls;
  }
  if (req.response_format != null) body.response_format = req.response_format;
  if (req.seed != null) body.seed = req.seed;
  if (caps.reasoningEffort && req.reasoning_effort != null) body.reasoning_effort = req.reasoning_effort;
  if (caps.sampling && req.temperature != null) body.temperature = req.temperature;
  if (caps.sampling && req.top_p != null) body.top_p = req.top_p;
  if (caps.stop && req.stop) body.stop = req.stop;
  const limit = req.max_completion_tokens ?? req.max_tokens;
  if (limit) body[settings.max_tokens_field ?? 'max_tokens'] = limit;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  return body;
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
  }
  private readonly settings: ProviderSettings;

  protected body(req: ChatRequest, model: ModelInfo, stream: boolean): Record<string, unknown> {
    return toCompatibleBody(req, model, stream, this.settings);
  }
  protected override classify(status: number, text: string): ReturnType<typeof classifyOpenAi> {
    // Following it would send the key and the prompt to an address that nobody has checked.
    if (status >= 300 && status < 400) return { kind: 'unavailable', message: `${this.name} answered with a redirect, which is not followed` };
    return super.classify(status, text);
  }
}
