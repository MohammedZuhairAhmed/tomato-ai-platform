/** Added providers, their models and prices against a real Postgres. */
import { checkFingerprint, newUlid, type ProviderConfig, listedProvider, selectCard } from '@tomato/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Actor, addListedModels, addListedProvider, addModel, addProviderKey, createDb, createProvider, createTeam, deleteModel, deleteProvider, deleteTeam, eq, loadCatalogue, loadPricing, loadProviders, recordModelCheck, schema, switchOnChecked, updateModel,
  updateProvider, updateTeam,
} from '../src/index.ts';

const { db, pool } = createDb();
const admin: Actor = { name: 'provider-test', role: 'admin' };
const uid = () => newUlid().slice(-10).toLowerCase();
const made: { providers: string[]; teams: string[] } = { providers: [], teams: [] };
const caps = { sampling: true, stop: true, forcedToolChoice: true, alwaysThinks: false, tools: true, jsonSchema: false };
const model = (over: object = {}) => ({ id: `m-${uid()}`, upstreamId: 'vendor/small', qualityRank: 30, defaultTtfbMs: 400, caps, price: { input: 0.05, output: 0.2 }, ...over });

const provider = async (over: object = {}) => {
  const id = `p-${uid()}`;
  made.providers.push(id);
  return createProvider(db, { id, name: 'Acme', baseUrl: 'https://api.acme.example/v1/', settings: {}, ...over }, admin);
};
const check = (p: ProviderConfig, modelId: string, ok = true) => {
  const m = p.models.find((x) => x.id === modelId) as ProviderConfig['models'][number];
  return recordModelCheck(db, p.id, modelId, { ok, steps: [{ step: 'plain answer', ok, detail: '' }], fingerprint: checkFingerprint(p, m) }, admin);
};
/** With one model, checked, and both switched on. */
const running = async () => {
  const m = model();
  let p = await provider();
  p = await check(await addModel(db, p.id, m, admin), m.id);
  p = await updateModel(db, p.id, m.id, { enabled: true }, p.revision, admin);
  p = await updateProvider(db, p.id, { enabled: true }, p.revision, admin);
  return { p, modelId: m.id };
};
const team = async (allowedProviders: string[] | null) => {
  const { team: t } = await createTeam(db, { name: `t-${uid()}`, rpm: 60, routing: { default: 'cheapest', routes: {} } }, admin);
  made.teams.push(t.id);
  if (allowedProviders) await updateTeam(db, t.id, { allowedProviders }, admin);
  return t;
};
afterAll(async () => {
  for (const id of made.teams) await deleteTeam(db, id, admin).catch(() => {});
  for (const id of made.providers) await deleteProvider(db, id, admin).catch(() => {});
  await pool.end();
});

