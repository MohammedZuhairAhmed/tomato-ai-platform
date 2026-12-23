/**
 * A tiny stand-in for the gateway: OpenAI-shaped answers from a rule-based "model", plus the
 * x-tomato-* headers. It records every request, so tests can check what the app really sent.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Msg { role: string; content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string }
export interface FakeRequest {
  headers: IncomingMessage['headers'];
  body: { model: string; stream?: boolean; messages: Msg[]; tools?: { function: { name: string; parameters: object } }[]; prompt_id?: string; variables?: Record<string, string>; response_format?: object; temperature?: number };
}
export interface FakeReply { status?: number; headers?: Record<string, string>; error?: { code: string; message: string }; text?: string; call?: { name: string; args: object } }
export type FakeModel = (req: FakeRequest) => FakeReply;

interface OtlpSpan { name: string; traceId: string; spanId: string; parentSpanId?: string; attributes: { key: string }[] }
export interface OtlpBody { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] }

export class FakeGateway {
  readonly requests: FakeRequest[] = [];
  readonly traces: { headers: IncomingMessage['headers']; body: OtlpBody }[] = [];
  model: FakeModel = carefulModel;
  promptVersion = 2;
  tracesStatus = 200;
  private server!: Server;
  url = '';

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const json = JSON.parse(raw || '{}');
      if (req.url === '/v1/traces') {
        this.traces.push({ headers: req.headers, body: json });
        res.writeHead(this.tracesStatus, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      const request: FakeRequest = { headers: req.headers, body: json };
      this.requests.push(request);
      const reply = this.model(request);
      const pinned = /@(\d+)$/.exec(json.prompt_id ?? '')?.[1];
      const headers = {
        'x-tomato-provider': 'fake',
        'x-tomato-fallback': 'false',
        'x-tomato-trace-id': String(req.headers.traceparent ?? '').split('-')[1] ?? '',
        ...(json.prompt_id ? { 'x-tomato-prompt-version': pinned ?? String(this.promptVersion) } : {}),
        ...reply.headers,
      };
      if (reply.error) {
        res.writeHead(reply.status ?? 500, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ error: { type: 'x', param: null, ...reply.error } }));
        return;
      }
      const base = { id: 'chatcmpl-fake', created: 1, model: json.model };
      const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } };
      const call = reply.call && { id: `call_${this.requests.length}`, type: 'function', function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) } };
      const finish = call ? 'tool_calls' : 'stop';
      if (json.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
        const chunk = (delta: object, finish_reason: string | null) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        chunk({ role: 'assistant', content: '' }, null);
        for (const word of (reply.text ?? '').split(/(?<= )/)) if (word) chunk({ content: word }, null);
        if (call) chunk({ tool_calls: [{ index: 0, ...call }] }, null);
        chunk({}, finish);
        res.end(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage })}\n\ndata: [DONE]\n\n`);
      } else {
        const message = { role: 'assistant', content: reply.text ?? null, ...(call ? { tool_calls: [call] } : {}) };
        res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish, logprobs: null }], usage }));
      }
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }
}

/** Behaves the way prompt version 2 asks: id first, then the check, then what the check says. */
export const carefulModel: FakeModel = ({ body }) => {
  const last = body.messages.at(-1) as Msg;
  if (last.role === 'tool') {
    const r = JSON.parse(last.content ?? '{}');
    const id = r.order_id;
    if (r.decision === 'eligible') return { call: { name: 'issue_refund', args: { order_id: id, amount: r.refundable_amount_inr, reason: 'customer request' } } };
    if (r.decision === 'escalate') return { call: { name: 'escalate_to_human', args: { order_id: id, note: 'high value' } } };
    if (r.decision) return { text: `I cannot refund this. ${r.reason}` };
    if (r.status === 'refunded') return { text: `Your refund of INR ${r.amount_inr} for ${id} is on its way.` };
    if (r.status === 'escalated') return { text: 'A person will decide about this order.' };
    return { text: r.message ?? 'Done.' };
  }
  const id = [...body.messages].reverse().map((m) => /ORD-\d+/.exec(m.role === 'user' ? (m.content ?? '') : '')?.[0]).find(Boolean);
  return id ? { call: { name: 'check_refund_eligibility', args: { order_id: id } } } : { text: 'Please send me your order id.' };
};
