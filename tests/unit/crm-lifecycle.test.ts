/**
 * Local state lifecycle of the CRM (#76): deletion and retention reach every
 * stored copy of a contact's values (bug A), switching worksheets does not
 * carry queue, jobs or colour ownership across (bug E, service layer), and a
 * second capture merges with the first. Synthetic data, fake worksheet only.
 */
import { describe, expect, it } from 'vitest';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, expireJobs, memoryArea, scrubJobs } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import type { CellValueWrite, CrmSheetsTransport } from '../../src/crm/transport';
import { FakeSheet, FakeWorkbook, HEADERS, syntheticCrm } from '../integration/crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;
const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
const OTHER = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 8, sheetTitle: 'Other contacts' };
const SCHEMA = {
  headerRow: 1,
  columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', industry: 'Industry', reviewStatus: 'Review status' },
};
const ADA_EMAIL = 'ada.synthetic@example.test';
const CY_EMAIL = 'cy.synthetic@example.test';

const approveAll = (job: SyncJob): FieldApproval[] => [...job.plans, ...(job.appends ?? [])].flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));

function setup(opts: { sheet?: FakeSheet; workbook?: FakeWorkbook; transport?: () => CrmSheetsTransport } = {}) {
  const sheet = opts.sheet ?? syntheticCrm();
  const area = memoryArea();
  const store = new CrmStore(area);
  let now = NOW;
  let n = 0;
  const wb = opts.workbook;
  const svc = new CrmService({
    store,
    transport: opts.transport ?? (wb ? wb.transport : () => sheet),
    ...(wb && { workbook: () => wb }),
    now: () => now,
    newId: () => `id${++n}`,
  });
  const stored = () => JSON.stringify(area.data);
  return { sheet, area, store, svc, stored, advance: (ms: number) => (now += ms) };
}

/** Ada (row 2) gets an email; Cy (row 4) is removed from the sheet and becomes a new row with an email. */
async function previewed(s: ReturnType<typeof setup>) {
  await s.svc.configure({ sheet: REF, schema: SCHEMA, retentionDays: 10, batchRows: 1 });
  await s.svc.importQueue();
  s.sheet.cells.splice(3, 1);
  await s.svc.review('crm:c-001', 'contact_info_found');
  await s.svc.review('crm:c-003', 'contact_info_found');
  await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: ADA_EMAIL } });
  await s.svc.capture({ contactId: 'crm:c-003', source: 'manual_entry', lawfulBasis: 'contract', ownerConfirmed: true, fields: { email: CY_EMAIL } });
  const job = await s.svc.preview();
  expect(job.plans.some((p) => p.contactId === 'crm:c-001')).toBe(true);
  expect(job.appends!.map((a) => a.contactId)).toEqual(['crm:c-003']);
  return job;
}

describe('deletion reaches stored sync jobs (#76 bug A)', () => {
  it('deleting a contact after a preview removes its values from plans, appends and approvals', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false, ['crm:c-003']);
    expect(s.stored()).toContain(ADA_EMAIL);
    expect(s.stored()).toContain(CY_EMAIL);

    await s.svc.deleteContact('crm:c-003');
    expect(s.stored()).not.toContain(CY_EMAIL);
    expect(s.stored()).not.toContain('crm:c-003');
    expect(s.stored()).not.toContain('Cy Placeholder');
    // Other contacts are untouched.
    expect(s.stored()).toContain(ADA_EMAIL);

    await s.svc.deleteContact('crm:c-001');
    expect(s.stored()).not.toContain(ADA_EMAIL);
    expect(s.stored()).not.toContain('crm:c-001');
  });

  it('deleting a contact after a run removes its values from write intents and results', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false, ['crm:c-003']);
    const done = await s.svc.run(job.id);
    expect(done.intents.flatMap((i) => i.rows.map((r) => r.contactId))).toEqual(expect.arrayContaining(['crm:c-001', 'crm:c-003']));
    await s.svc.deleteContact('crm:c-001');
    await s.svc.deleteContact('crm:c-003');
    expect(s.stored()).not.toMatch(/ada\.synthetic|cy\.synthetic|crm:c-00[13]|li:ada-example|li:cy-placeholder/);
    // The sheet is the owner's own record: deleting local data never touches it.
    expect(s.sheet.values(2)).toContain(ADA_EMAIL);
  });

  it('a paused job still resumes at the same contact after another one is deleted', async () => {
    const plan = (contactId: string) => ({ contactId, row: 2, rowHash: 'x', changes: [{ key: 'email' as const, column: 7, before: '', after: `${contactId}@example.test`, kind: 'fill' as const }], formatPreview: [] });
    const job = { id: 'j', cursor: 2, plans: [plan('a'), plan('b'), plan('c')], appends: [], appendCursor: 0, issues: [], approvals: [], results: [], intents: [] } as unknown as SyncJob;
    const [after] = scrubJobs([job], new Set(['a']));
    expect(after!.plans.map((p) => p.contactId)).toEqual(['b', 'c']);
    expect(after!.cursor).toBe(1);
    const [later] = scrubJobs([job], new Set(['c']));
    expect(later!.cursor).toBe(2);
  });

  it('refuses deletion while a sync is running (its engine would save the values back); allowed once it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sheet = syntheticCrm();
    const slow: CrmSheetsTransport = {
      sheetId: sheet.sheetId,
      readRows: (a, b, c) => sheet.readRows(a, b, c),
      format: (r) => sheet.format(r),
      writeValues: async (cells: readonly CellValueWrite[]) => {
        await gate;
        return sheet.writeValues(cells);
      },
    };
    const s = setup({ sheet, transport: () => slow });
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false);
    const running = s.svc.run(job.id);
    await new Promise((r) => setTimeout(r, 0));
    await expect(s.svc.deleteContact('crm:c-001')).rejects.toThrow(/sync is running/);
    release();
    await running;
    await s.svc.deleteContact('crm:c-001');
    expect(s.stored()).not.toContain(ADA_EMAIL);
  });
});

