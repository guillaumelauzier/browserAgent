import { chromium, type Page } from '@playwright/test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, FIXTURE, test } from './fixtures';
import type { RegistryProject } from '../../src/research/orchestration/registry';

// Registry backup and restore (#44 G6) in the real extension side panel.
// Synthetic local mock conversation links and placeholder Drive IDs only;
// nothing is opened, sent or uploaded: the file stays in the test's temp dir.
// (The registry modules read Vite's import.meta.env, so the backup envelope is
// written out here rather than imported.)

const chat = (platform: 'chatgpt' | 'perplexity' | 'gemini', id: string) => `${FIXTURE}/mock-chat/${platform}/c/${id}`;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const BACKUP_FORMAT = 'bia-registry-backup';

function syntheticBackup(): string {
  const researcher = (provider: 'perplexity' | 'gemini', id: string, key: string, priority: number) => ({
    id,
    provider,
    label: `${provider === 'perplexity' ? 'Perplexity' : 'Gemini'} 1`,
    conversationUrl: chat(provider, key),
    role: 'Synthetic role',
    priority,
    enabled: true,
    required: true,
    createdAt: T0,
    updatedAt: T0,
  });
  const project = {
    schemaVersion: 1,
    id: 'prj-backup0001',
    name: 'Synthetic backup pool',
    archived: false,
    revision: 4,
    coordinator: { active: { generation: 1, conversationUrl: chat('chatgpt', 'bak-coord-0001'), state: 'active', activatedAt: T0 }, archived: [] },
    researchers: [researcher('perplexity', 'perplexity-bak0001', 'bak-px-0001', 0), researcher('gemini', 'gemini-bak0002', 'bak-gm-0001', 1)],
    retiredAgentIds: [],
    drive: { folderId: 'syntheticFolder0000', registerSpreadsheetId: 'syntheticSheet0000', registerRange: 'Register!A1:H', libraryFolderIds: [] },
    createdAt: T0,
    updatedAt: T0,
  };
  return JSON.stringify({ format: BACKUP_FORMAT, version: 1, warning: 'PRIVATE BACKUP. Synthetic test file.', exportedAt: T0, projects: [project] });
}

type Send = <T>(msg: Record<string, unknown>) => Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>;
const sender = (panel: Page): Send => (msg) => panel.evaluate((m) => chrome.runtime.sendMessage(m), msg);

async function stored(send: Send): Promise<RegistryProject[]> {
  const r = await send<RegistryProject[]>({ type: 'orchList' });
  if (!r.ok) throw new Error(r.error.message);
  return r.data;
}

async function openPools(panel: Page) {
  await panel.getByRole('tab', { name: 'Loop' }).click();
  await panel.getByRole('button', { name: 'Researcher pools' }).click();
  await expect(panel.getByTestId('registry-backup')).toBeVisible();
}

async function pickBackup(panel: Page, json: string) {
  await panel.getByLabel('Registry backup file').setInputFiles({ name: 'bia-registry-backup-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(json) });
}

test.describe('registry backup and restore (#44 G6)', () => {
  test('restores a backup into a fresh registry, exports it, and restores the export into another fresh profile', async ({ panel, send }) => {
    await openPools(panel);
    await expect(panel.getByTestId('backup-warning')).toContainText('PRIVATE BACKUP.');

    // Refusals show a fixed message and write nothing.
    await pickBackup(panel, '{"format":"something-else","name":"Synthetic backup pool"}');
    await expect(panel.getByRole('alert')).toHaveText('The file is not a BrowserAgent registry backup.');
    await expect(panel.getByTestId('registry-backup')).not.toContainText('Synthetic backup pool');

    // Preview, Cancel: nothing is written.
    const seed = syntheticBackup();
    await pickBackup(panel, seed);
    await expect(panel.getByTestId('restore-preview')).toContainText('The backup has 1 project (2 researchers, 0 archived coordinator generations)');
    await expect(panel.getByTestId('restore-preview')).toContainText('1 added');
    await panel.getByTestId('restore-preview').getByRole('button', { name: 'Cancel' }).click();
    await expect(panel.getByTestId('restore-preview')).toHaveCount(0);
    expect(await stored(send)).toEqual([]);

    // Preview, Restore.
    await pickBackup(panel, seed);
    await panel.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(panel.getByRole('status')).toHaveText('Restored 1 project: 1 added, 0 replaced, 0 kept unchanged.');
    await expect(panel.getByRole('button', { name: /Synthetic backup pool/ })).toBeVisible();
    const [restored] = await stored(send);
    expect(restored).toMatchObject({ id: 'prj-backup0001', name: 'Synthetic backup pool', revision: 0 });

    // Export: the private-data warning first, then the download.
    await panel.getByRole('button', { name: 'Export registry backup' }).click();
    await expect(panel.getByTestId('export-warning')).toBeVisible();
    const [download] = await Promise.all([panel.waitForEvent('download'), panel.getByTestId('export-warning').getByRole('button', { name: 'Download' }).click()]);
    expect(download.suggestedFilename()).toMatch(/^bia-registry-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const exported = readFileSync((await download.path())!, 'utf8');
    const parsed = JSON.parse(exported) as { format: string; warning: string; projects: RegistryProject[] };
    expect(parsed.format).toBe(BACKUP_FORMAT);
    expect(parsed.warning).toMatch(/^PRIVATE BACKUP\./);
    expect(parsed.projects).toEqual([restored]);
    expect(exported).not.toMatch(/apiKey|"token"|clientId|password|secret/i);

    // Restoring the same file here replaces the project with the same ID.
    await pickBackup(panel, exported);
    await expect(panel.getByTestId('restore-preview')).toContainText('1 replaced');
    await expect(panel.getByTestId('restore-replaced')).toContainText('Synthetic backup pool');

    // A fresh profile: restore the exported file there.
    const ext = resolve(import.meta.dirname, '../../dist-e2e');
    const fresh = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'bia-e2e-')), {
      channel: 'chromium',
      args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
    try {
      let [sw] = fresh.serviceWorkers();
      sw ??= await fresh.waitForEvent('serviceworker');
      const panel2 = await fresh.newPage();
      await panel2.goto(`chrome-extension://${new URL(sw.url()).host}/sidepanel/index.html`);
      const send2 = sender(panel2);
      expect(await stored(send2)).toEqual([]);
      await openPools(panel2);
      await pickBackup(panel2, exported);
      await expect(panel2.getByTestId('restore-preview')).toContainText('1 added');
      await panel2.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(panel2.getByRole('status')).toContainText('Restored 1 project');
      expect(await stored(send2)).toEqual([restored]);
    } finally {
      await fresh.close();
    }
  });
});
