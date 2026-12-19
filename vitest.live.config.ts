import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Opt-in real-service smoke run (#5). Not part of `npm test` or CI: the
 * default config only includes tests/unit and tests/integration. Even when
 * invoked, every case is skipped unless BIA_REAL_SERVICE_SMOKE=1 is set
 * outside CI (see docs/REAL-SERVICE-CERTIFICATION.md).
 */
export default defineConfig({
  resolve: { alias: { '@': resolve(import.meta.dirname, 'src') } },
  test: {
    environment: 'node',
    include: ['tests/live/**/*.live.test.ts'],
    // One case at a time; a live run never races or retries requests.
    fileParallelism: false,
    testTimeout: 120_000,
  },
});
