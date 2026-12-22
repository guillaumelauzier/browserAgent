import { defineConfig } from '@playwright/test';

/**
 * Opt-in recovery validation against REAL local model servers (#134). Not
 * part of `npm run test:e2e`, `npm test` or CI: tests/live-local/recovery.spec.ts
 * refuses to run unless BIA_LIVE_LOCAL=1 and CI is unset. One worker: the
 * cases start and stop servers on the fixed ports 11434 and 8080.
 */
export default defineConfig({
  testDir: 'tests/live-local',
  // A small model on a CPU is slow; a case is several model calls.
  timeout: 240_000,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: { trace: 'off' },
  webServer: {
    command: 'node tests/e2e/server.mjs',
    url: 'http://127.0.0.1:4173/index.html',
    reuseExistingServer: true,
    env: { PORT: '4173' },
  },
});
