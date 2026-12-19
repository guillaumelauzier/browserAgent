/**
 * #44 G7: every local export asks first. The owner-approved warning is shown
 * before any download starts; Cancel downloads nothing. jsdom, synthetic data.
 * MemorySettings, the local-table export (SourcePicker) and the workflow run
 * export (WorkflowRunView) are rendered with a mocked background.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));
vi.mock('../../src/ui/hooks/useBackground', () => ({
  useBackground: () => ({ settings: { memory: { enabled: true } }, updateSettings: vi.fn() }),
}));

const { ConfirmedExportButton, EXPORT_WARNING, ExportWarning, LOCAL_STORAGE_NOTE } = await import('../../src/ui/components/ExportWarning');
const { MemorySettings } = await import('../../src/ui/components/MemorySettings');
const { SourcePicker } = await import('../../src/ui/components/data/SourcePicker');
const { WorkflowRunView } = await import('../../src/ui/components/workflows/WorkflowRunView');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const APPROVED = 'This file contains private data stored only in this browser. Anyone with the file can read it. Keep it out of shared folders, email and GitHub.';

let root: Root;
let host: HTMLDivElement;
const clicks: string[] = [];
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  clicks.length = 0;
  request.mockReset();
  // A download is an anchor click with a blob URL; record it instead of navigating.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => 'blob:synthetic');
  URL.revokeObjectURL = vi.fn();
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
const exportCalls = (type: string) => request.mock.calls.filter(([r]) => (r as { type: string }).type === type);

describe('ExportWarning (#44 G7)', () => {
  it('uses the owner-approved wording, and the panel states the compromised-device limit', () => {
    expect(EXPORT_WARNING).toBe(APPROVED);
    expect(LOCAL_STORAGE_NOTE).toMatch(/not protection against a compromised device/);
  });

  it('the confirmation shows the warning; Download confirms and Cancel does not', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    act(() => root.render(<ExportWarning onConfirm={onConfirm} onCancel={onCancel} />));
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(APPROVED);
    await click('Cancel');
    expect(onConfirm).not.toHaveBeenCalled();
    await click('Download');
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('ConfirmedExportButton (reusable, e.g. for the CRM CSV) only exports after Download', async () => {
    const onExport = vi.fn();
    act(() => root.render(<ConfirmedExportButton onExport={onExport}>Export CSV</ConfirmedExportButton>));
    await click('Export CSV');
    expect(host.textContent).toContain(APPROVED);
    expect(onExport).not.toHaveBeenCalled();
    await click('Cancel');
    expect(host.textContent).not.toContain(APPROVED);
    await click('Export CSV');
    await click('Download');
    expect(onExport).toHaveBeenCalledOnce();
  });
});

describe('every wired export asks before downloading (#44 G7)', () => {
  it('Memory: Export site and Export all', async () => {
    request.mockImplementation(async (r: { type: string }) => {
      if (r.type === 'memoryProjects') return ['example.com'];
      if (r.type === 'memoryList') return [];
      if (r.type === 'memoryExport') return { name: 'memory-example.com.json', json: '{}' };
      return undefined;
    });
    act(() => root.render(<MemorySettings />));
    await flush();
    expect(host.textContent).toContain(LOCAL_STORAGE_NOTE);
    for (const name of ['Export site', 'Export all']) {
      await click(name);
      expect(host.textContent).toContain(APPROVED);
      expect(exportCalls('memoryExport')).toHaveLength(0);
      await click('Cancel');
      expect(host.textContent).not.toContain(APPROVED);
    }
    expect(exportCalls('memoryExport')).toHaveLength(0);
    await click('Export site');
    await click('Download');
    expect(exportCalls('memoryExport')).toEqual([[{ type: 'memoryExport', projectId: 'example.com' }]]);
    expect(clicks).toEqual(['memory-example.com.json']);
  });

  it('Local tables: the CSV export', async () => {
    request.mockImplementation(async (r: { type: string }) => {
      if (r.type === 'tablesList') return [{ id: 't1', name: 'Synthetic table', rows: 2, columns: 2 }];
      if (r.type === 'tableExport') return { name: 'synthetic-table.csv', csv: 'a,b\n1,2' };
      return undefined;
    });
    act(() => root.render(<SourcePicker onPick={() => undefined} />));
    await click('CSV file');
    await click('Export');
    expect(host.textContent).toContain(APPROVED);
    expect(exportCalls('tableExport')).toHaveLength(0);
    await click('Download');
    expect(exportCalls('tableExport')).toHaveLength(1);
    expect(clicks).toEqual(['synthetic-table.csv']);
  });

  it('Workflow runs: the JSON export', async () => {
    request.mockImplementation(async (r: { type: string }) => {
      if (r.type === 'wfRunGet') return { run: { id: 'run-0000', workflowId: 'wf-0000', status: 'completed', startedAt: 1, stats: { steps: 0, actions: 0, agentTasks: 0 }, log: [] }, checkpoints: [] };
      if (r.type === 'wfGet') return null;
      if (r.type === 'wfRunExport') return { format: 'synthetic' };
      return undefined;
    });
    act(() => root.render(<WorkflowRunView runId="run-0000" rev={0} onDeleted={() => undefined} />));
    await flush();
    await click('Export');
    expect(host.textContent).toContain(APPROVED);
    expect(exportCalls('wfRunExport')).toHaveLength(0);
    await click('Cancel');
    expect(exportCalls('wfRunExport')).toHaveLength(0);
    await click('Export');
    await click('Download');
    expect(exportCalls('wfRunExport')).toHaveLength(1);
    expect(clicks).toEqual(['workflow-run-run-0000.json']);
  });
});
