/** Capability runs (#370): plan, start, progress, pause, restart, refusals and comparison. Synthetic projects and pages. */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { areaOf } from '../../src/capabilities/quickSmoke';
import { CapabilityStore, KEEP_RUNS } from '../../src/capabilities/store';
import { AgentError } from '../../src/shared/types/results';
import { over, world, type World } from '../capabilityFixtures';
import { codeOf, config } from '../projectFixtures';

let w: World;
beforeEach(async () => {
  w = await world();
});
const gate = () => {
  let open!: () => void;
  return { promise: new Promise<void>((r) => (open = r)), open: () => open() };
};

describe('overview and review', () => {
  it('shows every kind of run and offers only what has an adapter', async () => {
    const { capabilities } = await w.runs.overview();
    expect(capabilities.map((c) => [c.id, c.availability.ok])).toEqual([['quick_smoke', true], ['ux_audit', true], ['site_map', true], ['retest', false], ['crm_review', false], ['job_shortlist', false], ['business_research', false]]);
    for (const capability of ['crm_review', 'nonsense', undefined]) {
      expect(await codeOf(w.runs.review({ capability, projectId: w.ids.alpha, environmentId: 'production', startUrls: [w.site('alpha')], settings: {} }))).toMatch(/INVALID/);
    }
  });

  it('separates what stays local from what is sent, and does nothing yet', async () => {
    const r = await w.review(['/', '/admin/users', '/shop']);
    expect(r.preview.plan.startUrls).toEqual([w.site('alpha'), w.site('alpha', '/shop')]);
    expect(r.preview.skipped).toHaveLength(1);
    expect(r.preview.plan.actions).toEqual(['observe', 'navigate']);
    expect(r.plan).toMatchObject({ localDrafts: [expect.stringContaining('Findings'), expect.stringContaining('A report on the QA page')], externalWrites: [] });
    expect(w.visits).toEqual([]);
    expect((await w.runs.overview()).runs).toEqual([]);
  });

  it('refuses unknown or wrong settings and keeps the last good ones per project', async () => {
    for (const s of [{ watchSeconds: 0 }, { watchSeconds: 'x' }, { publish: true }, [], null, { audience: 'x'.repeat(81) }]) expect(await codeOf(w.review(['/'], 'alpha', s))).toBe('INVALID_ACTION');
    await w.review(['/shop'], 'alpha', { watchSeconds: 5, audience: ' first-time buyers ' });
    await w.review(['/'], 'beta');
    const { saved } = await w.create().overview();
    expect(saved).toContainEqual({ projectId: w.ids.alpha, capability: 'quick_smoke', environmentId: 'production', startUrls: [w.site('alpha', '/shop')], settings: { watchSeconds: 5, audience: 'first-time buyers' } });
    expect(saved).toHaveLength(2);
  });
});

describe('goal', () => {
  it('resolves "this site" to the project of the active tab and names what is missing', async () => {
    const g = await w.runs.goal('Audit this site on mobile for first-time buyers and draft issues');
    expect(g).toMatchObject({ capability: 'ux_audit', projectId: w.ids.alpha, environmentId: 'production', audience: 'first-time buyers' });
    expect(g.notes.join(' ')).not.toMatch(/Not available/);
    expect((await w.runs.goal('Review my CRM contacts')).notes[0]).toMatch(/CRM review: Not available/);
  });
  it('does not take the active page when another project was chosen', async () => {
    const g = await w.runs.goal('Quick check of this site', w.ids.beta);
    expect(g.projectId).toBeUndefined();
    expect(g.notes[0]).toMatch(/not to the chosen project/);
  });
  it('refuses an empty or very long goal', async () => {
    for (const t of ['', '  ', 'x'.repeat(501), 7]) expect(await codeOf(w.runs.goal(t))).toBe('INVALID_ACTION');
  });
});

