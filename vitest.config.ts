import { defineConfig } from 'vitest/config';

/** Providers with an address that was typed in exist only in tests. The containers get this from .env. */
const env = { CUSTOM_PROVIDERS: 'true' };

/**
 * unit         no services needed
 * integration  needs Postgres and Redis
 * e2e          needs the whole system running (scripts/dev-native.sh or docker compose)
 * failures     stops and starts Kafka, Redis, Postgres and ClickHouse; run it alone
 */
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', env, include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'], exclude: ['**/*.int.test.ts', '**/node_modules/**'] } },
      { test: { name: 'integration', env, include: ['packages/*/test/**/*.int.test.ts', 'apps/*/test/**/*.int.test.ts'], exclude: ['**/node_modules/**'], fileParallelism: false } },
      { test: { name: 'e2e', env, include: ['tests/e2e/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false } },
      { test: { name: 'failures', env, include: ['tests/failures/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 120_000, fileParallelism: false } },
    ],
  },
});
