/** #357 over #349: a finding of a saved journey is retested by running that journey again. Synthetic site, no browser. */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createRun } from '../../src/qa/report/run';
import { QaReportStore, openQaDatabase } from '../../src/qa/store/QaReportStore';
import { JourneyReplay, journeyVerdict } from '../../src/qa/retest/journeyReplay';
import { Replays } from '../../src/qa/retest/replays';
import { RetestService } from '../../src/qa/retest/RetestService';
import { RetestStore, openQaRetestsDatabase } from '../../src/qa/retest/RetestStore';
import { RUNTIME_TEST_VERSION } from '../../src/qa/retest/runner';
import { RuntimeReplay } from '../../src/qa/retest/runtimeReplay';
import type { JourneyReport } from '../../src/qa/journeys/types';
import { journeyWorld, notes, SITE } from '../fixtures/journeyWorld';

const LIMITS = { maxPages: 20, maxActions: 40, maxMinutes: 10, maxModelCalls: 0 };
/** The reset page says whether it worked. */
const def = (over = {}) => notes({ teardown: [{ id: 'reset', action: { type: 'navigate', url: '{{baseUrl}}/reset' }, effect: 'mutates', expect: [{ kind: 'text', contains: 'Sample note', absent: true }], budgetMs: 500 }], ...over });
let n = 0;

async function world(journey = def(), broken: Partial<Awaited<ReturnType<typeof journeyWorld>>['site']> = { bug: 'save' }) {
  const w = await journeyWorld();
  await w.edit('alpha', { limits: LIMITS });
  const page = { status: 200, signIn: false, land: undefined as string | undefined };
  const id = ++n;
  const qaDb = openQaDatabase(`journey-replay-qa-${id}`);
  const db = openQaRetestsDatabase(`journey-replay-${id}`);
  const now = () => w.clock.now;
  const runs = new QaReportStore({ getDb: () => qaDb, now });
  const store = new RetestStore(() => db);
  const gate = {
    tabUrl: async (tabId: number) => page.land ?? w.tabs.tabs.get(tabId)!.url,
    pageStatus: async () => ({ kind: 'ok' as const, status: page.status }),
    facts: async () => ({ viewport: { width: 1200, height: 800 }, locale: 'en-GB', signIn: page.signIn, ...(w.site.build && { build: w.site.build }) }),
    challenged: async () => false,
    profiles: async () => (await w.projects.list()).projects,
    otherWork: () => w.work.other,
  };
  const never = async (): Promise<never> => {
    throw new Error('no runtime check belongs to this test');
  };
  const runtime = new RuntimeReplay({ ...gate, execute: never, openTab: never, closeTab: never, check: never, hasAccess: async () => true, cancelApprovals: () => undefined, now });
  const retests = new RetestService({ runs, store, runner: new Replays(runtime, new JourneyReplay({ ...gate, journeys: w.service })), loadPrivateAddresses: async () => undefined, now });

  Object.assign(w.site, broken);
  await w.run(journey);
  const { facts, snapshot, leftOut } = w.reports[0]!;
  const made = createRun(facts, snapshot, leftOut);
  if (!made.ok) throw new Error(made.reason);
  const run = made.value;
  await runs.saveRun(run);
  await retests.saveProject(facts.id, { name: 'Synthetic', environment: 'staging', origin: SITE, audienceId: 'buyers', audienceVersion: 'v2-synthetic', testVersion: RUNTIME_TEST_VERSION, marker: 'build', checksPerRun: 10, runsPerDay: 20, everyHours: 0, onBuild: true });
  await retests.recordOwn(run);
  w.site.log.length = 0;
  const fingerprint = snapshot.defects[0]!.fingerprint;
  const projectKey = w.reports[0]!.snapshot.observations[0]!.projectKey;
  const input = (build: string) => ({ runId: facts.id, fingerprint, build });
  const retest = async (build: string, site: Partial<typeof w.site> = {}, seen = build) => {
    w.clock.now += 60_000;
    w.site.log.length = 0;
    Object.assign(w.site, { build: seen, bug: undefined, stored: false, signedIn: true, resets: true }, site);
    const plan = await retests.plan(input(build));
    const r = await retests.start(input(build), plan.digest, true);
    if (r.status !== 'started') throw new Error(r.status);
    await retests.idle();
    return (await store.history(projectKey, fingerprint))[0]!;
  };
  return { ...w, page, retests, input, retest, projectKey, store, fingerprint };
}
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => {
  w = await world();
});