describe('running', () => {
  it('finishes, keeps redacted findings, frees the tab and shows the first result while the rest is open', async () => {
    const g = gate();
    w.pages['/'] = { failed: ['/assets/app.js'] };
    w.pages['/shop'] = { status: 503, gate: g.promise };
    const { ref } = await w.review(['/', '/shop?email=person@example.test']);
    await w.runs.start(ref, 1);
    const first = await w.until(ref.planId, (v) => v.items[0]!.state === 'completed' && v.items[1]!.state === 'running');
    expect(first).toMatchObject({ status: 'running', defects: [{ title: 'Page files are missing', routes: ['/'] }], remainingMs: 4_000 });
    g.open();
    const done = await w.until(ref.planId, over);
    expect(done).toMatchObject({ status: 'finished', activeMs: 8_000, leftOut: 0 });
    expect(done.remainingMs).toBeUndefined();
    expect(done.defects.map((d) => d.title).sort()).toEqual(['Page answers with an error', 'Page files are missing']);
    const stored = JSON.stringify([...w.recovery.items.values()].map((i) => i.result));
    expect(stored).toContain('page-shop');
    expect(stored).not.toMatch(/person@|example\.test|Synthetic alpha/);
    const plan = (await w.service.plans(w.ids.alpha)).find((p) => p.id === ref.planId)!;
    expect(plan).toMatchObject({ status: 'finished', tabIds: [], used: { pages: 2, actions: 2, modelCalls: 0 } });
    await vi.waitFor(() => {
      expect(w.views.at(-1)).toMatchObject({ planId: ref.planId, status: 'finished' });
      expect(w.alarms.at(-1)).toBeUndefined();
    });
  });

  it('stops when the site shows another account in the middle, and findings name the role, not the account', async () => {
    w.account.shown = 'Synthetic Editor One';
    await w.rememberEditor();
    const g = gate();
    w.pages['/a'] = { gate: g.promise };
    const { ref, preview } = await w.reviewAs(['/', '/a', '/b'], 'editor');
    expect(preview.role).toMatchObject({ checked: true });
    expect((await w.runs.overview()).saved[0]).toMatchObject({ roleId: 'editor' });
    await w.runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.items[1]!.state === 'running' && w.visits.length === 2);
    w.account.shown = 'Synthetic Editor Two';
    g.open();
    const v = await w.until(ref.planId, over);
    expect(v).toMatchObject({ status: 'stopped', roleId: 'editor', message: expect.stringMatching(/signed-in account is not the one/) });
    expect(w.visits).not.toContain(w.site('alpha', '/b'));
    const stored = JSON.stringify([...w.recovery.items.values()].map((i) => i.result));
    expect(stored).toContain('signed in as test role editor');
    expect(stored).not.toContain('Synthetic Editor');
  });

  it('waits for the owner when nobody is signed in, then goes on', async () => {
    w.account.shown = 'Synthetic Editor One';
    await w.rememberEditor();
    const { ref } = await w.reviewAs(['/'], 'editor');
    delete w.account.shown;
    await w.runs.start(ref, 1);
    const held = await w.until(ref.planId, (v) => v.status === 'needs_you');
    expect(held.message).toMatch(/Sign in as the test account of "Editor"/);
    w.account.shown = 'Synthetic Editor One';
    await w.runs.resume(ref.planId);
    expect((await w.until(ref.planId, over)).status).toBe('finished');
  });

  it('starts once, whatever is clicked twice', async () => {
    const { ref } = await w.review(['/', '/shop']);
    const views = await Promise.all([w.runs.start(ref, 1), w.runs.start(ref, 1), w.runs.start(ref, 1)]);
    expect(new Set(views.map((v) => v.planId)).size).toBe(1);
    await w.until(ref.planId, over);
    await w.runs.start(ref, 1);
    expect(w.visits).toEqual([w.site('alpha'), w.site('alpha', '/shop')]);
    expect((await w.runs.overview()).runs).toHaveLength(1);
  });

  it('starts only what was reviewed', async () => {
    const { ref } = await w.review();
    expect(await codeOf(w.runs.start({ ...ref, digest: 'other' }, 1))).toBe('APPROVAL_STALE');
    expect(await codeOf(w.runs.start({ ...ref, planId: 'run_other' }, 1))).toBe('NOT_FOUND');
    // Reviewed in Settings, not here: there is no feature or setting to run.
    const plain = await w.run('alpha');
    expect(await codeOf(w.runs.start(plain, 1))).toBe('NOT_FOUND');
    expect(w.visits).toEqual([]);
  });

  it('refuses a tab of another project, and a project that changed, without opening anything', async () => {
    const { ref } = await w.review();
    expect(await codeOf(w.runs.start(ref, 2))).toBe('WRONG_PROJECT');
    // The approval was not used up by the wrong tab.
    await w.runs.start(ref, 1);
    await w.until(ref.planId, over);
    const next = await w.review();
    w.visits.length = 0;
    await w.edit('alpha', { limits: { maxPages: 2, maxActions: 6, maxMinutes: 10, maxModelCalls: 2 } });
    expect(await codeOf(w.runs.start(next.ref, 1))).toBe('PLAN_STALE');
    expect(w.visits).toEqual([]);
  });

  it('stops the whole run when the project changes, and does not try the other pages', async () => {
    const g = gate();
    w.pages['/'] = { gate: g.promise };
    const { ref } = await w.review(['/', '/a', '/b']);
    await w.runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.items[0]!.state === 'running' && w.visits.length === 1);
    await w.edit('alpha', { limits: { maxPages: 2, maxActions: 6, maxMinutes: 10, maxModelCalls: 2 } });
    g.open();
    const v = await w.until(ref.planId, over);
    expect(v).toMatchObject({ status: 'stopped', message: expect.stringMatching(/changed after this run was reviewed/) });
    expect(w.visits).toHaveLength(1);
    expect(v.items.slice(1).every((i) => i.state === 'waiting')).toBe(true);
  });

  it('retries a page that did not load, waits in between, and lists what failed or was blocked', async () => {
    const timeout = () => new AgentError('NAVIGATION_FAILED', 'Did not load.', true);
    w.pages['/a'] = { errors: [timeout()] };
    w.pages['/b'] = { errors: [new AgentError('POLICY_BLOCKED', 'Blocked by your rules.')] };
    const { ref } = await w.review(['/', '/a', '/b']);
    // Three pages are allowed and the retry is the fourth.
    await w.runs.start(ref, 1);
    const v = await w.until(ref.planId, over);
    expect(v.items.map((i) => i.state)).toEqual(['completed', 'waiting', 'blocked']);
    expect(v).toMatchObject({ status: 'stopped', message: expect.stringMatching(/limit of 3 pages/) });
  });

  it('shows a long wait with its time and continues when it is woken', async () => {
    w.pages['/'] = { errors: [new AgentError('TIMEOUT', 'Too many requests.', true, { retryAfterMs: 90_000 })] };
    const { ref } = await w.review();
    await w.runs.start(ref, 1);
    const v = await w.until(ref.planId, (x) => x.status === 'waiting');
    expect(v.items[0]).toMatchObject({ state: 'retrying', message: 'Too many requests.' });
    expect(v.nextAttemptAt! - w.clock.now).toBeGreaterThan(80_000);
    expect(w.alarms.at(-1)).toBe(v.nextAttemptAt);
    w.clock.now = v.nextAttemptAt!;
    await w.runs.wake();
    expect(await w.until(ref.planId, over)).toMatchObject({ status: 'finished' });
    // Waiting is not working time.
    expect((await w.get(ref.planId)).activeMs).toBeLessThan(10_000);
  });

  it('waits for the person when access is missing, and resumes', async () => {
    w.pages['/'] = { errors: [new AgentError('PERMISSION_REQUIRED', 'Allow access to this site.')] };
    const { ref } = await w.review();
    await w.runs.start(ref, 1);
    expect(await w.until(ref.planId, (v) => v.status === 'needs_you')).toMatchObject({ message: 'Allow access to this site.' });
    await w.runs.resume(ref.planId);
    expect(await w.until(ref.planId, over)).toMatchObject({ status: 'finished' });
  });
});

