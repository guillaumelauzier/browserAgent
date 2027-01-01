/**
 * CRM background routes (#76): the sync runs in the background so Pause is
 * reachable mid-run, "unavailable" needs a confirmation step, and a worksheet
 * is only accepted when its header row matches the mapping.
 * Synthetic data and a fake worksheet only; no network.
 */
import { describe, expect, it } from 'vitest';
import { routeCrm, type CrmDeps } from '../../src/background/crmRoutes';
import type { FieldApproval } from '../../src/crm/plan';
import { redactCrmError } from '../../src/crm/redact';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import type { CellValueWrite, CrmSheetsTransport } from '../../src/crm/transport';
import type { UiRequest } from '../../src/shared/types/messages';
import { HEADERS, syntheticCrm } from '../integration/crmFakes';

const NOW = Date.UTC(2026, 11, 1);
const SPREADSHEET_ID = 'SYNTHETICcrmEXAMPLEsheet0000000002';
const URL = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit#gid=7`;
const SCHEMA = { headerRow: 1, columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', email: 'Business email', phone: 'Business phone', website: 'Website', reviewStatus: 'Review status', lastVerified: 'Last verified', source: 'Source' } };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * `failSetAfterWrite`: every local storage write fails after the first sheet
 * write (a full quota, say), with this message, until `stopFailing()`.
 * `sheetsEndpoint`: the endpoint the service is built with (guard tests).
 */
function setup(opts: { failSetAfterWrite?: string; sheetsEndpoint?: string; now?: () => number } = {}) {
  const sheet = syntheticCrm();
  const area = memoryArea();
  let failSet = false;
  const realSet = area.set;
  area.set = async (items) => {
    if (failSet) throw new Error(opts.failSetAfterWrite ?? 'storage write failed');
    return realSet(items);
  };
  // Writes wait for the test to open the gate, so a run can be observed mid-batch.
  let open: () => void = () => undefined;
  let gate = new Promise<void>((r) => (open = r));
  const gated: CrmSheetsTransport = {
    sheetId: sheet.sheetId,
    readRows: (a, b, c) => sheet.readRows(a, b, c),
    writeValues: async (cells: readonly CellValueWrite[]) => {
      await gate;
      await sheet.writeValues(cells);
      if (opts.failSetAfterWrite !== undefined) failSet = true;
    },
    format: (r) => sheet.format(r),
  };
  let n = 0;
  const service = new CrmService({ store: new CrmStore(area), transport: () => gated, now: opts.now ?? (() => NOW), newId: () => `id${++n}`, ...(opts.sheetsEndpoint !== undefined && { sheetsEndpoint: opts.sheetsEndpoint }) });
  const ranges: string[] = [];
  const sheets: CrmDeps['sheets'] = {
    getSpreadsheet: async (id) => ({ spreadsheetId: id, title: 'Synthetic CRM', sheets: [{ sheetId: 7, title: 'Contacts', index: 0, rowCount: 1000, columnCount: 15 }] }),
    getGridData: async (_id, range) => {
      ranges.push(range);
      const row = Number(/!A(\d+):/.exec(range)![1]);
      return [(sheet.cells[row - 1] ?? []).map((c) => ({ value: ` ${c.value} ` }))];
    },
  };
  const deps: CrmDeps = { service, sheets, tick: () => sleep(1) };
  const call = <T extends UiRequest>(req: T) => routeCrm(req as Extract<UiRequest, { type: `crm${string}` }>, deps);
  const redacted = <T extends UiRequest>(req: T) => call(req).catch((e: unknown) => Promise.reject(redactCrmError(e)));
  return { sheet, service, ranges, call, redacted, area, release: () => open(), reset: () => (gate = new Promise<void>((r) => (open = r))), stopFailing: () => (failSet = false) };
}

async function ready(t: ReturnType<typeof setup>): Promise<SyncJob> {
  await t.call({ type: 'crmConfigure', sheet: { url: URL, sheetId: 7 }, schema: SCHEMA, batchRows: 1 });
  await t.service.importQueue();
  await t.call({ type: 'crmReview', contactId: 'crm:c-001', action: 'no_contact_info' });
  await t.call({ type: 'crmReview', contactId: 'crm:c-003', action: 'no_contact_info' });
  return (await t.call({ type: 'crmPreview' })) as SyncJob;
}

const approveAll = (job: SyncJob): FieldApproval[] => job.plans.flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));

