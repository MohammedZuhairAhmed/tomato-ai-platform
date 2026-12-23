import { type ChatRequest, compileDetector, DEFAULT_CACHE, DEFAULT_PII, findModel, type ModelInfo, RedactionSession, type TeamConfig } from '@tomato/shared';
import { createContext, type RequestContext } from '../src/context.ts';

export const model = (id: string): ModelInfo => findModel(id) as ModelInfo;
export const team = (over: Partial<TeamConfig> = {}): TeamConfig => ({
  id: 'team_a', name: 'a', revision: 1, routing: { default: 'cheapest', routes: {} }, rpm: 60, tpm: null, pii: DEFAULT_PII as TeamConfig['pii'], cache: { ...DEFAULT_CACHE },
  cache_epoch: 1, blocked_topics: [], registry_only: false, pii_rehydrate: true, payload_logging: true, allowed_providers: null, output_schema: null,
  max_output_tokens: null, created_via_eval_hook: false, expires_at: null, deleted: false, ...over,
});
export const chat = (content: string, over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'auto', messages: [{ role: 'user', content }], ...over });

export function context(req: ChatRequest, over: Partial<RequestContext> = {}): RequestContext {
  const t = over.team ?? team();
  return Object.assign(createContext({}), { req, team: t, requestedModel: req.model, redaction: new RedactionSession(compileDetector(t.pii)), route: 'a/cheapest' }, over);
}
export async function* bytes(text: string, size: number): AsyncGenerator<Uint8Array> {
  const all = new TextEncoder().encode(text);
  for (let i = 0; i < all.length; i += size) yield all.slice(i, i + size);
}
export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