describe('control', () => {
  const started = async () => {
    const g = gate();
    w.pages['/a'] = { gate: g.promise };
    const { ref } = await w.review(['/', '/a']);
    await w.runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.items[1]!.state === 'running' && w.visits.length === 2);
    return { g, id: ref.planId };
  };

  it('pauses, keeps what is done, and resumes once', async () => {
    const { g, id } = await started();
    await w.runs.pause(id);
    const paused = await w.until(id, (v) => v.status === 'paused' && v.items[1]!.state === 'waiting');
    expect(paused.items[0]!.state).toBe('completed');
    const worked = paused.activeMs;
    w.clock.now += 60_000;
    expect((await w.get(id)).activeMs).toBe(worked);
    g.open();
    await Promise.all([w.runs.resume(id), w.runs.resume(id)]);
    await w.until(id, over);
    expect(w.visits).toEqual([w.site('alpha'), w.site('alpha', '/a'), w.site('alpha', '/a')]);
  });

  it('stops for good, frees the tab and keeps the results', async () => {
    const { id } = await started();
    await w.runs.cancel(id);
    const v = await w.get(id);
    expect(v).toMatchObject({ status: 'stopped', items: [{ state: 'completed' }, { state: 'waiting' }] });
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === id)).toMatchObject({ status: 'cancelled', tabIds: [] });
    expect(await codeOf(w.runs.resume(id))).toBe('INVALID_STATE');
    await w.runs.cancel(id);
    // The tab can be used by the next run.
    const next = await w.review();
    await w.runs.start(next.ref, 1);
    expect(await w.until(next.ref.planId, over)).toMatchObject({ status: 'finished' });
  });

  it('stops when the tab is closed', async () => {
    const { g, id } = await started();
    await w.runs.pause(id);
    w.tabs.tabs.delete(1);
    g.open();
    await w.runs.resume(id);
    expect(await w.until(id, over)).toMatchObject({ status: 'stopped', message: 'The tab of this run was closed.' });
  });
});

