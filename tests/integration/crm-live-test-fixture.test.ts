/**
 * Rehearsal of the owner-run live Google Sheets test (docs/LIVE-SHEETS-TEST.md, #76)
 * against the in-memory fake worksheet. It loads the same synthetic table the owner
 * imports (docs/templates/crm-live-test-sheet.tsv), follows the runbook's panel
 * actions and checks the expected values the runbook lists, so the runbook cannot
 * drift from the code. This is NOT live certification: no network, no real sheet.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLORS } from '../../src/crm/formatting';
import type { FieldApproval } from '../../src/crm/plan';
import type { IcpTaxonomy } from '../../src/crm/icp';
import { DEFAULT_SCHEMA, resolveSchema, suggestMapping } from '../../src/crm/schema';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { FORMULA_KEPT, type SyncJob } from '../../src/crm/sync';
import { AgentError } from '../../src/shared/types/results';
import { FakeSheet, type FakeCell } from './crmFakes';

const TSV = resolve(__dirname, '../../docs/templates/crm-live-test-sheet.tsv');
const NOW = Date.UTC(2026, 11, 20, 12);
const DAY = '2026-12-20';

/** A cell as Google Sheets would hold it after File → Import with formulas converted. */
function toCell(text: string): FakeCell {
  const m = text.match(/^=HYPERLINK\("([^"]+)","([^"]*)"\)$/);
  return m ? { value: m[2]!, link: m[1]!, formula: true } : { value: text };
}

function loadSheet(): FakeSheet {
  const lines = readFileSync(TSV, 'utf8').split('\n').filter(Boolean);
  return new FakeSheet(lines.map((l) => l.split('\t').map(toCell)));
}

const TAXONOMY: IcpTaxonomy = {
  segments: [
    { id: 'climate-investors', label: 'Climate investors', criteria: [{ dimension: 'industry', attribute: 'industry', match: { anyOf: ['venture capital', 'private equity'] } }, { dimension: 'investmentFocus', attribute: 'investmentFocus', match: { anyOf: ['climate', 'energy'] } }] },
    { id: 'data-leaders', label: 'Data leaders', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['head of data', 'chief data officer'] } }, { dimension: 'companySize', attribute: 'companySize', match: { range: { min: 50, max: 1000 } } }] },
  ],
};


/** Displayed values of one sheet row, keyed by header (empty cells left out). */
function rowValues(sheet: FakeSheet, row: number): Record<string, string> {
  const headers = sheet.values(1);
  return Object.fromEntries(sheet.values(row).map((v, i) => [headers[i]!, v] as const).filter(([, v]) => v !== ''));
}

const bg = (sheet: FakeSheet, row: number, header: string) => {
  const c = sheet.cells[row - 1]?.[sheet.values(1).indexOf(header)];
  return c?.backgroundStyle ?? c?.background;
};

/** Pending changes of a preview, as the panel lists them: "key kind (formula)". */
const changes = (job: SyncJob) =>
  Object.fromEntries(job.plans.map((p) => [p.row, p.changes.filter((c) => c.kind !== 'unchanged').map((c) => `${c.key} ${c.kind}${c.formula ? ' (formula)' : ''}`)]));

function setup() {
  const sheet = loadSheet();
  const store = new CrmStore(memoryArea());
  let n = 0;
  const svc = new CrmService({ store, transport: () => sheet, now: () => NOW, newId: () => `id${++n}`, audit: async () => undefined });
  const capture = async (contactId: string, fields: Record<string, string>) => {
    const r = await svc.capture({ contactId, source: 'manual_entry', lawfulBasis: 'legitimate_interest', ownerConfirmed: true, fields });
    expect(r.ok).toBe(true);
  };
  return { sheet, store, svc, capture };
}

