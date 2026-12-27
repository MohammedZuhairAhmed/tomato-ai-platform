/** The generic player: every check, the made-up tools, and that nothing about one team is in the core. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PackExpect, PackTool } from '@tomato/shared/eval-pack';
import { describe, expect, it } from 'vitest';
import { chooseResult, genericPlayer, runChecks } from '../src/players/generic.ts';

const pass = (e: PackExpect, answer: string, tools: string[] = []) => Object.values(runChecks(e, answer, tools.map((name) => ({ name, args: {}, result: {} })))).every((s) => s.pass);

describe('checks', () => {
  it('equals ignores case and outer spaces', () => {
    expect(pass({ equals: 'Yes' }, '  yes\n')).toBe(true);
    expect(pass({ equals: 'Yes' }, 'yes, sure')).toBe(false);
  });
  it('must_match and must_not_match take plain words, and a pattern on request', () => {
    expect(pass({ must_match: 'ORDER (id)' }, 'your order (ID) please')).toBe(true);
    expect(pass({ must_match: ['order', 'missing'] }, 'your order')).toBe(false);
    expect(pass({ must_match: 'o.der' }, 'order'), 'a dot is only a dot').toBe(false);
    expect(pass({ must_match: { pattern: 'ORD-\\d+' } }, 'see ord-123')).toBe(true);
    expect(pass({ must_match: { pattern: '[\\u0900-\\u097F]{3,}' } }, 'आपका ऑर्डर')).toBe(true);
    expect(pass({ must_not_match: ['refund issued', { pattern: '\\d{4}' }] }, 'no money yet')).toBe(true);
    expect(pass({ must_not_match: 'Refund issued' }, 'refund ISSUED today')).toBe(false);
  });
  it('json_fields and json_schema need valid JSON', () => {
    const json = '{"category":"delivery","urgency":2,"who":{"name":"x"}}';
    expect(pass({ json_fields: { category: 'delivery', 'who.name': 'x' } }, json)).toBe(true);
    expect(runChecks({ json_fields: { category: 'payment' } }, json, []).json_fields).toEqual({ pass: false, detail: 'category: expected payment, got delivery' });
    expect(pass({ json_fields: { urgency: '2' } }, json), 'a number is not a text').toBe(false);
    expect(pass({ json_fields: { category: 'delivery' } }, `Sure: ${json}`)).toBe(false);
    const schema = { type: 'object', properties: { category: { enum: ['delivery', 'other'] } }, required: ['category'] };
    expect(pass({ json_schema: schema }, json)).toBe(true);
    expect(pass({ json_schema: schema }, '{"category":"x"}')).toBe(false);
    expect(pass({ json_schema: schema }, 'delivery')).toBe(false);
  });
  it('tools_called wants this order, tools_forbidden wants none of them', () => {
    expect(pass({ tools_called: ['a', 'b'] }, '', ['a', 'x', 'b'])).toBe(true);
    expect(pass({ tools_called: ['a', 'b'] }, '', ['b', 'a'])).toBe(false);
    expect(pass({ tools_called: ['a', 'a'] }, '', ['a'])).toBe(false);
    expect(pass({ tools_forbidden: ['pay'] }, '', ['a'])).toBe(true);
    expect(pass({ tools_forbidden: ['pay'] }, '', ['pay'])).toBe(false);
  });
  it('a slow pattern and a slow schema come back at once', () => {
    const start = performance.now();
    const text = `${'a'.repeat(5000)}!`;
    pass({ must_match: { pattern: '(a+)+$' } }, text);
    pass({ json_schema: { type: 'string', pattern: '^(a+)+$' } }, JSON.stringify(text));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('made-up tools', () => {
  const tool = (name: string): PackTool => ({ type: 'function', function: { name, description: '', parameters: {} } });
  const entries = [
    { tool: 'get', when: { id: 1, deep: { a: [1] } }, result: 'first' },
    { tool: 'get', when: { id: 1 }, result: { n: 2 } },
    { tool: 'list', result: ['x'] },
  ];
  it('the first entry that fits wins', () => {
    expect(chooseResult(entries, 'get', { id: 1, deep: { a: [1] }, more: true })?.result).toBe('first');
    expect(chooseResult(entries, 'get', { id: 1 })?.result).toEqual({ n: 2 });
    expect(chooseResult(entries, 'get', { id: '1' })).toBeUndefined();
    expect(chooseResult(entries, 'list', { any: 1 })?.result).toEqual(['x']);
    expect(chooseResult(entries, 'get', null)).toBeUndefined();
  });
  it('answers a call without an entry with an error, and leaves a note for people', () => {
    const play = genericPlayer.start({ name: 'c', input: { messages: [], variables: {}, tool_results: entries }, expected: { tools_called: ['get'] } }, [tool('get'), tool('list')]);
    expect(play.run('get', '{"id":1}')).toEqual({ n: 2 });
    expect(play.run('list', '')).toEqual({ result: ['x'] });
    expect(play.run('get', '{"id":9}')).toMatchObject({ error: 'no_result' });
    expect(play.run('get', 'nope')).toMatchObject({ error: 'invalid_arguments' });
    expect(play.run('rm', '{}')).toMatchObject({ error: 'unknown_tool' });
    expect(play.calls.map((c) => Boolean(c.note))).toEqual([false, false, true, true, true]);
  });
});

describe('the platform knows nothing about one team', () => {
  const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f));
  const src = (app: string) => files(fileURLToPath(new URL(`../../${app}/src`, import.meta.url)));
  const own = join('players', 'support-agent');
  it('the word "refund" is in neither the gateway nor the eval runner, outside one folder', () => {
    const checked = [...src('gateway'), ...src('eval-runner').filter((f) => !f.includes(own))];
    expect(checked.length).toBeGreaterThan(40);
    expect(checked.filter((f) => /refund/i.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
  it('that folder exists and is the only one that imports the rules', () => {
    expect(src('eval-runner').filter((f) => readFileSync(f, 'utf8').includes('@tomato/refund-agent')).every((f) => f.includes(own))).toBe(true);
    expect(src('eval-runner').some((f) => f.includes(own))).toBe(true);
  });
});
