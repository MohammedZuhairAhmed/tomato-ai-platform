import { describe, expect, it } from 'vitest';
import { assertPublicName, checkUrl, cleanUrl, isPublicAddress, publicLookup } from '../src/address.ts';

describe('the address of an added provider', () => {
  it.each([
    'http://api.example.com/v1', 'ftp://api.example.com', 'https://api.example.com:8443/v1', 'https://user@api.example.com', 'https://u:p@api.example.com', 'https://api.example.com/v1?x=1',
    'https://api.example.com/v1?', 'https://api.example.com/#a', 'https://127.0.0.1/v1', 'https://169.254.169.254/latest', 'https://10.1.2.3', 'https://172.16.0.1', 'https://192.168.1.1',
    'https://100.64.0.1', 'https://0.0.0.0', 'https://[::1]/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://[fd00::1]', 'https://[fe80::1]', 'https://[64:ff9b::7f00:1]', 'https://[2002:7f00:1::]',
    'https://2130706433/v1', 'https://0x7f000001', 'https://0177.0.0.1', 'https://127.1', 'nonsense', '',
  ])('refuses %j', (url) => expect(() => checkUrl(url)).toThrow());
  it.each([['https://api.example.com/v1/', 'https://api.example.com/v1'], ['https://API.example.com:443', 'https://api.example.com'], ['https://8.8.8.8/v1', 'https://8.8.8.8/v1'], ['https://[2606:4700::1111]/v1', 'https://[2606:4700::1111]/v1']])(
    'accepts %s in one form', (url, clean) => expect(cleanUrl(url)).toBe(clean));
  it('knows public from private numbers', () => {
    expect(['1.1.1.1', '2606:4700::1111'].map(isPublicAddress)).toEqual([true, true]);
    expect(['127.0.0.1', '::1', '::ffff:10.0.0.1', 'example.com', ''].map(isPublicAddress)).toEqual([false, false, false, false, false]);
  });
  it('a name that points to this computer is refused, when saving and when connecting', async () => {
    await expect(assertPublicName('https://localhost/v1')).rejects.toThrow(/not public/);
    for (const options of [{ all: true }, {}]) {
      const err = await new Promise((r) => publicLookup('localhost', options, (e) => r(e)));
      expect(String(err)).toMatch(/not a public one/);
    }
  });
});
