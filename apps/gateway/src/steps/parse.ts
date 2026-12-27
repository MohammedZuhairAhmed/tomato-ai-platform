import { ApiError, BUILT_IN, type ChatRequest, chatRequestSchema } from '@tomato/shared';
import type { RequestContext } from '../context.ts';

/** Fields that change the answer in a way this gateway cannot honour are refused, not ignored. */
const UNSUPPORTED = ['logprobs', 'top_logprobs', 'functions', 'function_call', 'audio', 'web_search_options'] as const;

export function parseRequest(ctx: RequestContext, body: unknown): void {
  if (body === undefined || body === null) throw new ApiError('invalid_request', 'The request has no body. Send JSON with "messages"');
  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const param = issue?.path.join('.') || undefined;
    // "expected array, received undefined" is right, and nobody wants to read it.
    if (param && issue && isMissing(body, issue.path)) throw new ApiError('invalid_request', `"${param}" is missing`, { param });
    throw new ApiError('invalid_request', `Invalid request${param ? ` at "${param}"` : ''}: ${issue?.message ?? 'bad body'}`, param ? { param } : {});
  }
  const req: ChatRequest = parsed.data;
  for (const field of UNSUPPORTED) if (req[field]) throw new ApiError('unsupported_parameter', `"${field}" is not supported`, { param: field });
  if ((req.n ?? 1) > 1) throw new ApiError('unsupported_parameter', 'Only n = 1 is supported', { param: 'n' });
  if (req.variables && !req.prompt_id) throw new ApiError('invalid_request', '"variables" needs a "prompt_id"', { param: 'variables' });
  if (Array.isArray(req.stop) && req.stop.length > 4) throw new ApiError('invalid_request', 'At most 4 stop sequences are allowed', { param: 'stop' });
  ctx.req = req;
  ctx.stream = req.stream === true;
  ctx.requestedModel = req.model;
}

const isMissing = (body: unknown, path: readonly PropertyKey[]): boolean => path.reduce<unknown>((at, key) => (at as Record<PropertyKey, unknown> | null | undefined)?.[key], body) === undefined;

/** `X-Tomato-Chaos: fail-provider=<name>`: that provider fails for this request only. `known` are the names this team may use. */
export function parseChaos(header: string | undefined, known: readonly string[] = BUILT_IN.openProviders): string | null {
  if (!header?.trim()) return null;
  const name = /^\s*fail-provider\s*=\s*([\w-]+)\s*$/i.exec(header)?.[1]?.toLowerCase();
  if (name && known.includes(name)) return name;
  throw new ApiError('unknown_chaos_provider', `X-Tomato-Chaos must be "fail-provider=<name>" with one of: ${known.join(', ')}`);
}