const ONCE = ['open /notes', 'click', 'reload', 'open /reset', 'open /notes'];

describe('a finding of a journey', () => {
  it('bad, fixed and regressed builds are told apart by running the whole journey', async () => {
    const plan = await w.retests.plan(w.input('build-42'));
    expect(plan).toMatchObject({ changes: ['Create a note, version 1'], items: [{ journey: { id: 'notes-create', version: 1, step: 'save' }, attempts: 2 }] });
    expect([plan.problem, plan.blocked]).toEqual([undefined, undefined]);

    expect(await w.retest('build-42', { bug: 'save' })).toMatchObject({ outcome: 'still-failing', conditions: [{ passes: 0, failures: 2 }] });
    const fixed = await w.retest('build-43');
    expect(fixed).toMatchObject({ outcome: 'fixed', conditions: [{ passes: 2, failures: 0, confirmed: true }] });
    expect(fixed.conditions[0]!.after.testVersion).toMatch(/^journey notes-create v1 [0-9a-f]{12}$/);
    expect(w.site.log).toEqual([...ONCE, ...ONCE]);
    expect(await w.retest('build-44', { bug: 'save' })).toMatchObject({ outcome: 'regression' });
    // Nothing stays open, and the last run by hand is still shown.
    expect([...w.tabs.tabs.keys()].filter((t) => t >= 90)).toEqual([]);
    expect((await w.projects.plans(w.projectId)).filter((p) => p.status === 'running')).toEqual([]);
    expect((await w.service.state())).toMatchObject({ last: { outcome: 'fail' } });
    expect(w.service.activeLabel()).toBeUndefined();
  });

  it('a page that only looks right is not called fixed: the journey ends at another step', async () => {
    const r = await w.retest('build-42', { bug: 'store' });
    expect(r).toMatchObject({ outcome: 'not-verified' });
    expect(r.reason).toContain('another step');
  });

  it.each([
    ['a sign-in page', { land: `${SITE}/login` }, 'sign-in page'],
    ['a password form', { signIn: true }, 'sign-in page'],
    ['a missing route', { status: 404 }, 'not there any more'],
    ['another page', { land: `${SITE}/elsewhere` }, 'not there any more'],
    ['another site', { land: 'https://beta.example.test/notes' }, 'not on the approved address'],
    ['an error page', { status: 500 }, 'could not be read'],
  ])('%s is not verified, and no step is taken', async (_n, page, why) => {
    Object.assign(w.page, page);
    const r = await w.retest('build-42');
    expect(r.outcome).toBe('not-verified');
    expect(r.reason).toContain(why);
    expect(w.site.log).toEqual(['open /notes']);
  });

  it('another build, none, or one that changes in the middle confirms nothing', async () => {
    for (const seen of ['build-40', undefined]) {
      const r = await w.retest('build-42', { build: seen });
      expect(r).toMatchObject({ outcome: 'not-verified', reason: 'The page did not confirm the build.' });
      expect(w.site.log).toEqual(['open /notes']);
    }
    w.hold();
    const going = w.retest('build-43');
    await expect.poll(() => w.service.activeLabel() && w.site.log.length).toBe(1);
    w.site.build = 'build-99';
    w.gate.release();
    expect(await going).toMatchObject({ outcome: 'not-verified', reason: 'The page did not confirm the build.' });
  });

  it('a user who is not signed in for the role is an unmet precondition', async () => {
    const r = await w.retest('build-42', { signedIn: false });
    expect(r).toMatchObject({ outcome: 'not-verified', reason: 'The page did not show what the journey needs to begin.' });
  });

  it('test data that stays ends the retest after the first attempt', async () => {
    const r = await w.retest('build-42', { resets: false });
    expect(r).toMatchObject({ outcome: 'not-verified', conditions: [{ passes: 1 }] });
    expect(r.reason).toContain('could not be cleared');
    expect(w.site.log.filter((x) => x === 'click')).toHaveLength(1);
  });

  it('the stop switch ends the journey, clears its data and gives no result', async () => {
    w.hold();
    const going = w.retest('build-42');
    await expect.poll(() => w.site.log.length).toBe(1);
    expect(w.retests.activeLabel()).toBeDefined();
    await w.retests.stop();
    // The result does not wait for the journey, but the browser stays taken until it has cleared up.
    expect(await going).toMatchObject({ outcome: 'not-verified', reason: 'The run stopped before its end.' });
    expect([w.retests.activeLabel(), w.service.activeLabel()]).toEqual([expect.any(String), expect.any(String)]);
    w.gate.release();
    await w.service.idle();
    expect(w.site.log).toEqual(['open /notes', 'click', 'open /reset']);
    expect(w.service.activeLabel()).toBeUndefined();
    await expect.poll(() => w.retests.activeLabel()).toBeUndefined();
  });
});

