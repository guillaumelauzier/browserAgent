/**
 * The connections import card (#358) over the real routes, importer and a
 * fake worksheet: mapping, preview, approval, progress, escaping. Synthetic data only.
 */
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeCrm } from '../../src/background/crmRoutes';
import { ConnectionsImport } from '../../src/crm/connections/importer';
import { ConnectionsStore } from '../../src/crm/connections/importStore';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { exportFile, HEADER, person } from '../integration/connectionsFixtures';
import { FakeSheet, HEADERS } from '../integration/crmFakes';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req) }));
const { ConnectionsImportCard } = await import('../../src/ui/components/ConnectionsImportCard');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let sheet: FakeSheet;
let imports: ConnectionsImport;
beforeEach(async () => {
  sheet = new FakeSheet([HEADERS]);
  const store = new ConnectionsStore({ factory: new IDBFactory() });
  const service = new CrmService({ store: new CrmStore(memoryArea()), imports: store, transport: () => sheet, newId: () => crypto.randomUUID() });
  await service.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: { headerRow: 1, columns: { name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', email: 'Business email' } } });
  imports = new ConnectionsImport({ service, store, newId: () => crypto.randomUUID() });
  request.mockReset();
  request.mockImplementation((r: never) => routeCrm(r, { service, sheets: {} as never, connections: imports }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<ConnectionsImportCard hasSheet syncing={false} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
const click = (el: HTMLElement | null | undefined) => act(async () => el!.click());
const until = (fn: () => void) => vi.waitFor(async () => { await act(async () => new Promise((r) => setTimeout(r, 5))); fn(); });
async function choose(file: ReturnType<typeof exportFile>) {
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
}
function select(label: string, value: string) {
  const el = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const count = (d: string) => host.querySelector(`[data-disposition=${d}]`)?.getAttribute('data-count');

describe('ConnectionsImportCard', () => {
  it('checks, previews and writes only what is ticked, showing file content as text', async () => {
    await choose(exportFile(`${HEADER}\n${person(1)}\n<img src=x onerror=alert(1)>,Synthetic,https://www.linkedin.com/in/markup-example,,,,\nNo,Link,,,,,\n`));
    await until(() => expect(host.querySelector('[data-testid=crm-connections-mapping]')).not.toBeNull());
    expect(host.textContent).toContain("From the file's last-modified date");
    // Basis and confirmation come first.
    expect(button('Check against the worksheet')!.disabled).toBe(true);
    select('Processing basis for the import', 'legitimate_interest');
    expect(button('Check against the worksheet')!.disabled).toBe(true);
    await click(host.querySelector<HTMLInputElement>('[data-testid=crm-connections-mapping] input[type=checkbox]'));
    await click(button('Check against the worksheet'));
    await until(() => expect(count('new')).toBe('2'));
    expect(count('rejected')).toBe('1');
    expect(host.textContent).toContain('This does not mean they have none');
    expect(host.textContent).toContain('<img src=x onerror=alert(1)> Synthetic');
    expect(host.querySelector('img')).toBeNull();
    expect(sheet.cells).toHaveLength(1);
    // Nothing is ticked for the owner.
    expect(button('Keep the questions')!.disabled).toBe(true);
    await click(host.querySelector<HTMLInputElement>('[data-testid=crm-connections-preview] input[type=checkbox]'));
    await click(button('Approve & write'));
    await act(async () => imports.settled());
    await until(() => expect(host.querySelector('[data-testid=crm-connections-status]')!.textContent).toBe('completed'));
    expect(host.textContent).toContain('2 of 2 rows done');
    expect(sheet.cells).toHaveLength(3);
  });

  it('leaves unknown headers to the owner and refuses a file it cannot read', async () => {
    await choose(exportFile('Imię,Łącze\nAda,https://www.linkedin.com/in/ada-example\n'));
    await until(() => expect(host.querySelector('[data-testid=crm-connections-mapping] [role=alert]')).not.toBeNull());
    select('Export column for Profile link', '1');
    expect(host.querySelector('[data-testid=crm-connections-mapping] [role=alert]')).toBeNull();
    await choose(exportFile(new Uint8Array([0x50, 0x4b, 3, 4])));
    await until(() => expect(host.querySelector('[role=alert]')?.textContent).toMatch(/by hand/));
    expect(host.querySelector('[data-testid=crm-connections-mapping]')).toBeNull();
    expect(request.mock.calls.map(([r]) => (r as { type: string }).type)).toEqual(['crmImportStatus']);
  });
});
