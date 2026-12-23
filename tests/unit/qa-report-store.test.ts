/** Local storage and routes of QA reports (#355), on fake-indexeddb with synthetic runs. */
import { beforeEach, describe, expect, it } from 'vitest';
import { isQaRequest, routeQa } from '../../src/background/qaRoutes';
import { renderJson } from '../../src/qa/report/json';
import { MAX_RUNS, QaReportStore, openQaDatabase } from '../../src/qa/store/QaReportStore';
import { forgetConfiguredUrls, rememberConfiguredUrl } from '../../src/shared/privacy/redaction';
import type { QaRequest, QaResponseMap } from '../../src/shared/types/qaMessages';
import { kept } from '../fixtures/qa/observations';
import { makeRun, mixedObservations } from '../fixtures/qa/reportRun';

let n = 0;
let clock = 0;
let db: Promise<IDBDatabase>;
let store: QaReportStore;
const newStore = () => new QaReportStore({ getDb: () => db, now: () => clock });
beforeEach(() => {
  clock = Date.UTC(2026, 0, 6);
  db = openQaDatabase(`qa-test-${++n}`);
  store = newStore();
});
const send = <R extends QaRequest>(req: R) => routeQa(req, { store, loadPrivateAddresses: async () => undefined, now: () => clock }) as Promise<QaResponseMap[R['type']]>;

describe('store', () => {
  it('returns a saved run unchanged after a restart', async () => {
    const run = await makeRun();
    expect(await store.saveRun(run)).toEqual({ added: true, removed: [], notesAdded: 0 });
    const back = await newStore().getRun('run-1');
    expect(renderJson(back.run)).toBe(renderJson(run));
    expect(await store.listRuns()).toEqual([{ id: 'run-1', savedAt: clock, startedAt: run.facts.startedAt, endedAt: run.facts.endedAt, complete: false, findings: 4 }]);
  });

  it('never replaces a run', async () => {
    await store.saveRun(await makeRun());
    expect(await store.saveRun(await makeRun())).toMatchObject({ added: false });
    await expect(store.saveRun(await makeRun({ status: 'completed' }))).rejects.toThrow('different run with the same ID');
    expect((await store.getRun('run-1')).run.facts.status).toBe('partial');
  });

  it('finds the reports of a finding and shares its notes between runs', async () => {
    const one = await makeRun();
    const fp = one.snapshot.defects[0]!.fingerprint;
    await store.saveRun(one);
    await store.saveRun(await makeRun({ id: 'run-2' }, [kept({ runId: 'run-2' })]));
    expect((await store.runsWith(fp)).map((r) => r.id)).toEqual(['run-2', 'run-1']);
    expect((await store.runsWith(one.snapshot.hypotheses[0]!.fingerprint)).map((r) => r.id)).toEqual(['run-1']);
    await store.annotate(fp, { owner: 'Team' });
    await store.annotate(fp, { retest: { status: 'passed' } });
    expect((await store.getRun('run-2')).annotations).toEqual([{ fingerprint: fp, owner: 'Team', criteria: [], retest: { status: 'passed', at: clock } }]);
    await expect(store.annotate(`qaf1_${'0'.repeat(32)}`, { owner: 'x' })).rejects.toThrow('No saved run');
    await expect(store.annotate(fp, { criteria: 7 as never })).rejects.toThrow('malformed');
  });

  it('deletes a run, and a note only with the last run that has the finding', async () => {
    const run = await makeRun();
    const fp = run.snapshot.defects[0]!.fingerprint;
    await store.saveRun(run);
    await store.saveRun(await makeRun({ id: 'run-2' }));
    await store.annotate(fp, { owner: 'Team' });
    await store.deleteRun('run-1');
    await expect(store.getRun('run-1')).rejects.toThrow('not saved here');
    expect((await store.getRun('run-2')).annotations).toHaveLength(1);
    await store.deleteRun('run-2');
    const all = (await db).transaction(['runs', 'records', 'annotations']);
    for (const name of ['runs', 'records', 'annotations']) {
      const req = all.objectStore(name).count();
      expect(await new Promise((r) => (req.onsuccess = () => r(req.result))), name).toBe(0);
    }
  });

  it('keeps the newest runs, even when the clock goes back', async () => {
    for (let i = 0; i < MAX_RUNS; i++) await store.saveRun(await makeRun({ id: `r-${i}` }, [kept()]));
    clock = 5;
    expect(await store.saveRun(await makeRun({ id: 'last' }, [kept()]))).toMatchObject({ added: true, removed: ['r-0'] });
    const ids = (await store.listRuns()).map((r) => r.id);
    expect(ids).toHaveLength(MAX_RUNS);
    expect(ids[0]).toBe('last');
  });

  it('leaves out a stored record that no longer passes the check', async () => {
    await store.saveRun(await makeRun({}, mixedObservations({ actual: 'See chat.example.test room for more' })));
    rememberConfiguredUrl('https://shop.example.test/checkout');
    try {
      const tx = (await db).transaction('records', 'readwrite');
      const req = tx.objectStore('records').get('run-1');
      const saved = await new Promise<{ id: string; json: string }>((r) => (req.onsuccess = () => r(req.result)));
      tx.objectStore('records').put({ ...saved, json: saved.json.replace('See chat.example.test room for more', 'See shop.example.test/checkout for more') });
      await new Promise((r) => (tx.oncomplete = r));
      expect((await newStore().getRun('run-1')).run.leftOut).toBe(1);
    } finally {
      forgetConfiguredUrls();
    }
  });
});

