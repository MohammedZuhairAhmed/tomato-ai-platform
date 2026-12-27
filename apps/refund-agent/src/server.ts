import { readFile } from 'node:fs/promises';
import type { Db } from '@tomato/db';
import { sha256 } from '@tomato/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type ChatEvent, handleMessage } from './chat.ts';
import type { ConversationStore } from './conversations.ts';
import { IpLimit } from './ip-limit.ts';
import { renderPage } from './page.ts';
import { loadSamples } from './samples.ts';
import type { TurnDeps } from './turn.ts';

export const MAX_MESSAGE_LENGTH = 2000;
/** Open turns in this process. The page is public, so there has to be some ceiling. */
const MAX_OPEN_TURNS = 25;
const TURN_TIMEOUT_MS = 120_000;

const chatBody = z.object({
  conversation_id: z.string().max(64).nullish(),
  message: z.string().trim().min(1, 'The message is empty').max(MAX_MESSAGE_LENGTH, `A message can have at most ${MAX_MESSAGE_LENGTH} characters`),
});

const ASSETS = { 'app.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8' } as const;
// `../public` is right both from src/ (development) and from dist/ (bundle).
const publicFile = (name: string) => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8');

export interface ServerDeps extends TurnDeps {
  db: Db;
  store: ConversationStore;
  limits?: IpLimit[];
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  // Only a proxy on a private address may set X-Forwarded-For, so a visitor cannot fake an address.
  const app = Fastify({ trustProxy: ['loopback', 'uniquelocal'], bodyLimit: 16 * 1024 });
  const limits = deps.limits ?? [new IpLimit(12, 60_000), new IpLimit(150, 24 * 3_600_000)];
  let openTurns = 0;

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  // Once: the files are part of the image.
  const version = Promise.all(Object.keys(ASSETS).map(publicFile)).then((f) => sha256(f.join('')).slice(0, 8), () => '');
  app.get('/', async (_req, reply) => {
    // The page is still useful without samples when the database is slow or down.
    const samples = await loadSamples(deps.db, deps.config.policy).catch(() => []);
    return reply.type('text/html; charset=utf-8').send(renderPage(samples, MAX_MESSAGE_LENGTH, await version));
  });

  for (const [name, type] of Object.entries(ASSETS)) {
    app.get(`/public/${name}`, async (_req, reply) => reply.type(type).header('cache-control', 'public, max-age=300').send(await publicFile(name)));
  }

  app.post('/api/chat', async (req, reply) => {
    const refuse = (status: number, code: string, message: string, retryAfterS?: number) => {
      if (retryAfterS) reply.header('retry-after', retryAfterS);
      return reply.code(status).send({ error: { code, message, retry_after_s: retryAfterS ?? null } });
    };
    const body = chatBody.safeParse(req.body);
    if (!body.success) return refuse(400, 'invalid_request', body.error.issues[0]?.message ?? 'Invalid request');
    for (const limit of limits) {
      const wait = limit.take(req.ip);
      if (wait) return refuse(429, 'too_many_messages', `You are sending messages too quickly. Please wait ${wait} seconds.`, wait);
    }
    if (openTurns >= MAX_OPEN_TURNS) return refuse(503, 'busy', 'The assistant is busy. Please try again in a few seconds.', 5);
    const id = body.data.conversation_id;
    // An unknown id means the chat expired, or the service restarted: begin a new one.
    const conversation = (id ? deps.store.get(id) : undefined) ?? deps.store.create();
    if (conversation.busy) return refuse(409, 'conversation_busy', 'Please wait for the current answer.');

    const abort = new AbortController();
    reply.raw.on('close', () => abort.abort());
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
    const emit = (e: ChatEvent) => void (reply.raw.writable && reply.raw.write(`data: ${JSON.stringify(e)}\n\n`));
    const timer = setTimeout(() => {
      emit({ type: 'error', code: 'timeout', message: 'That took too long. Please try again.', retry_after_s: null });
      abort.abort();
    }, TURN_TIMEOUT_MS);
    openTurns++;
    try {
      await handleMessage(deps, deps.store, conversation, body.data.message, emit, abort.signal);
    } finally {
      openTurns--;
      clearTimeout(timer);
      reply.raw.end();
    }
  });

  return app;
}