async function settle(t: ReturnType<typeof setup>, jobId: string) {
  for (let i = 0; i < 500; i++) {
    const r = (await t.call({ type: 'crmJobStatus', jobId })) as { job: SyncJob; active: boolean; error?: string };
    if (!r.active) return r;
    await sleep(2);
  }
  throw new Error('sync did not settle');
}

describe('background sync and pause from the panel (#76, bug F)', () => {
  it('crmApprove returns while the sync is running; Pause mid-run stops after the batch; Resume completes', async () => {
    const t = setup();
    const job = await ready(t);
    expect(job.plans).toHaveLength(2);
    const approving = t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    // The first write is held open: the request must come back before the run ends.
    const first = await Promise.race([approving, sleep(300).then(() => 'still waiting' as const)]);
    expect(first).not.toBe('still waiting');
    expect((first as SyncJob).status).toBe('running');
    expect(((await t.call({ type: 'crmJobStatus', jobId: job.id })) as { active: boolean }).active).toBe(true);

    // The panel sees "running" and the owner presses Pause while batch 1 is being written.
    const pausing = (await t.call({ type: 'crmPause', jobId: job.id })) as SyncJob;
    expect(pausing.pauseRequested).toBe(true);
    t.release();
    const paused = await settle(t, job.id);
    expect(paused.error).toBeUndefined();
    expect(paused.job.status).toBe('paused');
    expect(paused.job.cursor).toBe(1);
    expect(t.sheet.cell(4, HEADERS.indexOf('Review status') + 1).value).toBe('');

    const resumed = (await t.call({ type: 'crmResume', jobId: job.id })) as SyncJob;
    expect(['running', 'completed']).toContain(resumed.status);
    const done = await settle(t, job.id);
    expect(done.job.status).toBe('completed');
    expect(t.sheet.cell(4, HEADERS.indexOf('Review status') + 1).value).toBe('Reviewed: no contact info available');
  });

  it('an error thrown by a background run is reported by crmJobStatus, not lost', async () => {
    const t = setup();
    const job = await ready(t);
    t.release();
    t.sheet.denyReads = true;
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false }).catch(() => undefined);
    const r = await settle(t, job.id);
    expect(r.active).toBe(false);
    expect(r.job.status === 'blocked' || typeof r.error === 'string').toBe(true);
  });

  it('a second start of the same sync is refused while it runs', async () => {
    const t = setup();
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    await expect(t.call({ type: 'crmResume', jobId: job.id })).rejects.toThrow(/already running/);
    t.release();
    expect((await settle(t, job.id)).job.status).toBe('completed');
  });
});

describe('confirming an unavailable profile (#76, requirement 13)', () => {
  it('refuses "profile unavailable" without the confirmation step and records it with it', async () => {
    const t = setup();
    await ready(t);
    await expect(t.call({ type: 'crmReview', contactId: 'crm:c-002', action: 'profile_unavailable' })).rejects.toThrow(/Confirm that the profile is unavailable/);
    expect((await t.service.view()).queue.find((q) => q.id === 'crm:c-002')!.status).toBe('pending');
    await t.call({ type: 'crmReview', contactId: 'crm:c-002', action: 'profile_unavailable', confirmUnavailable: true });
    expect((await t.service.view()).queue.find((q) => q.id === 'crm:c-002')!.status).toBe('unavailable');
  });
});

