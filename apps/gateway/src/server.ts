import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ApiError, MODELS, newUlid, POLICIES } from '@tomato/shared';
import { type RequestContext, Tracer } from './context.ts';
import { createEvalTeam } from './hooks.ts';
import { log } from './logger.ts';
import { register } from './metrics.ts';
import { spansFromOtlp } from './otlp.ts';
import { chatCompletions } from './pipeline.ts';
import { CHAOS_PROVIDERS } from './providers/registry.ts';
import type { Services } from './services.ts';
import { settings } from './settings.ts';
import { authenticate } from './steps/auth.ts';

function send(reply: FastifyReply, e: ApiError): FastifyReply {
  if (e.retryAfterS) reply.header('retry-after', String(e.retryAfterS));
  return reply.code(e.status).send(e.toBody());
}

/** `state.ready` turns false first during a shutdown, so the load balancer stops sending requests. */
export function buildServer(s: Services, state: { loaded: boolean; ready: boolean }): FastifyInstance {
  const app = Fastify({ bodyLimit: settings.bodyLimitBytes, trustProxy: settings.trustProxy, logger: false, forceCloseConnections: 'idle' });

  // An empty body is allowed because every field of the eval hook is optional.
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => {
    if (!body) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new ApiError('invalid_request', 'The request body is not valid JSON'));
    }
  });
  app.setErrorHandler((e: FastifyError | ApiError, _req, reply) => {
    if (e instanceof ApiError) return send(reply, e);
    if (e.statusCode === 413) return send(reply, new ApiError('request_too_large', `The request body is larger than ${settings.bodyLimitBytes} bytes`));
    if (e.statusCode && e.statusCode < 500) return send(reply, new ApiError('invalid_request', e.message));
    log.error({ err: e }, 'unexpected error');
    return send(reply, new ApiError('internal_error', 'Something went wrong in the gateway.'));
  });
  app.setNotFoundHandler((req, reply) => send(reply, new ApiError('not_found', `There is no ${req.method} ${req.url.split('?')[0]}`)));

  app.addHook('onRequest', async (req) => {
    if (!state.loaded && /^\/(v1|api)\//.test(req.url)) throw new ApiError('service_unavailable', 'This gateway is still starting.', { retryAfterS: 1 });
  });

  const teamOf = async (req: FastifyRequest): Promise<Pick<RequestContext, 'team' | 'key'>> => {
    const ctx = { tracer: new Tracer('') } as RequestContext;
    await authenticate(ctx, s, req.headers.authorization);
    return ctx;
  };

  app.post('/v1/chat/completions', (req, reply) => chatCompletions(req, reply, s));

  app.get('/v1/models', async (req) => {
    const { team } = await teamOf(req);
    const names = [
      { id: 'auto', owned_by: 'tomato' },
      ...[...POLICIES, ...Object.keys(team.routing.routes)].map((id) => ({ id, owned_by: 'tomato' })),
      ...MODELS.filter((m) => m.provider !== 'mock' && s.credentials.configured(m.provider)).map((m) => ({ id: m.id, owned_by: m.provider })),
    ];
    return { object: 'list', data: names.map((n) => ({ ...n, object: 'model', created: 0 })) };
  });

  /** Agents send their own spans here, so a chat turn and its model calls open as one tree. */
  app.post('/v1/traces', async (req) => {
    const { team, key } = await teamOf(req);
    const wait = s.localLimiter.take(`traces:${key.key_id}`, settings.tracePostsPerMinute);
    if (wait > 0) throw new ApiError('rate_limit_exceeded', 'Too many trace uploads', { retryAfterS: wait / 1000 });
    const spans = spansFromOtlp(req.body, team, s.config.detector(team));
    if (spans.length) s.events.trace({ schema_version: 1, event_id: newUlid(), summary: null, spans }, team.id);
    return { partialSuccess: {} };
  });

  if (settings.evalHooks) {
    app.post('/api/eval/team', (req) => createEvalTeam(s, req.body, req.ip));
    app.get('/api/eval/providers', async () => ({ providers: CHAOS_PROVIDERS }));
  }

  app.get('/healthz', async () => ({ ok: true }));
  /** Ready means: configuration is loaded and this gateway is not shutting down. */
  app.get('/readyz', async (_req, reply) => reply.code(state.ready ? 200 : 503).send({ ready: state.ready, redis: s.breakers.redisUp, kafka: s.events.connected, spool: s.events.spool.depth }));
  app.get('/metrics', async (_req, reply) => reply.header('content-type', register.contentType).send(await register.metrics()));
  return app;
}
