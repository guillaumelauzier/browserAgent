/** Runs on records (#370): the real run engine, project service and CRM service over synthetic contacts. No network. */
import { beforeEach, describe, expect, it } from 'vitest';
import { crmReview } from '../../src/capabilities/crmReview';
import { CrmService } from '../../src/crm/service';
import { CrmStore } from '../../src/crm/store';
import type { CapabilityRunView } from '../../src/capabilities/types';
import { memoryArea, over, world, type World } from '../capabilityFixtures';
import type { AgentError } from '../../src/shared/types/results';
import { FakeSheet } from './crmFakes';

const SHEET = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts', spreadsheetTitle: 'Synthetic CRM' };
const link = (n: number) => `https://www.linkedin.com/in/synthetic-example-${n}`;
const LIMITS = { limits: { maxPages: 2, maxActions: 6, maxMinutes: 10, maxModelCalls: 2 } };
const EMAIL = 'first@example.test';

let w: World;
let sheet: FakeSheet;
let crm: CrmService;
let account: string | undefined;

beforeEach(async () => {
  sheet = new FakeSheet([['LinkedIn', 'Name', 'Email', 'Review status'], [link(1), 'Example One', '', ''], [link(2), 'Example Two', 'old@example.test', ''], ['not a link', 'Example Three', '', '']]);
  account = 'account-1';
  let n = 0;
  crm = new CrmService({ store: new CrmStore(memoryArea()), transport: () => sheet, newId: () => `job-${++n}`, account: async () => account });
  w = await world({ capabilities: [crmReview(() => crm)] });
});

const configure = () => crm.configure({ sheet: SHEET, schema: { headerRow: 1, columns: { profileUrl: 'LinkedIn', name: 'Name', email: 'Email', reviewStatus: 'Review status' } } });
const review = (on = w.runs) => w.review(['/'], 'alpha', {}, on, 'crm_review');
const codeOf = (p: Promise<unknown>) => p.then(() => 'none', (e: { code?: string }) => e.code);
const writes = () => sheet.log.filter((l) => !l.startsWith('read'));
const count = (v: CapabilityRunView, label: string) => v.prepared!.counts.find((c) => c.label === label)?.count;
const run = async (): Promise<CapabilityRunView> => {
  const { ref } = await review();
  await w.runs.start(ref);
  return w.until(ref.planId, over);
};

/** The worker stops while it reads the sheet: the read never ends. */
const stopInTheMiddle = async (ref: Parameters<World['runs']['start']>[0]) => {
  const read = sheet.readRows.bind(sheet);
  await new Promise<void>((reading) => {
    sheet.readRows = () => (reading(), new Promise(() => undefined));
    void w.runs.start(ref);
  });
  sheet.readRows = read;
};

