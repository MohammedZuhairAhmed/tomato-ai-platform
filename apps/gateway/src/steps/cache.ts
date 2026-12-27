import { keys } from '@tomato/redis';
import { type ChatResult, EMBEDDING_MODEL, makeUsage } from '@tomato/shared';
import { type CacheKey, cacheKey, cacheSkip, sameMeaningAllowed } from '../cache/keys.ts';
import type { CachedAnswer } from '../cache/semantic.ts';
import type { RequestContext } from '../context.ts';
import type { OpenAiAdapter } from '../providers/openai.ts';
import { catalogueOf, type Services } from '../services.ts';
import { settings } from '../settings.ts';
import { chargePlatform } from './finalize.ts';

/** What a miss leaves behind, so the answer can be stored under the same key without computing it again. */
export interface CacheMiss {
  key: CacheKey;
  /** Still on its way when there was nothing to compare with. The answer does not wait for it. */
  vector: Promise<string | null>;
}

/** Exact text first (Redis, about 1 ms), then meaning (embedding + pgvector). Any problem is a miss. */
export async function lookUp(ctx: RequestContext, s: Services): Promise<{ hit: CachedAnswer } | { miss: CacheMiss | null }> {
  const key = cacheKey(ctx, s.config.cacheEpoch(ctx.team));
  if (!key) {
    ctx.cacheSkip = cacheSkip(ctx);
    return { miss: null };
  }
  ctx.cache = 'miss';
  const span = ctx.tracer.start('cache.lookup');

  const raw = await s.cacheRedis.get(keys.exactCache(ctx.team.id, key.exact)).catch(() => null);
  const exact = raw ? (JSON.parse(raw) as CachedAnswer) : null;
  if (exact && owned(ctx, exact) && offered(ctx, s, exact)) {
    span.end('ok', { 'tomato.cache': 'exact' });
    return hit(ctx, s, 'exact', exact);
  }

  const embedding = embed(ctx, s, key.question);
  if (!(await s.semantic.hasCandidates(ctx.team.id, key).catch(() => false))) {
    span.end('ok', { 'tomato.cache': 'miss', 'tomato.cache_candidates': false });
    return { miss: { key, vector: embedding } };
  }
  const waiting = performance.now();
  const vector = await atMost(embedding, settings.timeouts.embeddingMs);
  ctx.externalMs += performance.now() - waiting;
  if (vector === TOO_SLOW) {
    span.end('ok', { 'tomato.cache': 'miss', 'tomato.cache_embedding': `slower than ${settings.timeouts.embeddingMs} ms` });
    return { miss: { key, vector: embedding } };
  }
  const near = vector && (await s.semantic.nearest(ctx.team.id, key, vector).catch(() => null));
  const similarity: Record<string, number> = near ? { 'tomato.cache_similarity': Number(near.similarity.toFixed(4)) } : {};
  if (near && near.similarity >= ctx.team.cache.threshold && sameMeaningAllowed(key, near) && owned(ctx, near.answer) && offered(ctx, s, near.answer)) {
    s.semantic.hit(near.id);
    saveExact(ctx, s, key, near.answer);
    span.end('ok', { 'tomato.cache': 'semantic', ...similarity });
    return hit(ctx, s, 'semantic', near.answer);
  }
  span.end('ok', { 'tomato.cache': 'miss', ...similarity });
  return { miss: { key, vector: embedding } };
}

