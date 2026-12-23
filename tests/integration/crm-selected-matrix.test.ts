/**
 * The 17-profile matrix of #359: synthetic page → reader → preview → approved
 * write → readback on a fake worksheet. EXPECTED is written by hand from the
 * page descriptions, not derived from the code under test.
 */
import { describe, expect, it, vi } from 'vitest';
import { COLORS } from '../../src/crm/formatting';
import { PROGRESS_TTL_MS, type Selection } from '../../src/crm/selectedReview';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { Rgb } from '../../src/crm/types';
import { MATRIX_PAGES, matrixUrl } from '../fixtures/contactCards';
import { readInDom } from '../fixtures/contactCardDom';
import { FakeSheet, type FakeCell } from './crmFakes';

const YELLOW: Rgb = { red: 1, green: 1, blue: 0 };
const FIRST_ROW = 4;
/** Profile shown in rows 4–20: never the row order of the matrix. */
const ORDER = [13, 0, 14, 3, 12, 5, 10, 1, 15, 8, 11, 2, 7, 16, 6, 9, 4];
const rowOf = (profile: number) => ORDER.indexOf(profile) + FIRST_ROW;
const [EMAIL, PHONE, STATUS] = [2, 4, 5];
const CONCLUSIVE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

/** Every cell that must change: [row, column, value, colour]. Any other change is a wrong-row or wrong-cell write. */
const EXPECTED: [number, number, string, Rgb?][] = [
  // row 4: missing profile the owner has not confirmed → nothing
  [5, EMAIL, 'm0@example.test'], [5, PHONE, '+1 202 555 0100'],
  [7, EMAIL, '', COLORS.grey], [7, PHONE, '', COLORS.grey],
  [8, STATUS, 'Profile unavailable (confirmed)', COLORS.red],
  [9, EMAIL, 'm5@example.test'], [9, PHONE, '', COLORS.grey],
  // row 10: email filled in and phone coloured by the owner → nothing
  [11, EMAIL, 'm1@example.test'], [11, PHONE, '', COLORS.grey],
  [13, EMAIL, '', COLORS.grey], [13, PHONE, '+1 202 555 0108'],
  // row 14: email is a formula showing blank, phone a link without text → nothing
  [15, EMAIL, '', COLORS.grey], [15, PHONE, '+1 202 555 0102'],
  [16, EMAIL, 'm7@example.test'], [16, PHONE, '+1 202 555 0107'],
  [18, EMAIL, '', COLORS.grey], [18, PHONE, '', COLORS.grey],
  [19, EMAIL, '', COLORS.grey], [19, PHONE, '', COLORS.grey],
  [20, EMAIL, 'm4@example.test'], [20, PHONE, '+1 202 555 0104'],
];

async function setup() {
  const sheet = new FakeSheet([
    ['Synthetic list'], [],
    ['Notes', 'Email Address', 'URL', 'Phone', 'Review status', 'Score'],
    ...ORDER.map((p): (string | FakeCell)[] => ['note ' + p, '', matrixUrl(p), '', '', { value: String(p), formula: true, background: YELLOW }]),
  ]);
  sheet.cell(rowOf(10), EMAIL).value = 'kept@example.test';
  sheet.cell(rowOf(10), PHONE).background = YELLOW;
  sheet.cell(rowOf(11), EMAIL).formula = true;
  sheet.cell(rowOf(11), PHONE).link = 'https://example.test/call';
  const store = new CrmStore(memoryArea());
  let serial = 0;
  let now = Date.UTC(2026, 0, 2);
  const service = new CrmService({ store, transport: () => sheet, newId: () => 'job-' + ++serial, now: () => now });
  await service.configure({
    sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' },
    schema: { headerRow: 3, columns: { profileUrl: 'URL', email: 'Email Address', phone: 'Phone', reviewStatus: 'Review status' } },
  });
  const { view } = await service.importQueue();
  const item = (p: number) => view.queue.find(q => q.profileUrl === matrixUrl(p))!;
  const select = (profiles: number[], basis: Selection['basis'] = 'consent'): Selection => ({
    sheetKey: view.selectionKey!, confirmed: true, basis,
    rows: profiles.map(p => ({ id: item(p).id, url: matrixUrl(p), row: item(p).rowHint })),
  });
  let open = 0;
  const peak = { tabs: 0 };
  const reader = vi.fn(async (url: string) => {
    peak.tabs = Math.max(peak.tabs, ++open);
    try { return await readInDom(url, MATRIX_PAGES[Number(url.split('-').pop())]!); } finally { open--; }
  });
  const approveAll = async (job: Awaited<ReturnType<CrmService['previewSelected']>>['job']) => {
    await service.approve(job.id, job.plans.flatMap(p => p.changes.map(c => ({ contactId: p.contactId, key: c.key, approved: true }))), true);
    return service.run(job.id);
  };
  return { sheet, store, service, item, select, reader, peak, approveAll, advance: (ms: number) => { now += ms; } };
}
const writes = (sheet: FakeSheet) => sheet.log.filter(l => /write|format/.test(l));
const stopped = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a stop'); }, (e: Error) => e.message);

