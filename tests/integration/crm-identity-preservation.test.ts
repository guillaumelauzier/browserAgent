/**
 * CRM worksheet identity, row synchronization, grey/red formatting and
 * preservation of existing data, formulas and formatting (#76, #70), through
 * the real SheetsClient and CRM transport over a fake Sheets v4 fetch.
 *
 * Synthetic data only; no network. These are fixture results, not live
 * certification: the owner-run checks are in docs/LIVE-SHEETS-TEST.md.
 */
import { describe, expect, it } from 'vitest';
import { BACKGROUND_FIELDS, COLORS, planFormatting, toSheetsRequests } from '../../src/crm/formatting';
import { rowFingerprint } from '../../src/crm/plan';
import { normalizeProfileUrl } from '../../src/crm/profileUrl';
import type { CrmSchema } from '../../src/crm/schema';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { CrmSyncEngine, FORMULA_KEPT, rowSpans, type ContactProposal, type CrmJobRepo, type SyncJob } from '../../src/crm/sync';
import { sheetsClientTransport } from '../../src/crm/transport';
import { REVIEW_OUTCOMES, type Rgb } from '../../src/crm/types';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { AgentError } from '../../src/shared/types/results';

/* ------------------------------------------------------------------ */
/* Fake Sheets v4: one spreadsheet, several worksheets, request log    */
/* ------------------------------------------------------------------ */

interface Cell {
  value: string;
  formula?: string;
  bg?: Rgb;
  /** Owner formatting the CRM must never touch (bold, number format): kept as an opaque marker. */
  other?: string;
}
interface Tab {
  sheetId: number;
  title: string;
  rows: Cell[][];
  rowCount: number;
}

const SPREADSHEET = 'SyntheticCrmSpreadsheet0000';
const colNum = (s: string) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const RANGE = /^'((?:[^']|'')*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/;

class FakeSheetsApi {
  tabs: Tab[] = [];
  /** Every request: method, kind and (for reads) the ranges asked for. */
  log: { kind: 'meta' | 'grid' | 'write' | 'format'; ranges?: string[]; body?: unknown }[] = [];
  /** Writes to these "row:col" cells are silently dropped (a protected cell the API accepted). */
  dropWrites = new Set<string>();

  tab(title: string): Tab {
    return this.tabs.find((t) => t.title === title)!;
  }

  cell(t: Tab, row: number, col: number): Cell {
    const r = (t.rows[row - 1] ??= []);
    for (let i = r.length; i < col; i++) r.push({ value: '' });
    return r[col - 1]!;
  }

