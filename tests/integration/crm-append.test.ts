/**
 * New rows and new worksheets for the CRM (#76), against a fake worksheet.
 * Synthetic data only; no network.
 */
import { describe, expect, it } from 'vitest';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import type { AuditEntry } from '../../src/shared/types/messages';
import { FakeSheet, FakeWorkbook, HEADERS, syntheticCrm } from './crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const col = (h: string) => HEADERS.indexOf(h) + 1;
const SCHEMA = {
  headerRow: 1,
  columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', industry: 'Industry', icpTags: 'ICP tags', icpRationale: 'ICP rationale', source: 'Source', lastVerified: 'Last verified', reviewStatus: 'Review status' },
};
const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };

function setup(sheet: FakeSheet = syntheticCrm(), opts: { batchRows?: number; area?: ReturnType<typeof memoryArea>; workbook?: FakeWorkbook } = {}) {
  const area = opts.area ?? memoryArea();
  const store = new CrmStore(area);
  const audit: AuditEntry[] = [];
  let n = 0;
  const wb = opts.workbook;
  const svc = new CrmService({
    store,
    transport: wb ? wb.transport : () => sheet,
    ...(wb && { workbook: () => wb }),
    now: () => NOW,
    newId: () => `id${++n}`,
    audit: async (e) => void audit.push(e),
  });
  const init = async () => {
    await svc.configure({ sheet: REF, schema: SCHEMA, retentionDays: 30, ...(opts.batchRows && { batchRows: opts.batchRows }) });
    return svc.importQueue();
  };
  return { sheet, store, svc, audit, area, init };
}

