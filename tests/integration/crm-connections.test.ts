/**
 * Connections export import (#358) against a fake worksheet: dispositions,
 * owner changes, exclusions, approval, reimport, pause, restart and
 * uncertain writes. Synthetic data only; no network, page or model.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeCrm } from '../../src/background/crmRoutes';
import { inspectExport, readExport } from '../../src/crm/connections/exportFile';
import { ConnectionsImport, JOB_ROWS } from '../../src/crm/connections/importer';
import { ConnectionsStore } from '../../src/crm/connections/importStore';
import { DISPOSITIONS } from '../../src/crm/connections/reconcile';
import { COLORS } from '../../src/crm/formatting';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { UiRequest } from '../../src/shared/types/messages';
import { HEADER, NOTES, exportFile, person } from './connectionsFixtures';
import { FakeSheet, HEADERS, syntheticCrm } from './crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;
const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', source: 'Source', reviewStatus: 'Review status' } };
const col = (h: string) => HEADERS.indexOf(h) + 1;
const START = { sourceDate: { date: '2026-11-30', origin: 'owner' as const }, basis: 'legitimate_interest' as const, confirmed: true };

function setup(sheet: FakeSheet = new FakeSheet([HEADERS])) {
  const area = memoryArea();
  const factory = new IDBFactory();
  let now = NOW;
  let n = 0;
  /** A worker: a second call is the same browser after a worker restart. */
  const worker = () => {
    const store = new ConnectionsStore({ factory });
    const service = new CrmService({ store: new CrmStore(area), imports: store, transport: () => sheet, now: () => now, newId: () => `id${++n}` });
    return { store, service, imports: new ConnectionsImport({ service, store, now: () => now, newId: () => `imp${++n}` }) };
  };
  const w = worker();
  return { sheet, area, worker, ...w, advance: (ms: number) => (now += ms), init: async () => void (await w.service.configure({ sheet: REF, schema: SCHEMA, retentionDays: 30 })) };
}
type Env = ReturnType<typeof setup>;

/** The same browser with a new worker: module state such as the in-process run guard is gone, storage is not. */
async function restarted(s: Env): Promise<{ service: CrmService; imports: ConnectionsImport }> {
  vi.resetModules();
  const [svc, crm, imp] = await Promise.all([import('../../src/crm/service'), import('../../src/crm/store'), import('../../src/crm/connections/importer')]);
  const service = new svc.CrmService({ store: new crm.CrmStore(s.area), imports: s.store, transport: () => s.sheet, now: () => NOW, newId: () => crypto.randomUUID() });
  return { service, imports: new imp.ConnectionsImport({ service, store: s.store, now: () => NOW, newId: () => crypto.randomUUID() }) };
}

async function check(imports: ConnectionsImport, text: string, start = START) {
  const file = exportFile(text);
  const ins = await inspectExport(file);
  const { id } = await imports.begin(start);
  let batch = 0;
  const stats = await readExport(file, ins, ins.mapping, async (rows) => void (await imports.rows(id, batch++, rows)));
  return imports.finish(id, stats.rows);
}
async function importAll(imports: ConnectionsImport, text: string) {
  const p = await check(imports, text);
  await imports.approve(p.id, { newRows: true, fills: true });
  await imports.settled();
  return { p, view: (await imports.status())! };
}
const file = (...rows: string[]) => `${NOTES}${HEADER}\n${rows.join('\n')}\n`;
const writes = (s: FakeSheet) => s.log.filter((l) => l.startsWith('write')).length;
const row = (first: string, last: string, slug: string, email = '', company = '', role = '') => `${first},${last},${slug && `https://www.linkedin.com/in/${slug}`},${email},${company},${role},01 Dec 2026`;
const nonZero = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).filter(([, v]) => v));