describe('CRM review from the run panel', () => {
  it('is refused, with what to do, until a worksheet is chosen and its account is connected', async () => {
    const availability = async () => (await w.runs.overview()).capabilities.find((c) => c.id === 'crm_review')!.availability;
    expect(await availability()).toMatchObject({ ok: false, reason: 'not_configured', message: expect.stringContaining('CRM panel') });
    expect(await codeOf(review())).toBe('INVALID_STATE');
    await configure();
    expect(await availability()).toEqual({ ok: true });
    account = 'account-2';
    expect(await availability()).toMatchObject({ ok: false, message: expect.stringContaining('not the one') });
    expect(await codeOf(review())).toBe('INVALID_STATE');
    expect(sheet.log).toEqual([]);
  });

  it('shows what it works on before approval, reads nothing yet and refuses settings', async () => {
    await configure();
    const r = await review();
    expect(r.source).toBe('worksheet “Contacts” of “Synthetic CRM”');
    expect(r.plan.externalWrites).toEqual([]);
    expect(r.preview.plan.actions).toEqual(['observe']);
    expect(await codeOf(w.review(['/'], 'alpha', { approve: true }, w.runs, 'crm_review'))).toBe('INVALID_ACTION');
    expect(sheet.log).toEqual([]);
  });

  it('prepares the changes, takes no tab, and leaves approval and writing to the CRM', async () => {
    await configure();
    const first = (await crm.importQueue()).view.queue.find((q) => q.profileUrl === link(1))!;
    await crm.capture({ contactId: first.id, source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email: EMAIL } });
    const v = await run();
    expect(v).toMatchObject({ status: 'finished', prepared: { open: 'crm', source: expect.stringContaining('Contacts') }, defects: [] });
    expect(count(v, 'Contacts in the queue')).toBe(2);
    expect(count(v, 'Rows that could not be read as a contact')).toBe(1);
    expect(count(v, 'Empty cells to fill')).toBe(1);
    expect((await crm.view()).jobs.map((j) => [j.status, j.approvals])).toEqual([['awaiting_approval', []]]);
    expect(writes()).toEqual([]);
    expect(w.visits).toEqual([]);
    expect(w.reports).toEqual([]);
    expect((await w.service.plans(w.ids.alpha))[0]).toMatchObject({ status: 'finished', tabIds: [] });
    // Nothing about a contact is kept with the run.
    const kept = JSON.stringify([v, [...w.area.data.values()], await w.recovery.load(v.planId)]);
    for (const secret of [EMAIL, 'synthetic-example', 'Example One', SHEET.spreadsheetId]) expect(kept).not.toContain(secret);
  });

  it('starts once, whatever is clicked twice, and shows the numbers of the run before', async () => {
    await configure();
    const { ref } = await review();
    const [a, b] = await Promise.all([w.runs.start(ref), w.runs.start(ref)]);
    expect(a.planId).toBe(b.planId);
    await w.until(ref.planId, over);
    await w.runs.start(ref);
    expect((await crm.view()).jobs).toHaveLength(1);
    sheet.cells.push([{ value: link(4) }, { value: 'Example Four' }]);
    w.clock.now += 1;
    const next = await run();
    expect(next.prepared!.counts.find((c) => c.label === 'Contacts in the queue')).toEqual({ label: 'Contacts in the queue', count: 3, before: 2 });
  });

  it('does not run on another worksheet, or after the project changed, and reads nothing', async () => {
    await configure();
    const one = await review();
    await crm.configure({ sheet: { ...SHEET, sheetId: 8, sheetTitle: 'Other' } });
    expect(await codeOf(w.runs.start(one.ref))).toBe('APPROVAL_STALE');
    const two = await review();
    await w.edit('alpha', LIMITS);
    expect((await w.runs.start(two.ref).catch((e: AgentError) => e.details))).toMatchObject({ scopeCode: 'PLAN_STALE' });
    expect((await w.runs.overview()).runs).toEqual([]);
    expect(sheet.log).toEqual([]);
    expect((await crm.view()).jobs).toEqual([]);
  });

  it('stops when the worksheet is changed while it reads', async () => {
    await configure();
    const { ref } = await review();
    const read = sheet.readRows.bind(sheet);
    let n = 0;
    sheet.readRows = async (...a) => {
      if (++n === 2) await crm.configure({ sheet: { ...SHEET, sheetId: 8, sheetTitle: 'Other' } });
      return read(...a);
    };
    await w.runs.start(ref);
    const v = await w.until(ref.planId, over);
    expect(v).toMatchObject({ status: 'stopped', message: expect.stringContaining('changed after the review'), prepared: { counts: [] } });
    expect((await crm.view()).jobs).toEqual([]);
  });

  it('does not push aside a sync that the owner approved', async () => {
    await configure();
    await crm.importQueue();
    const job = await crm.preview();
    await crm.approve(job.id, [], false);
    const v = await run();
    expect(v.items[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('not finished') });
    expect((await crm.view()).jobs.map((j) => [j.id, j.status])).toEqual([[job.id, 'ready']]);
  });

  it('can be stopped while it reads, and prepares nothing afterwards', async () => {
    await configure();
    const { ref } = await review();
    const read = sheet.readRows.bind(sheet);
    let go: () => void = () => undefined;
    const held = new Promise<void>((r) => (go = r));
    const reading = new Promise<void>((r) => (sheet.readRows = async (...a) => (r(), await held, read(...a))));
    await w.runs.start(ref);
    await reading;
    const stopping = w.runs.cancel(ref.planId);
    go();
    expect(await stopping).toMatchObject({ status: 'stopped' });
    expect((await crm.view()).jobs).toEqual([]);
  });

  it('goes on after the worker stopped in the middle, without a tab', async () => {
    await configure();
    const { ref } = await review();
    await stopInTheMiddle(ref);
    const next = w.create();
    await next.wake();
    const v = await w.until(ref.planId, over, next);
    expect(v.status).toBe('finished');
    expect(count(v, 'Contacts in the queue')).toBe(2);
    expect(writes()).toEqual([]);
  });

  it('checks the approved plan again before it goes on', async () => {
    await configure();
    const { ref } = await review();
    await stopInTheMiddle(ref);
    await w.edit('alpha', LIMITS);
    const next = w.create();
    await next.wake();
    expect((await w.until(ref.planId, over, next)).status).toBe('stopped');
    expect(sheet.log).toEqual([]);
    expect((await crm.view()).jobs).toEqual([]);
  });

  it('ends after a browser restart instead of going on by itself', async () => {
    await configure();
    const { ref } = await review();
    await stopInTheMiddle(ref);
    const next = w.create({ browserSession: async () => 'bs_2' });
    await next.wake();
    expect(await w.until(ref.planId, over, next)).toMatchObject({ status: 'stopped', message: expect.stringContaining('restarted') });
  });
});