describe('worker restart', () => {
  it('recovers the original tab when the worker stopped after the project start and before saving panel metadata', async () => {
    const { ref } = await w.review(['/shop']);
    await w.service.approve(ref, false);
    await w.service.start(ref, 1);
    expect(w.visits).toEqual([]);
    const fresh = w.create();
    await fresh.wake();
    expect(await w.until(ref.planId, over, fresh)).toMatchObject({ status: 'finished' });
    expect(w.visits).toEqual([w.site('alpha', '/shop')]);
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === ref.planId)).toMatchObject({ status: 'finished', tabIds: [] });
  });

  it('continues with the open pages and does not repeat finished ones', async () => {
    w.pages['/a'] = { gate: new Promise(() => undefined) };
    const { ref } = await w.review(['/', '/a']);
    await w.runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.items[1]!.state === 'running' && w.visits.length === 2);
    // The first worker is gone; its page answers now.
    delete w.pages['/a'];
    const next = w.create();
    await next.wake();
    expect(await w.until(ref.planId, over, next)).toMatchObject({ status: 'finished' });
    expect(w.visits).toEqual([w.site('alpha'), w.site('alpha', '/a'), w.site('alpha', '/a')]);
  });

  it('closes a run whose last page was done when the worker stopped, and shows its working time', async () => {
    const end = w.service.end.bind(w.service);
    const finalization = gate();
    // The first worker stops here: the end is never noted.
    w.service.end = () => {
      finalization.open();
      return new Promise(() => undefined);
    };
    const { ref } = await w.review();
    try {
      await w.runs.start(ref, 1);
      await finalization.promise;
      const finalizing = await w.until(ref.planId, (v) => v.finalizing === true && v.report?.saved === true);
      expect(finalizing).toMatchObject({ status: 'running', activeMs: 4_000, items: [{ state: 'completed' }] });
      expect(finalizing.endedAt).toBeUndefined();
      expect(await codeOf(w.service.remove(w.ids.alpha))).toBe('INVALID_STATE');
    } finally {
      w.service.end = end;
    }
    const next = w.create();
    await next.wake();
    const finished = await w.get(ref.planId, next);
    expect(finished).toMatchObject({ status: 'finished', activeMs: 4_000, endedAt: expect.any(Number) });
    expect(finished.finalizing).toBeUndefined();
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === ref.planId)).toMatchObject({ status: 'finished', tabIds: [] });
    expect(w.visits).toHaveLength(1);
  });

  it('leaves a paused run paused', async () => {
    w.pages['/'] = { gate: new Promise(() => undefined) };
    const { ref } = await w.review();
    await w.runs.start(ref, 1);
    await w.until(ref.planId, () => w.visits.length === 1);
    await w.runs.pause(ref.planId);
    const next = w.create();
    await next.wake();
    expect(await w.get(ref.planId, next)).toMatchObject({ status: 'paused' });
    delete w.pages['/'];
    await next.resume(ref.planId);
    expect(await w.until(ref.planId, over, next)).toMatchObject({ status: 'finished' });
  });

  it('ends a run whose feature is no longer there', async () => {
    w.pages['/'] = { gate: new Promise(() => undefined) };
    const { ref } = await w.review();
    await w.runs.start(ref, 1);
    await w.until(ref.planId, () => w.visits.length === 1);
    const next = w.create({ capabilities: [] });
    await next.wake();
    expect(await w.get(ref.planId, next)).toMatchObject({ status: 'stopped', message: expect.stringMatching(/Not available/) });
  });
});

