import { describe, expect, it } from 'vitest';
import { assertPiiConfig, previousVersion } from '../src/index.ts';

describe('rollback', () => {
  // Newest first, as the query returns them.
  const promotions = [{ fromVersion: 2, toVersion: 3 }, { fromVersion: 1, toVersion: 2 }, { fromVersion: null, toVersion: 1 }];
  const back = (live: number, ...revoked: number[]) => previousVersion(promotions, live, new Set(revoked));
  it('goes back one step at a time and never forward again', () => {
    expect(back(3)).toBe(2);
    expect(back(2)).toBe(1);
    expect(back(1)).toBeNull();
  });
  it('skips revoked versions', () => expect(back(3, 2)).toBe(1));
  it('ends when promotions form a circle', () => {
    expect(previousVersion([{ fromVersion: 2, toVersion: 1 }, { fromVersion: 1, toVersion: 2 }], 1, new Set([2]))).toBeNull();
  });
});

describe('allow-list', () => {
  const save = (value: string) => () => assertPiiConfig({ custom: [], disabled: [], allow: [{ type: 'pattern', value }] });
  it.each(['.*', '[0-9 ]+', '.+@.+', '[6-9][0-9]{9}'])('refuses %s, which would switch a detector off', (v) => expect(save(v)).toThrow(/more specific/));
  it.each(['.*@tomato\\.test', '1800[0-9]{6}'])('accepts %s', (v) => expect(save(v)).not.toThrow());
});
