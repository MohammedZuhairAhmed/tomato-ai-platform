/**
 * 240 pairs of questions with the similarity that text-embedding-3-small gave them on 24 December 2026.
 * No provider is called: this checks what our own rules make of those numbers. `pnpm cache:pairs` measures new ones.
 */
import { DEFAULT_CACHE } from '@tomato/shared';
import { expect, it } from 'vitest';
import { type CacheKey, guardTokens, sameMeaningAllowed } from '../src/cache/keys.ts';
import measured from './cache-pairs.json' with { type: 'json' };

const pairs = measured as [same: boolean, a: string, b: string, similarity: number][];
const key = (question: string) => ({ question, guardTokens: guardTokens(question) }) as CacheKey;
const hits = (threshold: number, same: boolean) => pairs.filter(([s, a, b, similarity]) => s === same && similarity >= threshold && sameMeaningAllowed(key(a), key(b)));

it('no question gets the answer to a different one, down to a similarity of 0.86', () => {
  expect(pairs.filter(([same]) => !same)).toHaveLength(130);
  expect(hits(0.86, false)).toEqual([]);
  expect(DEFAULT_CACHE.threshold).toBeGreaterThanOrEqual(0.86);
});
it('and the rules leave most rewordings alone', () => {
  const found = (threshold: number): number => hits(threshold, true).length;
  expect([found(0.95), found(0.9), found(0.88)]).toEqual([4, 24, 38]);
});
it('who does something to whom: the same names in other roles are another question', () => {
  const ask = (a: string, b: string): boolean => sameMeaningAllowed(key(a), key(b));
  expect(ask('What is the visa fee for Indians travelling to Japan?', 'What is the visa fee for Japanese travelling to India?')).toBe(false);
  expect(ask('How do I send money from India to a friend in Nepal?', 'How do I receive money in India from a friend in Nepal?')).toBe(false);
  expect(ask('How long does the bus from Pune to Nashik usually take?', 'From Pune to Nashik, how long does it take by bus?')).toBe(true);
  expect(ask('How do I add my office address to my account, please?', 'I want to add my office address to my account, how?')).toBe(true);
});