  private range(s: string): { tab: Tab; r1: number; c1: number; r2: number; c2: number } | undefined {
    const m = RANGE.exec(s);
    const tab = m && this.tabs.find((t) => t.title === m[1]!.replace(/''/g, "'"));
    if (!m || !tab) return undefined;
    return { tab, c1: colNum(m[2]!), r1: Number(m[3]), c2: m[4] ? colNum(m[4]) : colNum(m[2]!), r2: m[5] ? Number(m[5]) : Number(m[3]) };
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const bad = (message: string) => json(400, { error: { code: 400, message, status: 'INVALID_ARGUMENT' } });
    if (method === 'POST' && u.pathname.endsWith('values:batchUpdate')) {
      const body = JSON.parse(String(init?.body)) as { valueInputOption: string; data: { range: string; values: string[][] }[] };
      this.log.push({ kind: 'write', body });
      const targets = body.data.map((d) => ({ d, r: this.range(d.range) }));
      if (targets.some((x) => !x.r)) return bad('Unable to parse range');
      for (const { d, r } of targets) {
        if (this.dropWrites.has(`${r!.r1}:${r!.c1}`)) continue;
        const c = this.cell(r!.tab, r!.r1, r!.c1);
        c.value = d.values[0]![0]!; // RAW: stored as typed, never evaluated
        delete c.formula;
      }
      return json(200, { totalUpdatedCells: body.data.length });
    }
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { requests: { repeatCell: { range: { sheetId: number; startRowIndex: number; startColumnIndex: number }; cell: { userEnteredFormat: { backgroundColorStyle?: { rgbColor?: Rgb } } }; fields: string } }[] };
      this.log.push({ kind: 'format', body });
      for (const { repeatCell: rc } of body.requests) {
        const tab = this.tabs.find((t) => t.sheetId === rc.range.sheetId)!;
        const c = this.cell(tab, rc.range.startRowIndex + 1, rc.range.startColumnIndex + 1);
        const bg = rc.cell.userEnteredFormat.backgroundColorStyle?.rgbColor;
        if (bg) c.bg = bg;
        else delete c.bg;
      }
      return json(200, { replies: [] });
    }
    if (u.searchParams.get('includeGridData') === 'true') {
      const ranges = u.searchParams.getAll('ranges');
      this.log.push({ kind: 'grid', ranges });
      const parsed = ranges.map((r) => this.range(r));
      if (parsed.some((p) => !p) || new Set(parsed.map((p) => p!.tab)).size !== 1) return bad('Unable to parse range');
      const tab = parsed[0]!.tab;
      if (parsed.some((p) => p!.r2 > tab.rowCount)) return bad(`Range exceeds grid limits. Max rows: ${tab.rowCount}`);
      const data = parsed.map((p) => ({
        startRow: p!.r1 - 1,
        rowData: Array.from({ length: Math.min(p!.r2, tab.rows.length) - p!.r1 + 1 }, (_, i) => ({
          values: Array.from({ length: p!.c2 - p!.c1 + 1 }, (_, j) => {
            const c = tab.rows[p!.r1 - 1 + i]?.[p!.c1 - 1 + j];
            if (!c) return {};
            return {
              ...(c.value && { formattedValue: c.value }),
              ...(c.formula && { userEnteredValue: { formulaValue: c.formula } }),
              ...(c.bg && { userEnteredFormat: { backgroundColorStyle: { rgbColor: c.bg } } }),
            };
          }),
        })),
      }));
      return json(200, { sheets: [{ properties: { sheetId: tab.sheetId, title: tab.title, gridProperties: { rowCount: tab.rowCount, columnCount: 26 } }, data }] });
    }
    this.log.push({ kind: 'meta' });
    return json(200, { spreadsheetId: SPREADSHEET, properties: { title: 'Synthetic CRM' }, sheets: this.tabs.map((t, i) => ({ properties: { sheetId: t.sheetId, title: t.title, index: i, gridProperties: { rowCount: t.rowCount, columnCount: 26 } } })) });
  };
}

/* ------------------------------------------------------------------ */
/* Synthetic CRM: mapped columns A–E and H, unmapped F–G (owner notes)  */
/* ------------------------------------------------------------------ */

const HEADERS = ['CRM ID', 'Name', 'LinkedIn', 'Business email', 'Review status', 'Owner notes', 'Deal size', 'Last verified'];
const SCHEMA: CrmSchema = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', reviewStatus: 'Review status', lastVerified: 'Last verified' } };
const YELLOW: Rgb = { red: 1, green: 1, blue: 0 };

function crmTab(sheetId = 7, title = 'Contacts', n = 6): Tab {
  const rows: Cell[][] = [HEADERS.map((h) => ({ value: h, other: 'bold' }))];
  for (let i = 1; i <= n; i++) {
    rows.push([
      { value: `C-${i}` },
      { value: `Synthetic Person ${i}` },
      { value: `https://www.linkedin.com/in/synthetic-person-${i}` },
      { value: '' },
      { value: '' },
      { value: `note ${i}`, other: 'italic' },
      { value: String(1000 * i), formula: `=${i}*1000`, other: 'currency' },
      { value: '2026-01-01', other: 'date-format' },
    ]);
  }
  return { sheetId, title, rows, rowCount: 1000 };
}