describe('one worker on the browser', () => {
  let other: string | undefined;
  let r: World['runs'];
  beforeEach(() => {
    other = undefined;
    r = w.create({ otherWork: () => other });
  });

  it('refuses a start while other work holds the browser, uses nothing up, and starts the same plan afterwards', async () => {
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    other = 'A QA retest is running.';
    await expect(r.start(ref, 1)).rejects.toThrow('A QA retest is running.');
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === ref.planId)!.status).toBe('preview');
    expect([w.visits, (await r.overview()).runs, r.activeLabel()]).toEqual([[], [], undefined]);
    other = undefined;
    await r.start(ref, 1);
    expect(await w.until(ref.planId, over, r)).toMatchObject({ status: 'finished' });
  });

  it('holds the browser from the click to the end, but not while paused', async () => {
    const g = gate();
    w.pages['/'] = { gate: g.promise };
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    const approve = w.service.approve.bind(w.service);
    let during: string | undefined;
    w.service.approve = (...a) => ((during = r.activeLabel()), approve(...a));
    expect(r.activeLabel()).toBeUndefined();
    await r.start(ref, 1);
    expect(during).toMatch(/run panel is working/);
    expect(r.activeLabel()).toMatch(/run panel is working/);
    await r.pause(ref.planId);
    expect(r.activeLabel()).toBeUndefined();

    other = 'An agent task is running.';
    await expect(r.resume(ref.planId)).rejects.toThrow('An agent task is running.');
    expect(await w.get(ref.planId, r)).toMatchObject({ status: 'paused' });
    other = undefined;
    g.open();
    await r.resume(ref.planId);
    await w.until(ref.planId, over, r);
    await expect.poll(() => r.activeLabel()).toBeUndefined();
  });

  it('lets two projects be checked at the same time', async () => {
    const g = gate();
    w.pages['/'] = { gate: g.promise };
    const a = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    const b = await w.review(['/'], 'beta', { watchSeconds: 2 }, r);
    await r.start(a.ref, 1);
    await r.start(b.ref, 2);
    await expect.poll(() => w.visits.length).toBe(2);
    g.open();
    for (const { ref } of [a, b]) expect(await w.until(ref.planId, over, r)).toMatchObject({ status: 'finished' });
  });

  it('lets go of the browser when a start fails', async () => {
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    expect(await codeOf(r.start(ref, 2))).toBe('WRONG_PROJECT');
    expect(r.activeLabel()).toBeUndefined();
  });

  it.each(['a retry', 'a worker restart'])('waits with the reason when it would go on by itself after %s, and goes on once the browser is free', async (after) => {
    const retry = after === 'a retry';
    w.pages['/'] = retry ? { errors: [new AgentError('TIMEOUT', 'Too many requests.', true, { retryAfterMs: 90_000 })] } : { gate: new Promise(() => undefined) };
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    await r.start(ref, 1);
    if (retry) w.clock.now = (await w.until(ref.planId, (v) => v.status === 'waiting', r)).nextAttemptAt!;
    else {
      await w.until(ref.planId, () => w.visits.length === 1, r);
      r = w.create({ otherWork: () => other });
    }
    delete w.pages['/'];
    other = 'A workflow run is in progress.';
    await r.wake();
    expect(await w.get(ref.planId, r)).toMatchObject({ status: 'waiting', message: other, nextAttemptAt: w.clock.now + 60_000 });
    expect(w.alarms.at(-1)).toBe(w.clock.now + 60_000);
    expect([w.visits.length, r.activeLabel()]).toEqual([1, undefined]);

    other = undefined;
    await r.wake();
    const done = await w.until(ref.planId, over, r);
    expect(done.status).toBe('finished');
    expect(done.message).toBeUndefined();
  });

  it('can be stopped while it waits for other work', async () => {
    w.pages['/'] = { gate: new Promise(() => undefined) };
    const { ref } = await w.review(['/'], 'alpha', { watchSeconds: 2 }, r);
    await r.start(ref, 1);
    await w.until(ref.planId, () => w.visits.length === 1, r);
    other = 'A workflow run is in progress.';
    r = w.create({ otherWork: () => other });
    await r.wake();
    expect(await r.cancel(ref.planId)).toMatchObject({ status: 'stopped' });
    expect(w.alarms.at(-1)).toBeUndefined();
  });
});

