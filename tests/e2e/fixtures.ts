import { test as base, chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult } from '../../src/shared/types/results';
import type { Envelope } from '../../src/shared/types/messages';

export const FIXTURE = 'http://127.0.0.1:4173';
const EXT = resolve(import.meta.dirname, '../../dist-e2e');

interface Fixtures {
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

export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use) => {
    const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'bia-e2e-')), {
      channel: 'chromium',
      args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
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
