import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// QA connector must own its fixture server. Never reuse an unknown process
// already listening on the fixture port.
export default defineConfig({
  ...base,
  webServer: {
    command: 'node tests/e2e/server.mjs',
    url: 'http://127.0.0.1:4173/index.html',
    reuseExistingServer: false,
    env: { PORT: '4173' },
  },
});
