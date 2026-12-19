/**
 * #44 G7: the CRM captures CSV (contacts' business emails and phones) asks
 * before it downloads. The owner-approved warning is shown first; Download
 * starts exactly one download and Cancel starts none. jsdom with a mocked
 * background and a synthetic, empty CRM view: nothing is sent anywhere.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrmView } from '../../src/crm/service';
import { DEFAULT_CRM_CONFIG } from '../../src/crm/store';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ setPage: vi.fn() }) }));

const { EXPORT_WARNING } = await import('../../src/ui/components/ExportWarning');
const { CrmPage } = await import('../../src/ui/pages/CrmPage');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view: CrmView = {
  config: DEFAULT_CRM_CONFIG,
  queue: [],
  counts: { pending: 0, reviewed: 0, unavailable: 0, skipped: 0 } as CrmView['counts'],
  captures: [],
  jobs: [],
};
const CSV_NAME = 'crm-captures-synthetic.csv';

let root: Root;
let host: HTMLDivElement;
const downloads: string[] = [];
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  downloads.length = 0;
  request.mockReset();
  request.mockImplementation(async (r: { type: string }) => {
    if (r.type === 'crmView') return view;
    if (r.type === 'googleStatus') return null;
    if (r.type === 'crmExport') return { name: CSV_NAME, csv: 'name,email\nSynthetic Person,synthetic.person@example.test' };
    return undefined;
  });
  // A download is an anchor click with a blob URL; record it instead of navigating.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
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
const exportCalls = () => request.mock.calls.filter(([r]) => (r as { type: string }).type === 'crmExport');

describe('CRM captures CSV export (#44 G7)', () => {
  it('downloads nothing before the owner confirms, and nothing after Cancel', async () => {
    act(() => root.render(<CrmPage />));
    await flush();
    expect(host.querySelector('[data-testid="crm-page"]')).toBeTruthy();
    await click('Export captures (CSV)');
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(EXPORT_WARNING);
    expect(exportCalls()).toHaveLength(0);
    expect(downloads).toEqual([]);
    await click('Cancel');
    expect(host.textContent).not.toContain(EXPORT_WARNING);
    expect(exportCalls()).toHaveLength(0);
    expect(downloads).toEqual([]);
  });

  it('starts exactly one download after Download', async () => {
    act(() => root.render(<CrmPage />));
    await flush();
    await click('Export captures (CSV)');
    await click('Download');
    expect(exportCalls()).toEqual([[{ type: 'crmExport' }]]);
    expect(downloads).toEqual([CSV_NAME]);
    expect(host.textContent).not.toContain(EXPORT_WARNING);
  });
});