/** Runbook steps S6–S11: configure, import, review and capture, preview, approve with colours. */
async function firstSync() {
  const t = setup();
  const { svc, capture } = t;
  await svc.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: DEFAULT_SCHEMA });
  await svc.configure({ taxonomy: TAXONOMY });
  const imported = await svc.importQueue();
  await svc.review('crm:c-0001', 'contact_info_found');
  await capture('crm:c-0001', { email: 'ada@example.com', phone: '+1 212 555 0101' });
  await svc.review('crm:c-0002', 'contact_info_found');
  await capture('crm:c-0002', { email: 'ben.new@example.org' });
  await svc.review('crm:c-0003', 'no_contact_info');
  await svc.review('crm:c-0004', 'profile_unavailable');
  await svc.review('li:bia-synthetic-eli-0005', 'contact_info_found');
  await capture('li:bia-synthetic-eli-0005', { email: 'eli@example.org' });
  await svc.review('crm:c-0006', 'login_wall');
  await svc.review('crm:c-0007', 'contact_info_found');
  await capture('crm:c-0007', { website: 'https://example.org/gus-studio' });
  await svc.review('crm:c-0008', 'contact_info_found');
  await capture('crm:c-0008', { email: 'hal@example.com', location: '=1+2 RAW check' });
  const preview = await svc.preview();
  // The owner ticks every proposed change but leaves "replace existing value" unticked.
  const approvals: FieldApproval[] = preview.plans.flatMap((p) => p.changes.filter((c) => c.kind !== 'unchanged').map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
  await svc.approve(preview.id, approvals, true);
  const done = await svc.run(preview.id);
  return { ...t, imported, preview, done };
}

/** The results line of the panel ("1 conflict · 1 skipped"), sorted by contact. */
const results = (job: SyncJob) => Object.fromEntries(job.results.map((r) => [r.contactId, r.result]));

/** Preview, tick one change with "replace existing value", optionally edit the sheet, then approve and run. */
async function replaceOne(svc: CrmService, contactId: string, key: FieldApproval['key'], beforeApprove?: () => void) {
  const job = await svc.preview();
  beforeApprove?.();
  await svc.approve(job.id, [{ contactId, key, approved: true, allowOverwrite: true }], false);
  return svc.run(job.id);
}

