/**
 * CRM ↔ Google Sheets synchronization against a fake worksheet (#73, #76).
 * Synthetic data only; no network.
 */
import { describe, expect, it } from 'vitest';
import { COLORS } from '../../src/crm/formatting';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { CrmSyncEngine, FORMULA_KEPT, type CrmAuditEvent } from '../../src/crm/sync';
import type { AuditEntry } from '../../src/shared/types/messages';
import { FakeSheet, HEADERS, syntheticCrm } from './crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const col = (h: string) => HEADERS.indexOf(h) + 1;
const SCHEMA = {
  headerRow: 1,
  columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', industry: 'Industry', icpTags: 'ICP tags', icpRationale: 'ICP rationale', source: 'Source', lastVerified: 'Last verified', reviewStatus: 'Review status' },
};

function setup(sheet: FakeSheet = syntheticCrm(), opts: { batchRows?: number; area?: ReturnType<typeof memoryArea>; now?: () => number } = {}) {
  const area = opts.area ?? memoryArea();
  const store = new CrmStore(area);
  const audit: AuditEntry[] = [];
  let n = 0;
  const svc = new CrmService({ store, transport: () => sheet, now: opts.now ?? (() => NOW), newId: () => `id${++n}`, audit: async (e) => void audit.push(e) });
  return { sheet, store, svc, audit, area, init: async () => {
    await svc.configure({ sheet: { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' }, schema: SCHEMA, retentionDays: 30, ...(opts.batchRows && { batchRows: opts.batchRows }), taxonomy: { segments: [{ id: 'vc', label: 'VC partner', criteria: [{ dimension: 'seniority', attribute: 'role', match: { anyOf: ['partner'] } }, { dimension: 'industry', attribute: 'industry', match: { anyOf: ['venture capital'] } }] }] } });
    return svc.importQueue();
  } };
}

const approveAll = (job: { plans: { contactId: string; changes: { key: string }[] }[] }, overwrite = false): FieldApproval[] =>
  job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key as FieldApproval['key'], approved: true, ...(overwrite && { allowOverwrite: true }) })));

/**
 * Sets the stored worksheet directly, keeping jobs, queue and colour ownership.
 * The service's own worksheet switch clears or refuses that state (#76 lifecycle);
 * these tests check that the sync engine's binding still refuses a job whose stored
 * state outlived a switch (defence in depth, e.g. state written by an older version).
 */
async function forceSheet(store: CrmStore, sheet: { spreadsheetId: string; sheetId: number; sheetTitle: string }) {
  await store.update((s) => { s.config.sheet = { ...sheet }; });
}

async function captureAda(svc: CrmService) {
  const r = await svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'legitimate_interest', ownerConfirmed: true, fields: { email: 'ada@example.test', phone: '+33 1 23 45 67 89', website: 'example-analytics.test' } });
  expect(r.ok).toBe(true);
  await svc.review('crm:c-001', 'contact_info_found');
}

describe('CRM review queue import from Sheets (#71)', () => {
  it('reads hyperlink cells and normalizes profile links', async () => {
    const { init } = setup();
    const r = await init();
    expect(r.view.queue.map((q) => [q.id, q.profileUrl])).toEqual([
      ['crm:c-001', 'https://www.linkedin.com/in/ada-example'],
      ['crm:c-002', 'https://www.linkedin.com/in/bo-sample'],
      ['crm:c-003', 'https://www.linkedin.com/in/cy-placeholder'],
      ['li:dee-fixture', 'https://www.linkedin.com/in/dee-fixture'],
    ]);
    expect(r.issues).toEqual([]);
  });
});