const touched: string[] = [];
beforeEach(() => {
  // Any page, tab, network or model access during an import fails the test (see afterEach).
  touched.length = 0;
  const trap = (name: string): unknown => new Proxy(() => undefined, { get: (_t, k) => (typeof k === 'symbol' ? undefined : trap(`${name}.${k}`)), apply: () => { touched.push(name); throw new Error(`${name} was called`); } });
  vi.stubGlobal('chrome', trap('chrome'));
  vi.stubGlobal('fetch', trap('fetch'));
  vi.stubGlobal('XMLHttpRequest', trap('XMLHttpRequest'));
  vi.stubGlobal('open', trap('window.open'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(touched).toEqual([]);
});

describe('import into an empty worksheet', () => {
  it('stores and writes nothing before approval, then writes verified rows; the same file again writes nothing', async () => {
    const s = setup();
    await s.init();
    const text = file(row('Ada', 'Example', 'ada-example', 'ada@example.test', 'Example Analytics', 'Partner'), row('Zoé', 'Söbre', 'zoe-soebre', '', '"Quoted, Inc"', '=HYPERLINK(1)'));
    const p = await check(s.imports, text);
    expect(nonZero(p.summary.counts)).toEqual({ new: 2 });
    expect(p.summary.notInExport).toEqual({ email: 1, phone: 2 });
    expect(p.sourceDate).toEqual(START.sourceDate);
    expect(writes(s.sheet)).toBe(0);
    expect(await s.store.current()).toBeUndefined();
    expect(JSON.stringify(s.area.data)).not.toContain('ada-example');

    await s.imports.approve(p.id, { newRows: true, fills: false });
    await s.imports.settled();
    const v = (await s.imports.status())!;
    expect(v.record).toMatchObject({ status: 'completed', approved: 2, results: { written: 2 } });
    expect(s.sheet.values(2)).toEqual(['', 'Ada Example', 'https://www.linkedin.com/in/ada-example', 'Example Analytics', 'Partner', '', 'ada@example.test', '', '', '', '', '', 'connections export 2026-11-30'].slice(0, s.sheet.values(2).length));
    // A formula in the file is stored as text, never evaluated (RAW writes).
    expect(s.sheet.values(3).slice(1, 5)).toEqual(['Zoé Söbre', 'https://www.linkedin.com/in/zoe-soebre', 'Quoted, Inc', '=HYPERLINK(1)']);
    // An absent email is only absent: no cell is coloured and no status is claimed.
    expect(s.sheet.log.some((l) => l.startsWith('format'))).toBe(false);
    expect(s.sheet.cell(3, col('Review status')).value).toBe('');
    // Written rows are no longer kept locally.
    expect(await s.store.next(10)).toEqual([]);
    expect(await s.store.openJob()).toBeUndefined();

    const before = JSON.stringify(s.sheet.cells);
    const n = writes(s.sheet);
    const again = await check(s.imports, text);
    expect(nonZero(again.summary.counts)).toEqual({ unchanged: 2 });
    await expect(s.imports.approve(again.id, { newRows: true, fills: true })).rejects.toThrow(/Choose what to write/);
    expect(writes(s.sheet)).toBe(n);
    expect(JSON.stringify(s.sheet.cells)).toBe(before);
  });

  it('needs a processing basis, a confirmation and a date', async () => {
    const s = setup();
    await s.init();
    await expect(s.imports.begin({ ...START, confirmed: false })).rejects.toThrow(/authorized/);
    await expect(s.imports.begin({ ...START, basis: '' as never })).rejects.toThrow(/basis/);
    await expect(s.imports.begin({ ...START, sourceDate: { date: 'soon', origin: 'owner' } })).rejects.toThrow(/date/);
  });

  it('imports more than one sync job and never queues contacts or authorizes a selected review', async () => {
    const s = setup();
    await s.init();
    const n = JOB_ROWS + 130;
    const { view } = await importAll(s.imports, file(...Array.from({ length: n }, (_, i) => person(i))));
    expect(view.record.results).toEqual({ written: n });
    expect(s.sheet.cells).toHaveLength(n + 1);
    // Bounded batches: at most 100 contacts a write.
    expect(writes(s.sheet)).toBe(Math.ceil(JOB_ROWS / 100) + 2);
    const crm = await s.service.view();
    expect(crm.queue).toEqual([]);
    expect(crm.jobs).toEqual([]);
    expect(crm.captures).toEqual([]);
    const read = vi.fn();
    await expect(s.service.previewSelected({ sheetKey: crm.selectionKey!, rows: [{ id: 'li:synthetic-person-1', row: 3, url: 'https://www.linkedin.com/in/synthetic-person-1' }], confirmed: true, basis: 'consent' }, read)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('dispositions', () => {
  it('every row gets exactly one, and the counts add up to the rows read', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    await s.service.review('li:dee-fixture', 'skip');
    const p = await check(s.imports, file(
      row('New', 'Person', 'new-person', 'not-an-email'),
      row('Ada', 'Example', 'Ada-Example/?trk=x', 'ada@example.test', 'Other Company'), // fills email, keeps the company
      row('Bo', 'Sample', 'bo-sample', 'other@example.test', 'Sample Labs', 'Engineer'), // owner email kept
      row('New', 'Person', 'new-person'),
      row('Cy', 'Placeholder', 'another-cy', '', 'Placeholder Inc'), // same name and company, other profile
      row('Dee', 'Fixture', 'dee-fixture'),
      row('No', 'Link', ''),
      ',,,,,,',
      row('Bad', 'Link', '').replace('Link,', 'Link,https://www.linkedin.com/company/example'),
      `"Open,Quote,https://www.linkedin.com/in/open-quote,,,,`,
      `Too,Many,https://www.linkedin.com/in/too-many,,a,b,c,d`,
      'Short,Row,https://www.linkedin.com/in/short-row',
    ));
    expect(p.summary.rows).toBe(12);
    expect(DISPOSITIONS.reduce((n, d) => n + p.summary.counts[d], 0)).toBe(12);
    expect(p.summary.counts).toEqual({ new: 2, update: 1, unchanged: 1, duplicate: 1, ambiguous: 1, excluded: 1, rejected: 5 });
    expect(p.summary.reasons).toEqual({ same_name: 1, excluded_by_owner: 1, no_identity: 2, invalid_profile_url: 1, unterminated_quote: 1, too_many_cells: 1 });
    expect(p.summary.kept).toEqual({ company: 1, email: 1 });
    expect(p.summary.filledCells).toEqual({ email: 1 });
    expect(p.summary.unusable).toEqual({ email: 1 });
    expect(() => s.imports.finish(p.id, 11)).toThrow(/12 of 11/);
  });

  it('holds every row linked to contradictory keys; a lost batch refuses the import', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    const text = ['CRM ID,Name,URL', 'C-001,X,https://www.linkedin.com/in/bo-sample', 'C-002,Bo Sample,https://www.linkedin.com/in/someone-else', 'C-9,A,https://www.linkedin.com/in/a-example', 'C-9,B,https://www.linkedin.com/in/b-example', 'C-8,B,https://www.linkedin.com/in/a-example'].join('\n');
    const p = await check(s.imports, text);
    expect(nonZero(p.summary.counts)).toEqual({ ambiguous: 5 });
    expect(p.summary.reasons).toEqual({ keys_conflict_in_worksheet: 2, keys_conflict_in_file: 3 });
    expect(p.summary.samples).toEqual([]);
    await expect(s.imports.rows(p.id, 7, [])).rejects.toThrow(/not read in order/);
    await expect(s.imports.approve(p.id, { newRows: true, fills: true })).rejects.toThrow(/no longer open/);
  });

  it('a row that mixes two worksheet contacts is a question wherever it stands, and hides neither contact', async () => {
    const sheet = () => new FakeSheet([HEADERS, ['C-1', 'Ada Example', 'https://www.linkedin.com/in/ada-example'], ['', 'Bo Sample', 'https://www.linkedin.com/in/bo-sample']]);
    const mixed = 'C-1,Bo Sample,https://www.linkedin.com/in/bo-sample,wrong@example.test';
    const right = [',Bo Sample,https://www.linkedin.com/in/bo-sample,bo@example.test', 'C-1,Ada Example,https://www.linkedin.com/in/ada-example,ada@example.test'];
    for (const rows of [[mixed, ...right], [right[0]!, mixed, right[1]!], [...right, mixed]]) {
      const s = setup(sheet());
      await s.init();
      const { p } = await importAll(s.imports, ['CRM ID,Name,URL,Email Address', ...rows].join('\n'));
      expect(nonZero(p.summary.counts)).toEqual({ update: 2, ambiguous: 1 });
      expect(p.summary.reasons).toEqual({ keys_conflict_in_worksheet: 1 });
      expect([2, 3].map((r) => s.sheet.cell(r, col('Business email')).value)).toEqual(['ada@example.test', 'bo@example.test']);
    }
  });

  it('holds every affected alias across batches and imports an unrelated exact duplicate only once', async () => {
    const s = setup();
    await s.init();
    const { id } = await s.imports.begin(START);
    const input = (line: number, crmId: string, slug: string, name: string) => ({
      line, values: { crmId, name, ...(slug && { profileUrl: `https://www.linkedin.com/in/${slug}` }) },
    });
    await s.imports.rows(id, 0, [input(2, '', 'synthetic-a', 'First'), input(3, 'C-SAFE', '', 'Other')]);
    await s.imports.rows(id, 1, [
      input(4, 'C-1', 'synthetic-a', 'First'),
      input(5, 'C-1', 'synthetic-b', 'Second'),
      input(6, 'C-2', 'synthetic-b', 'Third'),
      input(7, 'C-SAFE', '', 'Other'),
    ]);
    const preview = s.imports.finish(id, 6);
    expect(nonZero(preview.summary.counts)).toEqual({ new: 1, duplicate: 1, ambiguous: 4 });
    expect(preview.summary.samples.map((sample) => sample.name)).toEqual(['Other']);
    await s.imports.approve(id, { newRows: true, fills: true });
    await s.imports.settled();
    expect(s.sheet.cells).toHaveLength(2);
    expect(s.sheet.cell(2, 1).value).toBe('C-SAFE');
    const view = (await s.imports.status())!;
    expect(view.questions.rows.map((question) => [question.line, question.reason, question.canAdd])).toEqual(
      [2, 4, 5, 6].map((line) => [line, 'keys_conflict_in_file', undefined]),
    );
    await expect(s.imports.answer(2, true)).rejects.toThrow();
  });

  it('holds conflicting fields on the same identity in either file order', async () => {
    const first = row('Synthetic', 'Person', 'same-contact', 'first@example.test');
    const second = row('Synthetic', 'Person', 'same-contact', 'second@example.test');
    for (const rows of [[first, second], [second, first]]) {
      const s = setup();
      await s.init();
      const { p, view } = await importAll(s.imports, file(...rows));
      expect(nonZero(p.summary.counts)).toEqual({ ambiguous: 2 });
      expect(p.summary.reasons).toEqual({ details_conflict_in_file: 2 });
      expect(view.record.approved).toBe(0);
      expect(writes(s.sheet)).toBe(0);
    }
  });

  it('never appends an alias that another row connects to an existing worksheet contact', async () => {
    const rows = ['C-1,Synthetic Person,https://www.linkedin.com/in/synthetic-person', ',Synthetic Person,https://www.linkedin.com/in/synthetic-person'];
    for (const ordered of [rows, [...rows].reverse()]) {
      const s = setup(new FakeSheet([HEADERS, ['C-1', 'Synthetic Person']]));
      await s.init();
      const { p } = await importAll(s.imports, ['CRM ID,Name,URL', ...ordered].join('\n'));
      expect(p.summary.reasons).toEqual({ keys_conflict_in_worksheet: 2 });
      expect(writes(s.sheet)).toBe(0);
    }
  });

  it('worksheet rows that share an identity are never written', async () => {
    const sheet = syntheticCrm();
    sheet.cells.push([{ value: '' }, { value: 'Ada again' }, { value: 'https://www.linkedin.com/in/ada-example' }]);
    const s = setup(sheet);
    await s.init();
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test')));
    expect(p.summary.reasons).toEqual({ duplicate_in_worksheet: 1 });
  });

  it('a same-name question can be answered with "another person", or left out', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    const { view } = await importAll(s.imports, file(row('Cy', 'Placeholder', 'another-cy', '', 'Placeholder Inc'), row('Bo', 'Sample', 'other-bo', '', 'Sample Labs')));
    expect(view.record.status).toBe('completed');
    expect(view.questions.rows.map((q) => [q.name, q.rowHint, q.canAdd])).toEqual([['Cy Placeholder', 4, true], ['Bo Sample', 3, true]]);
    const [cy, bo] = view.questions.rows;
    await s.imports.answer(bo!.line, false);
    expect((await s.imports.answer(cy!.line, true))!.record.status).toBe('paused');
    await expect(s.imports.answer(cy!.line, true)).rejects.toThrow(/already answered/);
    await s.imports.resume();
    await s.imports.settled();
    expect((await s.imports.status())!).toMatchObject({ record: { status: 'completed', results: { written: 1 } }, questions: { total: 0 } });
    expect(s.sheet.values(6)[2]).toBe('https://www.linkedin.com/in/another-cy');
    expect(s.sheet.cells).toHaveLength(6);
  });
});

describe('owner changes win', () => {
  const text = file(row('Ada', 'Example', 'ada-example', 'ada@example.test', 'Example Analytics', 'Partner'), row('Eve', 'Extra', 'eve-extra', 'eve@example.test'));

  it('an edited cell, an emptied cell and a removed row stay as the owner left them', async () => {
    const s = setup();
    await s.init();
    await importAll(s.imports, text);
    s.sheet.cell(2, col('Role')).value = 'Advisor';
    s.sheet.cell(2, col('Business email')).value = '';
    s.sheet.cells.splice(2, 1);
    const p = await check(s.imports, text);
    expect(nonZero(p.summary.counts)).toEqual({ unchanged: 1, excluded: 1 });
    expect(p.summary.reasons).toEqual({ removed_from_worksheet: 1 });
    expect(p.summary.kept).toEqual({ role: 1 });
    expect(p.summary.keptEmpty).toBe(1);
  });

  it('formulas and details captured in the CRM are kept', async () => {
    const sheet = syntheticCrm();
    sheet.cell(2, col('Business email')).formula = true;
    const s = setup(sheet);
    await s.init();
    await s.service.importQueue();
    await s.service.capture({ contactId: 'crm:c-003', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'cy.own@example.test' } });
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('Cy', 'Placeholder', 'cy-placeholder', 'cy@example.test')));
    expect(nonZero(p.summary.counts)).toEqual({ unchanged: 2 });
    expect(p.summary.kept).toEqual({ email: 2 });
  });

  it('a change made between the preview and the write is not overwritten', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('New', 'Person', 'new-person')));
    s.sheet.cell(2, col('Business email')).value = 'owner@example.test';
    s.sheet.cells.push([{ value: '' }, { value: 'Typed by hand' }, { value: 'https://www.linkedin.com/in/new-person' }]);
    await s.imports.approve(p.id, { newRows: true, fills: true });
    await s.imports.settled();
    expect((await s.imports.status())!.record).toMatchObject({ status: 'completed', results: { skipped: 2 } });
    expect(s.sheet.cell(2, col('Business email')).value).toBe('owner@example.test');
    expect(s.sheet.cells).toHaveLength(6);
    expect(writes(s.sheet)).toBe(0);
  });

  it('only what was approved is written', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('New', 'Person', 'new-person')));
    await s.imports.approve(p.id, { newRows: false, fills: true });
    await s.imports.settled();
    expect(s.sheet.cell(2, col('Business email')).value).toBe('ada@example.test');
    expect(s.sheet.cells).toHaveLength(5);
  });
});

