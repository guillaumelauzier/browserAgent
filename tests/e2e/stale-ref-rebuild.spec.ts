import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * Live Test 05 regression: "the control I chose was re-rendered or removed 3 times in a row, so nothing was done"
 * on a stable Add/Remove Elements page. Cause: the worker and the content script file on disk report different
 * builds (the extension was rebuilt while a task kept the worker alive), and the worker re-injected the content
 * script before EVERY request. Each injection replaced the page's element registry, so the ref from the snapshot
 * was unknown by the time it was clicked. Reproduced here with a content.js that reports another build.
 * Synthetic page and mock model only.
 */
const EXT = resolve(import.meta.dirname, '../../dist-e2e');

async function launch(extPath: string): Promise<{ ctx: BrowserContext; panel: Page }> {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'bia-e2e-stale-')), { channel: 'chromium', args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`] });
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent('serviceworker');
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/index.html`);
  return { ctx, panel };
}

const send = <T>(page: Page, msg: Record<string, unknown>) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<{ ok: boolean; data: T }>;

test('Live Test 05: a content script of another build on disk does not make a stable control "stale" on every try', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bia-e2e-rebuilt-'));
  cpSync(EXT, folder, { recursive: true });
  const contentPath = join(folder, 'content.js');
  const content = readFileSync(contentPath, 'utf8');
  const patched = content.replace(/commit:`[0-9a-f]{40}`/, 'commit:`' + 'f'.repeat(40) + '`');
  expect(patched).not.toBe(content);
  writeFileSync(contentPath, patched);

  const { ctx, panel } = await launch(folder);
  try {
    expect((await send(panel, { type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } })).ok).toBe(true);
    expect((await send(panel, { type: 'updateSettings', patch: { executionMode: 'autonomous', privacy: { allowExternalModelText: true } } })).ok).toBe(true);
    const page = await ctx.newPage();
    await page.goto(`${FIXTURE}/add-remove.html`);
    await page.bringToFront();
    const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)!.id!, page.url());

    const started = await send<TaskRecord>(panel, { type: 'startTask', instruction: 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.', tabId });
    expect(started.ok).toBe(true);
    let task = started.data;
    const t0 = Date.now();
    while (!['completed', 'failed', 'awaiting_user', 'stopped'].includes(task.status) && Date.now() - t0 < 20_000) {
      await panel.waitForTimeout(200);
      task = (await send<TaskRecord>(panel, { type: 'getTask', id: task.id })).data;
    }
    const stale = task.log.filter((e) => /STALE_REF|re-rendered or removed/.test(e.text));
    expect(stale, stale.map((e) => e.text).join('\n')).toHaveLength(0);
    expect(task.status).toBe('completed');
    await expect(page.locator('button.added-manually')).toHaveCount(1);
    expect(task.stats.failed).toBe(0);
    expect(task.stats.modelCalls).toBe(0);
  } finally {
    await ctx.close();
  }
});