describe('since the last run', () => {
  const complete = async (paths: string[]) => {
    const { ref } = await w.review(paths);
    await w.runs.start(ref, 1);
    return w.until(ref.planId, over);
  };

  it('tells new, remaining, gone and not checked apart', async () => {
    w.pages['/a'] = { failed: ['/x.js'] };
    w.pages['/b'] = { status: 500 };
    w.pages['/c'] = { status: 500 };
    const first = await complete(['/a', '/b', '/c']);
    expect(first.changes).toBeUndefined();
    w.pages['/b'] = {};
    w.pages['/'] = { failed: ['/y.js'] };
    const second = await complete(['/', '/a', '/b']);
    expect(second.changes).toMatchObject({
      comparedWith: first.startedAt, added: ['Page files are missing'], remaining: ['Page files are missing'], gone: ['Page answers with an error'], notChecked: ['Page answers with an error'],
    });
  });

  it('never compares two projects', async () => {
    await complete(['/']);
    const { ref } = await w.review(['/'], 'beta');
    await w.runs.start(ref, 2);
    expect((await w.until(ref.planId, over)).changes).toBeUndefined();
    const keys = new Set((await new CapabilityStore(w.area).read()).runs.map((r) => r.projectKey));
    expect(keys.size).toBe(2);
  });

  it('keeps a limited history and forgets a deleted project', async () => {
    for (let i = 0; i < KEEP_RUNS + 2; i++) await complete(['/']);
    expect((await w.runs.overview()).runs).toHaveLength(KEEP_RUNS);
    expect(w.recovery.runs.size).toBe(KEEP_RUNS);
    await w.service.remove(w.ids.alpha);
    expect((await w.runs.overview())).toMatchObject({ runs: [], saved: [] });
    expect(w.recovery.runs.size).toBe(0);
    expect(w.area.data.get('capabilityRuns')).not.toContain(w.ids.alpha);
  });
});

it('names a page without its identifiers', () => {
  expect(config('alpha').name).toBe('Synthetic alpha');
  expect(['https://a.example.test/', 'https://a.example.test/Shop/item/83920', 'https://a.example.test/a?token=b'].map(areaOf)).toEqual(['page-home', 'page-shop-item-id', 'page-a']);
});

it('connects every kind of work on the browser to the others', () => {
  const background = readFileSync('extension/background/index.ts', 'utf8');
  const labels = [...background.matchAll(/^\s*(?:otherWork|browserBusy): \(\) => (.*),$/gm)].map((m) => m[1]);
  expect(labels).toEqual([
    'agentOrWorkflow() ?? qaRetests.activeLabel() ?? qaJourneys.activeLabel()',
    'agentOrWorkflow() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel()',
    // The replay of a journey, which is itself the journey at work. JourneyService refuses a second one.
    'agentOrWorkflow() ?? capabilityRuns.activeLabel()',
    'agentOrWorkflow() ?? capabilityRuns.activeLabel() ?? qaRetests.activeLabel()',
    'workflowRunner.activeLabel() ?? qaRetests.activeLabel() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel()',
    'qaRetests.activeLabel() ?? capabilityRuns.activeLabel() ?? qaJourneys.activeLabel()',
  ]);
});