describe('routes', () => {
  it('imports, filters and exports a report', async () => {
    const run = await makeRun();
    const json = renderJson(run);
    expect(await send({ type: 'qaReportImport', json })).toEqual({ runId: 'run-1', added: true, removed: [], notesAdded: 0, leftOut: 0 });
    expect((await send({ type: 'qaReportView', runId: 'run-1', filter: { state: 'hypothesis' } })).shown.findings).toBe(1);
    expect(await send({ type: 'qaReportExport', runId: 'run-1', filter: {}, format: 'json' })).toEqual({ name: 'qa-report-run-1.json', type: 'application/json', text: json });
    await send({ type: 'qaRunDelete', runId: 'run-1' });
    expect(await send({ type: 'qaRunsList' })).toEqual([]);
  });

  it('keeps the note that is already here when a file brings another', async () => {
    const run = await makeRun();
    const fp = run.snapshot.defects[0]!.fingerprint;
    await store.saveRun(run);
    await store.annotate(fp, { owner: 'From the file' });
    const { json } = { json: (await send({ type: 'qaReportExport', runId: 'run-1', filter: {}, format: 'json' })).text };
    await store.annotate(fp, { owner: 'Mine' });
    expect(await send({ type: 'qaReportImport', json })).toMatchObject({ added: false, notesAdded: 0 });
    expect((await store.getRun('run-1')).annotations[0]!.owner).toBe('Mine');
    await send({ type: 'qaRunDelete', runId: 'run-1' });
    expect(await send({ type: 'qaReportImport', json })).toMatchObject({ added: true, notesAdded: 1 });
  });

  it('refuses unknown formats, filters and files', async () => {
    await store.saveRun(await makeRun());
    await expect(send({ type: 'qaReportExport', runId: 'run-1', filter: {}, format: 'pdf' as never })).rejects.toThrow('format');
    await expect(send({ type: 'qaReportView', runId: 'run-1', filter: { owner: 'x' } as never })).rejects.toThrow('filter');
    await expect(send({ type: 'qaReportImport', json: '{}' })).rejects.toThrow('not a QA report');
    await expect(send({ type: 'qaReportImport', json: 5 as never })).rejects.toThrow('too large');
    expect(isQaRequest({ type: 'qaRunsList' })).toBe(true);
  });
});