describe('grey left by an earlier review', () => {
  const YELLOW = { red: 1, green: 1, blue: 0 };
  const EMAIL = col('Business email');
  const PHONE = col('Business phone');
  const text = file(row('Ada', 'Example', 'ada-example', 'ada@example.test'));
  const colour = (s: Env, c: number) => { const x = s.sheet.cell(2, c); return x.backgroundStyle ?? x.background; };
  const formats = (s: Env) => s.sheet.log.filter((l) => l.startsWith('format')).length;

  /** Row 2 has only a name and link; the owner confirmed "no contact info" and synced the colours. */
  async function greyed(over: { crmId?: string; emailColour?: typeof YELLOW } = {}) {
    const s = setup(new FakeSheet([HEADERS, [over.crmId ?? '', 'Ada Example', 'https://www.linkedin.com/in/ada-example']]));
    if (over.emailColour) s.sheet.cell(2, EMAIL).background = over.emailColour;
    await s.init();
    const { view } = await s.service.importQueue();
    await s.service.review(view.queue[0]!.id, 'no_contact_info');
    const job = await s.service.preview();
    await s.service.approve(job.id, [], true);
    expect((await s.service.run(job.id)).status).toBe('completed');
    expect([colour(s, EMAIL), colour(s, PHONE)]).toEqual([COLORS.grey, COLORS.grey]);
    return s;
  }

  it.each([['the profile link', {}], ['a CRM ID the export does not have', { crmId: 'C-77' }]])('is removed from the filled cell only, for a contact known by %s', async (_n, over) => {
    const s = await greyed(over);
    const { view } = await importAll(s.imports, text);
    expect(view.record).toMatchObject({ status: 'completed', results: { written: 1 }, notWritten: [] });
    expect(s.sheet.cell(2, EMAIL).value).toBe('ada@example.test');
    expect(colour(s, EMAIL)).toBeUndefined();
    expect(colour(s, PHONE)).toEqual(COLORS.grey);
    // The record of the removed colour is gone, so a later sync has nothing to clear there.
    const owned = await new CrmStore(s.area).getOwned();
    expect(owned.map((o) => o.key)).not.toContain('email');
    expect(owned.map((o) => o.key)).toContain('phone');
    const n = s.sheet.log.filter((l) => /^(write|format)/.test(l)).length;
    expect(nonZero((await check(s.imports, text)).summary.counts)).toEqual({ unchanged: 1 });
    expect(s.sheet.log.filter((l) => /^(write|format)/.test(l))).toHaveLength(n);
  });

  it('gives back the colour the owner had there before', async () => {
    const s = await greyed({ emailColour: YELLOW });
    await importAll(s.imports, text);
    expect(colour(s, EMAIL)).toEqual(YELLOW);
  });

  it('a colour the owner chose afterwards stays', async () => {
    const s = await greyed();
    Object.assign(s.sheet.cell(2, EMAIL), { background: YELLOW, backgroundStyle: YELLOW });
    const n = formats(s);
    await importAll(s.imports, text);
    expect(s.sheet.cell(2, EMAIL).value).toBe('ada@example.test');
    expect(colour(s, EMAIL)).toEqual(YELLOW);
    expect(formats(s)).toBe(n);
  });

  it('stays while the cell is not filled: the value changed after the preview', async () => {
    const s = await greyed();
    const p = await check(s.imports, text);
    s.sheet.cell(2, EMAIL).value = 'owner@example.test';
    await s.imports.approve(p.id, { newRows: true, fills: true });
    await s.imports.settled();
    expect((await s.imports.status())!.record.results).toEqual({ skipped: 1 });
    expect(s.sheet.cell(2, EMAIL).value).toBe('owner@example.test');
    expect(colour(s, EMAIL)).toEqual(COLORS.grey);
  });

  it('a refused colour request keeps the value, and Resume sends only the colour', async () => {
    const s = await greyed();
    s.sheet.nextFormatFault = 'permission';
    expect((await importAll(s.imports, text)).view.record.status).toBe('blocked');
    expect(s.sheet.cell(2, EMAIL).value).toBe('ada@example.test');
    const n = writes(s.sheet);
    await s.imports.resume();
    await s.imports.settled();
    expect((await s.imports.status())!.record).toMatchObject({ status: 'completed', results: { written: 1 } });
    expect(colour(s, EMAIL)).toBeUndefined();
    expect(writes(s.sheet)).toBe(n);
  });

  it.each([['timeout_applied', undefined], ['timeout_not_applied', COLORS.grey]] as const)('an unconfirmed colour request (%s) is checked, never resent, and the value counts as written', async (fault, after) => {
    const s = await greyed();
    s.sheet.nextFormatFault = fault;
    expect((await importAll(s.imports, text)).view.record.status).toBe('needs_reconciliation');
    const n = formats(s);
    expect((await s.imports.reconcile())!.record).toMatchObject({ status: 'completed', results: { written: 1 } });
    expect(colour(s, EMAIL)).toEqual(after);
    expect(formats(s)).toBe(n);
  });
});

