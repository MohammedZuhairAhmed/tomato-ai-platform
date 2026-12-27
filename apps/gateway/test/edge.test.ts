/** The path for the admin app's checks must not be reachable from outside, with or without its token. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(['infra/caddy/Caddyfile', 'infra/k8s/base/Caddyfile'])('%s passes on three kinds of paths to the gateways and nothing else', (file) => {
  const text = readFileSync(`${import.meta.dirname}/../../../${file}`, 'utf8');
  const publicSite = text.slice(text.search(/^\S*:8000\S* \{$/m), text.search(/^:8080 \{$/m));
  expect(publicSite.length).toBeGreaterThan(100);
  expect([...publicSite.matchAll(/@gateway path (.*)/g)].map((m) => m[1])).toEqual(['/v1/* /api/eval/* /healthz']);
  // The only place that sends anything to a gateway is the one behind that matcher.
  expect(publicSite.match(/import gateways/g)).toHaveLength(1);
  expect(publicSite).toMatch(/handle @gateway \{\s*import gateways\s*\}/);
  expect(publicSite).not.toContain('internal');
});
