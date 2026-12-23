import { createClickHouse, getTrace, type TraceRow, type TraceSpan } from '@tomato/analytics';
import { envStr } from '@tomato/shared';
import OpenAI from 'openai';
import { expect } from 'vitest';

/** The running system. Start it first: docker compose, or scripts/native (see README). */
export const GATEWAY = envStr('GATEWAY_URL', 'http://127.0.0.1:8080').replace(/\/$/, '');
export const GATEWAY_2 = envStr('GATEWAY_URL_2', 'http://127.0.0.1:8081').replace(/\/$/, '');
export const ADMIN = envStr('ADMIN_URL', 'http://127.0.0.1:3000').replace(/\/$/, '');
export const AGENT = envStr('REFUND_AGENT_URL', 'http://127.0.0.1:3001').replace(/\/$/, '');
export const STANDIN = envStr('STANDIN_URL', 'http://127.0.0.1:9100').replace(/\/$/, '');
export const ch = createClickHouse();
export const KEYS = {
  refundAgent: envStr('REFUND_AGENT_API_KEY'), search: envStr('SEARCH_API_KEY'), marketing: envStr('MARKETING_API_KEY'), evalRunner: envStr('EVAL_RUNNER_API_KEY'),
};

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const uid = (): string => Math.random().toString(36).slice(2, 10);

/** Polls until `fn` returns something truthy. Asynchronous parts of the system need a moment. */
export async function eventually<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for: ${what}${last ? ` (${(last as Error).message})` : ''}`);
}

// ---------- gateway ----------

export async function hookTeam(body?: { rpm?: number; budget_inr?: number; blocked_topics?: string[] }, base = GATEWAY): Promise<string> {
  const res = await fetch(`${base}/api/eval/team`, { method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  expect(res.status).toBe(200);
  const { api_key } = (await res.json()) as { api_key: string };
  expect(api_key).toMatch(/^tmt_/);
  return api_key;
}

export const client = (apiKey: string, base = GATEWAY, headers: Record<string, string> = {}): OpenAI =>
  new OpenAI({ apiKey, baseURL: `${base}/v1`, maxRetries: 0, defaultHeaders: headers });

// biome-ignore lint/suspicious/noExplicitAny: answers and errors have different shapes and the tests assert on them
export type Json = any;
export interface Reply {
  status: number;
  headers: Headers;
  body: Json;
  ms: number;
}
export async function chat(key: string, body: object, headers: Record<string, string> = {}, base = GATEWAY): Promise<Reply> {
  const started = performance.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'auto', ...body }),
  });
  const text = await res.text();
  const body_ = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  return { status: res.status, headers: res.headers, body: body_, ms: performance.now() - started };
}
export const ask = (key: string, content: string, over: object = {}, headers: Record<string, string> = {}, base = GATEWAY): Promise<Reply> =>
  chat(key, { messages: [{ role: 'user', content }], ...over }, headers, base);

export const sseEvents = (text: string): Json[] =>
  text.split('\n\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));

export const chaos = (provider: string) => ({ 'X-Tomato-Chaos': `fail-provider=${provider}` });
export const WEATHER = {
  type: 'function' as const,
  function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
};

// ---------- provider stand-in ----------

export const fault = async (f: object): Promise<void> => {
  const r = await fetch(`${STANDIN}/_control`, { method: 'POST', body: JSON.stringify(f) });
  expect(r.status).toBe(200);
};
export const clearFaults = async (): Promise<void> => void (await fetch(`${STANDIN}/_control`, { method: 'DELETE' }));
/** What the "providers" really received: the proof for redaction and for allowed fields. */
export const providerRequests = async (): Promise<Json[]> => ((await (await fetch(`${STANDIN}/_requests?limit=500`)).json()) as { requests: Json[] }).requests;
export const forgetRequests = async (): Promise<void> => void (await fetch(`${STANDIN}/_requests`, { method: 'DELETE' }));

// ---------- traces ----------

export const traceOf = (r: Reply | string): Promise<{ requests: TraceRow[]; spans: TraceSpan[] }> => {
  const id = typeof r === 'string' ? r : (r.headers.get('x-tomato-trace-id') as string);
  return eventually(async () => {
    const t = await getTrace(ch, id);
    // Requests, spans and payloads are three inserts, one after the other.
    return t.requests.length > 0 && t.spans.length > 0 && t;
  }, `trace ${id}`, 15_000);
};

// ---------- admin ----------

export async function adminClient(role: 'admin' | 'editor' | 'viewer' = 'admin') {
  const password = envStr(`SEED_${role.toUpperCase()}_PASSWORD`, `${role}-local-only`);
  const login = await fetch(`${ADMIN}/api/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${role}@tomato.test`, password }),
  });
  if (!login.ok) throw new Error(`admin login failed: ${login.status} ${await login.text()}`);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
  return async (method: string, path: string, body?: object): Promise<{ status: number; body: Json }> => {
    const r = await fetch(`${ADMIN}/api/admin${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
}
export type AdminClient = Awaited<ReturnType<typeof adminClient>>;

/** A normal team made by an admin, with a key. */
export async function adminTeam(admin: AdminClient, over: object = {}): Promise<{ id: string; key: string; name: string }> {
  const name = `e2e-${uid()}`;
  const made = await admin('POST', '/teams', { name, rpm: 1000, ...over });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  return { id: made.body.team.id, key: made.body.api_key, name };
}