describe('what is not started', () => {
  it('a journey that may change data needs the word of the owner, and no trigger can give it', async () => {
    const plan = await w.retests.plan(w.input('build-42'));
    await expect(w.retests.start(w.input('build-42'), plan.digest)).rejects.toThrow('may change data on the site (Create a note, version 1)');
    await expect(w.retests.buildNotified({ projectKey: w.projectKey, build: 'build-42' })).rejects.toThrow('only you can start it');
    expect(w.site.log).toEqual([]);
  });

  it('a build message starts a journey that changes nothing, once for each build', async () => {
    w = await world(notes({ role: undefined, preconditions: undefined, steps: [{ id: 'greeting', action: { type: 'scroll', direction: 'top' }, expect: [{ kind: 'text', contains: 'Signed in as Editor' }], budgetMs: 500 }], goal: { description: 'The user is greeted.', checks: [{ kind: 'text', contains: 'Signed in as Editor' }] }, teardown: undefined, resettable: undefined }), { signedIn: false });
    Object.assign(w.site, { build: 'build-42', signedIn: true });
    const message = { projectKey: w.projectKey, build: 'build-42' };
    expect(await w.retests.buildNotified(message)).toMatchObject({ status: 'started' });
    await w.retests.idle();
    expect(await w.retests.buildNotified(message)).toMatchObject({ status: 'duplicate' });
    expect((await w.store.history(w.projectKey, w.fingerprint)).map((e) => e.outcome)).toEqual(['fixed']);
  });

  const blocked = async () => (await w.retests.plan(w.input('build-42'))).blocked;
  it('a definition that is gone, or saved with other content', async () => {
    const [key, stored] = [...w.library.rows][0]!;
    w.library.rows.set(key, { ...stored, digest: '0'.repeat(32) });
    expect(await blocked()).toContain('saved with other content');
    w.library.rows.delete(key);
    expect(await blocked()).toContain('Version 1 of the journey "notes-create" is not saved in the project "Synthetic alpha"');
  });
  it('a journey that changes data and does not say that it can be repeated', async () => {
    w = await world(def({ resettable: undefined }));
    expect(await blocked()).toContain('"resettable"');
  });
  it('more pages than the project allows for all attempts together', async () => {
    await w.edit('alpha', { limits: { ...LIMITS, maxPages: 7 } });
    expect(await blocked()).toBe('This plan opens 8 pages, and the project allows 7 in one run.');
  });
  it('while other work has the browser', async () => {
    const plan = await w.retests.plan(w.input('build-42'));
    w.work.other = 'An agent task is running.';
    await expect(w.retests.start(w.input('build-42'), plan.digest, true)).rejects.toThrow('An agent task is running.');
  });
});

it('only the goal is a pass, and only the same step is the same failure', () => {
  const r = (outcome: string, failed?: { phase: string; stepId: string }, reason?: string) => ({ outcome, failed, metrics: { ...(reason && { abandonedAt: { reason } }) } }) as unknown as JourneyReport;
  const at = (phase: string, stepId = phase) => ({ phase, stepId });
  expect(journeyVerdict(r('pass'), 'save')).toEqual({ passed: true });
  expect(journeyVerdict(r('fail', at('steps', 'save'), 'failed'), 'save')).toEqual({ passed: false });
  expect(journeyVerdict(r('fail', at('steps', 'title'), 'failed'), 'save')).toEqual({ problem: 'other-step' });
  expect(journeyVerdict(r('fail', at('read_back'), 'failed'), 'read-back')).toEqual({ passed: false });
  expect(journeyVerdict(r('uncertain', at('goal'), 'uncertain'), 'goal')).toEqual({ problem: 'uncertain' });
  expect(journeyVerdict(r('untested', at('steps', 'save'), 'refused'), 'save')).toEqual({ problem: 'refused' });
  expect(journeyVerdict(r('untested', at('steps', 'save'), 'interrupted'), 'save')).toEqual({ problem: 'interrupted' });
  expect(journeyVerdict(r('untested', at('preconditions'), 'could_not_run'), 'save')).toEqual({ problem: 'precondition' });
  expect(journeyVerdict(r('untested', at('steps', 'save'), 'could_not_run'), 'save')).toEqual({ problem: 'not-read' });
});