describe('live Sheets test runbook rehearsal (fake worksheet; not live certification)', () => {
  it('S6: the fixture header row matches the default mapping exactly', () => {
    const headers = loadSheet().values(1);
    expect(suggestMapping(DEFAULT_SCHEMA.columns, headers)).toEqual(DEFAULT_SCHEMA.columns);
    expect(resolveSchema(DEFAULT_SCHEMA, headers).ok).toBe(true);
  });

  it('S7: a sensitive-trait segment is refused with the documented message; the example taxonomy is accepted', async () => {
    const { svc } = setup();
    await expect(svc.configure({ taxonomy: { segments: [{ id: 'women-founders', label: 'Women founders', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['founder'] } }] }] } })).rejects.toThrow(
      'women-founders: Segments may not target sensitive traits ("women").',
    );
    await expect(svc.configure({ taxonomy: { segments: [{ id: 'a', label: 'A' }] } as unknown as IcpTaxonomy })).rejects.toThrow('a: A segment needs a "criteria" list.');
    await expect(svc.configure({ taxonomy: TAXONOMY })).resolves.toBeTruthy();
  });

  it('S8–S12: import, preview and the first sync give exactly the values and colours the runbook lists', async () => {
    const { sheet, imported, preview, done } = await firstSync();
    expect([imported.added, imported.kept, imported.issues]).toEqual([8, 0, []]);
    expect(imported.view.queue.map((q) => [q.id, q.rowHint])).toEqual([
      ['crm:c-0001', 2],
      ['crm:c-0002', 3],
      ['crm:c-0003', 4],
      ['crm:c-0004', 5],
      ['li:bia-synthetic-eli-0005', 6],
      ['crm:c-0006', 7],
      ['crm:c-0007', 8],
      ['crm:c-0008', 9],
    ]);
    // The =HYPERLINK cell is identified by its link target, not its label.
    expect(imported.view.queue.find((q) => q.id === 'crm:c-0006')?.profileUrl).toBe('https://www.linkedin.com/in/bia-synthetic-fay-0006');
    expect(changes(preview)).toEqual({
      2: ['email fill', 'phone fill', 'source fill', 'reviewStatus fill', 'lastVerified fill', 'icpTags fill', 'icpRationale fill'],
      3: ['email overwrite', 'source fill', 'reviewStatus fill', 'lastVerified fill'],
      4: ['reviewStatus fill', 'lastVerified fill'],
      5: ['reviewStatus fill', 'lastVerified fill', 'icpRationale fill'],
      6: ['email fill', 'source fill', 'reviewStatus fill', 'lastVerified fill', 'icpTags fill', 'icpRationale fill'],
      7: ['reviewStatus fill'],
      8: ['website overwrite (formula)', 'source fill', 'reviewStatus fill', 'lastVerified fill'],
      9: ['location fill', 'email fill', 'source fill', 'reviewStatus fill', 'lastVerified fill', 'icpTags fill', 'icpRationale fill'],
    });
    expect(preview.plans.flatMap((p) => p.formatPreview.map((f) => `${p.row} ${f.key} ${f.color}`))).toEqual(['4 email grey', '4 phone grey', '4 website grey', '5 profileUrl red', '5 reviewStatus red']);
    expect(preview.appends ?? []).toEqual([]);
    expect(done.status).toBe('completed');
    expect(done.results.map((r) => r.result)).toEqual(Array(8).fill('verified'));

    const src = `manual entry ${DAY}`;
    expect(rowValues(sheet, 2)).toMatchObject({ 'Business email': 'ada@example.com', 'Business phone': '+1 212 555 0101', 'ICP tags': 'Data leaders', 'ICP rationale': 'Data leaders (100%) — matched role contains "head of data", company size in 50–1000', Source: src, 'Last verified': DAY, 'Review status': 'Reviewed: contact info recorded' });
    expect(rowValues(sheet, 3)).toMatchObject({ 'Business email': 'ben@example.org', Source: src, 'Last verified': DAY, 'Review status': 'Reviewed: contact info recorded' });
    expect(rowValues(sheet, 4)).toEqual({ 'CRM ID': 'C-0003', LinkedIn: 'https://www.linkedin.com/in/bia-synthetic-cleo-0003', Name: 'Cleo Example', Company: 'Example Foods', Role: 'Buyer', Industry: 'Food', 'Company size': '11-50 employees', 'Last verified': DAY, 'Review status': 'Reviewed: no contact info available' });
    expect(rowValues(sheet, 5)).toMatchObject({ 'ICP rationale': 'Climate investors: unknown — matched industry contains "private equity" — missing investment focus', 'Last verified': DAY, 'Review status': 'Profile unavailable (confirmed)' });
    expect(rowValues(sheet, 5)['ICP tags']).toBeUndefined();
    expect(rowValues(sheet, 6)).toMatchObject({ 'Business email': 'eli@example.org', 'ICP tags': 'Climate investors', 'ICP rationale': 'Climate investors (100%) — matched industry contains "venture capital", investment focus contains "climate"', 'Review status': 'Reviewed: contact info recorded' });
    expect(rowValues(sheet, 6)['CRM ID']).toBeUndefined();
    expect(rowValues(sheet, 7)).toEqual({ 'CRM ID': 'C-0006', LinkedIn: 'Fay Example profile', Name: 'Fay Example', Company: 'Example Media', Role: 'Editor', Industry: 'Media', 'Review status': 'Not verified: login wall' });
    expect(rowValues(sheet, 8)).toMatchObject({ Website: 'Gus Example site', Source: src, 'Review status': 'Reviewed: contact info recorded' });
    expect(sheet.cells[7]![8]!.formula).toBe(true);
    expect(rowValues(sheet, 9)).toMatchObject({ Location: '=1+2 RAW check', 'Business email': 'hal@example.com', 'Business phone': '212-555-0108', 'ICP tags': 'Climate investors', 'ICP rationale': 'Climate investors (100%) — matched industry contains "venture capital", investment focus contains "energy"' });
    expect(sheet.cells[8]![5]!.formula).toBeUndefined();

    for (const h of ['Business email', 'Business phone', 'Website']) expect(bg(sheet, 4, h)).toEqual(COLORS.grey);
    expect(bg(sheet, 5, 'LinkedIn')).toEqual(COLORS.red);
    expect(bg(sheet, 5, 'Review status')).toEqual(COLORS.red);
    const coloured = sheet.cells.flatMap((r, ri) => r.flatMap((c, ci) => (c.backgroundStyle ?? c.background ? [`${ri + 1}:${ci + 1}`] : [])));
    expect(coloured).toEqual(['4:7', '4:8', '4:9', '5:2', '5:17']);
  });

  it('S13–S18 in runbook order: idempotence, CRM ID added later, conflict, header drift, offline block, append', async () => {
    const { svc, sheet } = await firstSync();
    const rows = sheet.cells.length;

    // S13: import and preview again.
    const again = await svc.importQueue();
    expect([again.added, again.kept, again.issues]).toEqual([0, 8, []]);
    let job = await svc.preview();
    expect(changes(job)).toEqual({ 3: ['email overwrite'], 8: ['website overwrite (formula)'] });
    expect(job.plans.flatMap((p) => p.formatPreview)).toEqual([]);
    expect(job.appends ?? []).toEqual([]);
    expect((await svc.cancel(job.id)).status).toBe('cancelled');
    expect(sheet.cells.length).toBe(rows);

    // S14: the row without a CRM ID gets one; the contact keeps its data.
    sheet.cell(6, 1).value = 'C-0005';
    const rekeyed = await svc.importQueue();
    expect([rekeyed.added, rekeyed.kept]).toEqual([0, 8]);
    const eli = rekeyed.view.queue.find((q) => q.rowHint === 6)!;
    expect([eli.id, eli.hasCapture, eli.statusText]).toEqual(['crm:c-0005', true, 'Reviewed: contact info recorded']);
    job = await svc.preview();
    expect(changes(job)).toEqual({ 3: ['email overwrite'], 8: ['website overwrite (formula)'] });
    await svc.cancel(job.id);

    // S15: a cell of row 3 edited between preview and approval. Row 8's formula is kept and reported as a conflict.
    const conflict = await replaceOne(svc, 'crm:c-0002', 'email', () => (sheet.cell(3, 4).value = 'Example Robotics Group'));
    expect([conflict.status, results(conflict)]).toEqual(['completed', { 'crm:c-0002': 'conflict', 'crm:c-0007': 'conflict' }]);
    expect(conflict.results.find((r) => r.contactId === 'crm:c-0007')?.detail).toBe(FORMULA_KEPT);
    expect(rowValues(sheet, 3)['Business email']).toBe('ben@example.org');

    // S16: a header renamed between preview and approval.
    const blocked = await replaceOne(svc, 'crm:c-0002', 'email', () => (sheet.cell(1, 15).value = 'Source (renamed)'));
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockedReason).toBe('The CRM worksheet\'s columns changed since this preview: "Source" in column 15 is now "Source (renamed)". Nothing was written. Check the column mapping, then Preview again.');
    expect(rowValues(sheet, 3)['Business email']).toBe('ben@example.org');
    expect((await svc.resume(blocked.id)).status).toBe('blocked');
    sheet.cell(1, 15).value = 'Source';
    expect((await svc.cancel(blocked.id)).status).toBe('cancelled');

    // S17: Google unreachable when the write starts; Resume once back online.
    job = await svc.preview();
    expect(changes(job)).toEqual({ 3: ['email overwrite'], 8: ['website overwrite (formula)'] });
    // Ticking the formula change too changes nothing: it is never written.
    await svc.approve(job.id, [{ contactId: 'crm:c-0002', key: 'email', approved: true, allowOverwrite: true }, { contactId: 'crm:c-0007', key: 'website', approved: true, allowOverwrite: true }], false);
    sheet.log = [];
    const read = sheet.readRows.bind(sheet);
    sheet.readRows = async () => {
      throw new AgentError('DATA_SOURCE_ERROR', 'Cannot reach Google. Check the connection and try again.', true);
    };
    const offline = await svc.run(job.id);
    expect([offline.status, offline.blockedReason]).toEqual(['blocked', 'Could not read the sheet before writing. Nothing was written.']);
    expect(sheet.log.some((l) => l.startsWith('write'))).toBe(false);
    sheet.readRows = read;
    const resumed = await svc.resume(job.id);
    expect([resumed.status, results(resumed)]).toEqual(['completed', { 'crm:c-0002': 'verified', 'crm:c-0007': 'conflict' }]);
    expect(rowValues(sheet, 3)).toMatchObject({ Company: 'Example Robotics Group', 'Business email': 'ben.new@example.org' });
    expect(rowValues(sheet, 8).Website).toBe('Gus Example site');
    expect(sheet.cells[7]![8]!.formula).toBe(true);

    // S18 (optional): row 7 deleted from the sheet; the contact is offered as a new row.
    expect(changes(await svc.preview().then(async (j) => (await svc.cancel(j.id), j)))).toEqual({ 8: ['website overwrite (formula)'] });
    sheet.cells.splice(6, 1);
    const add = await svc.preview();
    expect(changes(add)).toEqual({ 7: ['website overwrite (formula)'] });
    expect(add.issues).toEqual([{ contactId: 'crm:c-0006', problem: 'missing_row' }]);
    expect((add.appends ?? []).map((p) => p.changes.map((c) => `${c.key}: ${c.after}`))).toEqual([
      ['crmId: C-0006', 'profileUrl: https://www.linkedin.com/in/bia-synthetic-fay-0006', 'name: Fay Example', 'reviewStatus: Not verified: login wall'],
    ]);
    await svc.approve(add.id, ['name', 'reviewStatus'].map((key) => ({ contactId: 'crm:c-0006', key: key as FieldApproval['key'], approved: true })), true, ['crm:c-0006']);
    const appended = await svc.run(add.id);
    expect([appended.status, results(appended)]).toEqual(['completed', { 'crm:c-0006': 'verified', 'crm:c-0007': 'conflict' }]);
    expect(sheet.cells.length).toBe(9);
    expect(rowValues(sheet, 9)).toEqual({ 'CRM ID': 'C-0006', LinkedIn: 'https://www.linkedin.com/in/bia-synthetic-fay-0006', Name: 'Fay Example', 'Review status': 'Not verified: login wall' });
    const after = await svc.importQueue();
    expect([after.added, after.kept, after.issues]).toEqual([0, 8, []]);
    const last = await svc.preview();
    // No second row; only the ICP rationale, now that the new row has no role or industry.
    expect(last.appends ?? []).toEqual([]);
    expect(changes(last)).toEqual({ 7: ['website overwrite (formula)'], 9: ['icpRationale fill'] });
    expect(last.plans.find((p) => p.row === 9)!.changes.find((c) => c.key === 'icpRationale')?.after).toBe('Climate investors: unknown — missing industry, investment focus; Data leaders: unknown — missing role, company size');
  });

  it('S19: the captures export guards values that a spreadsheet would run as formulas', async () => {
    const { svc } = await firstSync();
    const csv = await svc.exportCsv();
    expect(csv.split(/\r?\n/)[0]).toBe('contact,name,company,role,location,email,phone,website,source,captured_on,lawful_basis');
    expect(csv).toContain(`crm:c-0008,,,,'=1+2 RAW check,hal@example.com,,,manual_entry,${DAY},legitimate_interest`);
    expect(csv).toContain(`crm:c-0001,,,,,ada@example.com,'+1 212 555 0101,,manual_entry,${DAY},legitimate_interest`);
    expect(csv.split(/\r?\n/).filter(Boolean)).toHaveLength(6);
  });

  it('S15: a cell edited between preview and approval makes that row a conflict; the formula in row 8 is reported as a conflict too', async () => {
    const { svc, sheet } = await firstSync();
    const conflict = await replaceOne(svc, 'crm:c-0002', 'email', () => (sheet.cell(3, 4).value = 'Example Robotics Group'));
    // "2 conflict": row 3 was edited; row 8's only change is to a formula, which is never written.
    expect(results(conflict)).toEqual({ 'crm:c-0002': 'conflict', 'crm:c-0007': 'conflict' });
    expect(rowValues(sheet, 3)['Business email']).toBe('ben@example.org');
    expect(sheet.cells[7]![8]!.formula).toBe(true);
  });

  it('S16: a renamed header blocks the sync with the documented reason; Resume blocks again; a new preview after the fix writes', async () => {
    const { svc, sheet } = await firstSync();
    const blocked = await replaceOne(svc, 'crm:c-0002', 'email', () => (sheet.cell(1, 15).value = 'Source (renamed)'));
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockedReason).toBe('The CRM worksheet\'s columns changed since this preview: "Source" in column 15 is now "Source (renamed)". Nothing was written. Check the column mapping, then Preview again.');
    expect(rowValues(sheet, 3)['Business email']).toBe('ben@example.org');
    expect((await svc.resume(blocked.id)).status).toBe('blocked');
    sheet.cell(1, 15).value = 'Source';
    await svc.cancel(blocked.id);
    const ok = await replaceOne(svc, 'crm:c-0002', 'email');
    expect([ok.status, results(ok)]).toEqual(['completed', { 'crm:c-0002': 'verified', 'crm:c-0007': 'conflict' }]);
    expect(rowValues(sheet, 3)['Business email']).toBe('ben.new@example.org');
    expect(sheet.cells[7]![8]!.formula).toBe(true);
  });

  it('S17: with Google unreachable the sync is blocked before any write; Resume completes it; the formula is still kept', async () => {
    const { svc, sheet } = await firstSync();
    const job = await svc.preview();
    await svc.approve(job.id, [{ contactId: 'crm:c-0002', key: 'email', approved: true, allowOverwrite: true }, { contactId: 'crm:c-0007', key: 'website', approved: true, allowOverwrite: true }], false);
    sheet.log = [];
    const read = sheet.readRows.bind(sheet);
    sheet.readRows = async () => {
      throw new AgentError('DATA_SOURCE_ERROR', 'Cannot reach Google. Check the connection and try again.', true);
    };
    const blocked = await svc.run(job.id);
    expect([blocked.status, blocked.blockedReason]).toEqual(['blocked', 'Could not read the sheet before writing. Nothing was written.']);
    expect(sheet.log.some((l) => l.startsWith('write'))).toBe(false);
    sheet.readRows = read;
    const done = await svc.resume(job.id);
    expect([done.status, results(done)]).toEqual(['completed', { 'crm:c-0002': 'verified', 'crm:c-0007': 'conflict' }]);
    expect(rowValues(sheet, 3)['Business email']).toBe('ben.new@example.org');
    expect(rowValues(sheet, 8).Website).toBe('Gus Example site');
    expect(sheet.cells[7]![8]!.formula).toBe(true);
  });
});