describe('retention reaches stored sync jobs and ICP inputs (#76 bug A)', () => {
  it('an expired capture is purged from jobs too; ICP inputs of purged or unqueued contacts go', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false, ['crm:c-003']);
    const before = await s.store.load();
    expect(Object.keys(before.inputs)).toContain('crm:c-001');
    // An ICP input left over from a contact no longer in the queue.
    before.inputs['crm:c-999'] = { role: 'Synthetic Role' };
    await s.store.save(before);
    s.advance(11 * DAY);
    const view = await s.svc.view();
    expect(view.captures).toEqual([]);
    expect(s.stored()).not.toContain(ADA_EMAIL);
    expect(s.stored()).not.toContain(CY_EMAIL);
    expect(s.stored()).not.toContain('Synthetic Role');
    const after = await s.store.load();
    expect(after.inputs['crm:c-001']).toBeUndefined();
  });

  it('jobs older than the retention period are dropped unless a write may be in flight', () => {
    const job = (id: string, updatedAt: number, open = false) => ({ id, updatedAt, status: 'completed', intents: open ? [{ status: 'uncertain', rows: [] }] : [] }) as unknown as SyncJob;
    const kept = expireJobs([job('old', NOW - 11 * DAY), job('new', NOW - DAY), job('open', NOW - 30 * DAY, true)], NOW, 10);
    expect(kept.map((j) => j.id)).toEqual(['new', 'open']);
  });

  it('the on-demand purge reports what it removed and also scrubs jobs', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false);
    const st = await s.store.load();
    st.captures = st.captures.map((c) => ({ ...c, expiresAt: NOW - 1 }));
    await s.store.save(st);
    const area = s.area.data;
    // Purge without going through a view first.
    const svc2 = new CrmService({ store: new CrmStore(s.area), transport: () => s.sheet, now: () => NOW, newId: () => 'x' });
    const r = await svc2.purgeExpired();
    expect(r.purged).toBe(2);
    expect(JSON.stringify(area)).not.toMatch(/ada\.synthetic|cy\.synthetic/);
  });
});

