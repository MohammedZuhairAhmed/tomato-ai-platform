import { timingSafeEqual } from 'node:crypto';
import { keys } from '@tomato/redis';
import { ApiError, blendedUsd, checkFingerprint, type ChatRequest, type CheckResult, type CheckStep, type ModelInfo, type ProviderConfig, sha256, toModelInfo, type Usage } from '@tomato/shared';
import { z } from 'zod';
import type { OpenAiFormatAdapter } from './providers/openai.ts';
import { type CallOptions, type ProviderAdapter, ProviderError } from './providers/types.ts';
import { catalogueOf, type Services } from './services.ts';
import { settings } from './settings.ts';
import { chargePlatform } from './steps/finalize.ts';

const bodySchema = z.union([
  z.strictObject({ provider: z.string().max(40), model: z.string().max(100) }),
  /** A key that is not saved yet, already locked. */
  z.strictObject({ provider: z.string().max(40), key: z.strictObject({ id: z.string().max(60), sealed: z.string().max(4000) }) }),
]);

/**
 * POST /internal/provider-check: a few tiny real calls, asked for by the admin app before a model or a
 * key is used for teams. It reads the key states but changes none, and leaves breakers and measured times
 * alone, so a failing check never affects traffic.
 */
export async function checkProvider(s: Services, token: unknown, input: unknown, traceId: string): Promise<CheckResult> {
  if (!allowed(token)) throw new ApiError('forbidden', 'This path is for the admin app only');
  const parsed = bodySchema.safeParse(input);
  if (!parsed.success) throw new ApiError('invalid_request', 'Send a provider with a model or a sealed key');
  await limit(s);
  const body = parsed.data;
  const p = await s.config.freshProvider(body.provider).catch(() => {
    throw new ApiError('service_unavailable', 'The provider could not be looked up right now. Try again shortly.');
  });
  const adapter = p && !p.deleted ? s.adapters.get(p.id) : undefined;
  if (!p || !adapter) throw new ApiError('not_found', `This gateway has no provider called ${body.provider}`);

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new ProviderError('timeout', `No answer within ${settings.check.timeoutMs / 1000} seconds in all`)), settings.check.timeoutMs);
  try {
    const run = new Check(s, p, adapter, stop.signal, traceId);
    const steps = 'model' in body ? await run.model(body.model) : await run.key(body.key);
    const model = 'model' in body ? p.models.find((m) => m.id === body.model) : undefined;
    return { ok: steps.every((x) => x.ok), steps, ...(model ? { fingerprint: checkFingerprint(p, model) } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/** Both sides are hashed first, so that they have one length and the comparison takes the same time for every token. */
const allowed = (token: unknown): boolean =>
  settings.internalToken !== '' && typeof token === 'string' && timingSafeEqual(Buffer.from(sha256(token)), Buffer.from(sha256(settings.internalToken)));

async function limit(s: Services): Promise<void> {
  const { perMinute } = settings.check;
  const key = keys.providerChecks(Math.floor(Date.now() / 60_000));
  const n = await s.redis.pipeline().incr(key).expire(key, 120).exec().then((r) => Number(r?.[0]?.[1]), () => (s.localLimiter.take('provider-check', perMinute) > 0 ? Number.POSITIVE_INFINITY : 0));
  if (n > perMinute) throw new ApiError('rate_limit_exceeded', `At most ${perMinute} checks a minute, because each one is a paid call. Try again in a minute.`, { retryAfterS: 60 - ((Date.now() / 1000) % 60) });
}

const TOOL = { type: 'function' as const, function: { name: 'check', description: 'Call this once', parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } } };
const FORMAT = { type: 'json_schema' as const, json_schema: { name: 'check', strict: true, schema: TOOL.function.parameters } };
const request = (model: ModelInfo, content: string, over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'check', messages: [{ role: 'user', content }], max_completion_tokens: model.caps.alwaysThinks ? settings.check.maxTokensThinking : settings.check.maxTokens, ...over,
});

class Check {
  constructor(
    private readonly s: Services,
    private readonly p: ProviderConfig,
    private readonly adapter: ProviderAdapter,
    private readonly signal: AbortSignal,
    private readonly traceId: string,
  ) {}

  async model(id: string): Promise<CheckStep[]> {
    const found = this.p.models.find((m) => m.id === id);
    if (!found) throw new ApiError('not_found', `${this.p.name} has no model called ${id}`);
    const model = toModelInfo(this.p.id, found);
    // What the calls cost has to get into the ledger, and an event without a price would not.
    if (!this.s.config.card().models[id]) return [fail('price', 'Its price has not reached the gateway yet. Try again in a few seconds')];
    const key = this.s.credentials.pick(this.p.id);
    if ('blocked' in key) return [fail('key', key.reason === 'not configured' ? 'There is no key for this provider yet' : `No key can be used right now: ${key.reason}`)];
    const opts: CallOptions = { signal: this.signal, apiKey: key.key };

    const steps = [await this.step('plain answer', async () => {
      const m = await this.plain(model, request(model, 'Reply with the word OK.'), opts);
      if (!m.content?.trim() && !m.refusal) throw new Error('The answer is empty. If this model thinks before it answers, edit it and tick "Always thinks first", or "Switch reasoning off" if it can do that');
    })];
    // The others would fail for the same reason, and each of them costs money.
    const rest = (name: string, run: () => Promise<void>) => (steps[0]?.ok ? this.step(name, run) : Promise.resolve(fail(name, 'Not tried, because the plain answer failed')));
    steps.push(await rest('stream', () => this.stream(model, opts)));
    if (model.caps.tools) {
      steps.push(await rest('tools', async () => {
        const call = (await this.plain(model, request(model, 'Call the tool check with ok = true.', { tools: [TOOL], tool_choice: { type: 'function', function: { name: 'check' } } } as Partial<ChatRequest>), opts)).tool_calls?.[0];
        if (call?.function.name !== 'check') throw new Error('The model answered without calling the tool');
        parseObject(call.function.arguments, 'The arguments of the tool call are not valid JSON');
      }));
    }
    if (model.caps.jsonSchema) {
      steps.push(await rest('JSON schema', async () => {
        const { content } = await this.plain(model, request(model, 'Return JSON with ok = true.', { response_format: FORMAT } as Partial<ChatRequest>), opts);
        if (typeof parseObject(content ?? '', 'The answer is not valid JSON').ok !== 'boolean') throw new Error('The answer does not match the schema');
      }));
    }
    return steps;
  }

  /** One small call to the cheapest model. Before there is a model, the free list of models has to do. */
  async key(sealed: { id: string; sealed: string }): Promise<CheckStep[]> {
    const apiKey = this.s.config.openKey(this.p, sealed);
    if (apiKey === null) return [fail('key', 'The gateway cannot open this key. The two halves of PROVIDER_KEYS do not belong together')];
    const opts: CallOptions = { signal: this.signal, apiKey };
    const card = this.s.config.card();
    const own = this.p.kind === 'builtin' ? catalogueOf(this.s).policyModels.filter((m) => m.provider === this.p.id) : this.p.models.map((m) => toModelInfo(this.p.id, m));
    const [cheapest] = own.filter((m) => card.models[m.id]).sort((a, b) => blendedUsd(a.id, card) - blendedUsd(b.id, card));
    if (cheapest) return [await this.step(`small answer from ${cheapest.id}`, () => this.plain(cheapest, request(cheapest, 'Reply with the word OK.'), opts))];
    const step = await this.step('list of models', () => (this.adapter as unknown as OpenAiFormatAdapter).listModels(opts), (e) => e.kind !== 'bad_key' && e.kind !== 'no_credit' && e.kind !== 'timeout' && (e.detail.status ?? 500) < 500);
    return [step];
  }

  private async plain(model: ModelInfo, req: ChatRequest, opts: CallOptions) {
    const r = await this.adapter.chat(req, model, opts);
    this.charge(model, r.usage);
    const message = r.choices[0]?.message;
    if (!message) throw new Error('The answer is empty');
    return message;
  }
  private async stream(model: ModelInfo, opts: CallOptions): Promise<void> {
    let usage: Usage | undefined;
    // The adapter fails by itself when a stream ends without usage.
    for await (const c of this.adapter.chatStream(request(model, 'Reply with the word OK.'), model, opts)) usage = c.usage ?? usage;
    if (usage) this.charge(model, usage);
  }
  private charge(model: ModelInfo, usage: Usage): void {
    chargePlatform(this.s, { traceId: this.traceId }, { provider: this.p.id, model: model.id, usage, estimated: false, open: false }, 'check');
  }

  /** `harmless`: a failure that says nothing about the key, for providers without a list of models. */
  private async step(name: string, run: () => Promise<unknown>, harmless: (e: ProviderError) => boolean = () => false): Promise<CheckStep> {
    try {
      await run();
      return { step: name, ok: true, detail: 'Passed' };
    } catch (e) {
      if (e instanceof ProviderError && harmless(e)) return { step: name, ok: true, detail: 'This provider has no list of models, so the key is tested together with the first model' };
      return fail(name, explain(e));
    }
  }
}

const fail = (step: string, detail: string): CheckStep => ({ step, ok: false, detail });

function parseObject(text: string, problem: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text.replace(/^\s*```(?:json)?|```\s*$/g, ''));
    if (v && typeof v === 'object') return v as Record<string, unknown>;
  } catch {
    // Falls through to the plain words.
  }
  throw new Error(problem);
}

function explain(e: unknown): string {
  const message = (e as Error).message.slice(0, 300);
  if (!(e instanceof ProviderError)) return message;
  if (e.kind === 'bad_key') return 'The provider does not accept this key';
  if (e.kind === 'no_credit') return `The account has no credit: ${message}`;
  if (e.kind === 'model_missing') return `The provider does not know this model: ${message}`;
  if (e.kind === 'caller' && message.includes('reasoning_effort')) return `The provider refused the request. Edit the model and tick "Switch reasoning off", then check again. It said: ${message}`;
  if (e.kind === 'caller' && message.includes('tool_choice')) return `The provider refused the request. Edit the model and untick "A tool call can be forced", then check again. It said: ${message}`;
  if (e.kind === 'caller') return `The provider refused the request: ${message}`;
  return message;
}