/** Approves every field of every update and every new row. */
const approveFields = (job: SyncJob, skip: string[] = []): FieldApproval[] =>
  [...job.plans, ...(job.appends ?? [])].flatMap((p) => p.changes.filter((c) => !skip.includes(c.key)).map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
const allAppends = (job: SyncJob) => (job.appends ?? []).map((a) => a.contactId);
const writes = (s: FakeSheet) => s.log.filter((l) => l.startsWith('write'));

/** Imports the queue, then removes Cy (row 4) and Dee (row 5) from the sheet: both become new-row candidates. */
async function twoMissing(s: ReturnType<typeof setup>) {
  await s.init();
  s.sheet.cells.splice(3, 2);
  await s.svc.review('li:dee-fixture', 'no_contact_info');
  await s.svc.review('crm:c-003', 'contact_info_found');
  await s.svc.capture({ contactId: 'crm:c-003', source: 'manual_entry', lawfulBasis: 'contract', ownerConfirmed: true, fields: { email: 'cy@example.test', company: 'Placeholder Inc' } });
}

describe('appending contacts that are not in the sheet (#76)', () => {
  it('previews new rows (dry run writes nothing), appends approved rows below the data and verifies them by identity', async () => {
    const s = setup();
    await twoMissing(s);
    const before = JSON.stringify(s.sheet.cells);
    const job = await s.svc.preview();
    expect(JSON.stringify(s.sheet.cells)).toBe(before);
    expect(writes(s.sheet)).toEqual([]);
    expect(job.issues.map((i) => i.problem)).toEqual(['missing_row', 'missing_row']);
    expect(job.appends!.map((a) => [a.contactId, a.keys])).toEqual([
      ['crm:c-003', ['crm:c-003', 'li:cy-placeholder']],
      ['li:dee-fixture', ['li:dee-fixture']],
    ]);
    const cy = job.appends![0]!;
    expect(cy.changes.every((c) => c.kind === 'fill' && c.before === '')).toBe(true);
    expect(Object.fromEntries(cy.changes.map((c) => [c.key, c.after]))).toMatchObject({ crmId: 'C-003', profileUrl: 'https://www.linkedin.com/in/cy-placeholder', name: 'Cy Placeholder', email: 'cy@example.test', reviewStatus: 'Reviewed: contact info recorded' });

    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    const done = await s.svc.run(job.id);
    expect(done.status).toBe('completed');
    expect(done.results).toEqual([
      { contactId: 'crm:c-003', result: 'verified', detail: 'Added as row 4.' },
      { contactId: 'li:dee-fixture', result: 'verified', detail: 'Added as row 5.' },
    ]);
    expect(s.sheet.values(2)[0]).toBe('C-001'); // existing rows untouched
    expect(s.sheet.cell(4, col('CRM ID')).value).toBe('C-003');
    expect(s.sheet.cell(4, col('Business email')).value).toBe('cy@example.test');
    expect(s.sheet.cell(5, col('LinkedIn')).value).toBe('https://www.linkedin.com/in/dee-fixture');
    expect(s.sheet.cell(5, col('CRM ID')).value).toBe('');
    expect(s.sheet.cell(5, col('Review status')).value).toBe('Reviewed: no contact info available');
    expect(done.intents).toEqual([expect.objectContaining({ kind: 'append', status: 'verified' })]);
    const audit = JSON.stringify(s.audit);
    expect(audit).not.toMatch(/cy@|example\.test|linkedin|SYNTHETIC-spreadsheet|c-003|dee/i);
    expect(s.audit.at(-1)).toMatchObject({ outcome: 'success', action: { crm: 'append', rows: 2 } });

    // Next preview: both are now in the sheet (update path); nothing is offered as new.
    const again = await s.svc.preview();
    expect(again.appends).toEqual([]);
    expect(again.issues).toEqual([]);
  });

  it('a row holding only a formula that shows blank is data: new rows go below it, the formula is kept (BUG-G)', async () => {
    const s = setup();
    await twoMissing(s);
    // Row 4 now holds only a formula that displays nothing (e.g. =IF(...,"")).
    s.sheet.cells[3] = [{ value: '' }, { value: '', formula: true }];
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    const done = await s.svc.run(job.id);
    expect(done.results.map((r) => r.detail)).toEqual(['Added as row 5.', 'Added as row 6.']);
    expect(s.sheet.cell(4, 2)).toEqual({ value: '', formula: true });
  });

  it('requires explicit approval: no row without row approval; only identity columns without field approvals', async () => {
    const s = setup();
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, []);
    const r = await s.svc.run(job.id);
    expect(r.results.map((x) => [x.contactId, x.result, x.detail])).toEqual([
      ['crm:c-003', 'skipped', 'New row not approved.'],
      ['li:dee-fixture', 'skipped', 'New row not approved.'],
    ]);
    expect(writes(s.sheet)).toEqual([]);

    const j2 = await s.svc.preview();
    await s.svc.approve(j2.id, [], false, ['crm:c-003', 'crm:not-offered']);
    expect((await s.store.getJob(j2.id))!.approvedAppends).toEqual(['crm:c-003']);
    await s.svc.run(j2.id);
    expect(s.sheet.values(4).filter(Boolean)).toEqual(['C-003', 'https://www.linkedin.com/in/cy-placeholder']);
    expect(s.sheet.cells.length).toBe(4);
  });

  it('crash between the write and its acknowledgement: reconciled by reading back, never appended twice', async () => {
    const area = memoryArea();
    const sheet = syntheticCrm();
    const first = setup(sheet, { area });
    await twoMissing(first);
    const job = await first.svc.preview();
    await first.svc.approve(job.id, approveFields(job), false, allAppends(job));
    // Local state as persisted at the moment of the write (intent pending, job running).
    let atWrite: Record<string, unknown> = {};
    sheet.beforeWrite = () => void (atWrite = structuredClone(area.data));
    await first.svc.run(job.id);
    expect(writes(sheet)).toHaveLength(1);
    const crashed = memoryArea();
    Object.assign(crashed.data, atWrite);
    const stored = (crashed.data.crm as { jobs: SyncJob[] }).jobs[0]!;
    expect(stored.status).toBe('running');
    expect(stored.intents.at(-1)).toMatchObject({ kind: 'append', status: 'pending', rows: [{ contactId: 'crm:c-003', row: 4 }, { contactId: 'li:dee-fixture', row: 5 }] });

    // Restart from that state.
    const second = setup(sheet, { area: crashed });
    expect((await second.store.getJob(job.id))!.status).toBe('needs_reconciliation');
    await expect(second.svc.resume(job.id)).rejects.toThrow(/Reconcile/);
    const rec = await second.svc.reconcile(job.id);
    expect(rec.results.map((x) => [x.contactId, x.result])).toEqual([
      ['crm:c-003', 'verified'],
      ['li:dee-fixture', 'verified'],
    ]);
    expect(rec.status).toBe('completed');
    expect(writes(sheet)).toHaveLength(1); // nothing resent
    // A new preview finds both rows: no duplicates are offered.
    expect((await second.svc.preview()).appends).toEqual([]);
    expect(sheet.cells.length).toBe(5);
  });

  it('uncertain append that did not apply: not applied after reconcile; one that applied: verified, no second write', async () => {
    const s = setup();
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    s.sheet.nextWriteFault = 'timeout_not_applied';
    expect((await s.svc.run(job.id)).status).toBe('needs_reconciliation');
    const rec = await s.svc.reconcile(job.id);
    expect(rec.results.map((x) => x.result)).toEqual(['not_applied', 'not_applied']);
    expect(s.sheet.cells.length).toBe(3);

    const t = setup();
    await twoMissing(t);
    const j2 = await t.svc.preview();
    await t.svc.approve(j2.id, approveFields(j2), false, allAppends(j2));
    t.sheet.nextWriteFault = 'timeout_applied';
    await t.svc.run(j2.id);
    const r2 = await t.svc.reconcile(j2.id);
    expect(r2.results.map((x) => x.result)).toEqual(['verified', 'verified']);
    expect(writes(t.sheet)).toHaveLength(1);
  });

  it('a contact added to the sheet by someone else after the preview is not appended again', async () => {
    const s = setup();
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    s.sheet.cells.push(['', 'Dee F.', 'https://linkedin.com/in/dee-fixture/'].map((value) => ({ value }))); // row 4, by the owner
    const r = await s.svc.run(job.id);
    expect(r.results.find((x) => x.contactId === 'li:dee-fixture')).toMatchObject({ result: 'skipped', detail: 'Already in the sheet; not added again.' });
    expect(r.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'verified', detail: 'Added as row 5.' }); // below the owner's new row
    expect(s.sheet.values(4)[1]).toBe('Dee F.');
    expect(s.sheet.cells.length).toBe(5);
  });

  it('header drift between preview and append blocks the run: nothing is written', async () => {
    const s = setup();
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    s.sheet.cell(1, col('Business email')).value = 'Email (work)';
    const before = JSON.stringify(s.sheet.cells);
    const r = await s.svc.run(job.id);
    expect(r.status).toBe('blocked');
    expect(r.blockedReason).toMatch(/Nothing was written/);
    expect(JSON.stringify(s.sheet.cells)).toBe(before);
    expect(writes(s.sheet)).toEqual([]);
    expect(r.intents).toEqual([]);
  });

  it('denied permission: no rows added, blocked, intent failed, audited as failure', async () => {
    const s = setup();
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    s.sheet.nextWriteFault = 'permission';
    const r = await s.svc.run(job.id);
    expect(r.status).toBe('blocked');
    expect(r.blockedReason).toMatch(/denied write access.*No rows were added/);
    expect(r.intents.at(-1)).toMatchObject({ kind: 'append', status: 'failed', failure: 'permission_denied' });
    expect(r.results.map((x) => x.result)).toEqual(['failed', 'failed']);
    expect(s.sheet.cells.length).toBe(3);
    expect(s.audit.at(-1)).toMatchObject({ outcome: 'failure', errorCode: 'permission_denied', action: { crm: 'append' } });
  });

  it('bounded batches and a partial batch: each new row is verified on its own', async () => {
    const s = setup(undefined, { batchRows: 1 });
    await twoMissing(s);
    const job = await s.svc.preview();
    await s.svc.approve(job.id, approveFields(job), false, allAppends(job));
    s.sheet.ignoreRows.add(5); // the second new row is silently dropped (e.g. a protected range)
    const r = await s.svc.run(job.id);
    expect(writes(s.sheet)).toHaveLength(2); // one row per batch
    expect(r.intents.map((i) => [i.kind, i.status, i.rows.length])).toEqual([
      ['append', 'verified', 1],
      ['append', 'partial', 1],
    ]);
    expect(r.results.map((x) => [x.contactId, x.result])).toEqual([
      ['crm:c-003', 'verified'],
      ['li:dee-fixture', 'not_applied'],
    ]);
    expect(r.status).toBe('completed');
    // The dropped one is offered again in the next preview, still only once.
    expect((await s.svc.preview()).appends!.map((a) => a.contactId)).toEqual(['li:dee-fixture']);
  });

  it('a contact without a mapped identity value is never offered as a new row', async () => {
    const s = setup();
    await s.init();
    s.sheet.cells.splice(4, 1); // Dee (no CRM ID) gone
    await s.svc.review('li:dee-fixture', 'no_contact_info');
    // Without a mapped profile column Dee's new row could never be found again.
    await s.svc.configure({ schema: { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', reviewStatus: 'Review status' } } });
    const job = await s.svc.preview();
    expect(job.appends).toEqual([]);
    expect(job.issues).toEqual([{ contactId: 'li:dee-fixture', problem: 'missing_row' }]);
  });
});

describe('creating a new worksheet (#76)', () => {
  const workbook = () => {
    const existing = syntheticCrm();
    return { existing, wb: new FakeWorkbook([{ sheetId: 7, title: 'Contacts', sheet: existing }]) };
  };

  it('adds the sheet with the mapped header row, verifies it and makes it the CRM worksheet; queued contacts become new rows', async () => {
    const { existing, wb } = workbook();
    const s = setup(existing, { workbook: wb });
    await s.init();
    await s.svc.review('crm:c-001', 'no_contact_info');
    const view = await s.svc.createWorksheet({ title: '  CRM 2027  ' });
    expect(view.config.sheet).toEqual({ sheetTitle: 'CRM 2027' });
    expect(wb.log).toEqual(['list', 'addSheet', 'list']);
    const created = [...wb.sheets.values()].find((x) => x.title === 'CRM 2027')!;
    expect(created.sheet.values(1)).toEqual(['CRM ID', 'LinkedIn', 'Name', 'Company', 'Role', 'Location', 'Business email', 'Business phone', 'Website', 'Industry', 'ICP tags', 'ICP rationale', 'Source', 'Last verified', 'Review status']);
    const state = await s.store.load();
    expect(state.sheetIntents).toEqual([expect.objectContaining({ status: 'verified', title: 'CRM 2027' })]);
    expect(state.config.sheet!.sheetId).toBe(state.sheetIntents[0]!.sheetId);
    expect(JSON.stringify(s.audit)).not.toMatch(/CRM 2027|SYNTHETIC/);
    expect(s.audit.at(-1)).toMatchObject({ outcome: 'success', action: { crm: 'worksheet' } });

    const job = await s.svc.preview();
    expect(job.appends!.map((a) => a.contactId)).toEqual(['crm:c-001']);
    await s.svc.approve(job.id, approveFields(job), false, ['crm:c-001']);
    expect((await s.svc.run(job.id)).results).toEqual([{ contactId: 'crm:c-001', result: 'verified', detail: 'Added as row 2.' }]);
    expect(created.sheet.cell(2, 1).value).toBe('C-001');
    expect(existing.cells.length).toBe(5); // the original worksheet is untouched
  });

  it('a taken name is refused (case-insensitive); nothing is created or overwritten', async () => {
    const { existing, wb } = workbook();
    const s = setup(existing, { workbook: wb });
    await s.init();
    const before = JSON.stringify(existing.cells);
    await expect(s.svc.createWorksheet({ title: 'contacts' })).rejects.toThrow(/already exists.*nothing was changed/);
    expect(wb.log).toEqual(['list']);
    expect(wb.sheets.size).toBe(1);
    expect(JSON.stringify(existing.cells)).toBe(before);
    expect((await s.store.load()).config.sheet!.sheetId).toBe(7);
    await expect(s.svc.createWorksheet({ title: '   ' })).rejects.toThrow(/Enter a name/);
  });

  it('uncertain create is checked by reading, never sent twice (also across a retry)', async () => {
    const { existing, wb } = workbook();
    const s = setup(existing, { workbook: wb });
    await s.init();
    wb.nextAddFault = 'timeout_applied';
    // The answer is lost and the spreadsheet cannot be read right after.
    const origList = wb.listSheets.bind(wb);
    let calls = 0;
    wb.listSheets = async () => {
      calls++;
      if (calls === 2) throw new Error('network');
      return origList();
    };
    await expect(s.svc.createWorksheet({ title: 'New CRM' })).rejects.toThrow(/did not confirm/);
    expect((await s.store.load()).sheetIntents[0]).toMatchObject({ status: 'uncertain' });
    expect((await s.store.load()).config.sheet!.sheetId).toBe(7);
    // Retry: the open intent is reconciled first and the created sheet adopted.
    const view = await s.svc.createWorksheet({ title: 'New CRM' });
    expect(view.config.sheet!.sheetTitle).toBe('New CRM');
    expect(wb.log.filter((l) => l === 'addSheet')).toHaveLength(1);
    expect(wb.sheets.size).toBe(2);

    // Not applied: confirmed absent by reading back.
    const other = workbook();
    const t = setup(other.existing, { workbook: other.wb });
    await t.init();
    other.wb.nextAddFault = 'timeout_not_applied';
    await expect(t.svc.createWorksheet({ title: 'New CRM' })).rejects.toThrow(/was not created/);
    expect((await t.store.load()).sheetIntents[0]).toMatchObject({ status: 'not_created' });
    expect(other.wb.sheets.size).toBe(1);
  });

  it('denied permission: nothing created, intent failed, audited', async () => {
    const { existing, wb } = workbook();
    const s = setup(existing, { workbook: wb });
    await s.init();
    wb.nextAddFault = 'permission';
    await expect(s.svc.createWorksheet({ title: 'New CRM' })).rejects.toThrow(/denied creating a worksheet/);
    expect(wb.sheets.size).toBe(1);
    expect((await s.store.load()).sheetIntents[0]).toMatchObject({ status: 'failed', failure: 'permission_denied' });
    expect(s.audit.at(-1)).toMatchObject({ outcome: 'failure', errorCode: 'permission_denied' });
  });
});
