import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// QA connector must own its fixture server. Never reuse an unknown process
// already listening on the fixture port. The QA launcher supplies an OS-selected
// port to the E2E build, fixture server and test workers through the same env.
const port = process.env.VITE_BIA_E2E_FIXTURE_PORT ?? '4173';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid synthetic fixture port');
export default defineConfig({
  ...base,
  webServer: {
    command: 'node tests/e2e/server.mjs',
    url: `http://127.0.0.1:${port}/index.html`,
    reuseExistingServer: false,
    env: { PORT: port },
  },
});