describe('excluded and deleted contacts', () => {
  it('does not reintroduce a deleted contact through an alias first seen earlier in the file', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    await s.service.deleteContact('li:dee-fixture');
    s.sheet.cells.splice(4, 1);
    const text = ['CRM ID,Name,URL', 'C-DEE,Synthetic Dee,', 'C-DEE,Synthetic Dee,https://www.linkedin.com/in/dee-fixture'].join('\n');
    const p = await check(s.imports, text);
    expect(nonZero(p.summary.counts)).toEqual({ excluded: 2 });
    expect(p.summary.samples).toEqual([]);
    await expect(s.imports.approve(p.id, { newRows: true, fills: true })).rejects.toThrow(/Choose what to write/);
    expect(writes(s.sheet)).toBe(0);
  });
  it('a deleted contact stays out, remembered only as a keyed hash; recording an outcome lifts it; wipe forgets it', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    await s.service.deleteContact('li:dee-fixture');
    s.sheet.cells.splice(4, 1); // the owner removes the row too
    expect(JSON.stringify(s.area.data)).not.toMatch(/dee-fixture|Dee Fixture/);
    const text = file(row('Dee', 'Fixture', 'dee-fixture'));
    // Also in a new worker, from what is stored.
    expect(nonZero((await check(s.worker().imports, text)).summary.counts)).toEqual({ excluded: 1 });

    s.sheet.cells.push([{ value: '' }, { value: 'Dee Fixture' }, { value: 'https://www.linkedin.com/in/dee-fixture' }]);
    await s.service.importQueue();
    await s.service.review('li:dee-fixture', 'contact_info_found');
    expect(nonZero((await check(s.imports, text)).summary.counts)).toEqual({ unchanged: 1 });

    await s.service.review('li:dee-fixture', 'skip');
    expect(nonZero((await check(s.imports, text)).summary.counts)).toEqual({ excluded: 1 });
    await s.service.wipe();
    expect(JSON.stringify(s.area.data)).not.toContain('suppressed');
  });

  it('deletion, retention and wipe reach staged rows, sync jobs and the record of earlier writes', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    s.sheet.nextWriteFault = 'permission';
    const { view } = await importAll(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('New', 'Person', 'new-person')));
    expect(view.record.status).toBe('blocked');
    const held = async () => JSON.stringify([await s.store.next(100), await s.store.openJob()]);
    expect(await held()).toContain('ada@example.test');
    await s.service.deleteContact('crm:c-001');
    expect(await held()).not.toMatch(/ada@example|ada-example|c-001/);
    expect(await held()).toContain('new-person');
    s.advance(31 * DAY);
    await s.service.view();
    expect(await s.store.current()).toBeUndefined();
    expect(await held()).not.toContain('new-person');

    await importAll(s.imports, file(row('New', 'Person', 'new-person')));
    const key = (await s.store.current())!.sheetKey;
    expect((await s.store.writtenBefore(key)).size).toBe(1);
    await s.service.wipe();
    expect((await s.store.writtenBefore(key)).size).toBe(0);
    expect(await s.imports.status()).toBeNull();
  });

  it('a contact skipped after the approval is not written on resume', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    s.sheet.nextWriteFault = 'permission';
    const { view } = await importAll(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('New', 'Person', 'new-person')));
    expect(view.record.status).toBe('blocked');
    await s.imports.cancel();
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test'), row('New', 'Person', 'new-person')));
    await s.service.review('crm:c-001', 'skip');
    await s.imports.approve(p.id, { newRows: true, fills: true });
    await s.imports.settled();
    expect((await s.imports.status())!.record).toMatchObject({ status: 'completed', results: { written: 1, skipped: 1 } });
    expect(s.sheet.cell(2, col('Business email')).value).toBe('');
  });

  it('a preview made before a deletion can no longer be approved', async () => {
    const s = setup(syntheticCrm());
    await s.init();
    await s.service.importQueue();
    const p = await check(s.imports, file(row('Ada', 'Example', 'ada-example', 'ada@example.test')));
    await s.service.deleteContact('crm:c-001');
    await expect(s.imports.approve(p.id, { newRows: true, fills: true })).rejects.toThrow(/no longer open/);
  });
});