describe('worksheet selection validates the mapping (#76, requirement 3)', () => {
  it('returns the header row, read within the sheet width, at the chosen header row', async () => {
    const t = setup();
    const r = await t.call({ type: 'crmInspectWorksheet', url: URL, sheetId: 7, headerRow: 1 });
    expect(r).toEqual({ headers: HEADERS });
    expect(t.ranges).toEqual(["'Contacts'!A1:O1"]);
    await expect(t.call({ type: 'crmInspectWorksheet', url: URL, sheetId: 99, headerRow: 1 })).rejects.toThrow(/Worksheet not found/);
    await expect(t.call({ type: 'crmInspectWorksheet', url: URL, sheetId: 7, headerRow: 0 })).rejects.toThrow(/between 1 and 100/);
  });

  it('refuses a worksheet whose header row does not match the mapping, and saves nothing', async () => {
    const t = setup();
    // The default mapping includes columns this sheet does not have (for example "Company size").
    await expect(t.call({ type: 'crmConfigure', sheet: { url: URL, sheetId: 7 } })).rejects.toThrow(/does not match the mapping: .*Company size/);
    expect((await t.service.view()).config.sheet).toBeUndefined();
    await expect(t.call({ type: 'crmConfigure', sheet: { url: URL, sheetId: 7 }, schema: { ...SCHEMA, headerRow: 2 } })).rejects.toThrow(/does not match/);
    expect((await t.service.view()).config.sheet).toBeUndefined();
    const v = await t.call({ type: 'crmConfigure', sheet: { url: URL, sheetId: 7 }, schema: SCHEMA });
    expect(v).toMatchObject({ config: { sheet: { sheetTitle: 'Contacts', spreadsheetTitle: 'Synthetic CRM' }, schema: SCHEMA } });
  });
});

describe('a background run that throws (#76, audit P1/P2)', () => {
  it('retains the durable pending intent when local storage fails after writing to Sheets', async () => {
    const t = setup({ failSetAfterWrite: 'storage write failed' });
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    t.release();
    const r = await settle(t, job.id);
    t.stopFailing();
    expect(r.error).toBe('storage write failed');
    expect(r.job.status).toBe('needs_reconciliation');
    expect(r.job.pauseRequested).toBeUndefined();
    await expect(t.call({ type: 'crmCancel', jobId: job.id })).rejects.toThrow(/reconcile/);
    const reconciled = await t.call({ type: 'crmReconcile', jobId: job.id }) as SyncJob;
    expect(reconciled.results).toEqual([{ contactId: 'crm:c-001', result: 'verified' }]);
    const cancelled = (await t.call({ type: 'crmCancel', jobId: job.id })) as SyncJob;
    expect(cancelled.status).toBe('cancelled');
  });

  it('pauses without a write when the intent could not be saved', async () => {
    const t = setup();
    const job = await ready(t);
    // The intent fails to save, so there is no authorized request to reconcile.
    const set = t.area.set;
    t.area.set = async (items) => {
      if (JSON.stringify(items).includes('"kind":"values","status":"pending"')) throw new Error('storage write failed');
      return set(items);
    };
    // The failure may reach the caller before or after background polling starts.
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false }).catch((error: unknown) => {
      expect(error).toEqual(new Error('storage write failed'));
    });
    t.release();
    const r = await settle(t, job.id);
    expect(r.error).toBe('storage write failed');
    expect(r.job.status).toBe('paused');
    expect(r.job.intents).toEqual([]);
    expect(t.sheet.log.filter((line) => line.startsWith('write'))).toEqual([]);
  });

  it('does not claim full verification after an owner deletes the pending write evidence', async () => {
    const t = setup({ failSetAfterWrite: 'storage write failed' });
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    t.release();
    await settle(t, job.id);
    t.stopFailing();
    await t.service.deleteContact('crm:c-001');
    const before = t.sheet.log.filter((line) => line.startsWith('write'));
    const checked = await t.service.reconcile(job.id);
    expect(checked).toMatchObject({ status: 'blocked', missingVerificationEvidence: true });
    expect(checked.results).toEqual([]);
    expect(t.sheet.log.filter((line) => line.startsWith('write'))).toEqual(before);
    await expect(t.service.resume(job.id)).rejects.toThrow(/worksheet history/);
  });

  it('purges expired captures before building a guarded manual preview', async () => {
    let now = NOW;
    const t = setup({ now: () => now });
    await ready(t);
    const captured = await t.service.capture({
      contactId: 'crm:c-001', source: 'manual_entry', lawfulBasis: 'consent',
      ownerConfirmed: true, fields: { email: 'expired@example.test' },
    });
    expect(captured.ok).toBe(true);
    now += 366 * 86_400_000;
    const job = await t.service.preview();
    expect(job.plans.flatMap((plan) => plan.changes.map((change) => change.key))).not.toContain('email');
    expect((await t.service.view()).captures).toEqual([]);
  });

  it('Pause frees a job left "running" with no active run (resume and cancel then work)', async () => {
    const t = setup();
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    t.release();
    await settle(t, job.id);
    // A job stored as running with no run behind it (as left by a run that died mid-way).
    const stuck = (await t.call({ type: 'crmPreview' })) as SyncJob;
    const store = (t.service as unknown as { d: { store: CrmStore } }).d.store;
    await store.putJob({ ...stuck, status: 'running', approvals: approveAll(stuck) });
    const paused = (await t.call({ type: 'crmPause', jobId: stuck.id })) as SyncJob;
    expect(paused.status).toBe('paused');
    expect(paused.pauseRequested).toBeUndefined();
    expect(((await t.call({ type: 'crmCancel', jobId: stuck.id })) as SyncJob).status).toBe('cancelled');
  });

  it('crmJobStatus reports the error redacted: no email, profile link or spreadsheet ID', async () => {
    const t = setup({ failSetAfterWrite: `failed for synthetic.person@example.test https://www.linkedin.com/in/ada-example ${URL}` });
    const job = await ready(t);
    await t.redacted({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    t.release();
    const r = await settle(t, job.id);
    t.stopFailing();
    expect(r.error).toBeDefined();
    expect(r.error).not.toMatch(/example\.test|linkedin|SYNTHETICcrm/);
    expect(r.error).toContain('[email]');
    expect(r.error).toContain('[profile]');
  });
});

