import type { ServerResponse } from 'node:http';

/** An error the provider would answer with. Each provider file knows its own JSON shape. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: object,
    readonly headers: Record<string, string> = {},
  ) {
    super(JSON.stringify(body));
  }
}

export interface Pace {
  ttfbMs: number;
  chunkMs: number;
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

/** Resolves early when the client goes away, so that aborted calls free their timers. */
export function wait(ms: number, res: ServerResponse): Promise<void> {
  if (ms <= 0 || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      res.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    res.on('close', done);
  });
}

/** Number of events sent before a stream is broken on purpose. */
const EVENTS_BEFORE_BREAK = 5;

/**
 * Sends server-sent events one by one. `breakWith` cuts the stream after a few events:
 * 'socket' destroys the connection, any other text is sent as the last event.
 */
export async function sendEvents(res: ServerResponse, events: string[], pace: Pace, headers: Record<string, string>, breakWith?: string): Promise<void> {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', ...headers });
  // Always before the end, also for very short answers.
  const cut = breakWith === undefined ? events.length : Math.min(EVENTS_BEFORE_BREAK, Math.max(1, events.length - 2));
  for (const [i, event] of events.slice(0, cut).entries()) {
    if (i > 0) await wait(pace.chunkMs, res);
    if (res.destroyed) return;
    if (!res.write(event)) await drained(res);
  }
  if (breakWith === 'socket') {
    // Give the bytes time to leave, otherwise the client may see no chunk at all.
    await wait(20, res);
    res.destroy();
    return;
  }
  res.end(breakWith);
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}