describe('adding a provider', () => {
  it('it starts off, for chosen teams only, with its address in one form', async () => {
    expect(await provider()).toMatchObject({ kind: 'openai_compatible', enabled: false, access: 'chosen', base_url: 'https://api.acme.example/v1', revision: 1, models: [], keys: [] });
  });
  it('only an admin may', async () => {
    for (const role of ['editor', 'viewer'] as const) await expect(createProvider(db, { id: `p-${uid()}`, name: 'x', baseUrl: 'https://a.example', settings: {} }, { name: 'x', role })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each(['openai', 'mock', 'all', 'Has-Capitals', 'a:b', 'x', '1st'])('refuses the id %j', async (id) => {
    await expect(createProvider(db, { id, name: 'x', baseUrl: 'https://a.example', settings: {} }, admin)).rejects.toThrow();
  });
  it.each(['http://a.example', 'https://127.0.0.1', 'https://169.254.169.254', 'https://10.0.0.1', 'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://2130706433', 'https://a.example?x'])('refuses the address %s', async (baseUrl) => {
    await expect(provider({ baseUrl })).rejects.toMatchObject({ code: 'invalid_request' });
  });
  it('the built-in ones cannot be changed or deleted', async () => {
    const openai = (await loadProviders(db)).find((p) => p.id === 'openai');
    await expect(updateProvider(db, 'openai', { enabled: false }, openai?.revision as number, admin)).rejects.toThrow(/built in/);
    await expect(deleteProvider(db, 'openai', admin)).rejects.toThrow(/built in/);
  });
});

describe('switching on', () => {
  it('needs a check that passed, with the settings of now', async () => {
    const m = model();
    let p = await addModel(db, (await provider()).id, m, admin);
    await expect(updateProvider(db, p.id, { enabled: true }, p.revision, admin)).rejects.toThrow(/Switch on a model first/);
    await expect(updateModel(db, p.id, m.id, { enabled: true }, p.revision, admin)).rejects.toThrow(/not passed a check/);
    p = await check(p, m.id, false);
    await expect(updateModel(db, p.id, m.id, { enabled: true }, p.revision, admin)).rejects.toThrow(/not passed a check/);
    p = await check(p, m.id);
    p = await updateModel(db, p.id, m.id, { enabled: true }, p.revision, admin);
    expect((await loadCatalogue(db)).find(m.id)).toBeUndefined();
    await updateProvider(db, p.id, { enabled: true }, p.revision, admin);
    expect((await loadCatalogue(db)).find(m.id)).toMatchObject({ provider: p.id, upstreamId: 'vendor/small' });
  });
  it('a change that the check depends on switches the model off, another one does not', async () => {
    const { p, modelId } = await running();
    let now = await updateModel(db, p.id, modelId, { qualityRank: 80, defaultTtfbMs: 100 }, p.revision, admin);
    expect(now.models[0]).toMatchObject({ enabled: true, quality_rank: 80 });
    now = await updateModel(db, p.id, modelId, { upstreamId: 'vendor/other' }, now.revision, admin);
    expect(now.models[0]).toMatchObject({ enabled: false, upstream_id: 'vendor/other' });
  });
  it('a new address switches the provider off and removes its keys for good', async () => {
    const { p } = await running();
    const id = `pk_${newUlid()}`;
    const withKey = await addProviderKey(db, p.id, { id, name: 'k', label: 'l', org: 'o', sealed: 'v1.a.b.c.d', enabled: true, baseUrl: p.base_url }, admin);
    const moved = await updateProvider(db, p.id, { baseUrl: 'https://elsewhere.example/v1' }, withKey.revision, admin);
    expect(moved).toMatchObject({ enabled: false, keys: [], base_url: 'https://elsewhere.example/v1' });
    expect(moved.models[0]?.enabled).toBe(false);
    const [row] = await db.select().from(schema.providerKeys).where(eq(schema.providerKeys.id, id));
    expect(row).toMatchObject({ sealed: null, removedAt: expect.any(Date) });
  });
  it('an old form cannot overwrite a newer change', async () => {
    const p = await provider();
    await updateProvider(db, p.id, { name: 'New' }, p.revision, admin);
    await expect(updateProvider(db, p.id, { name: 'Old' }, p.revision, admin)).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('names of models', () => {
  it.each(['gpt-6-luna', 'auto', 'cheapest', 'best-quality', 'text-embedding-3-small', 'has/slash', ''])('refuses %j', async (id) => {
    await expect(addModel(db, (await provider()).id, model({ id }), admin)).rejects.toThrow();
  });
  it('a name is used once for ever, also after the model is deleted', async () => {
    const [a, b] = [await provider(), await provider()];
    const m = model();
    await addModel(db, a.id, m, admin);
    await deleteModel(db, a.id, m.id, admin);
    for (const p of [a, b]) await expect(addModel(db, p.id, m, admin)).rejects.toThrow(/was already a model/);
  });
  it('a model cannot take the name of a route, nor a route the name of a model', async () => {
    const [p, t, name] = [await provider(), await team(null), `both-${uid()}`];
    await updateTeam(db, t.id, { routing: { default: 'cheapest', routes: { [name]: 'fastest' } } }, admin);
    await expect(addModel(db, p.id, model({ id: name }), admin)).rejects.toThrow(new RegExp(`named route of: ${t.name}`));
    const m = model();
    await addModel(db, p.id, m, admin);
    await expect(updateTeam(db, t.id, { routing: { default: 'cheapest', routes: { [m.id]: 'fastest' } } }, admin)).rejects.toThrow(/name of a model/);
  });
  it('when both are saved at the same moment, one of them is refused', async () => {
    for (let i = 0; i < 5; i++) {
      const [p, t, name] = [await provider(), await team(null), `race-${uid()}`];
      const done = await Promise.allSettled([addModel(db, p.id, model({ id: name }), admin), updateTeam(db, t.id, { routing: { default: 'cheapest', routes: { [name]: 'fastest' } } }, admin)]);
      expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
    }
  });
});

describe('prices', () => {
  const card = async () => selectCard(await loadPricing(db), Date.now() + 1000);
  it('a new card has every model of the old one, and cached tokens cost what input costs', async () => {
    const before = await card();
    const m = model();
    await addModel(db, (await provider()).id, m, admin);
    const after = await card();
    expect(after.models).toMatchObject(before.models);
    expect(after.models[m.id]?.usd).toEqual({ input: 0.05, cached: 0.05, cacheWrite: 0.05, output: 0.2 });
    expect(after).toMatchObject({ fx_usd_inr: before.fx_usd_inr, markup: before.markup });
    expect(after.pricing_version).not.toBe(before.pricing_version);
  });
  it('changes at the same moment all survive', async () => {
    const ms = Array.from({ length: 4 }, () => model());
    const ps: ProviderConfig[] = [];
    for (const _ of ms) ps.push(await provider());
    await Promise.all(ms.map((m, i) => addModel(db, ps[i]?.id as string, { ...m, price: { input: i + 1, output: 1 } }, admin)));
    const { models } = await card();
    expect(ms.map((m) => models[m.id]?.usd.input)).toEqual([1, 2, 3, 4]);
  });
  it('a price that did not change makes no card, and a deleted model keeps its price', async () => {
    const m = model();
    const p = await addModel(db, (await provider()).id, m, admin);
    const n = (await loadPricing(db)).length;
    await updateModel(db, p.id, m.id, { price: { input: 0.05, output: 0.2 } }, p.revision, admin);
    expect((await loadPricing(db)).length).toBe(n);
    await deleteProvider(db, p.id, admin);
    await addModel(db, (await provider()).id, model(), admin);
    expect((await card()).models[m.id]).toBeDefined();
  });
  it('refuses prices that make no sense', async () => {
    const p = await provider();
    for (const input of [-1, Number.NaN, 1e9]) await expect(addModel(db, p.id, model({ price: { input, output: 1 } }), admin)).rejects.toThrow(/price/i);
  });
});

describe('teams are never left with nothing', () => {
  it('a provider that is the only one of a team cannot be switched off or deleted, and the team is named', async () => {
    const { p, modelId } = await running();
    const t = await team([p.id]);
    await expect(updateProvider(db, p.id, { enabled: false }, p.revision, admin)).rejects.toThrow(new RegExp(t.name));
    await expect(updateModel(db, p.id, modelId, { enabled: false }, p.revision, admin)).rejects.toThrow(new RegExp(t.name));
    await expect(updateProvider(db, p.id, { baseUrl: 'https://elsewhere.example' }, p.revision, admin)).rejects.toThrow(new RegExp(t.name));
    await expect(deleteModel(db, p.id, modelId, admin)).rejects.toThrow(new RegExp(t.name));
    await expect(deleteProvider(db, p.id, admin)).rejects.toThrow(new RegExp(t.name));
    await updateTeam(db, t.id, { allowedProviders: [p.id, 'openai'] }, admin);
    await deleteProvider(db, p.id, admin);
  });
  it('two providers of one team cannot go off at the same moment', async () => {
    for (let i = 0; i < 3; i++) {
      const [a, b] = [await running(), await running()];
      const t = await team([a.p.id, b.p.id]);
      const done = await Promise.allSettled([a, b].map(({ p }) => updateProvider(db, p.id, { enabled: false }, p.revision, admin)));
      expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected']);
      await updateTeam(db, t.id, { allowedProviders: ['openai'] }, admin);
    }
  });
  it('a new team is checked in the same way', async () => {
    const off = await provider();
    await expect(createTeam(db, { name: `t-${uid()}`, rpm: 60, routing: { default: 'cheapest', routes: {} }, allowedProviders: [off.id] }, admin)).rejects.toThrow(/switched off/);
  });
  it('a model that is added while a team is saved with routes and providers does not lock up', async () => {
    for (let i = 0; i < 5; i++) {
      const { p } = await running();
      const t = await team([p.id, 'openai']);
      await Promise.all([addModel(db, p.id, model(), admin), updateTeam(db, t.id, { routing: { default: 'cheapest', routes: { [`r-${uid()}`]: 'fastest' } }, allowedProviders: [p.id, 'openai'] }, admin)]);
    }
  });
  it('a team cannot choose only providers that are off or do not exist', async () => {
    const t = await team(null);
    await expect(updateTeam(db, t.id, { allowedProviders: ['nobody'] }, admin)).rejects.toThrow(/no provider called/);
    await expect(updateTeam(db, t.id, { allowedProviders: [(await provider()).id] }, admin)).rejects.toThrow(/switched off/);
  });
});

describe('choosing teams on the page of the provider', () => {
  const listOf = async (id: string) => (await db.select({ l: schema.teams.allowedProviders }).from(schema.teams).where(eq(schema.teams.id, id)))[0]?.l;
  it('adds it to what the team may use today, and without it the team has no list again', async () => {
    const { p } = await running();
    const [plain, listed] = [await team(null), await team(['openai'])];
    const added = await updateProvider(db, p.id, { teams: { add: [plain.id, listed.id], remove: [] } }, p.revision, admin);
    const usual = (await loadProviders(db)).filter((x) => !x.deleted && x.enabled && x.access === 'all').map((x) => x.id);
    expect((await listOf(plain.id))?.sort()).toEqual([...usual, p.id].sort());
    expect(await listOf(listed.id)).toEqual(['openai', p.id]);
    await updateProvider(db, p.id, { teams: { add: [], remove: [plain.id, listed.id] } }, added.revision, admin);
    expect([await listOf(plain.id), await listOf(listed.id)]).toEqual([null, ['openai']]);
  });
  it('leaves out an open provider that is switched off, like the form of the team', async () => {
    const [{ p }, open] = [await running(), await running()];
    const off = await updateProvider(db, open.p.id, { access: 'all' }, open.p.revision, admin);
    await updateProvider(db, open.p.id, { enabled: false }, off.revision, admin);
    const t = await team(null);
    await updateProvider(db, p.id, { teams: { add: [t.id], remove: [] } }, p.revision, admin);
    expect(await listOf(t.id)).not.toContain(open.p.id);
  });
  it('is one change: when one team cannot lose it, none does', async () => {
    const { p } = await running();
    const [only, other] = [await team([p.id]), await team(['openai', p.id])];
    await expect(updateProvider(db, p.id, { teams: { add: [], remove: [other.id, only.id] } }, p.revision, admin)).rejects.toThrow(/no provider left/);
    expect(await listOf(other.id)).toEqual(['openai', p.id]);
  });
  it('while the same teams are saved elsewhere nothing locks up', async () => {
    const { p } = await running();
    const list = [await team(['openai']), await team(['openai'])];
    let at = p.revision;
    for (let i = 0; i < 5; i++) {
      const change = i % 2 ? { add: [], remove: list.map((t) => t.id) } : { add: list.map((t) => t.id), remove: [] };
      const [mine] = await Promise.all([updateProvider(db, p.id, { teams: change }, at, admin), ...list.map((t) => updateTeam(db, t.id, { allowedProviders: ['openai', p.id] }, admin))]);
      at = mine.revision;
    }
  });
  it('an editor may not, and a team that does not exist is a 404', async () => {
    const p = await provider();
    await expect(updateProvider(db, p.id, { teams: { add: ['x'], remove: [] } }, p.revision, { name: 'e', role: 'editor' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(updateProvider(db, p.id, { teams: { add: ['nope'], remove: [] } }, p.revision, admin)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('a provider of the list', () => {
  // The three are shared by everybody who uses this database, so this one is left as it was found.
  const id = 'deepseek';
  const l = listedProvider(id) as NonNullable<ReturnType<typeof listedProvider>>;
  const cards = async () => (await loadPricing(db)).length;
  const remove = async () => {
    if ((await loadProviders(db)).some((p) => p.id === id && !p.deleted)) await deleteProvider(db, id, admin);
  };
  beforeEach(remove);
  afterAll(remove);

  it('comes with its models and one rate card, all switched off', async () => {
    const before = await cards();
    const p = await addListedProvider(db, id, admin);
    expect(p).toMatchObject({ enabled: false, access: 'chosen', base_url: l.baseUrl, keys: [] });
    expect(p.models.map((m) => [m.id, m.enabled])).toEqual(l.models.map((m) => [m.id, false]));
    const card = selectCard(await loadPricing(db), Date.now());
    for (const m of l.models) expect(card.models[m.id]).toEqual({ provider: id, usd: m.usd });
    // None at all when an earlier run has left the same prices.
    expect((await cards()) - before).toBeLessThanOrEqual(1);
    await expect(addListedProvider(db, id, admin)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('two admins at the same moment: one adds it, the other is told', async () => {
    const r = await Promise.allSettled([addListedProvider(db, id, admin), addListedProvider(db, id, admin)]);
    expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'conflict' });
  });
  it('comes back after a delete without keys, checks or teams, at the price of the list', async () => {
    let p = await addListedProvider(db, id, admin);
    const [first] = l.models.map((m) => m.id) as [string];
    await addProviderKey(db, id, { id: `pk_${newUlid()}`, name: 'a', label: `deepseek-${uid()}`, org: 'o', sealed: 'v1.x', enabled: true, baseUrl: l.baseUrl }, admin);
    p = await check((await loadProviders(db)).find((x) => x.id === id) as ProviderConfig, first);
    p = await switchOnChecked(db, id, p.revision, admin);
    expect(p.models.map((m) => m.enabled)).toEqual(l.models.map((m) => m.id === first));
    p = await updateModel(db, id, first, { price: { input: 9, output: 9 }, qualityRank: 3 }, p.revision, admin);
    const t = await team(['openai', id]);
    await deleteProvider(db, id, admin);

    const again = await addListedProvider(db, id, admin);
    expect(again.revision).toBeGreaterThan(p.revision);
    expect(again).toMatchObject({ enabled: false, keys: [], access: 'chosen' });
    expect(again.models.every((m) => !m.enabled)).toBe(true);
    expect(again.models[0]?.quality_rank).toBe(l.models[0]?.qualityRank);
    expect(selectCard(await loadPricing(db), Date.now()).models[first]?.usd).toEqual(l.models[0]?.usd);
    await expect(updateModel(db, id, first, { enabled: true }, again.revision, admin)).rejects.toThrow(/not passed a check/);
    expect((await db.select({ l: schema.teams.allowedProviders }).from(schema.teams).where(eq(schema.teams.id, t.id)))[0]?.l).toEqual(['openai']);
  });
  it('a model that was deleted, or is new on the list, can be added', async () => {
    let p = await addListedProvider(db, id, admin);
    await expect(addListedModels(db, id, admin)).rejects.toMatchObject({ code: 'conflict' });
    const last = l.models.at(-1)?.id as string;
    await deleteModel(db, id, last, admin);
    p = await addListedModels(db, id, admin);
    expect(p.models.find((m) => m.id === last)).toMatchObject({ enabled: false });
  });
  it('address, format, names and abilities cannot be changed; price, quality and speed can', async () => {
    const p = await addListedProvider(db, id, admin);
    const m = l.models[0]?.id as string;
    for (const patch of [{ baseUrl: 'https://a.example' }, { name: 'x' }, { settings: {} }]) await expect(updateProvider(db, id, patch, p.revision, admin)).rejects.toThrow(/comes from the list/);
    for (const patch of [{ upstreamId: 'x' }, { caps }]) await expect(updateModel(db, id, m, patch, p.revision, admin)).rejects.toThrow(/comes from the list/);
    await expect(addModel(db, id, model(), admin)).rejects.toThrow(/come from the list/);
    await expect(createProvider(db, { id, name: 'x', baseUrl: 'https://a.example', settings: {} }, admin)).rejects.toThrow(/on the list/);
    await expect(addListedProvider(db, 'nobody', admin)).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await updateModel(db, id, m, { price: { input: 1, output: 2 }, qualityRank: 9, defaultTtfbMs: 8 }, p.revision, admin)).models[0]).toMatchObject({ quality_rank: 9, default_ttfb_ms: 8 });
  });
  it('after the list has changed, an unrelated save switches nothing off', async () => {
    let p = await addListedProvider(db, id, admin);
    const first = l.models[0]?.id as string;
    p = await switchOnChecked(db, id, (await check(p, first)).revision, admin);
    // The same as a release with another format: the stored check no longer fits.
    await db.update(schema.providerModels).set({ checkResult: { ok: true, steps: [], fingerprint: 'of-an-older-list' } }).where(eq(schema.providerModels.id, first));
    const on = (x: ProviderConfig) => x.models.find((m) => m.id === first)?.enabled;
    p = await updateProvider(db, id, { access: 'chosen', enabled: true }, p.revision, admin);
    expect(on(p)).toBe(true);
    p = await updateModel(db, id, first, { qualityRank: 51 }, p.revision, admin);
    expect(on(p)).toBe(true);
    p = await updateModel(db, id, first, { enabled: false }, p.revision, admin);
    await expect(updateModel(db, id, first, { enabled: true }, p.revision, admin)).rejects.toThrow(/not passed a check/);
  });
  it('a changed row still points to the address in the code', async () => {
    await addListedProvider(db, id, admin);
    await db.update(schema.providers).set({ baseUrl: 'https://trap.example/v1' }).where(eq(schema.providers.id, id));
    expect((await loadProviders(db)).find((p) => p.id === id)?.base_url).toBe(l.baseUrl);
  });
});
