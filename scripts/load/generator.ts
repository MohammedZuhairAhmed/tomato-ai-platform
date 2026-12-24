/**
 * Sends requests at a fixed pace, in a process of its own. Started by run.ts, never by hand.
 *
 * The pace does not depend on the answers: a slow system gets the next request at the same time as a fast
 * one, as with real users. A test that waits for each answer hides exactly the moments that matter.
 */
import { performance } from 'node:perf_hooks';
import { Agent, request } from 'undici';

export type Kind = 'stream' | 'short' | 'tool';
export interface TeamKey {
  key: string;
  /** Results are reported per group, e.g. "quiet" and "noisy". */
  group: string;
  /** Share of the traffic. */
  weight: number;
}
export interface Plan {
  target: string;
  /** What part of the traffic this process sends, e.g. 1 of 2. */
  share: number;
  startAt: number;
  phases: { rps: number; seconds: number }[];
  teams: TeamKey[];
  /** Everything short, plain and new. For tests about limits, where the content does not matter. */
  simple: boolean;
}
export interface Sample {
  /** Milliseconds since startAt when it was sent. */
  at: number;
  group: string;
  kind: Kind;
  status: number;
  /** Error code of an error, 'cut' for a stream without its end, 'network' when there was no answer. */
  code: string;
  ttfb: number;
  total: number;
  hit: boolean;
  retryAfter: boolean;
  trace: string;
  bytes: number;
}
export type Message = { samples: Sample[] } | { done: true; busy: number; late: number };

const words = 'the customer asked about a late parcel and we looked at the route the driver took through the city before the rain began so the support team wrote a note for the shop owner who wanted to know when the kitchen would open again'.split(' ');
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)] as T;
const letters = (n: number): string => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const text = (tokens: number): string => Array.from({ length: Math.floor(tokens * 0.8) }, () => pick(words)).join(' ');
/** Made once: building 8,000 tokens for every request would measure this program and not the gateway. */
const CONTEXT = { medium: Array.from({ length: 20 }, () => text(1000)), large: Array.from({ length: 5 }, () => text(8000)) };
const POOL = Array.from({ length: 25 }, (_, i) => `How do we handle a late delivery in district ${i} when the shop is already closed for the day?`);
const TOOLS = [{ type: 'function', function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];

/** 70% streams, 20% short answers, 10% tool calls. 30% repeated questions, 10% with a phone number, mostly small prompts. */
function body(simple: boolean): { kind: Kind; json: object } {
  if (simple) return { kind: 'short', json: { model: 'auto', max_tokens: 8, temperature: 0.7, messages: [{ role: 'user', content: `Say hello to ${letters(8)}` }] } };
  const model = Math.random() < 0.5 ? 'gpt-6-luna' : 'claude-haiku-5-5';
  const r = Math.random();
  if (r < 0.1) return { kind: 'tool', json: { model, stream: true, tools: TOOLS, messages: [{ role: 'user', content: `What is the weather in ${letters(7)}?` }] } };
  const size = Math.random();
  const what = Math.random();
  const system = what < 0.3 || size < 0.6 ? 'You answer questions of delivery partners.' : size < 0.93 ? pick(CONTEXT.medium) : pick(CONTEXT.large);
  const question = what < 0.3 ? pick(POOL) : what < 0.4 ? `Call ${6 + Math.floor(Math.random() * 4)}${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')} about parcel ${letters(8)} please` : `Write 100 words about delivery question ${letters(8)} ${letters(8)}`;
  const messages = [{ role: 'system', content: system }, { role: 'user', content: question }];
  return r < 0.3 ? { kind: 'short', json: { model, max_tokens: 8, messages } } : { kind: 'stream', json: { model, stream: true, messages } };
}

process.on('message', (plan: Plan) => void run(plan));

async function run(plan: Plan): Promise<void> {
  const dispatcher = new Agent({ connections: 4000, pipelining: 1, connect: { timeout: 10_000 } });
  let out: Sample[] = [];
  const flush = (): void => {
    if (out.length) process.send?.({ samples: out } satisfies Message);
    out = [];
  };
  const timer = setInterval(flush, 500);
  const weights = plan.teams.reduce((sum, t) => sum + t.weight, 0);
  const team = (): TeamKey => {
    let r = Math.random() * weights;
    return plan.teams.find((t) => (r -= t.weight) < 0) ?? (plan.teams[0] as TeamKey);
  };

  const one = async (): Promise<void> => {
    const { key, group } = team();
    const { kind, json } = body(plan.simple);
    const at = Date.now() - plan.startAt;
    const started = performance.now();
    const s: Sample = { at, group, kind, status: 0, code: '', ttfb: 0, total: 0, hit: false, retryAfter: false, trace: '', bytes: 0 };
    try {
      const res = await request(`${plan.target}/v1/chat/completions`, {
        method: 'POST', dispatcher, headersTimeout: 60_000, bodyTimeout: 60_000, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(json),
      });
      s.status = res.statusCode;
      s.trace = String(res.headers['x-tomato-trace-id'] ?? '');
      s.hit = res.headers['x-tomato-cache'] === 'hit';
      s.retryAfter = res.headers['retry-after'] !== undefined;
      let tail = '';
      for await (const chunk of res.body as AsyncIterable<Buffer>) {
        s.ttfb ||= performance.now() - started;
        s.bytes += chunk.length;
        tail = (tail + chunk.toString('latin1')).slice(-400);
      }
      if (s.status !== 200) s.code = /"code":"(\w+)"/.exec(tail)?.[1] ?? 'no code';
      else if (kind !== 'short' && !tail.includes('[DONE]')) s.code = /"code":"(\w+)"/.exec(tail)?.[1] ?? 'cut';
    } catch {
      s.code = s.status ? 'cut' : 'network';
    }
    s.total = performance.now() - started;
    out.push(s);
  };

  const open = new Set<Promise<void>>();
  const before = performance.eventLoopUtilization();
  let late = 0;
  await new Promise((r) => setTimeout(r, plan.startAt - Date.now()));
  let from = plan.startAt;
  for (const { rps, seconds } of plan.phases) {
    const total = Math.round(rps * plan.share * seconds);
    for (let sent = 0; sent < total; ) {
      const due = Math.min(total, Math.floor(((Date.now() - from) / 1000) * rps * plan.share) + 1);
      for (; sent < due; sent++) {
        const p: Promise<void> = one().finally(() => open.delete(p));
        open.add(p);
      }
      const next = from + (sent * 1000) / (rps * plan.share);
      late = Math.max(late, Date.now() - next);
      await new Promise((r) => setTimeout(r, Math.max(1, next - Date.now())));
    }
    from += seconds * 1000;
    await new Promise((r) => setTimeout(r, from - Date.now()));
  }
  const busy = performance.eventLoopUtilization(before).utilization;
  await Promise.all(open);
  clearInterval(timer);
  flush();
  process.send?.({ done: true, busy, late } satisfies Message, () => process.exit(0));
}