describe('17-profile matrix: conclusive batch', () => {
  it('changes exactly the expected cells and nothing else', async () => {
    const { sheet, service, item, select, reader, peak, approveAll } = await setup();
    await service.review(item(12).id, 'profile_unavailable');
    const wanted = structuredClone(sheet.cells);
    for (const [row, column, value, colour] of EXPECTED)
      wanted[row - 1]![column - 1] = { value, ...(colour && { background: colour, backgroundStyle: colour }) };

    const { job, reports } = await service.previewSelected(select(CONCLUSIVE), reader);
    expect(writes(sheet)).toEqual([]);
    expect(peak.tabs).toBe(3);
    expect(reports.filter(r => r.profile).map(r => [r.row, r.profile])).toEqual([[8, 'unavailable'], [4, 'possibly_missing']]);
    expect(job.plans.map(p => p.row)).not.toContain(4);

    const done = await approveAll(job);
    expect(done.status).toBe('completed');
    expect(done.results.every(r => r.result === 'verified')).toBe(true);
    expect(sheet.cells).toEqual(wanted);

    const before = writes(sheet).length;
    expect((await service.previewSelected(select(CONCLUSIVE), reader)).job.plans).toEqual([]);
    expect(writes(sheet)).toHaveLength(before);
  });

  it('keeps a status the sheet already shows and only colours it', async () => {
    const { sheet, service, item, select, reader, approveAll } = await setup();
    sheet.cell(rowOf(12), STATUS).value = 'Owner text';
    await service.review(item(12).id, 'profile_unavailable');
    await approveAll((await service.previewSelected(select([12]), reader)).job);
    expect(sheet.cell(rowOf(12), STATUS)).toEqual({ value: 'Owner text', background: COLORS.red, backgroundStyle: COLORS.red });
  });

  it('a queue record alone never turns a readable profile red', async () => {
    const { service, item, select, reader } = await setup();
    await service.review(item(0).id, 'profile_unavailable');
    const { job } = await service.previewSelected(select([0]), reader);
    expect(job.plans.flatMap(p => p.formatPreview)).toEqual([]);
  });

  it('writes nothing after the rows shift, before or after the preview', async () => {
    const { sheet, service, select, reader, approveAll } = await setup();
    const { job } = await service.previewSelected(select([0, 3, 5]), reader);
    sheet.cells.splice(FIRST_ROW - 1, 0, [{ value: 'inserted' }]);
    const shifted = structuredClone(sheet.cells);
    expect((await approveAll(job)).results.map(r => r.result)).toEqual(['conflict', 'conflict', 'conflict']);
    reader.mockClear();
    await stopped(service.previewSelected(select([0, 3, 5]), reader));
    expect(reader).not.toHaveBeenCalled();
    expect(sheet.cells).toEqual(shifted);
  });
});

describe('17-profile matrix: blocked batches', () => {
  it.each([
    [14, 'row 6 (the page belongs to another profile)'],
    [15, 'row 12 (a security check was shown)'],
    [16, 'row 17 (a sign-in page was shown)'],
  ])('profile %i stops the batch before any preview', async (bad, reason) => {
    const { sheet, service, select, reader } = await setup();
    const before = structuredClone(sheet.cells);
    // The rows of the fourth and later profiles must not be opened any more.
    const message = await stopped(service.previewSelected(select([0, bad, 3, 5, 7]), reader));
    expect(message).toContain(reason);
    expect(message).toContain('No preview created.');
    expect(message).not.toMatch(/@|555|linkedin|matrix/);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(sheet.cells).toEqual(before);
    expect(writes(sheet)).toEqual([]);
    expect((await service.view()).jobs).toEqual([]);
  });

  it('names each field problem without its value', async () => {
    const { service, select } = await setup();
    const message = await stopped(service.previewSelected(select([0]), async () => ({ status: 'inconclusive', reason: 'unclear_fields', email: 'inaccessible', phone: 'ambiguous' })));
    expect(message).toBe('Could not confirm Contact info for row 5 (email is hidden from you and phone is unclear). No preview created.');
  });
});

describe('progress of a stopped batch', () => {
  async function stop() {
    const s = await setup();
    await stopped(s.service.previewSelected(s.select([0, 15, 1]), s.reader));
    s.reader.mockClear();
    const opened = async (selection: Selection) => {
      const result = await s.service.previewSelected(selection, s.reader);
      return { opened: s.reader.mock.calls.map(([url]) => url), result };
    };
    return { ...s, opened };
  }

  it('is reused once by a new confirmed selection, and never stored', async () => {
    const { store, service, select, reader, opened } = await stop();
    expect(JSON.stringify(await store.load())).not.toContain('@example.test');
    expect(await service.exportCsv()).not.toContain('@example.test');
    await stopped(service.previewSelected({ ...select([0, 1]), confirmed: false }, reader));
    const first = await opened(select([0, 1, 3]));
    expect(first.opened).toEqual([matrixUrl(3)]);
    expect(first.result.reports.map(r => [r.row, r.reused ?? false])).toEqual([[5, true], [11, true], [7, false]]);
    expect(first.result.job.plans.find(p => p.row === 11)?.changes.map(c => c.after)).toEqual(['m1@example.test']);
    reader.mockClear();
    expect((await opened(select([0]))).opened).toEqual([matrixUrl(0)]);
  });

  it('is read again after expiry, a new basis, a row edit, or deletion of local data', async () => {
    const cases: ((s: Awaited<ReturnType<typeof stop>>) => unknown)[] = [
      s => s.advance(PROGRESS_TTL_MS),
      s => { s.sheet.cell(rowOf(0), STATUS).value = 'edited'; },
      s => s.service.deleteContact(s.item(9).id),
    ];
    for (const change of cases) {
      const s = await stop();
      await change(s);
      expect((await s.opened(s.select([0]))).opened).toEqual([matrixUrl(0)]);
    }
    const s = await stop();
    s.advance(PROGRESS_TTL_MS - 1);
    expect((await s.opened(s.select([0], 'contract'))).opened).toEqual([matrixUrl(0)]);
    const kept = await stop();
    kept.advance(PROGRESS_TTL_MS - 1);
    expect((await kept.opened(kept.select([0]))).opened).toEqual([]);
  });
});