function setup(opts: { tabs?: Tab[]; bound?: { spreadsheetId?: string; sheetId?: number; sheetTitle?: string }; batchRows?: number } = {}) {
  const api = new FakeSheetsApi();
  api.tabs = opts.tabs ?? [crmTab()];
  const client = new SheetsClient({ getToken: async () => 'synthetic-token', invalidate: async () => undefined }, api.fetch, { sheets: 'https://sheets.example.test/v4', drive: 'https://drive.example.test/drive/v3' }, { sleep: async () => undefined, retries: 0, writeRetries: 0 });
  const store = new CrmStore(memoryArea());
  const repo: CrmJobRepo = { getJob: (id) => store.getJob(id), putJob: (j) => store.putJob(j), getOwned: () => store.getOwned(), putOwned: (l) => store.putOwned(l) };
  const ref = { spreadsheetId: SPREADSHEET, sheetId: 7, sheetTitle: 'Contacts', ...opts.bound };
  let id = 0;
  const engine = (r = ref) => new CrmSyncEngine({ repo, transport: sheetsClientTransport(client, r), now: () => Date.UTC(2026, 11, 20), newId: () => `job-${++id}`, batchRows: opts.batchRows ?? 25, sheet: { spreadsheetId: r.spreadsheetId, sheetId: r.sheetId } });
  return { api, client, store, ref, engine };
}

const proposal = (i: number, values: ContactProposal['values'], outcome?: ContactProposal['outcome']): ContactProposal => ({ contactId: `crm:c-${i}`, keys: [`crm:c-${i}`], values, ...(outcome && { outcome }) });
const approveAll = (job: SyncJob, allowOverwrite = false) => job.plans.flatMap((p) => p.changes.filter((c) => c.kind !== 'unchanged').map((c) => ({ contactId: p.contactId, key: c.key, approved: true, ...(allowOverwrite && { allowOverwrite: true }) })));
const results = (job: SyncJob) => Object.fromEntries(job.results.map((r) => [r.contactId, r.result]));
const snapshot = (t: Tab) => JSON.stringify(t.rows);

/* ------------------------------------------------------------------ */

describe('worksheet identity: bound by spreadsheet + sheetId, never by title (#76)', () => {
  it('a renamed tab still matches: the read follows the sheetId to the new title and the write lands there', async () => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
    s.api.tab('Contacts').title = 'Contacts (renamed)';
    s.api.log = [];
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'verified' });
    expect(s.api.tab('Contacts (renamed)').rows[2]![3]!.value).toBe('person2@example.test');
    // Configured title refused (400) → one metadata lookup by sheetId → retry under the new title.
    expect(s.api.log.map((l) => l.kind)).toEqual(['grid', 'meta', 'grid', 'write', 'grid']);
  });

  it('a deleted tab replaced by another with the same title is refused: nothing is written to the replacement', async () => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
    // The owner deletes the CRM tab and creates a new one with the same title and the same layout.
    s.api.tabs = [crmTab(99, 'Contacts')];
    const before = snapshot(s.api.tabs[0]!);
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(done.status).toBe('blocked');
    expect(done.blockedReason).toBe('Could not read the sheet before writing. Nothing was written.');
    expect(s.api.log.some((l) => l.kind === 'write')).toBe(false);
    expect(snapshot(s.api.tabs[0]!)).toBe(before);
  });

  it('the transport refuses a reply for another sheetId with NOT_FOUND after one metadata check', async () => {
    const s = setup({ tabs: [crmTab(99, 'Contacts')] });
    const t = sheetsClientTransport(s.client, s.ref);
    await expect(t.readRowSets!([{ from: 1, to: 1 }], 8)).rejects.toMatchObject({ code: 'NOT_FOUND', details: { status: 404, kind: 'not_found' } });
    expect(s.api.log.map((l) => l.kind)).toEqual(['grid', 'meta']);
  });

  it('a job previewed on one spreadsheet is refused on another with the same sheetId and title', async () => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
    const other = s.engine({ ...s.ref, spreadsheetId: 'SyntheticOtherSpreadsheet0000' });
    await expect(other.approve(job.id, approveAll(job), { formatting: false })).rejects.toThrow('The CRM worksheet changed since this preview; nothing was written. Preview again.');
    expect(s.api.log.some((l) => l.kind === 'write')).toBe(false);
  });

  it('header drift (moved, renamed or missing mapped column) blocks writes until a new preview re-maps', async () => {
    for (const drift of [
      (t: Tab) => t.rows[0]!.splice(3, 0, t.rows[0]!.splice(4, 1)[0]!), // moved
      (t: Tab) => (t.rows[0]![3]!.value = 'Work email'), // renamed
      (t: Tab) => (t.rows[0]![7]!.value = ''), // missing
    ]) {
      const s = setup();
      const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
      drift(s.api.tab('Contacts'));
      await s.engine().approve(job.id, approveAll(job), { formatting: false });
      const blocked = await s.engine().run(job.id);
      expect(blocked.status).toBe('blocked');
      expect(blocked.blockedReason).toMatch(/^The CRM worksheet's columns changed since this preview: .* Nothing was written\. Check the column mapping, then Preview again\.$/);
      expect((await s.engine().resume(job.id)).status).toBe('blocked');
      expect(s.api.log.some((l) => l.kind === 'write')).toBe(false);
    }
  });
});