describe('local capture history', () => {
  it('records provenance and changed field names across reload, and expires older revisions independently', async () => {
    const day = 86_400_000;
    let time = NOW;
    const now = () => time;
    const { svc, init, area, store, sheet } = setup(syntheticCrm(), { now });
    await init();
    await captureAda(svc);
    await store.update((s) => { delete s.captures[0]!.history; }); // A record saved by the preceding version.
    time += 2 * day;
    const saved = await svc.capture({
      contactId: 'crm:c-001', source: 'manual_paste', lawfulBasis: 'consent', ownerConfirmed: true,
      fields: { email: 'revised@example.test', phone: null },
    });
    expect(saved.ok).toBe(true);
    const reloaded = setup(sheet, { area, now });
    const captures = (await reloaded.svc.view()).captures;
    expect(captures[0]?.history).toMatchObject([
      { provenance: { source: 'manual_paste', lawfulBasis: 'consent', capturedOn: '2026-12-03' }, updated: ['email'], removed: ['phone'] },
      { provenance: { source: 'manual_entry', lawfulBasis: 'legitimate_interest', capturedOn: '2026-12-01' } },
    ]);
    expect(captures[0]?.fields.phone).toBeUndefined();
    expect(JSON.stringify(area.data)).not.toContain('ada@example.test');
    expect(await reloaded.svc.exportCsv()).not.toContain('manual_entry');
    expect(sheet.log.some((entry) => entry.startsWith('write'))).toBe(false);
    time = NOW + 31 * day;
    expect((await reloaded.svc.view()).captures[0]?.history).toHaveLength(1);
    await reloaded.svc.deleteContact('crm:c-001');
    expect(JSON.stringify(area.data)).not.toMatch(/revised@example\.test|"history"/);
  });

  it('keeps only the five latest confirmed revisions and never records rejected saves', async () => {
    const { svc, init } = setup();
    await init();
    for (let i = 0; i < 7; i++) {
      expect((await svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent',
        ownerConfirmed: true, fields: { role: `Synthetic role ${i}` } })).ok).toBe(true);
    }
    const before = (await svc.view()).captures[0]!;
    expect(before.history).toHaveLength(5);
    expect(before.fields.role).toBe('Synthetic role 6');
    expect(JSON.stringify(before.history)).not.toContain('Synthetic role');
    expect((await svc.capture({ contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent',
      ownerConfirmed: false, fields: { role: 'Unconfirmed edit' } })).ok).toBe(false);
    expect((await svc.view()).captures[0]).toEqual(before);
  });

  it('records both confirmed edits when different fields are saved concurrently', async () => {
    const { svc, init } = setup();
    await init();
    const owner = { contactId: 'crm:c-001', source: 'manual_entry' as const, lawfulBasis: 'consent' as const, ownerConfirmed: true };
    const saved = await Promise.all([
      svc.capture({ ...owner, fields: { role: 'Synthetic partner' } }),
      svc.capture({ ...owner, fields: { company: 'Synthetic company' } }),
    ]);
    expect(saved.every((result) => result.ok)).toBe(true);
    const capture = (await svc.view()).captures[0]!;
    expect(capture.fields).toEqual({ role: 'Synthetic partner', company: 'Synthetic company' });
    expect(capture.history?.flatMap((revision) => revision.updated ?? []).sort()).toEqual(['company', 'role']);
  });
});

