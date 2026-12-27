import { expect, it } from 'vitest';
import { judgeModelFor } from '../src/judge.ts';

it('the judge comes from another company, if the team that pays may use one', () => {
  expect(judgeModelFor('gpt-6-luna')).toEqual({ model: 'claude-haiku-5-5', sameProvider: false });
  expect(judgeModelFor('claude-haiku-5-5')).toEqual({ model: 'gpt-6-luna', sameProvider: false });
  expect(judgeModelFor('gpt-6-luna', undefined, ['openai'])).toEqual({ model: 'gpt-6-luna', sameProvider: true });
  expect(judgeModelFor('claude-haiku-5-5', undefined, ['anthropic', 'openai'])).toEqual({ model: 'gpt-6-luna', sameProvider: false });
});
