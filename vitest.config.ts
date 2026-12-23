import { defineConfig } from 'vitest/config';

/**
 * unit         no services needed
 * integration  needs Postgres and Redis
 * e2e          needs the whole system running (scripts/dev-native.sh or docker compose)
 * failures     stops and starts Kafka, Redis, Postgres and ClickHouse; run it alone
 */
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'], exclude: ['**/*.int.test.ts', '**/node_modules/**'] } },
      { test: { name: 'integration', include: ['packages/*/test/**/*.int.test.ts', 'apps/*/test/**/*.int.test.ts'], exclude: ['**/node_modules/**'], fileParallelism: false } },
      { test: { name: 'e2e', include: ['tests/e2e/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false } },
      { test: { name: 'failures', include: ['tests/failures/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 120_000, fileParallelism: false } },
    ],
  },
});