describe('one sync at a time (#76, audit P6)', () => {
  it('refuses a new preview and another approval while a sync runs; allowed again once it ends', async () => {
    const t = setup();
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    await expect(t.call({ type: 'crmPreview' })).rejects.toThrow(/A sync is running. Pause it first, then preview again/);
    await expect(t.call({ type: 'crmApprove', jobId: job.id, approvals: [], formatting: false })).rejects.toThrow(/A sync is running/);
    expect((await t.service.view()).jobs).toHaveLength(1);
    t.release();
    expect((await settle(t, job.id)).job.status).toBe('completed');
    expect(((await t.call({ type: 'crmPreview' })) as SyncJob).status).toBe('awaiting_approval');
  });

  it('refuses "Delete all CRM data" while a sync runs (the run would store its job back and keep writing)', async () => {
    const t = setup();
    const job = await ready(t);
    await t.call({ type: 'crmApprove', jobId: job.id, approvals: approveAll(job), formatting: false });
    await expect(t.call({ type: 'crmWipe' })).rejects.toThrow(/A sync is running. Pause it first, then delete all CRM data/);
    t.release();
    expect((await settle(t, job.id)).job.status).toBe('completed');
    expect(((await t.call({ type: 'crmWipe' })) as { jobs: SyncJob[] }).jobs).toHaveLength(0);
  });
});

describe('the CRM endpoint guard covers the route reads (#76)', () => {
  it('a service whose endpoint is not the Sheets API refuses worksheet and header reads before any request', async () => {
    const t = setup({ sheetsEndpoint: 'https://www.linkedin.com/v4' });
    await expect(t.call({ type: 'crmInspectWorksheet', url: URL, sheetId: 7, headerRow: 1 })).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    await expect(t.call({ type: 'crmConfigure', sheet: { url: URL, sheetId: 7 }, schema: SCHEMA })).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    await expect(t.call({ type: 'crmCreateWorksheet', url: URL, title: 'New' })).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(t.ranges).toEqual([]);
  });
});
