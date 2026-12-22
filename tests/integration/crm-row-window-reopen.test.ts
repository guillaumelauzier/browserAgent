/**
 * Two gaps found by an audit of #76: contacts below row 2,001 were imported
 * but looked "not in the sheet" to the preview, and a reopened contact kept
 * writing the result the owner had withdrawn. Synthetic data, fake worksheet.
 */
import { describe, expect, it } from 'vitest';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import { FakeSheet, HEADERS, syntheticCrm } from './crmFakes';

const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', phone: 'Business phone', website: 'Website', lastVerified: 'Last verified', reviewStatus: 'Review status' } };
const STATUS = HEADERS.indexOf('Review status') + 1;
const PROFILE = HEADERS.indexOf('LinkedIn') + 1;

async function setup(sheet: FakeSheet) {
  let n = 0;
  const svc = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, now: () => Date.UTC(2026, 11, 1), newId: () => `id${++n}` });
  await svc.configure({ sheet: REF, schema: SCHEMA });
  await svc.importQueue();
  return svc;
}
const all = (job: SyncJob): FieldApproval[] => [...job.plans, ...(job.appends ?? [])].flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));
async function sync(svc: CrmService) {
  const job = await svc.preview();
  await svc.approve(job.id, all(job), true, (job.appends ?? []).map((a) => a.contactId));
  return svc.run(job.id);
}

/** Header, `filled` numbered contacts, then blank rows, then the given rows at the end. */
function longSheet(filled: number, gap: number, tail: string[][]): FakeSheet {
  const rows = Array.from({ length: filled }, (_, i) => [`N-${i + 1}`, `Synthetic ${i + 1}`]);
  return new FakeSheet([HEADERS, ...rows, ...Array.from({ length: gap }, () => ['']), ...tail]);
}

describe('preview and appends read the same rows as the import', () => {
  it('a contact imported from row 2,501 is updated in place, not offered as a new row', async () => {
    const sheet = longSheet(2_499, 0, [['TAIL', 'Tail Example']]);
    const svc = await setup(sheet);
    await svc.review('crm:tail', 'contact_info_found');
    const job = await svc.preview();
    expect(job.appends).toEqual([]);
    expect(job.issues).toEqual([]);
    expect(job.plans.map((p) => p.row)).toEqual([2_501]);
    await svc.approve(job.id, all(job), false);
    expect((await svc.run(job.id)).results).toMatchObject([{ contactId: 'crm:tail', result: 'verified' }]);
    expect(sheet.values(2_501)[STATUS - 1]).toBe('Reviewed: contact info recorded');
  });

  it('a contact below a block of blank rows is never added a second time', async () => {
    const sheet = longSheet(10, 2_100, [['TAIL', 'Tail Example']]);
    const svc = await setup(sheet);
    await svc.review('crm:tail', 'contact_info_found');
    await sync(svc);
    expect(sheet.cells.filter((r) => r[0]?.value === 'TAIL')).toHaveLength(1);
  });

  it('a duplicate far below the first row is reported, and neither row is written', async () => {
    const sheet = longSheet(2_499, 0, [['N-1', 'Synthetic 1 again']]);
    const svc = await setup(sheet);
    await svc.review('crm:n-1', 'contact_info_found');
    const job = await svc.preview();
    expect(job.issues).toEqual([{ contactId: 'crm:n-1', problem: 'duplicate' }]);
    expect(job.plans).toEqual([]);
  });
});

describe('a reopened contact is pending again', () => {
  it('no longer proposes the withdrawn result: no status text, date or colour', async () => {
    const sheet = syntheticCrm();
    const svc = await setup(sheet);
    await svc.review('crm:c-001', 'profile_unavailable');
    const view = await svc.review('crm:c-001', 'reopen');
    expect(view.queue.find((q) => q.id === 'crm:c-001')).toMatchObject({ status: 'pending', statusText: 'Pending review' });
    const job = await svc.preview();
    expect(job.plans).toEqual([]);
    expect(sheet.cell(2, PROFILE).background).toBeUndefined();
  });
});
