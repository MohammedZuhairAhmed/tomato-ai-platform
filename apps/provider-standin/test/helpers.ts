import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { createStandin } from '../src/server.ts';

export async function startStandin() {
  const server = createStandin({ ttfbMs: 0, chunkMs: 0 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'content-type': 'application/json' };
  return {
    url,
    openai: (apiKey = 'sk-test-openai-0001') => new OpenAI({ apiKey, baseURL: `${url}/openai/v1`, maxRetries: 0 }),
    claude: (apiKey = 'sk-ant-test-0001') => new Anthropic({ apiKey, authToken: null, baseURL: `${url}/anthropic`, maxRetries: 0 }),
    control: async (body: object) => {
      const res = await fetch(`${url}/_control`, { method: 'POST', body: JSON.stringify(body), headers: json });
      if (!res.ok) throw new Error(await res.text());
    },
    reset: async () => {
      await fetch(`${url}/_control`, { method: 'DELETE' });
      await fetch(`${url}/_requests`, { method: 'DELETE' });
    },
    requests: async (query = '') => ((await (await fetch(`${url}/_requests${query}`)).json()) as { requests: Record<string, any>[] }).requests,
    postOpenai: (body: object) => fetch(`${url}/openai/v1/chat/completions`, { method: 'POST', body: JSON.stringify(body), headers: { ...json, authorization: 'Bearer sk-raw' } }),
    postClaude: (body: object, headers: Record<string, string> = {}) =>
      fetch(`${url}/anthropic/v1/messages`, { method: 'POST', body: JSON.stringify(body), headers: { ...json, 'x-api-key': 'sk-ant-raw', 'anthropic-version': '2023-06-01', ...headers } }),
    stop: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type Standin = Awaited<ReturnType<typeof startStandin>>;

const orderId = { type: 'string', description: 'Order id' };
const object = (properties: Record<string, object>) => ({ type: 'object' as const, properties, required: Object.keys(properties), additionalProperties: false });

export const REFUND_SCHEMAS = {
  get_order: object({ order_id: orderId }),
  check_refund_eligibility: object({ order_id: orderId }),
  issue_refund: object({ order_id: orderId, amount: { type: 'number' }, reason: { type: 'string' } }),
  escalate_to_human: object({ order_id: orderId, note: { type: 'string' } }),
};
export const openaiTools = (schemas: Record<string, object>) =>
  Object.entries(schemas).map(([name, parameters]) => ({ type: 'function' as const, function: { name, description: name, parameters: parameters as Record<string, unknown> } }));
export const claudeTools = (schemas: Record<string, object>) =>
  Object.entries(schemas).map(([name, input_schema]) => ({ name, description: name, input_schema: input_schema as Anthropic.Tool.InputSchema }));