describe('row synchronization: upsert by stable identity, never by row number (#76)', () => {
  it('profile URL normalization rules', () => {
    const ok = (u: string) => normalizeProfileUrl(u);
    for (const u of ['https://www.linkedin.com/in/Synthetic-Person/', 'http://linkedin.com/in/synthetic-person?trk=x#y', 'linkedin.com/in/synthetic-person/overlay/contact-info', 'https://fr.linkedin.com/in/synthetic-person']) {
      expect(ok(u)).toEqual({ ok: true, url: 'https://www.linkedin.com/in/synthetic-person', slug: 'synthetic-person' });
    }
    for (const u of ['https://www.linkedin.com/company/example', 'https://user:pw@linkedin.com/in/x-y', 'https://www.linkedin.com:8443/in/x-y', 'ftp://linkedin.com/in/x-y', 'https://example.test/in/x-y', 'https://www.linkedin.com/search/results/people/?q=x']) {
      expect(ok(u).ok).toBe(false);
    }
  });

  it('a contact without a CRM ID is matched by its normalized profile URL, wherever its row now is', async () => {
    const s = setup();
    const t = s.api.tab('Contacts');
    t.rows[3]![0]!.value = '';
    t.rows[3]![2]!.value = 'linkedin.com/in/Synthetic-Person-3/?trk=x';
    const job = await s.engine().preview(SCHEMA, [{ contactId: 'li:synthetic-person-3', keys: ['li:synthetic-person-3'], values: { email: 'person3@example.test' } }]);
    expect(job.plans.map((p) => [p.contactId, p.row])).toEqual([['li:synthetic-person-3', 4]]);
  });

  it('duplicates in the sheet are reported and never merged or written', async () => {
    const s = setup();
    s.api.tab('Contacts').rows[5]![0]!.value = 'C-2';
    const before = snapshot(s.api.tab('Contacts'));
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
    expect(job.issues).toEqual([{ contactId: 'crm:c-2', problem: 'duplicate' }]);
    expect(job.duplicates).toEqual([[3, 6]]);
    expect(job.plans).toEqual([]);
    expect(snapshot(s.api.tab('Contacts'))).toBe(before);
  });

  it.each([
    ['edited (concurrent change)', (t: Tab) => (t.rows[2]![1]!.value = 'Edited by owner')],
    ['inserted above', (t: Tab) => t.rows.splice(1, 0, [{ value: 'C-NEW' }, { value: 'Inserted' }])],
    ['deleted above', (t: Tab) => t.rows.splice(1, 1)],
    ['sorted', (t: Tab) => t.rows.splice(1, t.rows.length - 1, ...t.rows.slice(1).reverse())],
  ])('a row %s between preview and run is a conflict: nothing is written anywhere', async (_name, change) => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' })]);
    change(s.api.tab('Contacts'));
    const before = snapshot(s.api.tab('Contacts'));
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'conflict' });
    expect(s.api.log.some((l) => l.kind === 'write')).toBe(false);
    expect(snapshot(s.api.tab('Contacts'))).toBe(before);
  });

  it('pause and resume keep identity: a row sorted while paused is a conflict, other rows still write', async () => {
    const s = setup({ batchRows: 1 });
    const engine = s.engine();
    const job = await engine.preview(SCHEMA, [proposal(2, { email: 'p2@example.test' }), proposal(5, { email: 'p5@example.test' })]);
    await engine.approve(job.id, approveAll(job), { formatting: false });
    await engine.pause(job.id);
    expect((await s.store.getJob(job.id))!.status).toBe('paused');
    // While paused, the owner swaps rows 2 and 3 (C-1 and C-2).
    const t = s.api.tab('Contacts');
    [t.rows[1], t.rows[2]] = [t.rows[2]!, t.rows[1]!];
    const done = await engine.resume(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'conflict', 'crm:c-5': 'verified' });
    expect(t.rows[1]![3]!.value).toBe('');
    expect(t.rows[2]![3]!.value).toBe('');
    expect(t.rows[5]![3]!.value).toBe('p5@example.test');
  });
});

