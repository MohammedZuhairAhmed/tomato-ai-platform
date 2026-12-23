import { expect, it } from 'vitest';
import { createLogger } from '../src/logger.ts';

it('logs carry no personal data, in fields, messages or errors, and odd errors do not break logging', () => {
  const lines: string[] = [];
  const log = createLogger({ write: (l: string) => void lines.push(l) });
  log.info({ note: 'call 9876543210', deep: { list: ['a@b.com'] } }, 'PAN ABCPE1234F');
  log.error({ err: new Error('user 98765 43210 failed') }, 'x');
  log.error({ err: 'just text 9876543210' });
  log.error({ err: {} }, 'y');
  log.error({ err: new Error('Failed query: insert ... params: my secret question', { cause: new Error('connection refused') }) });
  const all = lines.join('');
  expect(all).not.toContain('secret question');
  expect(all).toContain('connection refused');
  for (const raw of ['9876543210', '98765 43210', 'a@b.com', 'ABCPE1234F']) expect(all).not.toContain(raw);
  expect(JSON.parse(lines[0] as string)).toMatchObject({ note: 'call [PHONE]', deep: { list: ['[EMAIL]'] }, msg: 'PAN [PAN]' });
  expect(JSON.parse(lines[1] as string).err).toMatchObject({ name: 'Error', message: 'user [PHONE] failed' });
});
