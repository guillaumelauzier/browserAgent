import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from './fixtures';

/**
 * Build identity in Settings and the local update procedure (docs/UPDATING.md;
 * part of #46, #76). Real extension, synthetic data only. The Reload button on
 * chrome://extensions cannot be clicked by automation, and chrome.runtime.reload()
 * leaves a --load-extension build disabled in this harness, so a browser restart
 * on the same profile stands in for it: both make Chrome read the folder again.
 * The macOS Chrome UI steps stay owner-run.
 */
const EXT = resolve(import.meta.dirname, '../../dist-e2e');
const builtVersion = (JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')) as { version: string }).version;

test.describe('Settings → About this build', () => {
  test('shows the manifest version, the build commit (full SHA in the tooltip) and the build date', async ({ panel }) => {
    await panel.getByRole('tab', { name: 'Settings' }).click();
    const card = panel.locator('.card', { hasText: 'About this build' });
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('build-version')).toHaveText(builtVersion);
    await expect(card.getByTestId('build-commit')).toHaveText(/^[0-9a-f]{7}(-dirty)?$/);
    await expect(card.getByTestId('build-commit')).toHaveAttribute('title', /^Full commit: [0-9a-f]{40}$/);
    await expect(card.getByTestId('build-date')).toHaveText(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    await expect(card.getByRole('button', { name: 'Copy full commit' })).toBeVisible();
  });
});

/** Launches Chrome with one unpacked extension folder in a given profile; returns its ID and a panel page. */
async function launch(profile: string, extPath: string): Promise<{ ctx: BrowserContext; id: string; panel: Page }> {
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`] });
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  return { ctx, id, panel: await openPanel(ctx, id) };
}

async function openPanel(ctx: BrowserContext, id: string): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/sidepanel/index.html`);
  return page;
}

const send = <T>(page: Page, msg: Record<string, unknown>) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<{ ok: boolean; data: T }>;
const SYNTHETIC_CSV = 'name,company\nSynthetic Person,Example Co\n';

test.describe('Updating the unpacked extension in place (docs/UPDATING.md)', () => {
  test('a rebuilt build in the same folder keeps the extension ID, chrome.storage.local and IndexedDB; another folder is a new, empty extension', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'bia-e2e-update-'));
    const folder = mkdtempSync(join(tmpdir(), 'bia-e2e-unpacked-'));
    cpSync(EXT, folder, { recursive: true });

    // 1. The installed build: the owner configures it and keeps local data.
    const first = await launch(profile, folder);
    let table: [string, number] = ['', 0];
    try {
      expect((await send(first.panel, { type: 'updateSettings', patch: { executionMode: 'assisted', domainPolicy: { allow: ['example.com'] } } })).ok).toBe(true);
      const imported = await send<{ name: string; rows: number }>(first.panel, { type: 'tableImport', name: 'synthetic-contacts.csv', text: SYNTHETIC_CSV });
      expect(imported.ok).toBe(true);
      table = [imported.data.name, imported.data.rows];
    } finally {
      await first.ctx.close();
    }

    // 2. `git pull && npm ci && npm run build` replaces the files in the SAME folder (simulated: a newer manifest version).
    const manifestPath = join(folder, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: string };
    const newer = `${manifest.version}.1`;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: newer }, null, 2));

    // 3. Chrome loads the folder again (the owner clicks Reload; here a browser restart, which
    // re-reads the folder the same way): same ID, new version, settings and IndexedDB kept.
    const updated = await launch(profile, folder);
    try {
      expect(updated.id).toBe(first.id);
      expect(await updated.panel.evaluate(() => chrome.runtime.getManifest().version)).toBe(newer);
      const s = await send<{ executionMode: string; domainPolicy: { allow: string[] } }>(updated.panel, { type: 'getSettings' });
      expect(s.data.executionMode).toBe('assisted');
      expect(s.data.domainPolicy.allow).toEqual(['example.com']);
      const tables = await send<{ name: string; rows: number }[]>(updated.panel, { type: 'tablesList' });
      expect(tables.data.map((t) => [t.name, t.rows])).toEqual([table]);
      expect(table[0]).toBe('synthetic-contacts');
      await updated.panel.getByRole('tab', { name: 'Settings' }).click();
      await expect(updated.panel.getByTestId('build-version')).toHaveText(newer);
    } finally {
      await updated.ctx.close();
    }

    // 4. "Load unpacked" from a different folder: a different ID with empty storage (what UPDATING.md warns about).
    const otherFolder = mkdtempSync(join(tmpdir(), 'bia-e2e-unpacked-other-'));
    cpSync(EXT, otherFolder, { recursive: true });
    const other = await launch(profile, otherFolder);
    try {
      expect(other.id).not.toBe(first.id);
      expect((await send<{ executionMode: string }>(other.panel, { type: 'getSettings' })).data.executionMode).not.toBe('assisted');
      expect((await send<unknown[]>(other.panel, { type: 'tablesList' })).data).toEqual([]);
    } finally {
      await other.ctx.close();
    }
  });
});
