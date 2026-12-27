import type { PolicyDefinition } from '@tomato/shared';

export interface AbTest {
  /** 1, 2, 3 for people. A version is also used up by the end of a test, so those jump. */
  n: number;
  version: number;
  arms: { model: string; percent: number }[];
  /** `ended` with a winner, or `replaced` when somebody changed the settings while it ran. */
  state: 'running' | 'ended' | 'replaced';
  winner: string | null;
}
export interface PolicyChange {
  action: string;
  before: unknown;
  after: unknown;
}

const definitionOf = (v: unknown): PolicyDefinition | undefined => (v as { definition?: PolicyDefinition } | null)?.definition;

/** The A/B tests of one policy from its history, oldest first. `version` is the one the policy has now. */
export function abTests(history: PolicyChange[], version: number): AbTest[] {
  const tests: AbTest[] = [];
  let at = 0;
  for (const h of history) {
    const next = definitionOf(h.after);
    // Same rule as in the database: only another definition is another version.
    if (!next || (at > 0 && JSON.stringify(next) === JSON.stringify(definitionOf(h.before)))) continue;
    const last = tests.at(-1);
    if (last?.state === 'running') {
      const ended = h.action === 'policy.end_test' && next.kind === 'ordered';
      last.state = ended ? 'ended' : 'replaced';
      last.winner = ended ? (next.models[0] ?? null) : null;
    }
    at += 1;
    if (next.kind === 'split') tests.push({ n: tests.length + 1, version: at, arms: next.arms.map(({ model, percent }) => ({ model, percent })), state: 'running', winner: null });
  }
  // A history that starts later than the policy still ends at the version of today.
  return tests.map((t) => ({ ...t, version: t.version + version - at }));
}
