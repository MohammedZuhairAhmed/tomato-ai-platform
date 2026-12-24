/**
 * A small test against the real OpenAI and Anthropic. It costs money: about 90 short calls, a few rupees.
 *
 *   MAX_INR=20 pnpm real
 *
 * Needs USE_STANDIN=false and your keys in .env, and a gateway that was started with them. MAX_INR is the budget
 * of the team it uses, so our own gateway stops it there. Set a spending limit at both providers as well.
 * Docs: README, "With real providers". DRY_RUN=true tries the script itself against the stand-in.
 *
 * What only real providers can show: do they accept what we send, do placeholders survive a real model, how close
 * are questions that mean the same, how long is the wait, and are the tokens we charge the tokens they count.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createClickHouse, getTrace, type TraceSpan } from '@tomato/analytics';
import { createDb, createTeam, SYSTEM, sql } from '@tomato/db';
import { EMBEDDING_MODEL, envBool, envNum, envStr, MODELS, mcToInr, newUlid } from '@tomato/shared';

const GATEWAY = envStr('GATEWAY_URL', 'http://127.0.0.1:8080');
const MAX_INR = envNum('MAX_INR', 20);
const DRY = envBool('DRY_RUN');
const TARGET_MS = 50;
const standin = process.env.USE_STANDIN === 'true' || /^USE_STANDIN="?true"?\s*$/m.test(readFileSync('.env', 'utf8'));
if (standin !== DRY) {
  console.error(DRY ? 'DRY_RUN is for USE_STANDIN=true.' : 'USE_STANDIN is true, so no real provider would be called. See README, "With real providers".');
  process.exit(2);
}

const { db, pool } = createDb({ name: 'real', max: 2 });
const ch = createClickHouse();
const { team, apiKey } = await createTeam(
  db,
  {
    name: `real-test-${Date.now().toString(36)}`, routing: { default: 'cheapest', routes: {} }, rpm: 300, createdViaEvalHook: true, expiresAt: new Date(Date.now() + 86_400_000),
    budgets: [{ period: 'monthly', limitInr: MAX_INR, limitTokens: null }, { period: 'daily', limitInr: MAX_INR, limitTokens: null }],
  },
  SYSTEM,
);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const percentile = (v: number[], p: number): number => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] ?? Number.NaN;
const CHEAP = MODELS.filter((m) => m.provider !== 'mock' && m.usd.output < 1);
const results: { check: string; ok: boolean; note: string }[] = [];
const check = (name: string, ok: boolean, note = ''): void => {
  results.push({ check: name, ok, note });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${note ? `   ${note}` : ''}`);
};

interface Answer {
  status: number;
  error: string;
  text: string;
  tool: string;
  usage: { prompt_tokens: number; completion_tokens: number } | null;
  done: boolean;
  ttfb: number;
  trace: string;
  provider: string;
  fallback: boolean;
  cache: string;
}
const all: Answer[] = [];
interface Chunk {
  choices?: { delta?: { content?: string | null; tool_calls?: { function?: { arguments?: string } }[] } }[];
  usage?: Answer['usage'];
}
async function ask(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Answer> {
  const started = performance.now();
  const r = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
  });
  const a: Answer = {
    status: r.status, error: '', text: '', tool: '', usage: null, done: false, ttfb: 0, trace: r.headers.get('x-tomato-trace-id') ?? '',
    provider: r.headers.get('x-tomato-provider') ?? '', fallback: r.headers.get('x-tomato-fallback') === 'true', cache: r.headers.get('x-tomato-cache') ?? '',
  };
  let raw = '';
  const decoder = new TextDecoder();
  for await (const part of r.body as unknown as AsyncIterable<Uint8Array>) {
    a.ttfb ||= performance.now() - started;
    raw += decoder.decode(part, { stream: true });
  }
  if (r.headers.get('content-type')?.includes('event-stream')) {
    for (const line of raw.split('\n').filter((l) => l.startsWith('data: '))) {
      if (line === 'data: [DONE]') a.done = true;
      else {
        const c = JSON.parse(line.slice(6)) as Chunk & { error?: { code: string; message: string } };
        if (c.error) a.error = `${c.error.code}: ${c.error.message}`;
        a.text += c.choices?.[0]?.delta?.content ?? '';
        a.tool += c.choices?.[0]?.delta?.tool_calls?.map((t) => t.function?.arguments ?? '').join('') ?? '';
        a.usage = c.usage ?? a.usage;
      }
    }
  } else {
    const j = JSON.parse(raw) as { error?: { code: string; message: string }; choices?: { message: { content: string | null; tool_calls?: { function: { arguments: string } }[] } }[]; usage?: Answer['usage'] };
    a.error = j.error ? `${j.error.code}: ${j.error.message}` : '';
    a.text = j.choices?.[0]?.message.content ?? '';
    a.tool = j.choices?.[0]?.message.tool_calls?.[0]?.function.arguments ?? '';
    a.usage = j.usage ?? null;
    a.done = true;
  }
  all.push(a);
  return a;
}
const user = (content: string, system?: string) => ({ messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content }] });
const why = (a: Answer): string => (a.error ? `${a.status} ${a.error}  (pnpm trace ${a.trace})` : '');
/** Traces arrive a second or two after the answer. */
async function spansOf(a: Answer, enough: (s: TraceSpan[]) => boolean): Promise<TraceSpan[]> {
  let spans: TraceSpan[] = [];
  for (let i = 0; i < 40; i++) {
    spans = (await getTrace(ch, a.trace)).spans;
    if (enough(spans)) break;
    await sleep(500);
  }
  return spans;
}
const root = (s: TraceSpan[]): boolean => s.some((x) => x.name === 'gateway.request' && x.input);

