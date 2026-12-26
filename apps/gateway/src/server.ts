import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ApiError, incomingTrace, newUlid, POLICIES } from '@tomato/shared';
import { type RequestContext, Tracer } from './context.ts';
import { createEvalTeam } from './hooks.ts';
import { log } from './logger.ts';
import { register } from './metrics.ts';
import { spansFromOtlp } from './otlp.ts';
import { chatCompletions } from './pipeline.ts';
import { checkProvider } from './provider-check.ts';
import { catalogueOf, type Services } from './services.ts';
import { settings } from './settings.ts';
import { authenticate } from './steps/auth.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** For everything but chat completions, which make their own context. */
    traceId: string;
  }
}

const traceOf = (req: FastifyRequest): string => {
  const h = req.headers as Record<string, string | undefined>;
  req.traceId ||= incomingTrace({ traceparent: h.traceparent, requestId: h['x-request-id'] }).traceId;
  return req.traceId;
};

/** Refusals outside the chat pipeline: other routes, bodies that are too large or not JSON, a gateway that is starting. */
function refuse(req: FastifyRequest, reply: FastifyReply, e: ApiError): FastifyReply {
  const trace_id = traceOf(req);
  log[e.status >= 500 ? 'error' : 'warn']({ trace_id, status: e.status, code: e.code, reason: e.message, method: req.method, path: req.url.split('?')[0] }, 'request failed');
  if (e.retryAfterS) reply.header('retry-after', String(e.retryAfterS));
  return reply.code(e.status).send(e.toBody(trace_id));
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
  app.setErrorHandler((e: FastifyError | ApiError, req, reply) => {
    if (e instanceof ApiError) return refuse(req, reply, e);
    if (e.statusCode === 413) return refuse(req, reply, new ApiError('request_too_large', `The request body is larger than ${settings.bodyLimitBytes} bytes`));
    if (e.statusCode && e.statusCode < 500) return refuse(req, reply, new ApiError('invalid_request', e.message));
    log.error({ err: e, trace_id: traceOf(req) }, 'unexpected error');
    return refuse(req, reply, new ApiError('internal_error', 'Something went wrong in the gateway.'));
  });
  app.setNotFoundHandler((req, reply) => refuse(req, reply, new ApiError('not_found', `There is no ${req.method} ${req.url.split('?')[0]}`)));

  app.decorateRequest('traceId', '');
  app.addHook('onSend', async (req, reply) => {
    if (/^\/(v1|api)\//.test(req.url)) reply.headers({ 'x-tomato-trace-id': traceOf(req), 'x-request-id': traceOf(req) });
  });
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
    const catalogue = catalogueOf(s);
    const card = s.config.card();
    const names = [
      { id: 'auto', owned_by: 'tomato' },
      ...[...POLICIES, ...Object.keys(team.routing.routes)].map((id) => ({ id, owned_by: 'tomato' })),
      ...catalogue.policyModels.filter((m) => s.credentials.configured(m.provider) && catalogue.mayUse(team.allowed_providers, m.provider) && card.models[m.id]).map((m) => ({ id: m.id, owned_by: m.provider })),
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
    app.get('/api/eval/providers', async () => ({ providers: catalogueOf(s).openProviders }));
  }

  // Not reachable from outside: Caddy passes on /v1, /api/eval and /healthz only.
  app.post('/internal/provider-check', (req) => checkProvider(s, req.headers['x-internal-token'], req.body, traceOf(req)));

  app.get('/healthz', async () => ({ ok: true }));
  /** Ready means: configuration is loaded and this gateway is not shutting down. */
  app.get('/readyz', async (_req, reply) => reply.code(state.ready ? 200 : 503).send({ ready: state.ready, redis: s.breakers.redisUp, kafka: s.events.connected, spool: s.events.spool.depth }));
  app.get('/metrics', async (_req, reply) => reply.header('content-type', register.contentType).send(await register.metrics()));
  return app;
}