describe('S18A rehearsal: grey, red and an inconclusive outcome on Hal (fake worksheet; the tab identity steps are covered in crm-identity-preservation.test.ts)', () => {
  it('no contact info greys only the empty website; confirmed unavailable turns profile and status red and clears the grey; a login wall changes nothing', async () => {
    const { svc, sheet } = await firstSync();
    const hal = 9;
    sheet.cell(hal, 11).background = { red: 1, green: 1, blue: 0 }; // owner's yellow on K9 (Company size here; any unmapped-to-us colour)
    await svc.review('crm:c-0008', 'no_contact_info');
    let job = await svc.preview();
    const halPlan = () => job.plans.find((p) => p.contactId === 'crm:c-0008')!;
    expect(halPlan().formatPreview.map((f) => `${f.key} ${f.color}`)).toEqual(['website grey']);
    expect(changes(job)[hal]).toEqual(['reviewStatus overwrite']);
    await svc.approve(job.id, [{ contactId: 'crm:c-0008', key: 'reviewStatus', approved: true }], true);
    let done = await svc.run(job.id);
    expect(results(done)).toEqual({ 'crm:c-0002': 'skipped', 'crm:c-0007': 'conflict', 'crm:c-0008': 'verified' });
    expect(bg(sheet, hal, 'Website')).toEqual(COLORS.grey);
    expect(rowValues(sheet, hal)['Review status']).toBe('Reviewed: no contact info available');

    await svc.review('crm:c-0008', 'profile_unavailable');
    job = await svc.preview();
    expect(halPlan().formatPreview.map((f) => `${f.key} ${f.action === 'apply' ? f.color : 'clear'}`)).toEqual(['profileUrl red', 'reviewStatus red', 'website clear']);
    await svc.approve(job.id, [{ contactId: 'crm:c-0008', key: 'reviewStatus', approved: true }], true);
    done = await svc.run(job.id);
    expect(results(done)['crm:c-0008']).toBe('verified');
    expect([bg(sheet, hal, 'LinkedIn'), bg(sheet, hal, 'Review status'), bg(sheet, hal, 'Website')]).toEqual([COLORS.red, COLORS.red, undefined]);

    await svc.review('crm:c-0008', 'login_wall');
    job = await svc.preview();
    // Hal is not listed at all: no colour, no clear, and the confirmed status is kept.
    expect(job.plans.find((p) => p.contactId === 'crm:c-0008')).toBeUndefined();
    expect([bg(sheet, hal, 'LinkedIn'), bg(sheet, hal, 'Review status')]).toEqual([COLORS.red, COLORS.red]);
    expect(sheet.cell(hal, 11).background).toEqual({ red: 1, green: 1, blue: 0 });
  });
});