describe('Sheets sync (#73, #76)', () => {
  it('dry run writes nothing; approved fields are written RAW, verified, and audited without contact data', async () => {
    const { svc, sheet, audit, init } = setup();
    await init();
    await captureAda(svc);
    const before = JSON.stringify(sheet.cells);
    const job = await svc.preview();
    expect(JSON.stringify(sheet.cells)).toBe(before);
    expect(sheet.log.some((l) => l.startsWith('write'))).toBe(false);
    expect(job.status).toBe('awaiting_approval');
    const ada = job.plans.find((p) => p.contactId === 'crm:c-001')!;
    expect(ada.changes.filter((c) => c.kind !== 'unchanged').map((c) => [c.key, c.kind])).toEqual([
      ['email', 'fill'],
      ['phone', 'fill'],
      ['website', 'fill'],
      ['source', 'fill'],
      ['reviewStatus', 'fill'],
      ['lastVerified', 'fill'],
      ['icpTags', 'fill'],
      ['icpRationale', 'fill'],
    ]);
    // Not approving the phone: it stays blank.
    const approvals = approveAll(job).filter((a) => a.key !== 'phone');
    await svc.approve(job.id, approvals, false);
    const done = await svc.run(job.id);
    expect(done.status).toBe('completed');
    expect(done.results).toEqual([{ contactId: 'crm:c-001', result: 'verified' }]);
    expect(sheet.cell(2, col('Business email')).value).toBe('ada@example.test');
    expect(sheet.cell(2, col('Business phone')).value).toBe('');
    expect(sheet.cell(2, col('Website')).value).toBe('https://example-analytics.test/');
    expect(sheet.cell(2, col('Review status')).value).toBe('Reviewed: contact info recorded');
    expect(sheet.cell(2, col('Last verified')).value).toBe('2026-12-01');
    expect(sheet.cell(2, col('ICP tags')).value).toBe('VC partner');
    expect(sheet.cell(2, col('Source')).value).toBe('manual entry 2026-12-01');
    const text = JSON.stringify(audit);
    expect(audit.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/ada@|example\.test|linkedin|SYNTHETIC-spreadsheet|c-001|\+33/i);
    expect(audit[0]).toMatchObject({ actionType: 'tableWrite', initiator: 'user', outcome: 'success', action: { crm: 'values', rows: 1, cells: 7, result: 'verified' } });
  });

  it('keeps the existing queue and never writes an old capture under a repointed profile', async () => {
    const { svc, init, sheet } = setup();
    await init();
    await captureAda(svc);
    sheet.cell(2, col('LinkedIn')).link = 'https://www.linkedin.com/in/reassigned-fixture';
    await expect(svc.importQueue()).rejects.toThrow(/identifiers disagree/);
    expect((await svc.view()).queue[0]?.profileUrl).toContain('ada-example');
    const job = await svc.preview();
    expect(job.issues).toContainEqual({ contactId: 'crm:c-001', problem: 'identity_conflict' });
    expect(job.plans).toHaveLength(0);
    expect(sheet.log.filter((line) => line.startsWith('write'))).toEqual([]);
  });

  it('does not expose a failed durable save as an approved job or dispatch a request', async () => {
    const area = memoryArea();
    const { svc, store, init, sheet } = setup(undefined, { area });
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    const write = area.set;
    area.set = async () => { throw new Error('synthetic quota'); };
    await expect(svc.approve(job.id, approveAll(job), false)).rejects.toThrow('synthetic quota');
    expect((await store.getJob(job.id))?.status).toBe('awaiting_approval');
    area.set = write;
    await expect(svc.run(job.id)).rejects.toThrow(/awaiting_approval/);
    expect(sheet.log.filter((line) => line.startsWith('write'))).toEqual([]);
  });

  it('never overwrites a non-empty owner value without explicit overwrite approval', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await svc.review('crm:c-002', 'contact_info_found');
    const r = await svc.capture({ contactId: 'crm:c-002', source: 'manual_paste', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: 'bo@new.example' } });
    expect(r.ok).toBe(true);
    const job = await svc.preview();
    const bo = job.plans.find((p) => p.contactId === 'crm:c-002')!;
    expect(bo.changes.find((c) => c.key === 'email')).toMatchObject({ kind: 'overwrite', before: 'bo@owner-kept.example' });
    await svc.approve(job.id, approveAll(job), false);
    await svc.run(job.id);
    expect(sheet.cell(3, col('Business email')).value).toBe('bo@owner-kept.example');
    expect(sheet.cell(3, col('Review status')).value).toBe('Reviewed: contact info recorded');

    const again = await svc.preview();
    await svc.approve(again.id, approveAll(again, true), false);
    await svc.run(again.id);
    expect(sheet.cell(3, col('Business email')).value).toBe('bo@new.example');
  });

  it('duplicate rows are reported and never written', async () => {
    const sheet = syntheticCrm();
    sheet.cells.push(['C-099', 'Ada twin', 'https://linkedin.com/in/ada-example'].map((value) => ({ value })));
    const { svc, init } = setup(sheet);
    const imported = await init();
    expect(imported.issues).toEqual([{ row: 6, problem: 'duplicate' }]);
    await captureAda(svc);
    const job = await svc.preview();
    expect(job.plans).toEqual([]);
    expect(job.issues).toEqual([{ contactId: 'crm:c-001', problem: 'duplicate' }]);
    expect(job.duplicates).toEqual([[2, 6]]);
  });

  it('missing data stays blank; a contact no longer in the sheet is reported', async () => {
    const { svc, sheet, init } = setup();
    sheet.cell(4, col('Role')).value = 'Partner';
    await init();
    // Cy: no industry → ICP unknown; nothing guessed.
    await svc.capture({ contactId: 'crm:c-003', source: 'manual_entry', lawfulBasis: 'contract', ownerConfirmed: true, fields: { email: 'cy@example.test' } });
    await svc.review('crm:c-003', 'contact_info_found');
    sheet.cells.splice(4, 1); // Dee's row disappears
    await svc.review('li:dee-fixture', 'no_contact_info');
    const job = await svc.preview();
    const cy = job.plans.find((p) => p.contactId === 'crm:c-003')!;
    expect(cy.changes.map((c) => c.key)).not.toContain('icpTags');
    expect(cy.changes.find((c) => c.key === 'icpRationale')?.after).toContain('VC partner: unknown');
    expect(cy.changes.map((c) => c.key)).not.toContain('phone');
    expect(job.issues).toEqual([{ contactId: 'li:dee-fixture', problem: 'missing_row' }]);
  });

  it('moved columns (header drift) block the write: nothing is written', async () => {
    const { svc, sheet, audit, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    // Someone swaps two columns after the preview.
    for (const row of sheet.cells) {
      const a = row[col('Business email') - 1]!;
      row[col('Business email') - 1] = row[col('Business phone') - 1]!;
      row[col('Business phone') - 1] = a;
    }
    const before = JSON.stringify(sheet.cells);
    const r = await svc.run(job.id);
    expect(r.status).toBe('blocked');
    expect(r.blockedReason).toMatch(/Nothing was written/);
    // A CRM sync cannot resume past a column change: the remedy is a new preview, not Resume.
    expect(r.blockedReason).toMatch(/Preview again\.$/);
    expect(r.blockedReason).not.toMatch(/Resume/);
    expect(JSON.stringify(sheet.cells)).toBe(before);
    expect(sheet.log.some((l) => l.startsWith('write') || l.startsWith('format'))).toBe(false);
    expect(audit.at(-1)).toMatchObject({ outcome: 'blocked' });
  });

  it('a row edited after the preview is a conflict: that row is skipped, others continue', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await captureAda(svc);
    await svc.review('crm:c-003', 'profile_unavailable');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    sheet.cell(2, col('Role')).value = 'General Partner'; // concurrent edit of Ada's row
    const r = await svc.run(job.id);
    expect(r.status).toBe('completed');
    expect(r.results.find((x) => x.contactId === 'crm:c-001')).toMatchObject({ result: 'conflict' });
    expect(sheet.cell(2, col('Business email')).value).toBe('');
    expect(r.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'verified' });
    expect(sheet.cell(4, col('Review status')).value).toBe('Profile unavailable (confirmed)');
  });

  it('rows sorted between the preview and the write are conflicts: nothing is written to the row now at the old position', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await captureAda(svc);
    await svc.review('crm:c-003', 'profile_unavailable');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    // The owner sorts the data rows (Z→A by CRM ID) after the preview.
    const [header, ...data] = sheet.cells;
    sheet.cells = [header!, ...data.reverse()];
    const before = JSON.stringify(sheet.cells);
    const r = await svc.run(job.id);
    expect(r.results.find((x) => x.contactId === 'crm:c-001')).toMatchObject({ result: 'conflict' });
    expect(r.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'conflict' });
    expect(JSON.stringify(sheet.cells)).toBe(before);
    expect(sheet.log.some((l) => l.startsWith('write') || l.startsWith('format'))).toBe(false);
  });

  it('denied permission: nothing written, blocked, audited as failure', async () => {
    const { svc, sheet, audit, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    sheet.nextWriteFault = 'permission';
    const r = await svc.run(job.id);
    expect(r.status).toBe('blocked');
    expect(r.blockedReason).toMatch(/denied write access/);
    expect(r.intents[0]).toMatchObject({ status: 'failed', failure: 'permission_denied' });
    expect(sheet.cell(2, col('Business email')).value).toBe('');
    expect(audit.at(-1)).toMatchObject({ outcome: 'failure', errorCode: 'permission_denied' });

    // Read access denied also blocks before any write.
    const again = setup();
    await again.init();
    await captureAda(again.svc);
    const j2 = await again.svc.preview();
    await again.svc.approve(j2.id, approveAll(j2), false);
    again.sheet.denyReads = true;
    expect((await again.svc.run(j2.id)).status).toBe('blocked');
  });

  it('partial write + restart: uncertain outcome is reconciled by reading back, never resent', async () => {
    const area = memoryArea();
    const sheet = syntheticCrm();
    const first = setup(sheet, { batchRows: 1, area });
    await first.init();
    await captureAda(first.svc);
    await first.svc.review('crm:c-003', 'no_contact_info');
    const job = await first.svc.preview();
    await first.svc.approve(job.id, approveAll(job), false);
    // The write reaches Google but the answer is lost.
    sheet.nextWriteFault = 'timeout_applied';
    const r = await first.svc.run(job.id);
    expect(r.status).toBe('needs_reconciliation');
    expect(r.intents).toHaveLength(1);
    expect(r.intents[0]!.status).toBe('uncertain');
    const writes = sheet.log.filter((l) => l.startsWith('write')).length;
    expect(writes).toBe(1);

    // Restart: a fresh store and service over the same local storage.
    const second = setup(sheet, { batchRows: 1, area });
    const stored = await second.store.getJob(job.id);
    expect(stored!.status).toBe('needs_reconciliation');
    await expect(second.svc.resume(job.id)).rejects.toThrow(/Reconcile/);
    await expect(second.svc.cancel(job.id)).rejects.toThrow(/reconcile/);
    await expect(second.svc.preview()).rejects.toThrow(/reconcile/);
    const rec = await second.svc.reconcile(job.id);
    expect(sheet.log.filter((l) => l.startsWith('write')).length).toBe(writes); // nothing resent
    expect(rec.results.find((x) => x.contactId === 'crm:c-001')).toMatchObject({ result: 'verified' });
    expect(rec.status).toBe('paused');
    const resumed = await second.svc.resume(job.id);
    expect(resumed.status).toBe('completed');
    expect(sheet.cell(4, col('Review status')).value).toBe('Reviewed: no contact info available');
  });

  it('keeps an uncertain write open if the mapped header has changed since approval', async () => {
    const { svc, sheet, store, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    sheet.nextWriteFault = 'timeout_applied';
    expect((await svc.run(job.id)).status).toBe('needs_reconciliation');
    const email = col('Business email');
    sheet.cell(1, email).value = 'Personal email';
    await expect(svc.reconcile(job.id)).rejects.toThrow(/Restore the approved header order/);
    expect((await store.getJob(job.id))?.status).toBe('needs_reconciliation');
    expect(sheet.log.filter((line) => line.startsWith('write'))).toHaveLength(1);
    sheet.cell(1, email).value = 'Business email';
    expect((await svc.reconcile(job.id)).results).toEqual([{ contactId: 'crm:c-001', result: 'verified' }]);
    expect(sheet.log.filter((line) => line.startsWith('write'))).toHaveLength(1);
  });

  it('uncertain write that did not apply is reported as not applied (needs a new approval)', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    sheet.nextWriteFault = 'timeout_not_applied';
    await svc.run(job.id);
    const rec = await svc.reconcile(job.id);
    expect(rec.results).toEqual([expect.objectContaining({ contactId: 'crm:c-001', result: 'not_applied' })]);
    expect(rec.status).toBe('completed');
    expect(sheet.cell(2, col('Business email')).value).toBe('');
  });

  it('read-back mismatch (write silently ignored) is not reported as verified', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    sheet.ignoreRows.add(2);
    const r = await svc.run(job.id);
    expect(r.results).toEqual([expect.objectContaining({ contactId: 'crm:c-001', result: 'not_applied' })]);
    expect(r.intents[0]!.status).toBe('partial');
  });

  it('a running job interrupted by a restart is never resumed on its own', () => {
    const job = { status: 'running', intents: [{ status: 'pending' }] } as unknown as Parameters<typeof CrmSyncEngine.recover>[0];
    expect(CrmSyncEngine.recover(job).status).toBe('needs_reconciliation');
    expect(CrmSyncEngine.recover({ ...job, intents: [] }).status).toBe('paused');
  });

  it('pause and resume between batches', async () => {
    const { svc, store, sheet, init } = setup(undefined, { batchRows: 1 });
    await init();
    await captureAda(svc);
    await svc.review('crm:c-003', 'no_contact_info');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    // Pause request arrives while the first batch is being written.
    sheet.beforeWrite = () => void svc.pause(job.id);
    const paused = await svc.run(job.id);
    expect(paused.status).toBe('paused');
    expect(paused.cursor).toBe(1);
    expect(sheet.cell(4, col('Review status')).value).toBe('');
    expect((await store.getJob(job.id))!.status).toBe('paused');
    const done = await svc.resume(job.id);
    expect(done.status).toBe('completed');
    expect(sheet.cell(4, col('Review status')).value).toBe('Reviewed: no contact info available');
  });

  describe('background formatting (#76)', () => {
    it('grey for confirmed no contact info, red for confirmed unavailable, none for login wall / rate limit', async () => {
      const { svc, sheet, store, init } = setup();
      await init();
      await svc.review('crm:c-002', 'no_contact_info');
      await svc.review('crm:c-003', 'profile_unavailable');
      await svc.review('li:dee-fixture', 'login_wall');
      await svc.review('crm:c-001', 'rate_limited');
      const job = await svc.preview();
      await svc.approve(job.id, approveAll(job), true);
      const r = await svc.run(job.id);
      expect(r.status).toBe('completed');
      // Bo: email already present in the CRM → not grey; phone and website grey.
      expect(sheet.cell(3, col('Business email')).background).toBeUndefined();
      expect(sheet.cell(3, col('Business phone')).background).toEqual(COLORS.grey);
      expect(sheet.cell(3, col('Website')).background).toEqual(COLORS.grey);
      expect(sheet.cell(3, col('LinkedIn')).background).toBeUndefined();
      // Cy: profile + status red, contact cells untouched.
      expect(sheet.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);
      expect(sheet.cell(4, col('Review status')).background).toEqual(COLORS.red);
      expect(sheet.cell(4, col('Business email')).background).toBeUndefined();
      // Login wall / rate limit: text status only, no colour anywhere.
      for (const row of [2, 5]) for (let c = 1; c <= HEADERS.length; c++) expect(sheet.cell(row, c).background).toBeUndefined();
      expect(sheet.cell(5, col('Review status')).value).toBe('Not verified: login wall');
      expect(sheet.cell(2, col('Review status')).value).toBe('Not verified: rate limited');
      expect(sheet.cell(5, col('Last verified')).value).toBe('');
      expect((await store.getOwned()).map((o) => `${o.contactId}:${o.key}:${o.color}`).sort()).toEqual([
        'crm:c-002:phone:grey',
        'crm:c-002:website:grey',
        'crm:c-003:profileUrl:red',
        'crm:c-003:reviewStatus:red',
      ]);
    });

    it('re-verification clears only extension-owned formatting and restores the owner colour', async () => {
      const { svc, sheet, store, init } = setup();
      const YELLOW = { red: 1, green: 1, blue: 0 };
      sheet.cell(4, col('LinkedIn')).background = YELLOW; // owner's own highlight
      sheet.cell(4, col('Company')).background = YELLOW;
      await init();
      await svc.review('crm:c-003', 'profile_unavailable');
      let job = await svc.preview();
      await svc.approve(job.id, approveAll(job), true);
      await svc.run(job.id);
      expect(sheet.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);

      // Later the owner finds the profile is back.
      await svc.review('crm:c-003', 'contact_info_found');
      job = await svc.preview();
      await svc.approve(job.id, approveAll(job), true);
      const r = await svc.run(job.id);
      expect(r.status).toBe('completed');
      expect(sheet.cell(4, col('LinkedIn')).background).toEqual(YELLOW);
      expect(sheet.cell(4, col('Review status')).background).toBeUndefined();
      expect(sheet.cell(4, col('Company')).background).toEqual(YELLOW);
      expect(await store.getOwned()).toEqual([]);
    });

    it('formatting is applied only with formatting approval', async () => {
      const { svc, sheet, init } = setup();
      await init();
      await svc.review('crm:c-003', 'profile_unavailable');
      const job = await svc.preview();
      await svc.approve(job.id, approveAll(job), false);
      await svc.run(job.id);
      expect(sheet.cell(4, col('LinkedIn')).background).toBeUndefined();
      expect(sheet.log.some((l) => l.startsWith('format'))).toBe(false);
    });
  });
});

