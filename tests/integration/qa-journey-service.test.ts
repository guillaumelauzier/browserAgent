/** Saved journeys: library, review, run, report, and what a stopped worker leaves. Synthetic site, no browser. */
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { IndexedDbJourneyLibrary, IndexedDbJourneyStore, openJourneyDatabase, JOURNEY_DB_NAME } from '../../src/qa/journeys/store';
import { journeyDigest } from '../../src/qa/journeys/JourneyService';
import { readReport, renderJson } from '../../src/qa/report/json';
import { createRun } from '../../src/qa/report/run';
import { codeOf } from '../projectFixtures';
import { journeyWorld, notes, SITE } from '../fixtures/journeyWorld';

let w: Awaited<ReturnType<typeof journeyWorld>>;
beforeEach(async () => {
  w = await journeyWorld();
});

describe('library', () => {
  it('keeps a version as it is and asks for a higher one when the content differs', async () => {
    const key = await w.add();
    const { name, ...rest } = notes();
    expect(await w.service.save(w.projectId, JSON.stringify({ ...rest, name }))).toEqual({ ok: true, key, added: false });
    expect(await w.service.save(w.projectId, JSON.stringify(notes({ name: 'Other' })))).toMatchObject({ ok: false, problems: [{ path: 'version' }] });
    expect(await w.service.save(w.projectId, JSON.stringify(notes({ name: 'Other', version: 2 })))).toMatchObject({ ok: true, added: true });
    expect((await w.service.state()).journeys.map((j) => [j.name, j.version, j.changesData])).toEqual([['Create a note', 1, true], ['Other', 2, true]]);
  });
  it('names what is wrong with a definition and saves nothing', async () => {
    expect(await w.service.save(w.projectId, '{')).toMatchObject({ ok: false });
    expect(await w.service.save(w.projectId, JSON.stringify({ ...notes(), steps: [] }))).toMatchObject({ ok: false, problems: [{ path: 'steps' }] });
    expect(await codeOf(w.service.save('prj_none', JSON.stringify(notes())))).toBe('NOT_FOUND');
    expect(w.library.rows.size).toBe(0);
  });
  it('drops the journeys of a deleted project', async () => {
    await w.add();
    await w.service.save(w.ids.beta, JSON.stringify(notes()));
    await w.projects.remove(w.projectId);
    expect((await w.service.state()).journeys.map((j) => j.projectId)).toEqual([w.ids.beta]);
    expect(w.library.rows.size).toBe(1);
  });
  it('is added to a database that already holds runs, and the runs stay', async () => {
    const factory = new IDBFactory();
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(JOURNEY_DB_NAME, 1);
      r.onupgradeneeded = () => void r.result.createObjectStore('runs', { keyPath: 'id' }).put({ id: 'qaj_old', schemaVersion: 1, startedAt: 1 });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    old.close();
    const db = await openJourneyDatabase(JOURNEY_DB_NAME, factory);
    expect((await new IndexedDbJourneyStore(async () => db).list()).map((r) => r.id)).toEqual(['qaj_old']);
    const library = new IndexedDbJourneyLibrary(async () => db);
    const entry = { key: 'k', projectId: 'p', digest: 'd', savedAt: 1, definition: notes() };
    await library.put(entry);
    expect([await library.get('k'), await library.list()]).toEqual([entry, [entry]]);
    await library.delete('k');
    expect(await library.list()).toEqual([]);
  });
});

