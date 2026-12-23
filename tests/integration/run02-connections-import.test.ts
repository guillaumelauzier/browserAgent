/**
 * RUN-02 (#373): a synthetic connections export (#358) from file to worksheet
 * readback. Expected rows and cells come from the hand-written tables in
 * `fixtures/run02/connections.ts`.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectExport, readExport, type ImportRow } from '../../src/crm/connections/exportFile';
import { ConnectionsImport } from '../../src/crm/connections/importer';
import { ConnectionsStore } from '../../src/crm/connections/importStore';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { DELETED_ROW, EXPECTED_ROWS, EXPORT, HIDDEN_CONFLICT, WORKSHEET_AFTER, WORKSHEET_BEFORE, WORKSHEET_HEADERS } from '../fixtures/run02/connections';
import { exportFile } from './connectionsFixtures';
import { FakeSheet } from './crmFakes';

const START = { sourceDate: { date: '2026-11-30', origin: 'owner' as const }, basis: 'consent' as const, confirmed: true };

// An import opens no page and calls no model: any browser or network access throws.
const touched = vi.fn();
beforeEach(() => {
  touched.mockClear();
  const trap = (name: string) => new Proxy(() => undefined, { get: () => { touched(name); throw new Error(`${name} was used`); }, apply: () => { touched(name); throw new Error(`${name} was called`); } });
  for (const name of ['chrome', 'fetch', 'XMLHttpRequest', 'open']) vi.stubGlobal(name, trap(name));
});
afterEach(() => void vi.unstubAllGlobals());

async function setup() {
  const sheet = new FakeSheet([WORKSHEET_HEADERS, ...WORKSHEET_BEFORE.map((r) => [...r])]);
  const store = new ConnectionsStore({ factory: new IDBFactory() });
  let serial = 0;
  const newId = () => `id-${++serial}`;
  const service = new CrmService({ store: new CrmStore(memoryArea()), imports: store, transport: () => sheet, newId });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'URL', email: 'Email Address', phone: 'Phone', company: 'Company', source: 'Source' } },
  });
  const { view } = await service.importQueue();
  await service.deleteContact(view.queue.find((q) => q.rowHint === DELETED_ROW)!.id);
  sheet.cells.splice(DELETED_ROW - 1, 1);
  const imports = new ConnectionsImport({ service, store, newId });
  /** Checks the first `take` rows of the export, cut into pieces of 13 bytes. */
  const check = async (take = Infinity, text = EXPORT) => {
    const file = exportFile(text, { chunk: 13 });
    const inspection = await inspectExport(file);
    const rows: ImportRow[] = [];
    await readExport(file, inspection, inspection.mapping, async (r) => void rows.push(...r));
    const { id } = await imports.begin(START);
    const some = rows.slice(0, take);
    await imports.rows(id, 0, some);
    return imports.finish(id, some.length);
  };
  const cells = () => sheet.cells.slice(1).map((r) => WORKSHEET_HEADERS.map((_, i) => r[i]?.value ?? ''));
  return { sheet, imports, check, cells, writes: () => sheet.log.filter((l) => /^(write|format)/.test(l)).length };
}

it('RUN-02 import: gives every input row its expected disposition, in file order', async () => {
  const { check, writes } = await setup();
  let before: Record<string, number> = {};
  let reasons: Record<string, number> = {};
  const added = (now: Record<string, number>, was: Record<string, number>) => Object.keys(now).filter((k) => now[k] !== (was[k] ?? 0));
  const got: [string, string, string?][] = [];
  for (const [i, [name]] of EXPECTED_ROWS.entries()) {
    const { summary } = await check(i + 1);
    expect(summary.rows).toBe(i + 1);
    const [disposition, ...more] = added(summary.counts, before);
    expect(more).toEqual([]);
    const [reason] = added(summary.reasons, reasons);
    got.push(reason ? [name, disposition!, reason] : [name, disposition!]);
    before = summary.counts;
    reasons = summary.reasons;
  }
  expect(got).toEqual(EXPECTED_ROWS);
  expect((await check()).summary.rows).toBe(EXPECTED_ROWS.length);
  expect(writes()).toBe(0);
  expect(touched).not.toHaveBeenCalled();
});

it('RUN-02 import: the approved rows give the expected worksheet, and the same export again writes nothing', async () => {
  const { sheet, imports, check, cells, writes } = await setup();
  const preview = await check();
  expect(cells()).toEqual(WORKSHEET_BEFORE.filter((_, i) => i !== DELETED_ROW - 2));
  await imports.approve(preview.id, { newRows: true, fills: true });
  await imports.settled();
  expect((await imports.status())!.record).toMatchObject({ status: 'completed', results: { written: 3 } });
  expect(cells()).toEqual(WORKSHEET_AFTER);
  // Missing email or phone in an export is not a confirmed absence: no colour.
  expect(sheet.cells.flat().some((c) => c.background ?? c.backgroundStyle)).toBe(false);

  const n = writes();
  const { counts } = (await check()).summary;
  expect([counts.new, counts.update]).toEqual([0, 0]);
  expect(writes()).toBe(n);
  expect(touched).not.toHaveBeenCalled();
});

// Known gap, see docs/RUN-02-PILOT.md. Nothing wrong is written, but the row is counted as a duplicate. Change to `it` once fixed.
it.fails('RUN-02 import: a repeated profile with the CRM ID of another contact is a question', async () => {
  const { check } = await setup();
  const { counts } = (await check(Infinity, HIDDEN_CONFLICT)).summary;
  expect(counts).toMatchObject({ unchanged: 1, ambiguous: 1, duplicate: 0 });
});
