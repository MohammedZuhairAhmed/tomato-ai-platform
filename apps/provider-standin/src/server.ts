import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { claudeFault, claudeKey, claudeMessages, claudeMissingKey, newRequestId } from './anthropic.ts';
import { claudeError, validateMessagesRequest } from './anthropic-validate.ts';
import { COMPAT_PATH, validateCompat } from './compat.ts';
import { errorOf, isListed, validateListed } from './listed.ts';
import { type Fault, FaultBoard, type Provider, type Route } from './faults.ts';
import { isObject, parseJson } from './json.ts';
import { commonHeaders, missingKey, openaiChat, openaiEmbeddings, openaiFault } from './openai.ts';
import { openaiError, validateChat, validateEmbeddings } from './openai-validate.ts';
import { PromptCache } from './prompt-cache.ts';
import { ApiError, type Pace, sendJson, wait } from './reply.ts';
import { RequestLog } from './request-log.ts';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_SLOW_MS = 3000;

export function createStandin(pace: Pace = { ttfbMs: 5, chunkMs: 1 }): Server {
  const faults = new FaultBoard();
  const log = new RequestLog();
  const cache = new PromptCache();

  async function providerCall(provider: Provider, route: Route, path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const body = parseJson(raw);
    const entry = log.add(provider, path, req.headers, body ?? raw);
    res.on('close', () => {
      if (res.headersSent) entry.status = res.statusCode;
    });
    if (raw.length > MAX_BODY_BYTES) throw provider !== 'anthropic' ? openaiError(413, 'Request body too large.') : claudeError(413, 'request_too_large', 'Request exceeds the maximum size');

    const key = provider !== 'anthropic' ? (req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? '') : claudeKey(req.headers);
    if (!key) throw provider !== 'anthropic' ? errorOf(provider, missingKey()) : claudeMissingKey();

    const model = isObject(body) ? String(body.model ?? '') : '';
    const fault = faults.take({ provider, route, key, model });
    entry.fault = fault?.mode ?? null;
    if (fault?.mode === 'timeout') return; // Never answers. The socket stays open until the client gives up.
    await wait(fault?.mode === 'slow' ? (fault.delay_ms ?? DEFAULT_SLOW_MS) : pace.ttfbMs + (fault?.delay_ms ?? 0), res);
    const error = fault && (provider !== 'anthropic' ? openaiFault(fault, model, key) : claudeFault(fault, model));
    if (error) throw errorOf(provider, error);

    const compat = path.startsWith('/compat/');
    if (route === 'models') return sendJson(res, 200, { object: 'list', data: [{ id: 'any-name-works', object: 'model', created: 0, owned_by: provider }] }, commonHeaders());
    if (compat && model === 'leaks-key') throw openaiError(500, `No upstream account for the key ${key}. The key ${key.slice(0, 12)}... is not mapped.`, { type: 'server_error' });
    if (compat && model === 'redirects') {
      res.writeHead(302, { location: '/openai/v1/chat/completions' }).end();
      return;
    }
    const played = compat && isListed(provider) ? validateListed(provider, body) : undefined;
    const valid = played ? played.body : compat ? validateCompat(body) : provider === 'anthropic' ? validateMessagesRequest(req.headers, body) : route === 'chat' ? validateChat(body) : validateEmbeddings(body);
    if (breaksWithoutStream(fault, valid.stream === true)) {
      // The headers promise more bytes than will ever come.
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
      res.write('{"id":"');
      await wait(20, res);
      res.destroy();
      return;
    }
    const context = { body: valid, key, res, pace, cache, fault, noUsage: compat && model === 'no-usage', played };
    if (provider === 'anthropic') await claudeMessages(context);
    else if (route === 'chat') await openaiChat(context);
    else openaiEmbeddings(context);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://standin');
    const at = `${req.method} ${url.pathname}`;
    const compat = COMPAT_PATH.exec(url.pathname);
    if (compat && at.startsWith(compat[2] === 'models' ? 'GET ' : 'POST ')) return providerCall(compat[1] as string, compat[2] === 'models' ? 'models' : 'chat', url.pathname, req, res);
    switch (at) {
      case 'POST /openai/v1/chat/completions':
        return providerCall('openai', 'chat', url.pathname, req, res);
      case 'POST /openai/v1/embeddings':
        return providerCall('openai', 'embeddings', url.pathname, req, res);
      case 'POST /anthropic/v1/messages':
        return providerCall('anthropic', 'chat', url.pathname, req, res);
      case 'GET /healthz':
        return sendJson(res, 200, { ok: true });
      case 'GET /_control':
        return sendJson(res, 200, { faults: faults.list() });
      case 'POST /_control': {
        const problem = faults.set(parseJson(await readBody(req)));
        return sendJson(res, problem ? 400 : 200, problem ? { error: problem } : { ok: true, faults: faults.list() });
      }
      case 'DELETE /_control':
        faults.reset();
        cache.clear();
        return sendJson(res, 200, { ok: true, faults: [] });
      case 'GET /_requests':
        return sendJson(res, 200, { requests: log.list(url.searchParams.get('provider'), Number(url.searchParams.get('limit')) || 500) });
      case 'DELETE /_requests':
        log.clear();
        return sendJson(res, 200, { ok: true });
      default:
        if (url.pathname.startsWith('/anthropic/')) throw claudeError(404, 'not_found_error', 'Not found');
        throw openaiError(404, `Invalid URL (${at})`);
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      const isClaude = req.url?.startsWith('/anthropic/') ?? false;
      if (!(error instanceof ApiError)) console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: 'provider-standin', msg: 'stand-in bug', error: String(error) }));
      const known = error instanceof ApiError ? error : isClaude ? claudeError(500, 'api_error', 'The stand-in itself failed, see its log') : openaiError(500, 'The stand-in itself failed, see its log', { type: 'server_error' });
      const id = newRequestId();
      if (isClaude) sendJson(res, known.status, { ...known.body, request_id: id }, { 'request-id': id, ...known.headers });
      else sendJson(res, known.status, known.body, { 'x-request-id': commonHeaders()['x-request-id'] ?? '', ...known.headers });
    });
  });
}

const breaksWithoutStream = (fault: Fault | undefined, stream: boolean): boolean => !stream && (fault?.mode === 'break_stream' || fault?.mode === 'stream_error');

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // Keep reading but stop storing, so that the client gets the 413 instead of a reset.
    if (size <= MAX_BODY_BYTES + 65_536) chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
