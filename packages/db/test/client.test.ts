import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerLimit, createDb, sql } from '../src/index.ts';

/**
 * Speaks just enough of the Postgres protocol for queries without parameters. While `silent` it keeps
 * every connection open and answers nothing, which is what a lost host or a cut network looks like.
 */
class FakePostgres {
  silent = false;
  /** Goes silent when this statement arrives. */
  silentAt = '';
  /** The statements each connection has sent, in order. */
  readonly sent: string[][] = [];
  private readonly sockets = new Set<Socket>();
  private readonly server: Server = createServer((s) => this.serve(s));

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `postgres://u:p@127.0.0.1:${(this.server.address() as AddressInfo).port}/fake`;
  }
  get open(): number {
    return this.sockets.size;
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise((r) => this.server.close(r));
  }

  private serve(socket: Socket): void {
    const message = (type: string, body: Buffer): Buffer => {
      const head = Buffer.alloc(5);
      head.write(type);
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    const ready = message('Z', Buffer.from('I'));
    const statements: string[] = [];
    this.sent.push(statements);
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket)).on('error', () => {});
    let started = false;
    let input = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      for (;;) {
        // The first message has no type byte.
        const at = started ? 1 : 0;
        if (input.length < at + 4 || input.length < at + input.readInt32BE(at)) return;
        const size = at + input.readInt32BE(at);
        const type = started ? input.toString('latin1', 0, 1) : 'startup';
        const text = input.toString('utf8', at + 4, size - 1);
        input = input.subarray(size);
        started = true;
        if (type === 'Q') statements.push(text);
        if (type === 'Q' && text === this.silentAt) this.silent = true;
        if (this.silent) continue;
        if (type === 'startup') socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
        if (type === 'Q') socket.write(Buffer.concat([message('C', Buffer.from('OK\0')), ready]));
      }
    });
  }
}

const LIMIT = 200;
let server: FakePostgres;
let c: ReturnType<typeof createDb>;
const before = process.env.DATABASE_URL;

beforeEach(async () => {
  server = new FakePostgres();
  process.env.DATABASE_URL = await server.listen();
  c = createDb({ max: 1, connectTimeoutMs: 1000, answerTimeoutMs: LIMIT });
});
afterEach(async () => {
  await server.close();
  await c.pool.end();
  if (before === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = before;
});

/** The error and how long it took, or a failure if the query is still waiting after many times the limit. */
async function failure(p: Promise<unknown>): Promise<{ error: Error; ms: number }> {
  const t = performance.now();
  const error = await Promise.race([
    p.then(() => new Error('it succeeded'), (e: Error) => e),
    new Promise<Error>((r) => setTimeout(r, LIMIT * 10, new Error('still waiting'))),
  ]);
  return { error, ms: performance.now() - t };
}
const reason = (e: Error): string => (e.cause instanceof Error ? e.cause.message : e.message);
const NO_ANSWER = `Postgres did not answer for ${LIMIT} ms`;

/** The broken connection is closed and gone, and the only place in the pool is free for a new one. */
async function expectNewConnection(): Promise<void> {
  await expect.poll(() => server.open).toBe(0);
  expect(c.pool.totalCount).toBe(0);
  server.silent = false;
  server.silentAt = '';
  await c.db.execute(sql`select 'after'`);
  expect(server.sent).toHaveLength(2);
  expect(server.sent[1]).toEqual([`select 'after'`]);
}

describe('a Postgres server that vanished without closing its connections', () => {
  it('fails a query', async () => {
    await c.db.execute(sql`select 1`);
    server.silent = true;
    expect(reason((await failure(c.db.execute(sql`select 2`))).error)).toBe(NO_ANSWER);
    await expectNewConnection();
  });

  it.each(['begin', 'insert', 'commit'])('fails a transaction at "%s" and never uses its connection again', async (at) => {
    await c.db.execute(sql`select 1`);
    server.silentAt = at;
    const { error, ms } = await failure(c.db.transaction((tx) => tx.execute(sql`insert`)));
    expect(reason(error)).toMatch(/did not answer|not queryable/);
    // The rollback must not wait for a second time.
    expect(ms).toBeLessThan(LIMIT * 1.9);
    expect(server.sent[0]).not.toContain('rollback');
    await expectNewConnection();
  });

  it('frees a connection that its user holds, and allows the late release', async () => {
    const client = await c.pool.connect();
    server.silent = true;
    expect((await failure(client.query('select 1'))).error.message).toBe(NO_ANSWER);
    await expectNewConnection();
    client.release();
  });

  it('leaves a connection alone that is only waiting for its user', async () => {
    const pause = () => new Promise((r) => setTimeout(r, LIMIT * 2));
    await c.db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      await pause();
      await tx.execute(sql`select 2`);
    });
    await pause();
    await c.db.execute(sql`select 3`);
    expect(server.sent).toEqual([['begin', 'select 1', 'select 2', 'commit', 'select 3']]);
    // The limit still works after such a pause.
    await pause();
    server.silent = true;
    expect(reason((await failure(c.db.execute(sql`select 4`))).error)).toBe(NO_ANSWER);
  });
});

it('waits a little longer than the server lets a statement run', () => {
  expect(answerLimit({})).toBe(20_000);
  expect(answerLimit({ statementTimeoutMs: 600_000 })).toBe(605_000);
  // Without a limit on the server there is none here either.
  expect(answerLimit({ statementTimeoutMs: 0 })).toBe(0);
});
