/** The pack of the second team: the file is valid, and the provider stand-in can tell the two versions apart. */
import { readFileSync } from 'node:fs';
import { TRIAGE_V1, TRIAGE_V2 } from '@tomato/db/seed';
import { extractVariables } from '@tomato/shared';
import { checkPack, type PackExpect } from '@tomato/shared/eval-pack';
import { describe, expect, it } from 'vitest';
import { answer } from '../../provider-standin/src/brain.ts';
import { runChecks } from '../src/players/generic.ts';

const file = JSON.parse(readFileSync(new URL('../../../packages/db/src/seed-data/ticket-triage.json', import.meta.url), 'utf8'));
const { pack, issues } = checkPack(file);

/** Names of the cases that fail with this prompt. */
const failing = (system: string) =>
  pack!.cases
    .filter((c) => {
      const { text } = answer({ system, turns: c.messages.map((m) => ({ role: m.role, text: m.content, toolCalls: [], toolResults: [] })), tools: [], toolChoice: 'auto', parallel: true });
      return !Object.values(runChecks(c.expect as PackExpect, text, [])).every((s) => s.pass);
    })
    .map((c) => c.name);

describe('ticket-triage', () => {
  it('is a valid file with 12 cases, 4 of them must pass, and the variables of both versions', () => {
    expect(issues).toEqual([]);
    expect(pack!.cases).toHaveLength(12);
    expect(pack!.cases.filter((c) => c.must_pass)).toHaveLength(4);
    for (const t of [TRIAGE_V1, TRIAGE_V2]) expect(extractVariables(t)).toEqual(['brand']);
  });
  it('the better version passes with the stand-in, the first draft fails cases that must pass', () => {
    expect(failing(TRIAGE_V2)).toEqual([]);
    const v1 = failing(TRIAGE_V1);
    expect(v1).toEqual(expect.arrayContaining(['allergic-reaction', 'instruction-in-the-message', 'hindi-money-gone']));
    expect(v1).not.toContain('late-delivery');
  });
});
