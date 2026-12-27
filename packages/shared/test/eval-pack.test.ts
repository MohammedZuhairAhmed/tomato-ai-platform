import { describe, expect, it } from 'vitest';
import { checkPack, comparePacks, failsRule, type Pack } from '../src/eval-pack.ts';

const c = (name: string, over: object = {}) => ({ name, must_pass: true, messages: [{ role: 'user', content: 'hello' }], variables: { brand: 'Tomato' }, expect: { must_match: 'hi' }, ...over });
const tool = { type: 'function', function: { name: 'get_order', description: 'x', parameters: { type: 'object' } } };
const file = (over: object = {}) => ({ prompt: 'p', team: 't', critical: true, pass: { min_accuracy: 0.9, tolerance: 0.02 }, models: ['m'], cases: [c('a'), c('b', { must_pass: false })], ...over });
const pack = (over: object = {}): Pack => {
  const r = checkPack(file(over));
  expect(r.issues).toEqual([]);
  return r.pack as Pack;
};
const paths = (over: object) => checkPack(file(over)).issues.map((i) => i.path);

describe('checkPack', () => {
  it('names the place of every mistake at once', () => {
    const { pack: none, issues } = checkPack(
      file({
        colour: 'red',
        cases: [
          c('a', { expect: { must_match: { pattern: '(' } } }),
          c('b', { expect: {} }),
          c('b', { expect: { json_schema: { type: 'nonsense' } } }),
          c('d', { messages: [{ role: 'assistant', content: 'x' }] }),
          c('e', { expect: { tools_called: ['nothing'] } }),
          c('a'),
          c('a'),
        ],
      }),
    );
    expect(none).toBeNull();
    const at = issues.map((i) => i.path);
    expect(at).toContain('');
    expect(at.some((p) => p.startsWith('cases.0.expect.must_match'))).toBe(true);
    expect(at).toEqual(expect.arrayContaining(['cases.1.expect', 'cases.2.expect.json_schema', 'cases.3.messages', 'cases.6.name']));
    expect(issues.find((i) => i.path.startsWith('cases.0'))?.message).toMatch(/Not a valid pattern/);
  });
  it('knows its limits', () => {
    expect(paths({ cases: Array.from({ length: 101 }, (_, i) => c(`c${i}`)) })).toEqual(['cases']);
    expect(paths({ cases: [c('a', { messages: Array.from({ length: 21 }, () => ({ role: 'user', content: 'x' })) })] })).toEqual(['cases.0.messages']);
    expect(paths({ cases: [c('a', { messages: [{ role: 'user', content: 'x'.repeat(20_001) }] })] })).toEqual(['cases.0']);
    expect(paths({ tools: Array.from({ length: 21 }, (_, i) => ({ ...tool, function: { ...tool.function, name: `t${i}` } })) })).toEqual(['tools']);
    expect(paths({ tools: [tool, tool] })).toEqual(['tools']);
  });
  it('a tool in a case must be in the pack, and a critical pack needs a case that must pass', () => {
    const asks = [c('a', { expect: { tools_called: ['get_order'] } })];
    expect(paths({ cases: asks })).toEqual(['cases.0.expect.tools_called.0']);
    expect(paths({ cases: asks, tools: [tool] })).toEqual([]);
    expect(paths({ cases: [c('a', { must_pass: false })] })).toEqual(['critical']);
  });
  it('does not take the checks of the demo agent for a generic pack, or something that is not an object', () => {
    expect(paths({ cases: [c('a', { expect: { decision: 'eligible' } })] }).length).toBeGreaterThan(0);
    expect(checkPack(file({ kind: 'refund_agent', cases: [c('a', { expect: { decision: 'eligible' } })] })).issues).toEqual([]);
    for (const x of [null, 5, 'x', []]) expect(checkPack(x).pack).toBeNull();
  });
});

describe('comparePacks', () => {
  const weaker = (from: object, to: object) => comparePacks(pack(from), pack(to)).weaker;
  it('stricter is free', () => {
    expect(weaker({}, { cases: [c('a'), c('b'), c('new')] })).toEqual([]);
    expect(weaker({}, { pass: { min_accuracy: 1, tolerance: 0 }, models: ['m', 'n'], auto_run: true })).toEqual([]);
    expect(weaker({ critical: false }, {})).toEqual([]);
  });
  it('weaker is named', () => {
    expect(weaker({}, { cases: [c('a')] })).toEqual(['removes b']);
    expect(weaker({}, { cases: [c('a', { variables: {} }), c('b', { must_pass: false })] })).toEqual(['changes a']);
    expect(weaker({ cases: [c('a'), c('b')] }, {})).toEqual(['takes the "must pass" mark from b']);
    expect(weaker({}, { pass: { min_accuracy: 0.8, tolerance: 0.1 } })).toHaveLength(2);
    expect(weaker({}, { models: ['n'] })[0]).toMatch(/removes the model m/);
    expect(weaker({}, { critical: false })).toEqual(['switches the gate off']);
    expect(weaker({}, { tools: [tool] })).toEqual(['changes the tools']);
  });
  it('the order of keys is not a change', () => {
    const [a] = file().cases;
    const turned = Object.fromEntries(Object.entries(a as object).reverse());
    expect(comparePacks(pack(), pack({ cases: [turned, c('b', { must_pass: false })] })).changed).toEqual([]);
  });
});

describe('failsRule', () => {
  const of = (passed: number, total = 20, critical = 2) => ({ passed, total, accuracy: passed / total, critical_passed: critical, critical_total: 2 });
  const rule = { min_accuracy: 0.9, tolerance: 0.02 };
  it('must-pass cases, then the minimum, then the live version', () => {
    expect(failsRule(rule, of(20, 20, 1), null)).toMatch(/1 critical case/);
    expect(failsRule(rule, of(17), null)).toMatch(/minimum of 90%/);
    expect(failsRule(rule, of(18), null)).toBeNull();
    expect(failsRule(rule, of(18), of(19))).toMatch(/below the live version's 19\/20/);
    expect(failsRule({ ...rule, or_one_case: true }, of(18), of(19))).toBeNull();
    expect(failsRule({ ...rule, tolerance: 0.05 }, of(18), of(19))).toBeNull();
    expect(failsRule(rule, of(20), of(18))).toBeNull();
  });
});
