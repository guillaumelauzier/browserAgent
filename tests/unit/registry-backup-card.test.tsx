/**
 * Registry backup and restore UI (#44 G6), jsdom with a mocked background.
 * Synthetic data only. Export asks first and shows both warnings; restore
 * previews counts, writes only on Restore, and shows fixed error messages that
 * never echo the file.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RestorePlanOk } from '../../src/research/orchestration/backupRestore';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));

const { RegistryBackupCard } = await import('../../src/ui/components/loop/RegistryBackupCard');
const { EXPORT_WARNING } = await import('../../src/ui/components/ExportWarning');
const { BACKUP_WARNING } = await import('../../src/research/orchestration/privacy');
const { MAX_BACKUP_BYTES, RESTORE_ERROR_TEXT } = await import('../../src/research/orchestration/backupRestore');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const downloads: string[] = [];
const onRestored = vi.fn();
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  downloads.length = 0;
  request.mockReset();
  onRestored.mockReset();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => 'blob:synthetic');
  URL.revokeObjectURL = vi.fn();
  act(() => root.render(<RegistryBackupCard onRestored={onRestored} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
const click = async (name: string) => {
  const b = button(name);
  expect(b, name).toBeTruthy();
  await act(async () => b!.click());
  await flush();
};
const calls = (type: string) => request.mock.calls.map(([r]) => r as { type: string } & Record<string, unknown>).filter((r) => r.type === type);

/** Picks a file in the restore input. */
async function pick(file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
  await flush();
  await flush();
}

const SYNTHETIC_JSON = JSON.stringify({ format: 'bia-registry-backup', version: 1, projects: [{ name: 'Synthetic secret project name', url: 'https://chatgpt.com/c/fixture-0000' }] });
const PLAN: RestorePlanOk = {
  ok: true,
  counts: { inBackup: 2, added: 1, replaced: 1, kept: 3, researchers: 5, archivedCoordinators: 1 },
  replacedNames: ['Synthetic local pool'],
  stateToken: '4:0000abcd',
};

describe('RegistryBackupCard (#44 G6)', () => {
  it('shows the private-backup warning and exports only after the export warning is confirmed', async () => {
    expect(host.querySelector('[data-testid="backup-warning"]')?.textContent).toBe(BACKUP_WARNING);
    expect(host.textContent).toMatch(/Back up before updating or rolling back/);
    request.mockResolvedValueOnce({ fileName: 'bia-registry-backup-2026-12-01.json', json: '{}', warning: BACKUP_WARNING, projectCount: 2 });

    await click('Export registry backup');
    expect(host.textContent).toContain(EXPORT_WARNING);
    expect(request).not.toHaveBeenCalled();
    await click('Cancel');
    expect(request).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);

    await click('Export registry backup');
    await click('Download');
    expect(calls('orchBackupExport')).toEqual([{ type: 'orchBackupExport', confirmed: true }]);
    expect(downloads).toEqual(['bia-registry-backup-2026-12-01.json']);
    expect(host.textContent).toContain('Backup of 2 projects saved');
  });

  it('previews the counts, then restores only on Restore', async () => {
    request.mockResolvedValueOnce(PLAN);
    await pick(new File([SYNTHETIC_JSON], 'backup.json', { type: 'application/json' }));
    expect(calls('orchBackupPreview')).toEqual([{ type: 'orchBackupPreview', json: SYNTHETIC_JSON }]);
    const preview = host.querySelector('[data-testid="restore-preview"]')!;
    expect(preview.textContent).toContain('The backup has 2 projects (5 researchers, 1 archived coordinator generation)');
    expect(preview.textContent).toContain('1 added');
    expect(preview.textContent).toContain('1 replaced');
    expect(preview.textContent).toContain('3 kept unchanged');
    expect(preview.textContent).toContain('Synthetic local pool');
    // Nothing from the file is shown.
    expect(host.textContent).not.toContain('Synthetic secret project name');
    expect(calls('orchBackupRestore')).toEqual([]);

    request.mockResolvedValueOnce({ ok: true, counts: PLAN.counts });
    await click('Restore');
    expect(calls('orchBackupRestore')).toEqual([{ type: 'orchBackupRestore', json: SYNTHETIC_JSON, confirmed: true, stateToken: PLAN.stateToken }]);
    expect(onRestored).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-testid="restore-preview"]')).toBeNull();
    expect(host.textContent).toContain('Restored 2 projects: 1 added, 1 replaced, 3 kept unchanged.');
  });

  it('cancel writes nothing', async () => {
    request.mockResolvedValueOnce(PLAN);
    await pick(new File([SYNTHETIC_JSON], 'backup.json'));
    await click('Cancel');
    expect(host.querySelector('[data-testid="restore-preview"]')).toBeNull();
    expect(calls('orchBackupRestore')).toEqual([]);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('refuses an oversized file before reading it', async () => {
    const big = new File(['{}'], 'big.json');
    Object.defineProperty(big, 'size', { value: MAX_BACKUP_BYTES + 1 });
    const text = vi.spyOn(big, 'text');
    await pick(big);
    expect(text).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(RESTORE_ERROR_TEXT.too_large);
  });

  it('maps refusals to fixed messages and never echoes the file', async () => {
    request.mockResolvedValueOnce({ ok: false, code: 'invalid_projects', problemCount: 3 });
    await pick(new File([SYNTHETIC_JSON], 'backup.json'));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(RESTORE_ERROR_TEXT.invalid_projects);
    expect(host.textContent).not.toMatch(/fixture-0000|Synthetic secret project name/);

    // A background error message is not shown either: only the fixed text.
    request.mockRejectedValueOnce(new Error('Synthetic secret project name https://chatgpt.com/c/fixture-0000'));
    await pick(new File([SYNTHETIC_JSON], 'backup.json'));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The restore failed. Nothing was restored.');
    expect(host.textContent).not.toMatch(/fixture-0000|Synthetic secret project name/);

    // A change between preview and restore.
    request.mockResolvedValueOnce(PLAN).mockResolvedValueOnce({ ok: false, code: 'changed', problemCount: 1 });
    await pick(new File([SYNTHETIC_JSON], 'backup.json'));
    await click('Restore');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(RESTORE_ERROR_TEXT.changed);
    expect(onRestored).not.toHaveBeenCalled();
  });
});