describe('review', () => {
  it('shows the project run it needs, with the role of the project, and opens nothing', async () => {
    const r = await w.review(await w.add());
    expect(r.preview.plan).toMatchObject({ actions: ['observe', 'navigate', 'interact', 'mutate'], startUrls: [`${SITE}/notes`], roleId: 'editor', useModel: false });
    expect(r.notes).toEqual([]);
    expect(w.site.log).toEqual([]);
  });
  it('says what it cannot check', async () => {
    const r = await w.review(await w.add(notes({ role: 'Auditor', teardown: undefined, resettable: undefined })));
    expect(r.notes.join(' ')).toMatch(/no test role "Auditor".*test data stays/);
  });
  it('refuses another site, an environment without changes, and limits that are too low', async () => {
    const key = await w.add();
    const at = (environmentId: string, baseUrl: string) => codeOf(w.service.review({ key, environmentId, baseUrl }));
    expect(await at('staging', 'https://beta.example.test')).toBe('WRONG_PROJECT');
    expect(await at('staging', 'https://www.linkedin.com')).toBe('POLICY_BLOCKED');
    expect(await at('production', 'https://alpha.example.test')).toBe('ACTION_NOT_ALLOWED');
    const more = notes({ version: 2, steps: [...notes().steps, { id: 'again', action: { type: 'reload' }, expect: [{ kind: 'text', contains: 'Notes' }] }] });
    await expect(w.review(await w.add(more))).rejects.toThrow('needs at least 4 pages');
  });
});

