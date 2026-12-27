/** Stored provider keys against a real Postgres. The "keys" here are made-up texts. */
import { randomBytes } from 'node:crypto';
import { newUlid, TOPICS } from '@tomato/shared';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Actor, addProviderKey, and, createDb, desc, eq, inArray, loadProviders, loadSealedKeys, orderProviderKeys, removeProviderKey, schema, switchProviderKey,
} from '../src/index.ts';

const { db, pool } = createDb();
const admin: Actor = { name: 'provider-key-test', role: 'admin' };
const made: string[] = [];
const add = async (over: object = {}, by = admin) => {
  const id = `pk_${newUlid()}`;
  const sealed = `v1.test.${randomBytes(16).toString('hex')}`;
  const provider = await addProviderKey(db, 'openai', { id, name: 'test', label: `openai-${id.slice(-6)}-0000`, org: 'x', sealed, enabled: true, baseUrl: null, ...over }, by);
  made.push(id);
  return { id, sealed, provider };
};
const openai = async () => (await loadProviders(db)).find((p) => p.id === 'openai') as Awaited<ReturnType<typeof loadProviders>>[number];
afterAll(async () => {
  for (const id of made) await removeProviderKey(db, 'openai', id, admin).catch(() => {});
  await pool.end();
});

describe('stored provider keys', () => {
  it('the sealed text is in its own column, and not in the message, the audit row or the answer', async () => {
    const { id, sealed, provider } = await add();
    expect(await loadSealedKeys(db, [id])).toEqual(new Map([[id, sealed]]));
    const outbox = await db.select().from(schema.configOutbox).where(and(eq(schema.configOutbox.topic, TOPICS.providers), eq(schema.configOutbox.key, 'openai'))).orderBy(desc(schema.configOutbox.id)).limit(1);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.target, 'openai')).orderBy(desc(schema.auditLog.id)).limit(1);
    expect(outbox[0]?.payload).toEqual(provider);
    expect(audit[0]).toMatchObject({ action: 'provider_key.add', after: { key_id: id, name: 'test', org: 'x' } });
    expect(provider.keys.find((k) => k.id === id)).toEqual({ id, label: expect.any(String), org: 'x', position: expect.any(Number), enabled: true });
    for (const place of [outbox, audit, provider, await loadProviders(db)]) expect(JSON.stringify(place)).not.toContain(sealed);
  });
  it('only an admin may touch them', async () => {
    const { id } = await add();
    for (const role of ['editor', 'viewer'] as const) {
      const by: Actor = { name: 'x', role };
      await expect(add({}, by)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(switchProviderKey(db, 'openai', id, false, by)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(orderProviderKeys(db, 'openai', [id], 1, by)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(removeProviderKey(db, 'openai', id, by)).rejects.toMatchObject({ code: 'forbidden' });
    }
  });
  it('removing one overwrites the sealed text and keeps the row', async () => {
    const { id } = await add();
    await removeProviderKey(db, 'openai', id, admin);
    const [row] = await db.select().from(schema.providerKeys).where(eq(schema.providerKeys.id, id));
    expect(row).toMatchObject({ sealed: null, enabled: false, removedAt: expect.any(Date), createdBy: 'provider-key-test' });
    expect((await openai()).keys.map((k) => k.id)).not.toContain(id);
    expect((await loadSealedKeys(db, [id])).size).toBe(0);
    await expect(switchProviderKey(db, 'openai', id, true, admin)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('the order is changed as a whole, and not from an old list', async () => {
    const [a, b] = [await add(), await add()];
    const now = await openai();
    const ids = now.keys.map((k) => k.id);
    expect(ids.slice(-2)).toEqual([a.id, b.id]);
    const swapped = [b.id, ...ids.filter((x) => x !== b.id)];
    await expect(orderProviderKeys(db, 'openai', swapped, now.revision - 1, admin)).rejects.toMatchObject({ code: 'conflict' });
    await expect(orderProviderKeys(db, 'openai', swapped.slice(1), now.revision, admin)).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await orderProviderKeys(db, 'openai', swapped, now.revision, admin)).keys.map((k) => k.id)).toEqual(swapped);
  });
  it('a key that was locked for another address is refused', async () => {
    await expect(add({ baseUrl: 'https://elsewhere.example/v1' })).rejects.toThrow(/address/);
  });
  it('every change makes the revision grow', async () => {
    const before = (await openai()).revision;
    const { id } = await add();
    await switchProviderKey(db, 'openai', id, false, admin);
    const after = await openai();
    expect(after.revision).toBe(before + 2);
    expect(after.keys.find((k) => k.id === id)?.enabled).toBe(false);
  });
});

it('the two built-in providers are there from the migration', async () => {
  const rows = await db.select().from(schema.providers).where(inArray(schema.providers.id, ['openai', 'anthropic']));
  expect(rows.map((r) => [r.id, r.kind, r.access, r.enabled]).sort()).toEqual([['anthropic', 'builtin', 'all', true], ['openai', 'builtin', 'all', true]]);
});