describe('sync engine correctness (#76 hardening)', () => {
  const YELLOW = { red: 1, green: 1, blue: 0 };
  const REF_A = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
  const REF_B = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-copy-0000', sheetId: 7, sheetTitle: 'Contacts' };

  it('a definite formatting failure after verified values: resume applies the colours, keeps the rows verified and writes nothing twice (BUG-B)', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await svc.review('crm:c-003', 'profile_unavailable');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    sheet.nextFormatFault = 'permission';
    const r = await svc.run(job.id);
    expect(r.status).toBe('blocked');
    expect(r.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'verified' });
    expect(sheet.cell(4, col('Review status')).value).toBe('Profile unavailable (confirmed)');
    expect(sheet.cell(4, col('LinkedIn')).background).toBeUndefined();
    const writes = sheet.log.filter((l) => l.startsWith('write')).length;

    const resumed = await svc.resume(job.id);
    expect(resumed.status).toBe('completed');
    expect(resumed.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'verified' });
    expect(sheet.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);
    expect(sheet.cell(4, col('Review status')).background).toEqual(COLORS.red);
    expect(sheet.log.filter((l) => l.startsWith('write')).length).toBe(writes); // values not resent
  });

  it('an owner edit after our verified write still blocks the resumed formatting (BUG-B)', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await svc.review('crm:c-003', 'profile_unavailable');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    sheet.nextFormatFault = 'permission';
    await svc.run(job.id);
    sheet.cell(4, col('Role')).value = 'Owner edit';
    const resumed = await svc.resume(job.id);
    expect(resumed.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'conflict', detail: expect.stringMatching(/after our verified write/) });
    expect(sheet.cell(4, col('LinkedIn')).background).toBeUndefined();
  });

  it('a re-pointed link (same label, other profile) after the preview is a conflict: nothing is written (BUG-C)', async () => {
    const { svc, sheet, init } = setup();
    await init();
    await svc.review('crm:c-002', 'no_contact_info');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    sheet.cell(3, col('LinkedIn')).link = 'https://www.linkedin.com/in/someone-else';
    const r = await svc.run(job.id);
    expect(r.results.find((x) => x.contactId === 'crm:c-002')).toMatchObject({ result: 'conflict' });
    expect(sheet.cell(3, col('Review status')).value).toBe('');
    expect(sheet.cell(3, col('Business phone')).background).toBeUndefined();
    expect(sheet.log.some((l) => l.startsWith('write') || l.startsWith('format'))).toBe(false);
  });

  it('a job previewed on one worksheet is never approved or run on another, even an identical copy (BUG-E)', async () => {
    const { svc, sheet, store, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    // Stored state now points at a duplicated worksheet: same header, same rows.
    await forceSheet(store, { ...REF_A, sheetId: 8, sheetTitle: 'Contacts (copy)' });
    await expect(svc.approve(job.id, approveAll(job), false)).rejects.toThrow(/worksheet changed/);
    expect((await svc.view()).jobs.find((j) => j.id === job.id)!.status).toBe('cancelled');

    // A job approved on A and then run after switching is refused too.
    await forceSheet(store, REF_A);
    const j2 = await svc.preview();
    await svc.approve(j2.id, approveAll(j2), false);
    await forceSheet(store, REF_B);
    await expect(svc.run(j2.id)).rejects.toThrow(/worksheet changed/);
    await expect(svc.resume(j2.id)).rejects.toThrow();
    expect(sheet.log.some((l) => l.startsWith('write'))).toBe(false);
    // The view never carries the spreadsheet ID, also not through the binding.
    expect(JSON.stringify(await svc.view())).not.toContain(REF_A.spreadsheetId);
  });

  it('an uncertain write is reconciled only on its own worksheet (BUG-E)', async () => {
    const { svc, sheet, store, init } = setup();
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), false);
    sheet.nextWriteFault = 'timeout_applied';
    await svc.run(job.id);
    await forceSheet(store, REF_B);
    await expect(svc.reconcile(job.id)).rejects.toThrow(/different worksheet/);
    expect((await svc.view()).jobs.find((j) => j.id === job.id)!.status).toBe('needs_reconciliation');
    await forceSheet(store, REF_A);
    expect((await svc.reconcile(job.id)).results.find((x) => x.contactId === 'crm:c-001')).toMatchObject({ result: 'verified' });
  });

  it('colour ownership recorded on one worksheet never clears a colour on another (BUG-E)', async () => {
    const a = syntheticCrm();
    const b = syntheticCrm();
    const store = new CrmStore(memoryArea());
    let n = 0;
    const svc = new CrmService({ store, transport: (ref) => (ref.spreadsheetId === REF_A.spreadsheetId ? a : b), now: () => NOW, newId: () => `id${++n}` });
    await svc.configure({ sheet: REF_A, schema: SCHEMA });
    await svc.importQueue();
    await svc.review('crm:c-003', 'profile_unavailable');
    let job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(a.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);
    // Sheet B is a copy whose red the owner set themselves.
    b.cell(4, col('LinkedIn')).background = COLORS.red;
    await forceSheet(store, REF_B);
    await svc.review('crm:c-003', 'contact_info_found');
    job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(b.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);
    expect(b.log.some((l) => l.startsWith('format'))).toBe(false);
    // Back on A, our own red is cleared as before.
    await forceSheet(store, REF_A);
    job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(a.cell(4, col('LinkedIn')).background).toBeUndefined();
  });

  it('a formula showing blank is never overwritten, even with the overwrite approval (BUG-G, #76 preservation)', async () => {
    const { svc, sheet, init } = setup();
    Object.assign(sheet.cell(2, col('Business email')), { value: '', formula: true });
    await init();
    await captureAda(svc);
    const job = await svc.preview();
    const ada = job.plans.find((p) => p.contactId === 'crm:c-001')!;
    expect(ada.changes.find((c) => c.key === 'email')).toMatchObject({ kind: 'overwrite', before: '', formula: true });
    await svc.approve(job.id, approveAll(job), false);
    await svc.run(job.id);
    expect(sheet.cell(2, col('Business email'))).toMatchObject({ value: '', formula: true });
    expect(sheet.cell(2, col('Business phone')).value).toBe('+33 1 23 45 67 89');

    // Even "replace existing value" never replaces a formula: the row reports the kept formula as a conflict.
    const again = await svc.preview();
    expect(again.plans.find((p) => p.contactId === 'crm:c-001')!.changes.filter((c) => c.kind !== 'unchanged').map((c) => [c.key, c.formula === true])).toEqual([['email', true]]);
    sheet.log = [];
    await svc.approve(again.id, approveAll(again, true), false);
    const done = await svc.run(again.id);
    expect(sheet.cell(2, col('Business email'))).toMatchObject({ value: '', formula: true });
    expect(done.results.find((r) => r.contactId === 'crm:c-001')).toEqual({ contactId: 'crm:c-001', result: 'conflict', detail: FORMULA_KEPT });
    expect(sheet.log.some((l) => l.startsWith('write'))).toBe(false);
  });

  it('a formula showing blank is not greyed as missing contact info (BUG-G)', async () => {
    const { svc, sheet, init } = setup();
    Object.assign(sheet.cell(3, col('Website')), { value: '', formula: true });
    await init();
    await svc.review('crm:c-002', 'no_contact_info');
    const job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(sheet.cell(3, col('Business phone')).background).toEqual(COLORS.grey);
    expect(sheet.cell(3, col('Website')).background).toBeUndefined();
  });

  it('an uncertain format write settled by reconcile keeps the owner colour for a later clear (BUG-H)', async () => {
    const { svc, sheet, store, init } = setup();
    sheet.cell(4, col('LinkedIn')).background = YELLOW;
    await init();
    await svc.review('crm:c-003', 'profile_unavailable');
    let job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    sheet.nextFormatFault = 'timeout_applied';
    expect((await svc.run(job.id)).status).toBe('needs_reconciliation');
    await svc.reconcile(job.id);
    expect(sheet.cell(4, col('LinkedIn')).background).toEqual(COLORS.red);
    expect((await store.getOwned()).find((o) => o.key === 'profileUrl')).toMatchObject({ previous: YELLOW });

    await svc.review('crm:c-003', 'contact_info_found');
    job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(sheet.cell(4, col('LinkedIn')).background).toEqual(YELLOW);
  });

  it('writes the current backgroundColorStyle so an owner style colour cannot hide ours, and restores it on clear', async () => {
    const { svc, sheet, init } = setup();
    // The owner coloured the cell through the current style field only.
    sheet.cell(4, col('LinkedIn')).backgroundStyle = YELLOW;
    await init();
    await svc.review('crm:c-003', 'profile_unavailable');
    let job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    const r = await svc.run(job.id);
    expect(r.results.find((x) => x.contactId === 'crm:c-003')).toMatchObject({ result: 'verified' });
    expect(FakeSheet.asRead(sheet.cell(4, col('LinkedIn'))).background).toEqual(COLORS.red);

    await svc.review('crm:c-003', 'contact_info_found');
    job = await svc.preview();
    await svc.approve(job.id, approveAll(job), true);
    await svc.run(job.id);
    expect(FakeSheet.asRead(sheet.cell(4, col('LinkedIn'))).background).toEqual(YELLOW);
    expect(FakeSheet.asRead(sheet.cell(4, col('Review status'))).background).toBeUndefined();
  });
});

describe('CRM engine audit events carry no identifiers', () => {
  it('audit events are counts only', async () => {
    const events: CrmAuditEvent[] = [];
    const sheet = syntheticCrm();
    const store = new CrmStore(memoryArea());
    const engine = new CrmSyncEngine({ repo: store, transport: sheet, now: () => NOW, newId: () => 'j1', audit: async (e) => void events.push(e) });
    const job = await engine.preview(SCHEMA, [{ contactId: 'crm:c-001', keys: ['crm:c-001'], values: { email: 'ada@example.test' } }]);
    await engine.approve(job.id, [{ contactId: 'crm:c-001', key: 'email', approved: true }], { formatting: false });
    await engine.run(job.id);
    expect(events).toEqual([{ kind: 'values', rows: 1, cells: 1, outcome: 'verified' }]);
  });
});
