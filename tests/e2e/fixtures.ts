import { test as base, chromium, type BrowserContext, type Page } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult } from '../../src/shared/types/results';
import type { Envelope } from '../../src/shared/types/messages';

export const FIXTURE_PORT = process.env.VITE_BIA_E2E_FIXTURE_PORT ?? '4173';
export const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;
export const FIXTURE_LOCALHOST = `http://localhost:${FIXTURE_PORT}`;
// QA uses a reserved fictitious hostname mapped only inside its test Chromium.
// This avoids requiring macOS to configure a second IPv4 loopback alias.
export const FIXTURE_OTHER_HOST = process.env.VITE_BIA_E2E_FIXTURE_PORT ? 'bia-ungranted.test' : '127.0.0.2';
export const FIXTURE_OTHER = `http://${FIXTURE_OTHER_HOST}:${FIXTURE_PORT}`;
const EXT = resolve(import.meta.dirname, '../../dist-e2e');

interface Fixtures {
  /** Unpacked extension to load (default: the e2e build). */
  extPath: string;
  /** `--host-resolver-rules` entries for this test browser only (e.g. `MAP localhost:11434 127.0.0.1:5000`). */
  hostRules: string[];
  context: BrowserContext;
  extensionId: string;
  /** Extension page (the side panel UI opened in a tab) used to talk to the background. */
  panel: Page;
  /** Runs an action through the real message path: panel → background → content script. */
  exec: (action: BrowserAction, initiator?: 'user' | 'agent') => Promise<ActionResult>;
  send: <T>(msg: Record<string, unknown>) => Promise<Envelope<T>>;
  /** Opens a fixture page and returns its tab id. */
  openFixture: (path: string) => Promise<{ page: Page; tabId: number }>;
}

/**
 * A copy of the e2e build that also holds access to all sites, which Chrome
 * requires for captureVisibleTab (screenshots). The normal e2e build keeps a
 * per-site grant, so the PERMISSION_REQUIRED path stays tested too.
 */
export function allSitesBuild(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bia-e2e-allsites-'));
  cpSync(EXT, dir, { recursive: true });
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
  manifest.host_permissions = [...(manifest.host_permissions ?? []), '<all_urls>'];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

export const test = base.extend<Fixtures>({
  extPath: [EXT, { option: true }],
  hostRules: async ({}, use) => use([]),
  context: async ({ extPath, hostRules }, use) => {
    // Chromium reads the flag once, so every rule goes into the same one.
    const rules = [...(process.env.VITE_BIA_E2E_FIXTURE_PORT ? ['MAP bia-ungranted.test 127.0.0.1'] : []), ...hostRules];
    const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'bia-e2e-')), {
      channel: 'chromium',
      args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`,
        ...(rules.length ? [`--host-resolver-rules=${rules.join(', ')}`] : []),
        ...(process.env.VITE_BIA_E2E_FIXTURE_PORT ? ['--no-proxy-server'] : [])],
    });
    await use(ctx);
    await ctx.close();
  },
  extensionId: async ({ context }, use) => {
    let [sw] = context.serviceWorkers();
    sw ??= await context.waitForEvent('serviceworker');
    await use(new URL(sw.url()).host);
  },
  panel: async ({ context, extensionId }, use) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await use(page);
  },
  send: async ({ panel }, use) => {
    await use((msg) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg));
  },
  exec: async ({ send }, use) => {
    await use(async (action, initiator = 'user') => {
      const res = await send<ActionResult>({ type: 'executeAction', action, initiator });
      if (!res.ok) throw new Error(`router error: ${res.error.message}`);
      return res.data;
    });
  },
  openFixture: async ({ context, panel }, use) => {
    await use(async (path) => {
      const page = await context.newPage();
      await page.goto(`${FIXTURE}${path}`);
      const tabId = await panel.evaluate(async (url) => {
        const tabs = await chrome.tabs.query({});
        return tabs.find((t) => t.url === url)!.id!;
      }, page.url());
      return { page, tabId };
    });
  },
});

export const expect = test.expect;
