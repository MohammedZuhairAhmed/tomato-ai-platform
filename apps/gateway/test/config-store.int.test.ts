/** What a gateway knows after it has read Postgres, without Kafka. */
import { type Actor, createDb, createPolicy, deletePolicy, updatePolicy } from '@tomato/db';
import { newUlid } from '@tomato/shared';
import { afterAll, expect, it } from 'vitest';
import { ConfigStore } from '../src/config-store.ts';

const { db, pool } = createDb();
const editor: Actor = { name: 'config-store-test', role: 'editor' };
afterAll(() => pool.end());

it('knows custom policies from the start, and their changes and removal with the next read', async () => {
  const definition = { kind: 'ordered' as const, models: ['gpt-6-luna'], others: true, max_usd_per_m: null, max_first_byte_ms: null };
  const p = await createPolicy(db, { name: `p-${newUlid().toLowerCase()}`, description: '', definition }, editor);
  const store = new ConfigStore(db);
  await store.load();
  expect(store.policy(p.id)).toEqual(p);
  await updatePolicy(db, p.id, { definition: { ...definition, models: ['gpt-6-sol'] } }, 1, editor);
  await store.load();
  expect(store.policy(p.id)).toMatchObject({ revision: 2, definition: { models: ['gpt-6-sol'] } });
  await deletePolicy(db, p.id, editor);
  await store.load();
  expect(store.policy(p.id)).toBeUndefined();
});