describe('pause, restart and uncertain writes', () => {
  const many = (n: number) => file(...Array.from({ length: n }, (_, i) => person(i)));
  const slugs = (s: Env) => s.sheet.cells.slice(1).map((r) => r[2]!.value);

  it('pauses between batches, survives a worker restart and resumes without repeating a row', async () => {
    const s = setup();
    await s.init();
    const p = await check(s.imports, many(350));
    s.sheet.beforeWrite = () => void s.imports.pause();
    await s.imports.approve(p.id, { newRows: true, fills: true });
    await expect(s.imports.resume()).rejects.toThrow(/running/);
    await expect(s.service.preview()).rejects.toThrow(/A sync is running/);
    await s.imports.settled();
    expect((await s.imports.status())!.record.status).toBe('paused');
    expect(s.sheet.cells.length).toBe(101);
    const w = s.worker();
    expect((await w.imports.status())!.record.status).toBe('paused');
    await w.imports.resume();
    await w.imports.settled();
    expect((await w.imports.status())!.record).toMatchObject({ status: 'completed', results: { written: 350 } });
    expect(new Set(slugs(s)).size).toBe(350);
    expect(slugs(s)).toHaveLength(350);
  });

  it.each(['timeout_applied', 'timeout_not_applied'] as const)('%s: the write is checked, never sent again', async (fault) => {
    const s = setup();
    await s.init();
    s.sheet.nextWriteFault = fault;
    const { view } = await importAll(s.imports, many(150));
    expect(view.record.status).toBe('needs_reconciliation');
    await expect(s.imports.resume()).rejects.toThrow(/Check the sheet first/);
    await expect(s.imports.cancel()).rejects.toThrow(/Check the sheet first/);
    await expect(s.service.configure({ sheet: { ...REF, sheetId: 8 } })).rejects.toThrow(/unconfirmed/);
    const n = writes(s.sheet);
    const after = (await s.imports.reconcile())!;
    expect(writes(s.sheet)).toBe(n);
    expect(after.record.status).toBe('paused');
    await s.imports.resume();
    await s.imports.settled();
    const applied = fault === 'timeout_applied';
    expect((await s.imports.status())!.record).toMatchObject({ status: 'completed', results: applied ? { written: 150 } : { written: 50, not_applied: 100 } });
    expect(slugs(s)).toHaveLength(applied ? 150 : 50);
    // The same file again adds exactly what is missing.
    const p = await check(s.imports, many(150));
    expect(nonZero(p.summary.counts)).toEqual(applied ? { unchanged: 150 } : { new: 100, unchanged: 50 });
  });

  it('a worker that stops during a write needs a check first, then continues', async () => {
    const s = setup();
    await s.init();
    const first = await restarted(s); // its own module state, so the hung run does not outlive this test
    let stopped = false;
    const real = s.sheet.writeValues.bind(s.sheet);
    s.sheet.writeValues = async (c) => {
      await real(c);
      if (!stopped) {
        stopped = true;
        await new Promise(() => undefined); // this worker never hears back
      }
    };
    const p = await check(first.imports, many(150));
    await first.imports.approve(p.id, { newRows: true, fills: true });
    await vi.waitFor(() => expect(stopped).toBe(true));
    expect((await s.store.current())!.status).toBe('running');
    const w = await restarted(s);
    expect((await w.imports.status())!.record.status).toBe('needs_reconciliation');
    await w.imports.reconcile();
    await w.imports.resume();
    await w.imports.settled();
    expect((await w.imports.status())!.record).toMatchObject({ status: 'completed', results: { written: 150 } });
    expect(new Set(slugs(s)).size).toBe(150);
    expect(slugs(s)).toHaveLength(150);
  });

  it('cancel keeps what was written, drops the rest and allows a new import', async () => {
    const s = setup();
    await s.init();
    const { imports } = s;
    const p = await check(imports, many(250));
    s.sheet.beforeWrite = () => void imports.pause();
    await imports.approve(p.id, { newRows: true, fills: true });
    await imports.settled();
    await expect(imports.begin(START)).rejects.toThrow(/not finished/);
    const v = (await imports.cancel())!;
    expect(v.record).toMatchObject({ status: 'cancelled', results: { written: 100 } });
    expect(await s.store.next(10)).toEqual([]);
    expect(nonZero((await check(imports, many(250))).summary.counts)).toEqual({ new: 150, unchanged: 100 });
  });

  it.each([
    ['moved: values follow their header', (s: Env): void => s.sheet.cells.forEach((r) => void r.unshift({ value: 'x' })), 'completed'],
    ['renamed: the import stops before any write', (s: Env): void => { s.sheet.cell(1, col('LinkedIn')).value = 'Something else'; }, 'blocked'],
  ] as const)('a column %s', async (_n, change, status) => {
    const s = setup();
    await s.init();
    const { imports } = s;
    const p = await check(imports, many(3));
    change(s);
    await imports.approve(p.id, { newRows: true, fills: true });
    await imports.settled();
    expect((await imports.status())!.record.status).toBe(status);
    expect(writes(s.sheet)).toBe(status === 'blocked' ? 0 : 1);
    if (status === 'completed') expect(s.sheet.values(2)[col('LinkedIn')]).toBe('https://www.linkedin.com/in/synthetic-person-0');
  });
});

describe('routes', () => {
  it('refuses import requests when the import is not available, and answers them otherwise', async () => {
    const s = setup();
    const sheets = {} as never;
    const call = (req: UiRequest, connections?: ConnectionsImport) => routeCrm(req as Extract<UiRequest, { type: `crm${string}` }>, { service: s.service, sheets, ...(connections && { connections }) });
    await expect(call({ type: 'crmImportStatus' })).rejects.toThrow(/not available/);
    expect(await call({ type: 'crmImportStatus' }, s.imports)).toBeNull();
    await expect(call({ type: 'crmImportResume' }, s.imports)).rejects.toThrow(/no import/);
  });
});
