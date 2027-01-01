import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './playwright.preflight.ts',
  timeout: 60_000,
  workers: 1,
  // A committed test.only would silently skip the rest of the suite in CI.
  forbidOnly: !!process.env.CI,
  fullyParallel: false,
  reporter: process.env.GITHUB_ACTIONS === 'true' ? [['list'], ['./qa-reporter.mjs']] : [['list']],
  use: { trace: 'off' },
  webServer: {
    command: 'node tests/e2e/server.mjs',
    url: 'http://127.0.0.1:4173/index.html',
    reuseExistingServer: true,
    env: { PORT: '4173' },
  },
});