const TOO_SLOW = Symbol('too slow');
/** The promise goes on. Only the waiting ends. */
async function atMost<T>(work: Promise<T>, ms: number): Promise<T | typeof TOO_SLOW> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<typeof TOO_SLOW>((done) => {
    timer = setTimeout(() => done(TOO_SLOW), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function hit(ctx: RequestContext, s: Services, layer: 'exact' | 'semantic', answer: CachedAnswer): { hit: CachedAnswer } {
  ctx.cache = 'hit';
  ctx.cacheLayer = layer;
  ctx.served = catalogueOf(s).find(answer.model) ?? null;
  ctx.redactedOutput = answer.content;
  return { hit: answer };
}

/** The key and the query already filter on the team. This catches a bug in either of them. */
function owned(ctx: RequestContext, a: CachedAnswer): boolean {
  if (a.team_id === ctx.team.id) return true;
  ctx.log.fatal({ security: 'cache_isolation', team_id: ctx.team.id }, 'refused a cache entry of another team');
  return false;
}

/** A model that was switched off, or that this team may not use any more, does not go on answering from the cache. */
function offered(ctx: RequestContext, s: Services, a: CachedAnswer): boolean {
  const catalogue = catalogueOf(s);
  return a.provider === 'mock' || (catalogue.find(a.model) !== undefined && catalogue.mayUse(ctx.payer.allowed_providers, a.provider));
}

async function embed(ctx: RequestContext, s: Services, question: string): Promise<string | null> {
  const provider = EMBEDDING_MODEL.provider;
  // A team that may not use this provider must not have its questions sent there either.
  if (!catalogueOf(s).mayUse(ctx.payer.allowed_providers, provider) || s.breakers.state(provider) !== 'closed' || s.shared.hasFault(provider)) return null;
  const credential = s.credentials.pick(provider);
  if ('blocked' in credential) return null;
  const span = ctx.tracer.start('cache.embed', { 'gen_ai.request.model': EMBEDDING_MODEL.id });
  const signal = AbortSignal.timeout(settings.timeouts.embeddingMaxMs);
  try {
    const { vector, tokens } = await (s.adapters.get(provider) as OpenAiAdapter).embed(question, { apiKey: credential.key, signal });
    chargePlatform(s, ctx, { provider, model: EMBEDDING_MODEL.id, usage: makeUsage(tokens, 0), estimated: false, open: false }, 'cache');
    span.end('ok', { 'gen_ai.usage.input_tokens': tokens });
    return vector;
  } catch (err) {
    // Slow or failing embeddings only cost the semantic layer, never the request.
    const reason = signal.aborted ? `slower than ${settings.timeouts.embeddingMaxMs} ms` : (err as Error).message;
    span.end('error', { 'error.message': reason });
    ctx.log.warn({ reason, ...(signal.aborted ? {} : { err }) }, 'embedding failed, this answer is not in the semantic cache');
    return null;
  }
}

function saveExact(ctx: RequestContext, s: Services, key: CacheKey, a: CachedAnswer): Promise<unknown> {
  // The lifetime counts from when the answer was made. A hit never extends it.
  const ttlMs = a.expires_at - Date.now();
  if (ttlMs <= 0) return Promise.resolve();
  return s.cacheRedis.set(keys.exactCache(ctx.team.id, key.exact), JSON.stringify(a), 'PX', ttlMs).catch(() => {});
}

/**
 * Stores a good, complete answer. The exact entry is written before the caller sees the last byte, so
 * asking again at once is a hit. The slower vector row follows in the background.
 */
export async function store(ctx: RequestContext, s: Services, miss: CacheMiss | null, result: ChatResult): Promise<void> {
  const choice = result.choices[0];
  const content = choice?.message.content;
  if (!miss || !ctx.served || !content || choice.finish_reason !== 'stop' || choice.message.tool_calls || choice.message.refusal) return;
  if (ctx.repaired || ctx.outputValid === false) return;
  // The key names what was asked for. An answer from a stand-in model must not live on under that name.
  // The group of one side must not get an answer of the other. `fallback` does not see that when both models are at one provider.
  if (ctx.policy?.arm && ctx.policy.arm !== ctx.served.id) return;
  if (ctx.fallback || (ctx.requestedModel !== ctx.served.id && catalogueOf(s).find(ctx.requestedModel))) return;
  // A model can make up something that looks like personal data. That is not kept.
  if (s.config.detector(ctx.team).find(content).length) return;
  const answer: CachedAnswer = {
    team_id: ctx.team.id, content, finish_reason: 'stop', provider: ctx.served.provider, model: ctx.served.id, usage: result.usage,
    expires_at: Date.now() + ctx.team.cache.ttl_s * 1000,
  };
  void miss.vector.then((v) => v && s.semantic.store(miss.key, v, answer));
  await saveExact(ctx, s, miss.key, answer);
}
