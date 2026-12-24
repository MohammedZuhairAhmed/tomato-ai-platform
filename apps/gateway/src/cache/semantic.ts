import { type Db, schema, sql } from '@tomato/db';
import { EMBEDDING_MODEL, envNum, type FinishReason, newUlid, type ProviderName, type Usage } from '@tomato/shared';
import { log } from '../logger.ts';
import type { CacheKey } from './keys.ts';

export interface CachedAnswer {
  /** Stored inside the entry and compared again before serving: the third isolation layer. */
  team_id: string;
  content: string;
  finish_reason: FinishReason;
  provider: ProviderName;
  model: string;
  usage: Usage;
  expires_at: number;
}

const QUERY_TIMEOUT_MS = 100;
/** Comparing takes about 5 microseconds per entry. The worker keeps the most used ones within this number. */
const MAX_COMPARED = envNum('CACHE_MAX_ENTRIES_PER_SCOPE', 1000);
const HIT_FLUSH_MS = 5000;

/** Questions and answers with their embeddings, in Postgres with pgvector. */
export class SemanticCache {
  private hits = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly db: Db) {
    this.timer = setInterval(() => void this.flushHits(), HIT_FLUSH_MS);
  }

  /** What has to be equal. Only the question itself may differ. The md5 is there because the index has it: the tokens can be too long for one. */
  private sameScope(teamId: string, { scope, guardTokens }: CacheKey) {
    return sql`team_id = ${teamId} and cache_epoch = ${scope.epoch} and system_hash = ${scope.systemHash} and prompt_ref = ${scope.promptRef}
      and route = ${scope.route} and context_hash = ${scope.contextHash} and params_hash = ${scope.paramsHash} and md5(guard_tokens) = md5(${guardTokens}) and guard_tokens = ${guardTokens}
      and expires_at > now()`;
  }

  /**
   * The nearest stored question of the same team, prompt, system text, route, context and settings.
   * Those columns are plain equality filters served by an index, so the similarity is exact.
   */
  async nearest(teamId: string, key: CacheKey, vector: string): Promise<{ id: string; question: string; guardTokens: string; similarity: number; answer: CachedAnswer } | null> {
    const query = this.db.execute<{ id: string; team_id: string; question: string; guard_tokens: string; response: Omit<CachedAnswer, 'team_id' | 'expires_at'>; expires_at: Date | string; similarity: number }>(sql`
      select id, team_id, question, guard_tokens, response, expires_at, 1 - (embedding <=> ${vector}::vector) as similarity
      from (select * from cache_entries where ${this.sameScope(teamId, key)} limit ${MAX_COMPARED}) c
      order by embedding <=> ${vector}::vector limit 1`);
    const row = (await withTimeout(query, QUERY_TIMEOUT_MS)).rows[0];
    if (!row) return null;
    return {
      id: row.id, question: row.question, guardTokens: row.guard_tokens, similarity: Number(row.similarity),
      answer: { ...row.response, team_id: row.team_id, expires_at: new Date(row.expires_at).getTime() },
    };
  }

  /** Is there anything at all to compare with? Much cheaper than an embedding. */
  async hasCandidates(teamId: string, key: CacheKey): Promise<boolean> {
    const query = this.db.execute(sql`select 1 from cache_entries where ${this.sameScope(teamId, key)} limit 1`);
    return (await withTimeout(query, QUERY_TIMEOUT_MS)).rows.length > 0;
  }

  /** Not awaited by requests. */
  store(key: CacheKey, vector: string, a: CachedAnswer): void {
    const { team_id, expires_at, ...response } = a;
    const { scope } = key;
    this.db
      .insert(schema.cacheEntries)
      .values({
        id: `cache_${newUlid()}`, teamId: team_id, cacheEpoch: scope.epoch, systemHash: scope.systemHash, promptRef: scope.promptRef, route: scope.route,
        contextHash: scope.contextHash, paramsHash: scope.paramsHash, question: key.question, guardTokens: key.guardTokens,
        embedding: sql`${vector}::vector`, response, provider: a.provider, model: a.model, expiresAt: new Date(expires_at),
      })
      .catch((err: unknown) => log.warn({ err }, `cache write failed (${EMBEDDING_MODEL.id})`));
  }

  /** Counts are written in batches: they only decide which entries are evicted first. */
  hit(id: string): void {
    this.hits.set(id, (this.hits.get(id) ?? 0) + 1);
  }
  private async flushHits(): Promise<void> {
    if (this.hits.size === 0) return;
    const rows = JSON.stringify([...this.hits].map(([id, n]) => ({ id, n })));
    this.hits = new Map();
    await this.db
      .execute(sql`update cache_entries c set hit_count = hit_count + h.n from jsonb_to_recordset(${rows}::jsonb) as h(id text, n int) where c.id = h.id`)
      .catch(() => {});
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flushHits();
  }
}

export function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
  });
  return Promise.race([Promise.resolve(p), limit]).finally(() => clearTimeout(timer));
}