describe('switching worksheets (#76 bug E, service layer)', () => {
  it('choosing another worksheet clears the queue, ICP inputs, jobs and colour ownership', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false);
    const st = await s.store.load();
    st.owned = [{ contactId: 'crm:c-002', key: 'email', color: 'grey' }];
    await s.store.save(st);
    const view = await s.svc.configure({ sheet: OTHER });
    expect(view.queue).toEqual([]);
    expect(view.jobs).toEqual([]);
    const after = await s.store.load();
    expect(after.owned).toEqual([]);
    expect(after.inputs).toEqual({});
    // The previewed job cannot be approved or run against the new worksheet.
    await expect(s.svc.run(job.id)).rejects.toThrow(/not found/i);
    // Owner-typed captures are kept (they have their own retention).
    expect(view.captures).toHaveLength(2);
  });

  it('re-selecting the same worksheet (or changing the schema) keeps everything', async () => {
    const s = setup();
    const job = await previewed(s);
    const view = await s.svc.configure({ sheet: { ...REF, sheetTitle: 'Contacts renamed' } });
    expect(view.queue.length).toBeGreaterThan(0);
    expect(view.jobs.map((j) => j.id)).toEqual([job.id]);
    expect((await s.svc.configure({ schema: SCHEMA })).jobs).toHaveLength(1);
  });

  it('is refused while a write to the current worksheet is unconfirmed', async () => {
    const s = setup();
    const job = await previewed(s);
    await s.svc.approve(job.id, approveAll(job), false);
    s.sheet.nextWriteFault = 'timeout_applied';
    expect((await s.svc.run(job.id)).status).toBe('needs_reconciliation');
    await expect(s.svc.configure({ sheet: OTHER })).rejects.toThrow(/unconfirmed.*reconcile/);
    expect((await s.store.load()).config.sheet!.sheetId).toBe(7);
    await s.svc.reconcile(job.id);
    expect((await s.svc.configure({ sheet: OTHER })).jobs).toEqual([]);
  });

  it('a new worksheet keeps the queue (its contacts become new rows) but not the old jobs or colours', async () => {
    const existing = syntheticCrm();
    const wb = new FakeWorkbook([{ sheetId: 7, title: 'Contacts', sheet: existing }]);
    const s = setup({ sheet: existing, workbook: wb });
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    await s.svc.importQueue();
    await s.svc.review('crm:c-001', 'no_contact_info');
    const old = await s.svc.preview();
    const st = await s.store.load();
    st.owned = [{ contactId: 'crm:c-001', key: 'email', color: 'grey' }];
    await s.store.save(st);
    const view = await s.svc.createWorksheet({ title: 'Synthetic CRM 2027' });
    expect(view.queue.length).toBeGreaterThan(0);
    expect(view.jobs.some((j) => j.id === old.id)).toBe(false);
    expect((await s.store.load()).owned).toEqual([]);
  });
});

describe('capture merge (#76)', () => {
  it('saving again merges with the earlier capture; null removes a field', async () => {
    const s = setup();
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    await s.svc.importQueue();
    await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: ADA_EMAIL, website: 'https://example.test' } });
    s.advance(DAY);
    const r = await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_paste', lawfulBasis: 'consent', ownerConfirmed: true, fields: { phone: '+33 1 00 00 00 00', email: '' } });
    expect(r.ok).toBe(true);
    const cap = (await s.svc.view()).captures.find((c) => c.contactId === 'crm:c-001')!;
    expect(cap.fields).toEqual({ email: ADA_EMAIL, website: 'https://example.test/', phone: expect.stringContaining('33') });
    expect(cap.provenance.source).toBe('manual_paste');
    expect(cap.capturedAt).toBe(NOW + DAY);

    await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { website: null } });
    const again = (await s.svc.view()).captures.find((c) => c.contactId === 'crm:c-001')!;
    expect(again.fields.website).toBeUndefined();
    expect(again.fields.email).toBe(ADA_EMAIL);
  });

  it('an invalid second save changes nothing', async () => {
    const s = setup();
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    await s.svc.importQueue();
    await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: ADA_EMAIL } });
    const r = await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'not-an-email' } });
    expect(r.ok).toBe(false);
    expect((await s.svc.view()).captures[0]!.fields).toEqual({ email: ADA_EMAIL });
  });
});