console.log(DRY ? 'DRY RUN against the stand-in: the results say nothing about real providers.\n' : `Real providers, at most ₹${MAX_INR} of play budget for the team ${team.name}.\n`);

const TOOLS = [{ type: 'function', function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
const SCHEMA = { type: 'json_schema', json_schema: { name: 'order', schema: { type: 'object', properties: { city: { type: 'string' }, items: { type: 'integer' } }, required: ['city', 'items'], additionalProperties: false } } };
const json = (s: string): Record<string, unknown> => {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
};

for (const m of MODELS.filter((x) => x.provider !== 'mock')) {
  console.log(m.id);
  // Its own provider answered. After a fallback the other one would have, and the test would prove nothing.
  const own = (a: Answer): boolean => a.status === 200 && a.provider === m.provider && !a.fallback && !a.error;
  const plain = await ask({ model: m.id, ...user(`In one short sentence: why do people order food at home? ${newUlid()}`) });
  check('plain answer, with its token count', own(plain) && plain.text.length > 10 && (plain.usage?.completion_tokens ?? 0) > 0, why(plain));
  const stream = await ask({ model: m.id, stream: true, stream_options: { include_usage: true }, ...user(`Write about 60 words about a rainy evening. ${newUlid()}`) });
  check('stream, with its token count', own(stream) && stream.done && stream.text.length > 100 && (stream.usage?.completion_tokens ?? 0) > 0, why(stream) || `first text after ${stream.ttfb.toFixed(0)} ms`);
  const tool = await ask({ model: m.id, tools: TOOLS, ...user('What is the weather in Pune right now? Use the tool.') });
  check('tool call', own(tool) && /pune/i.test(String(json(tool.tool).city)), why(tool) || tool.tool);
  const toolStream = await ask({ model: m.id, stream: true, tools: TOOLS, ...user('What is the weather in Nagpur right now? Use the tool.') });
  check('tool call in a stream', own(toolStream) && /nagpur/i.test(String(json(toolStream.tool).city)), why(toolStream) || toolStream.tool);
  const schema = await ask({ model: m.id, response_format: SCHEMA, ...user(`Three parcels go to Kochi. Fill in the order. ${newUlid()}`) });
  check('answer in a JSON schema', own(schema) && (DRY ? typeof json(schema.text).items === 'number' : json(schema.text).items === 3), why(schema) || schema.text.slice(0, 80));
}

console.log('Personal data');
const PHONE = '98765 43210';
const MAIL = 'asha.k@example.com';
for (const m of CHEAP) {
  for (const stream of [false, true]) {
    const a = await ask({ model: m.id, stream, temperature: 0.7, ...user(`Repeat this sentence word for word, and nothing else: Please call me on ${PHONE} or write to ${MAIL}.`) });
    const stored = JSON.stringify(await spansOf(a, root));
    check(`${m.id}${stream ? ', stream' : ''}: the model kept the placeholders, the caller sees the real values`, a.text.includes(PHONE) && a.text.includes(MAIL) && !/\[(PHONE|EMAIL)/.test(a.text), why(a) || a.text.slice(0, 90));
    check(`${m.id}${stream ? ', stream' : ''}: nothing of it in the trace`, stored.includes('[PHONE_1]') && !stored.includes(PHONE) && !stored.includes(MAIL));
  }
}

console.log('When a provider fails');
for (const p of ['openai', 'anthropic']) {
  const a = await ask({ model: 'auto', stream: true, temperature: 0.7, ...user(`Say good evening. ${newUlid()}`) }, { 'x-tomato-chaos': `fail-provider=${p}` });
  check(`without ${p}, the other one answers`, a.status === 200 && a.done && a.provider !== p && a.text.length > 0, why(a) || a.provider);
}

console.log('Cache: how close are questions that mean the same?');
const PAIRS: [same: boolean, string, string][] = [
  [true, 'How do I cancel an order that I placed by mistake?', 'I ordered something by mistake, how can I cancel it?'],
  [true, 'What should I do if my food arrives cold?', 'My food was cold when it arrived, what can I do?'],
  [true, 'How long does a refund take to reach my account?', 'When will the refund be in my account?'],
  [true, 'Can I change the delivery address after ordering?', 'Is it possible to change the delivery address once I have ordered?'],
  [true, 'Which vegetables grow well in winter in Pune?', 'What vegetables grow well in Pune during winter?'],
  [true, 'How can I contact the delivery partner about my parcel?', 'How do I get in touch with the delivery partner about my parcel?'],
  [false, 'How do I cancel an order that I placed by mistake?', 'How do I repeat an order that I placed last week?'],
  [false, 'What should I do if my food arrives cold?', 'What should I do if my food never arrives?'],
  [false, 'How long does a refund take to reach my account?', 'How long does a payment take to leave my account?'],
  [false, 'Can I change the delivery address after ordering?', 'Can I change the payment method after ordering?'],
  [false, 'Which vegetables grow well in winter in Pune?', 'Which vegetables grow well in winter in Delhi?'],
  [false, 'How can I contact the delivery partner about my parcel?', 'How can I rate the delivery partner for my parcel?'],
];
const pairs = await Promise.all(
  PAIRS.map(async ([same, one, two], i) => {
    await sleep(i * 400);
    // A system text of its own per pair, so that a question only meets its partner.
    const system = `You answer questions of customers in one short sentence. Test ${newUlid()}.`;
    const first = await ask({ model: CHEAP[0]?.id, ...user(one, system) });
    await sleep(3000);
    const second = await ask({ model: CHEAP[0]?.id, ...user(two, system) });
    const spans = await spansOf(second, root);
    const embedding = [...(await spansOf(first, root)), ...spans].filter((s) => s.name === 'cache.embed');
    return { same, two, similarity: Number(spans.find((s) => s.name === 'cache.lookup')?.attributes['tomato.cache_similarity'] ?? Number.NaN), hit: second.cache === 'hit', embedding };
  }),
);
// Questions with different numbers, negations or the like are never compared, however close they are.
const compared = pairs.filter((p) => Number.isFinite(p.similarity)).toSorted((a, b) => b.similarity - a.similarity);
for (const p of [...compared, ...pairs.filter((x) => !compared.includes(x))]) console.log(`  ${Number.isFinite(p.similarity) ? p.similarity.toFixed(3) : 'not compared'}  ${p.same ? 'same meaning ' : 'different    '}  ${p.hit ? 'hit ' : 'miss'}  ${p.two}`);
const embeddings = pairs.flatMap((p) => p.embedding);
const late = embeddings.filter((s) => s.status === 'error').length;
const [lowSame, highOther] = [Math.min(...compared.filter((p) => p.same).map((p) => p.similarity)), Math.max(...compared.filter((p) => !p.same).map((p) => p.similarity))];
check('no question got the answer to a different one', pairs.every((p) => p.same || !p.hit));
check('an embedding arrives within its limit (EMBEDDING_TIMEOUT_MS)', late <= embeddings.length * 0.1, `${late} of ${embeddings.length} too late or failed, usually ${percentile(embeddings.map((s) => s.duration_ms), 0.5).toFixed(0)} ms`);
if (Number.isFinite(lowSame) && Number.isFinite(highOther)) {
  console.log(`  Of the ${compared.length} pairs that were compared, same meaning: ${lowSame.toFixed(3)} at the lowest. Different: ${highOther.toFixed(3)} at the highest. The threshold is ${team.cache.threshold}.`);
  console.log(highOther < lowSame ? '  A threshold between the two would separate these questions.' : '  No threshold separates them. It has to stay above the highest "different" one, and some repeated questions will miss.');
} else console.log('  Too few pairs were compared to say anything about the threshold. Did the embeddings arrive in time?');

console.log('Speed: 40 streams, 10 at a time');
const speed: Answer[] = [];
let next = 0;
await Promise.all(Array.from({ length: 10 }, async () => {
  while (next < 40) speed.push(await ask({ model: CHEAP[next++ % CHEAP.length]?.id, stream: true, temperature: 0.7, ...user(`Write about 80 words about delivery in the monsoon. ${newUlid()}`) }));
}));
const failed = speed.filter((a) => a.status !== 200 || !a.done || a.error);
check('all 40 are complete', failed.length === 0, failed[0] ? why(failed[0]) : '');
for (const p of ['openai', 'anthropic']) {
  const t = speed.filter((a) => a.provider === p && a.done).map((a) => a.ttfb);
  console.log(`  ${p.padEnd(10)} ${t.length} streams, first text after ${percentile(t, 0.5).toFixed(0)} ms, ${percentile(t, 0.95).toFixed(0)} ms at p95`);
}

// Everything has to be stored before it is added up.
interface Total {
  model: string;
  n: number;
  tokens_in: number;
  tokens_out: number;
  cost_mc: number;
  estimated: number;
}
const query = async <T>(q: string, params: Record<string, unknown>): Promise<T[]> => (await ch.query({ query: q, query_params: params, format: 'JSONEachRow' })).json<T>();
let seen = 0;
for (let i = 0; i < 30 && seen < all.length; i++) {
  await sleep(1000);
  seen = Number((await query<{ n: number }>('SELECT count() AS n FROM requests FINAL WHERE team_id = {t:String}', { t: team.id }))[0]?.n);
}
const [o] = await query<{ p50: number; p95: number }>('SELECT quantile(0.5)(overhead_ms) AS p50, quantile(0.95)(overhead_ms) AS p95 FROM requests FINAL WHERE trace_id IN {ids:Array(String)}', { ids: speed.map((a) => a.trace) });
check(`the gateway adds less than ${TARGET_MS} ms at p95`, (o?.p95 ?? 99) < TARGET_MS, `${o?.p50.toFixed(1)} ms usually, ${o?.p95.toFixed(1)} ms at p95`);

console.log('Tokens and money');
const totals = await query<Total>(`SELECT model, count() AS n, sum(tokens_in) AS tokens_in, sum(tokens_out) AS tokens_out, sum(cost_mc) AS cost_mc, countIf(usage_estimated) AS estimated FROM requests FINAL WHERE team_id = {t:String} AND cache != 'hit' AND model != '' GROUP BY model ORDER BY model`, { t: team.id });
for (const t of totals) console.log(`  ${t.model.padEnd(20)} ${String(t.n).padStart(4)} answers  ${String(t.tokens_in).padStart(7)} tokens in  ${String(t.tokens_out).padStart(7)} out  ₹${mcToInr(Number(t.cost_mc)).toFixed(3)}`);
check('every token count came from the provider, none was guessed', totals.every((t) => Number(t.estimated) === 0));
let missing: string[] = [];
let charged = 0;
const paid = all.filter((a) => a.status === 200 && a.cache !== 'hit');
for (let i = 0; i < 20; i++) {
  const { rows } = await db.execute<{ trace_id: string; model: string; mc: string }>(sql`
    select trace_id, model, -sum(amount_mc) as mc from ledger_entries where team_id = ${team.id} and kind = 'usage' and ts >= now() - interval '1 day' group by trace_id, model`);
  const answers = new Set(rows.filter((r) => r.model !== EMBEDDING_MODEL.id).map((r) => r.trace_id));
  missing = paid.filter((a) => !answers.has(a.trace)).map((a) => a.trace);
  charged = rows.reduce((sum, r) => sum + Number(r.mc), 0);
  if (missing.length === 0) break;
  await sleep(1000);
}
check('every answer is in the ledger', missing.length === 0, missing[0] ? `${missing.length} missing, e.g. pnpm trace ${missing[0]}` : `₹${mcToInr(charged).toFixed(2)} for ${paid.length} answers`);
if (!DRY) console.log('  Now compare the tokens per model with the usage pages of OpenAI and Anthropic for today. They can take some minutes, and they are what you pay.');

const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length} passed, ${bad.length} failed`);
mkdirSync('reports', { recursive: true });
writeFileSync('reports/real.json', JSON.stringify({ at: new Date().toISOString(), dry_run: DRY, results, pairs: pairs.map(({ embedding: _e, ...p }) => p), threshold: team.cache.threshold, overhead: o, totals, charged_inr: mcToInr(charged) }, null, 2));
await Promise.allSettled([ch.close(), pool.end()]);
process.exit(bad.length ? 1 : 0);