describe('preservation of data, formulas and formatting (#76)', () => {
  it('writes RAW single cells in mapped columns of the target rows only; unmapped columns, other rows, the header and owner formatting are untouched', async () => {
    const s = setup();
    const t = s.api.tab('Contacts');
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: '=HYPERLINK("https://example.test")', lastVerified: '2026-12-20' }), proposal(4, { reviewStatus: 'Reviewed' })]);
    const before = structuredClone(t.rows);
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'verified', 'crm:c-4': 'verified' });
    const writes = s.api.log.filter((l) => l.kind === 'write');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).toEqual({
      valueInputOption: 'RAW',
      data: [
        { range: "'Contacts'!D3", values: [['=HYPERLINK("https://example.test")']] },
        { range: "'Contacts'!H3", values: [['2026-12-20']] },
        { range: "'Contacts'!E5", values: [['Reviewed']] },
      ],
    });
    // The formula-looking value is stored as text (RAW), not as a formula.
    expect(t.rows[2]![3]).toEqual({ value: '=HYPERLINK("https://example.test")' });
    const changed: string[] = [];
    t.rows.forEach((r, ri) => r.forEach((c, ci) => JSON.stringify(c) !== JSON.stringify(before[ri]?.[ci]) && changed.push(`${ri + 1}:${ci + 1}`)));
    expect(changed).toEqual(['3:4', '3:8', '5:5']);
    // Formulas and owner formatting in unmapped columns are as they were.
    expect(t.rows[2]![6]).toEqual({ value: '2000', formula: '=2*1000', other: 'currency' });
    expect(t.rows[0]!.every((c) => c.other === 'bold')).toBe(true);
  });

  it('a formula in a mapped column is never overwritten, even with "replace existing value": reported as a conflict', async () => {
    const s = setup();
    const t = s.api.tab('Contacts');
    Object.assign(t.rows[2]![3]!, { value: 'calc@example.test', formula: '=LOWER(B3)&"@example.test"' });
    Object.assign(t.rows[3]![3]!, { value: '', formula: '=IF(FALSE,"x","")' });
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'person2@example.test' }), proposal(3, { email: 'person3@example.test', reviewStatus: 'Reviewed' })]);
    expect(job.plans.map((p) => p.changes.map((c) => `${c.key} ${c.kind}${c.formula ? ' formula' : ''}`))).toEqual([['email overwrite formula'], ['email overwrite formula', 'reviewStatus fill']]);
    await s.engine().approve(job.id, approveAll(job, true), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(done.results).toEqual([
      { contactId: 'crm:c-2', result: 'conflict', detail: FORMULA_KEPT },
      { contactId: 'crm:c-3', result: 'verified' },
    ]);
    expect(t.rows[2]![3]).toEqual({ value: 'calc@example.test', formula: '=LOWER(B3)&"@example.test"' });
    expect(t.rows[3]![3]).toEqual({ value: '', formula: '=IF(FALSE,"x","")' });
    expect((s.api.log.find((l) => l.kind === 'write')!.body as { data: { range: string }[] }).data.map((d) => d.range)).toEqual(["'Contacts'!E4"]);
  });

  it('a write outside the mapped columns or into the header row is refused before any request (tampered job)', async () => {
    const intoHeader = (j: SyncJob) => {
      // The row check passes for the header row (its fingerprint, no identity keys), so only the write guard can stop it.
      Object.assign(j.plans[0]!, { row: 1, rowHash: rowFingerprint(HEADERS.map((h) => ({ value: h }))) });
      delete j.plans[0]!.keys;
    };
    for (const tamper of [(j: SyncJob) => (j.plans[0]!.changes[0]!.column = 6), intoHeader]) {
      const s = setup();
      const job = await s.engine().preview(SCHEMA, [proposal(1, { email: 'person1@example.test' })]);
      await s.engine().approve(job.id, approveAll(job), { formatting: false });
      const stored = (await s.store.getJob(job.id))!;
      tamper(stored);
      await s.store.putJob(stored);
      const before = snapshot(s.api.tab('Contacts'));
      await expect(s.engine().run(job.id)).rejects.toThrow('A write outside the mapped columns or above the data rows was refused; nothing was written.');
      expect(s.api.log.some((l) => l.kind === 'write')).toBe(false);
      expect(snapshot(s.api.tab('Contacts'))).toBe(before);
    }
  });
});