describe('a contact whose ID changes keeps its data (#76, audit P4)', () => {
  const DEE_EMAIL = 'dee.synthetic@example.test';
  const crmIdCol = 1;

  it('a row that gains a CRM ID moves the capture, ICP inputs, colour records and stored jobs to the new ID', async () => {
    const s = setup();
    await s.svc.configure({ sheet: REF, schema: SCHEMA, taxonomy: { segments: [{ id: 'sales', label: 'Sales lead', criteria: [{ dimension: 'role', attribute: 'role', match: { anyOf: ['vp sales'] } }] }] } });
    await s.svc.importQueue();
    // Row 5 (Dee) has no CRM ID: the contact is keyed by the profile.
    expect((await s.svc.view()).queue.some((q) => q.id === 'li:dee-fixture')).toBe(true);
    await s.svc.review('li:dee-fixture', 'profile_unavailable');
    await s.svc.capture({ contactId: 'li:dee-fixture', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: DEE_EMAIL } });
    const job = await s.svc.preview();
    expect(job.plans.some((p) => p.contactId === 'li:dee-fixture')).toBe(true);
    await s.store.update((st) => {
      st.owned = [{ contactId: 'li:dee-fixture', key: 'profileUrl', color: 'red', sheetKey: 'k' }];
    });

    s.sheet.cell(5, crmIdCol).value = 'C-004';
    const r = await s.svc.importQueue();
    const dee = r.view.queue.find((q) => q.displayName === 'Dee Fixture')!;
    expect(dee.id).toBe('crm:c-004');
    expect(dee.status).toBe('unavailable');
    expect(dee.hasCapture).toBe(true);
    expect(r.view.captures.map((c) => c.contactId)).toEqual(['crm:c-004']);
    expect(r.view.captures[0]!.fields.email).toBe(DEE_EMAIL);
    const st = await s.store.load();
    expect(Object.keys(st.inputs)).toContain('crm:c-004');
    expect(Object.keys(st.inputs)).not.toContain('li:dee-fixture');
    expect(st.owned).toEqual([{ contactId: 'crm:c-004', key: 'profileUrl', color: 'red', sheetKey: 'k' }]);
    // No record is still filed under the old contact ID (row identity keys may still list the profile key).
    expect(s.stored()).not.toContain('"contactId":"li:dee-fixture"');
    expect(st.jobs[0]!.plans.map((p) => p.contactId)).toContain('crm:c-004');
    // The new ID is proposed and exported; the old one is gone.
    expect(s.svc.proposals(st).some((p) => p.contactId === 'crm:c-004' && p.values.email === DEE_EMAIL)).toBe(true);
    expect(await s.svc.exportCsv()).toContain('crm:c-004');
  });

  it('a capture already saved under the new ID wins over the old one', async () => {
    const s = setup();
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    await s.svc.importQueue();
    await s.svc.capture({ contactId: 'li:dee-fixture', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: DEE_EMAIL } });
    await s.store.update((st) => {
      st.captures.push({ ...st.captures[0]!, contactId: 'crm:c-004', fields: { email: 'newer.synthetic@example.test' } });
    });
    s.sheet.cell(5, crmIdCol).value = 'C-004';
    const r = await s.svc.importQueue();
    expect(r.view.captures.map((c) => [c.contactId, c.fields.email])).toEqual([['crm:c-004', 'newer.synthetic@example.test']]);
  });
});

describe('a sync whose job is deleted while it runs stops (#76, audit P3)', () => {
  it('the engine never stores the deleted job again and writes nothing more', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sheet = syntheticCrm();
    const writes: number[] = [];
    const slow: CrmSheetsTransport = {
      sheetId: sheet.sheetId,
      readRows: (a, b, c) => sheet.readRows(a, b, c),
      format: (r) => sheet.format(r),
      writeValues: async (cells: readonly CellValueWrite[]) => {
        writes.push(cells.length);
        await gate;
        return sheet.writeValues(cells);
      },
    };
    const s = setup({ sheet, transport: () => slow });
    await s.svc.configure({ sheet: REF, schema: SCHEMA, batchRows: 1 });
    await s.svc.importQueue();
    await s.svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: ADA_EMAIL } });
    await s.svc.review('crm:c-003', 'no_contact_info');
    const job = await s.svc.preview();
    expect(job.plans).toHaveLength(2);
    await s.svc.approve(job.id, approveAll(job), false);
    const running = s.svc.run(job.id);
    await new Promise((r) => setTimeout(r, 0));
    // The job record disappears mid-batch (wiped by a path other than the guarded routes).
    await s.store.update((st) => {
      st.jobs = [];
    });
    release();
    await expect(running).rejects.toThrow(/deleted while it ran/);
    expect(writes).toHaveLength(1);
    expect((await s.store.load()).jobs).toEqual([]);
    expect(sheet.cell(4, HEADERS.indexOf('Review status') + 1).value).toBe('');
  });
});

describe('ICP segments from the panel JSON box (#76, audit P5)', () => {
  it('a taxonomy of the wrong shape is refused with a validation message, not an internal error', async () => {
    const s = setup();
    await expect(s.svc.configure({ taxonomy: { segments: [{ id: 'a', label: 'A' }] } as never })).rejects.toMatchObject({ code: 'INVALID_ACTION', message: 'a: A segment needs a "criteria" list.' });
  });
});