describe('run', () => {
  it('passes, clears up, frees the tab and saves a report without findings', async () => {
    const last = await w.run();
    expect(last).toMatchObject({ outcome: 'pass', report: { saved: true } });
    expect(last.teardown).toBeUndefined();
    expect(w.site.log).toEqual(['open /notes', 'click', 'reload', 'open /reset']);
    expect(w.closed).toHaveLength(1);
    expect((await w.projects.plans(w.projectId))[0]).toMatchObject({ status: 'finished', tabIds: [] });
    const { facts, snapshot, leftOut } = w.reports[0]!;
    expect([snapshot.defects, leftOut, facts.status]).toEqual([[], 0, 'completed']);
    expect(facts.coverage.map((c) => [c.area, c.outcome])).toEqual([['journey', 'tested'], ['role', 'tested'], ['route', 'tested'], ['device', 'tested']]);
    expect(snapshot.observations.map((o) => [o.rule, o.build, o.attempts, o.failures])).toEqual([['start', 'build-41', 1, 0], ['preconditions', 'build-41', 1, 0], ['step-save', 'build-41', 1, 0], ['goal', 'build-41', 1, 0], ['read-back', 'build-41', 1, 0]]);
  });

  it('a failure becomes one finding that names the definition, its version and the step, also after an export', async () => {
    w.site.bug = 'save';
    expect(await w.run()).toMatchObject({ outcome: 'fail', report: { saved: true } });
    const { facts, snapshot } = w.reports[0]!;
    expect(snapshot.defects).toHaveLength(1);
    expect(snapshot.defects[0]).toMatchObject({ component: 'journey-notes-create', rule: 'step-save' });
    const journey = { id: 'notes-create', version: 1, digest: await journeyDigest(notes()), step: 'save' };
    const failed = (os: typeof snapshot.observations) => os.find((o) => o.failures)!;
    expect(failed(snapshot.observations)).toMatchObject({ journey, build: 'build-41', locale: 'en-GB', steps: expect.arrayContaining(['Save the note']) });
    const made = createRun(facts, snapshot, 0);
    if (!made.ok) throw new Error(made.reason);
    const back = await readReport(renderJson(made.value), Date.now());
    if (!back.ok) throw new Error(back.reason);
    expect(failed(back.run.snapshot.observations).journey).toEqual(journey);
    expect(back.run.snapshot.defects[0]!.fingerprint).toBe(snapshot.defects[0]!.fingerprint);
  });

  it('the page that only looks right fails at the read-back, as another finding', async () => {
    w.site.bug = 'store';
    await w.run();
    expect(w.reports[0]!.snapshot.defects.map((d) => d.rule)).toEqual(['read-back']);
  });

  it('a new version of the journey finds the same defect under the same fingerprint', async () => {
    w.site.bug = 'save';
    await w.run();
    await w.run(notes({ version: 2, name: 'Create one note' }));
    const [a, b] = w.reports.map((r) => r.snapshot.defects[0]!.fingerprint);
    expect(a).toBe(b);
  });

  it('is not tested when the page does not show the role: no finding, and the role counts as blocked', async () => {
    w.site.signedIn = false;
    expect(await w.run()).toMatchObject({ outcome: 'untested' });
    const { facts, snapshot } = w.reports[0]!;
    expect(snapshot.defects).toEqual([]);
    expect(facts.coverage.filter((c) => c.outcome === 'blocked').map((c) => c.area)).toEqual(['journey', 'role']);
    expect(w.site.log).toEqual(['open /notes']);
  });

  it('names no build when the site changed in the middle, or shows none', async () => {
    let n = 0;
    const s = w.create({ readPage: async () => ({ viewport: { width: 1, height: 1 }, build: `build-${++n}` }) });
    await s.start(w.refOf(await w.review(await w.add(), s)), true);
    await s.idle();
    w.site.build = undefined;
    await w.run();
    expect(w.reports.map((r) => [...new Set(r.snapshot.observations.map((o) => o.build))])).toEqual([['not stated'], ['not stated']]);
  });

  it('needs the confirmation, the last review and the saved definition, and runs once', async () => {
    const key = await w.add();
    const ref = w.refOf(await w.review(key));
    expect(await codeOf(w.service.start(ref, false))).toBe('AUTHORIZATION_REQUIRED');
    expect(await codeOf(w.service.start({ ...ref, digest: 'x' }, true))).toBe('APPROVAL_STALE');
    const twice = await Promise.allSettled([w.service.start(ref, true), w.service.start(ref, true)]);
    expect(twice.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await w.service.idle();
    expect(await codeOf(w.service.start(ref, true))).toBe('APPROVAL_STALE');
    expect(w.site.log.filter((x) => x === 'click')).toHaveLength(1);
    const next = w.refOf(await w.review(key));
    await w.service.remove(key);
    expect(await codeOf(w.service.start(next, true))).toBe('APPROVAL_STALE');
  });

  it('waits for other work, and other work is told', async () => {
    const ref = w.refOf(await w.review(await w.add()));
    w.work.other = 'A QA retest is running.';
    await expect(w.service.start(ref, true)).rejects.toThrow('A QA retest is running.');
    delete w.work.other;
    w.hold();
    expect((await w.service.start(ref, true)).running).toMatchObject({ name: 'Create a note', version: 1 });
    expect(w.service.activeLabel()).toContain('Create a note');
    w.gate.release();
    await w.service.idle();
    expect(w.service.activeLabel()).toBeUndefined();
  });

  it('a cancel stops after the step in progress and still clears the test data', async () => {
    w.hold();
    await w.service.start(w.refOf(await w.review(await w.add())), true);
    while (!(await w.store.list())[0]?.current?.mutates) await new Promise((r) => setTimeout(r, 1));
    const cancelled = w.service.cancel();
    w.gate.release();
    expect((await cancelled).last).toMatchObject({ outcome: 'untested', report: { saved: true } });
    expect(w.site.log.at(-1)).toBe('open /reset');
    expect(w.reports[0]!.facts.status).toBe('partial');
    expect(w.reports[0]!.snapshot.defects).toEqual([]);
  });

  it('an error while saving is told, and the browser is free again', async () => {
    const s = w.create({ saveReport: async () => Promise.reject(new Error('The disk is full.')) });
    await s.start(w.refOf(await w.review(await w.add(), s)), true);
    await s.idle();
    expect((await s.state()).last).toMatchObject({ outcome: 'pass', report: { saved: false, reason: 'The disk is full.' } });
    expect(s.activeLabel()).toBeUndefined();
  });
});

it('a run that a stopped worker left is closed, not repeated, and its project run is released', async () => {
  w.hold();
  await w.service.start(w.refOf(await w.review(await w.add())), true);
  while (!(await w.store.list())[0]?.current?.mutates) await new Promise((r) => setTimeout(r, 1));
  const next = w.create();
  await next.recover();
  const s = await next.state();
  expect(s.running).toBeUndefined();
  expect(s.last).toMatchObject({ outcome: 'uncertain', report: { saved: false } });
  expect(s.last!.summary).toContain('cut off');
  expect(w.site.log).toEqual(['open /notes']);
  expect((await w.projects.plans(w.projectId))[0]).toMatchObject({ status: 'cancelled', tabIds: [] });
});