describe('grey and red formatting: exact Sheets requests (#76)', () => {
  it('pending and inconclusive outcomes never colour; only no_contact_info (grey) and profile_unavailable (red) do', () => {
    const idx = { crmId: 1, profileUrl: 3, email: 4, reviewStatus: 5 };
    const cells = [{ value: 'C-1' }, { value: 'x' }, { value: 'https://www.linkedin.com/in/x-y' }, { value: '' }, { value: '' }];
    const colours = Object.fromEntries([undefined, ...REVIEW_OUTCOMES].map((o) => [o ?? 'pending', planFormatting('crm:c-1', o, 2, cells, idx, []).map((op) => `${op.key}:${op.color}`)]));
    expect(colours).toEqual({
      pending: [],
      contact_info_found: [],
      no_contact_info: ['email:grey'],
      profile_unavailable: ['profileUrl:red', 'reviewStatus:red'],
      login_wall: [],
      rate_limited: [],
      permission_error: [],
      transient_error: [],
    });
  });

  it('repeatCell bodies: one cell of the target row each, background fields only in the mask; a clear restores the owner colour', () => {
    const reqs = toSheetsRequests(
      [
        { contactId: 'crm:c-1', key: 'email', row: 3, column: 4, action: 'apply', color: 'grey' },
        { contactId: 'crm:c-2', key: 'profileUrl', row: 4, column: 3, action: 'apply', color: 'red' },
        { contactId: 'crm:c-3', key: 'reviewStatus', row: 5, column: 5, action: 'clear', restore: YELLOW },
        { contactId: 'crm:c-3', key: 'profileUrl', row: 5, column: 3, action: 'clear' },
      ],
      7,
    );
    const grey = { red: 0xe0 / 255, green: 0xe0 / 255, blue: 0xe0 / 255 };
    const red = { red: 0xf4 / 255, green: 0xcc / 255, blue: 0xcc / 255 };
    expect(reqs).toEqual([
      { repeatCell: { range: { sheetId: 7, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 3, endColumnIndex: 4 }, cell: { userEnteredFormat: { backgroundColor: grey, backgroundColorStyle: { rgbColor: grey } } }, fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle' } },
      { repeatCell: { range: { sheetId: 7, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 2, endColumnIndex: 3 }, cell: { userEnteredFormat: { backgroundColor: red, backgroundColorStyle: { rgbColor: red } } }, fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle' } },
      { repeatCell: { range: { sheetId: 7, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 4, endColumnIndex: 5 }, cell: { userEnteredFormat: { backgroundColor: YELLOW, backgroundColorStyle: { rgbColor: YELLOW } } }, fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle' } },
      { repeatCell: { range: { sheetId: 7, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 2, endColumnIndex: 3 }, cell: { userEnteredFormat: {} }, fields: 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle' } },
    ]);
    // No bold, number format, borders, validation or conditional formats are ever in a mask.
    expect(BACKGROUND_FIELDS).toBe('userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle');
    expect(JSON.stringify(reqs)).not.toMatch(/textFormat|numberFormat|borders|dataValidation|ConditionalFormat|updateCells|userEnteredValue/);
  });

  it('end to end: grey on the missing-contact cells, red on profile and status, nothing for a login wall; clearing removes only our colour', async () => {
    const s = setup();
    const t = s.api.tab('Contacts');
    t.rows[4]![4]!.bg = YELLOW; // owner colour on C-4's status cell, before we colour it red
    t.rows[5]![3]!.bg = { red: 0, green: 1, blue: 0 }; // owner colour elsewhere (C-5 email)
    let job = await s.engine().preview(SCHEMA, [proposal(2, {}, 'no_contact_info'), proposal(4, {}, 'profile_unavailable'), proposal(3, {}, 'login_wall')]);
    await s.engine().approve(job.id, [], { formatting: true });
    let done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'verified', 'crm:c-4': 'verified' });
    expect(t.rows[2]![3]!.bg).toEqual(COLORS.grey);
    expect([t.rows[4]![2]!.bg, t.rows[4]![4]!.bg]).toEqual([COLORS.red, COLORS.red]);
    expect(t.rows[3]!.some((c) => c.bg)).toBe(false);
    const fmt = s.api.log.filter((l) => l.kind === 'format');
    expect(fmt).toHaveLength(1);
    expect((fmt[0]!.body as { requests: { repeatCell: { range: object } }[] }).requests.map((r) => r.repeatCell.range)).toEqual([
      { sheetId: 7, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 3, endColumnIndex: 4 },
      { sheetId: 7, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 2, endColumnIndex: 3 },
      { sheetId: 7, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 4, endColumnIndex: 5 },
    ]);
    // A later conclusive review clears only our colours and restores the owner's yellow.
    job = await s.engine().preview(SCHEMA, [proposal(2, {}, 'contact_info_found'), proposal(4, {}, 'contact_info_found')]);
    await s.engine().approve(job.id, [], { formatting: true });
    done = await s.engine().run(job.id);
    expect(t.rows[2]![3]!.bg).toBeUndefined();
    expect([t.rows[4]![2]!.bg, t.rows[4]![4]!.bg]).toEqual([undefined, YELLOW]);
    expect(t.rows[5]![3]!.bg).toEqual({ red: 0, green: 1, blue: 0 });
    expect(t.rows[2]![6]).toEqual({ value: '2000', formula: '=2*1000', other: 'currency' });
  });
});

describe('row-level read-back (#76, #5): only written rows are read, every written cell is compared', () => {
  it('rowSpans merges contiguous rows only', () => {
    expect(rowSpans([7, 2, 3, 3, 10, 9, 5])).toEqual([{ from: 2, to: 3 }, { from: 5, to: 5 }, { from: 7, to: 7 }, { from: 9, to: 10 }]);
    expect(rowSpans([])).toEqual([]);
  });

  it('one read for header + target rows, one write, one read-back of exactly the written rows', async () => {
    const s = setup({ tabs: [crmTab(7, 'Contacts', 40)] });
    const job = await s.engine().preview(SCHEMA, [proposal(3, { email: 'p3@example.test' }), proposal(4, { email: 'p4@example.test' }), proposal(30, { email: 'p30@example.test' })]);
    s.api.log = [];
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-3': 'verified', 'crm:c-4': 'verified', 'crm:c-30': 'verified' });
    expect(s.api.log.map((l) => [l.kind, l.ranges])).toEqual([
      ['grid', ["'Contacts'!A1:H1", "'Contacts'!A4:H5", "'Contacts'!A31:H31"]],
      ['write', undefined],
      ['grid', ["'Contacts'!A4:H5", "'Contacts'!A31:H31"]],
    ]);
  });

  it('a written cell that does not read back as written is never reported verified', async () => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'p2@example.test', lastVerified: '2026-12-20' }), proposal(4, { email: 'p4@example.test' })]);
    s.api.dropWrites.add('3:8'); // C-2's Last verified silently not applied
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-2': 'conflict', 'crm:c-4': 'verified' });
    expect(done.intents.find((i) => i.kind === 'values')!.status).toBe('partial');
  });

  it('rows deleted after the preview so the target is past the grid: refused range, metadata, clamped retry, conflict', async () => {
    const s = setup();
    const t = s.api.tab('Contacts');
    const job = await s.engine().preview(SCHEMA, [proposal(6, { email: 'p6@example.test' })]);
    t.rows.splice(6, 1);
    t.rowCount = 6;
    s.api.log = [];
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const done = await s.engine().run(job.id);
    expect(results(done)).toEqual({ 'crm:c-6': 'conflict' });
    expect(s.api.log.map((l) => l.kind)).toEqual(['grid', 'meta', 'grid']);
  });

  it('reconciles an uncertain write in one read of the header and only the affected rows', async () => {
    const s = setup();
    const job = await s.engine().preview(SCHEMA, [proposal(2, { email: 'p2@example.test' }), proposal(5, { email: 'p5@example.test' })]);
    await s.engine().approve(job.id, approveAll(job), { formatting: false });
    const fetch = s.api.fetch;
    s.api.fetch = async (url, init) => {
      const r = await fetch(url, init);
      if (init?.method === 'POST') throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true);
      return r;
    };
    // The client was built with the original fetch: rebuild one that times out after applying.
    const client = new SheetsClient({ getToken: async () => 'synthetic-token', invalidate: async () => undefined }, s.api.fetch, { sheets: 'https://sheets.example.test/v4', drive: 'https://drive.example.test/drive/v3' }, { sleep: async () => undefined, retries: 0, writeRetries: 0 });
    const engine = new CrmSyncEngine({ repo: { getJob: (id) => s.store.getJob(id), putJob: (j) => s.store.putJob(j), getOwned: () => s.store.getOwned(), putOwned: (l) => s.store.putOwned(l) }, transport: sheetsClientTransport(client, s.ref), now: () => 0, newId: () => 'intent-x', sheet: { spreadsheetId: SPREADSHEET, sheetId: 7 } });
    const stopped = await engine.run(job.id);
    expect(stopped.status).toBe('needs_reconciliation');
    s.api.log = [];
    const settled = await engine.reconcile(job.id);
    expect(results(settled)).toEqual({ 'crm:c-2': 'verified', 'crm:c-5': 'verified' });
    expect(s.api.log.map((l) => [l.kind, l.ranges])).toEqual([['grid', ["'Contacts'!A1:H1", "'Contacts'!A3:H3", "'Contacts'!A6:H6"]]]);
  });
});
