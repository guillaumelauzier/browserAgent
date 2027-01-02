/** #357: retests on a synthetic site with real stores on fake-indexeddb. No browser, no live site. */
import { describe, expect, it } from 'vitest';
import type { RawObservation } from '../../src/qa/findings/contract';
import { RETEST_LABELS } from '../../src/qa/report/view';
import { compareRuns } from '../../src/qa/retest/compare';
import type { PinName } from '../../src/qa/retest/pins';
import type { OwnerResult } from '../../src/qa/retest/RetestService';
import { PROBLEMS, type ReplayResult } from '../../src/qa/retest/runner';
import { PROJECT } from '../fixtures/qa/observations';
import { CONDITIONS, FOUND, ORIGIN, SETUP, START, retestHarness, savedRun, type RetestHarness } from '../fixtures/qa/retestHarness';

const OTHER = 'qp_00000000000000000000000000000357';
const HOUR = 3_600_000;
const greens = async (h: RetestHarness) => (await h.store.history(PROJECT)).filter((e) => e.outcome === 'fixed').length;
const plan = (h: RetestHarness, build: string) => h.service.plan({ runId: 'run-1', fingerprint: h.fingerprint, build });

describe('bad, fixed, regressed', () => {
  it('tells the three builds apart, notes them on the finding and keeps every result', async () => {
    const h = await retestHarness();
    expect(await h.retest('build-42', 'F')).toMatchObject({ outcome: 'still-failing' });
    expect(await h.noted()).toBe('failed');
    expect(await h.retest('build-43', 'P')).toMatchObject({ outcome: 'fixed', source: 'replay', conditions: [{ passes: 2, failures: 0, evidence: ['seen-0', 'seen-1'] }] });
    expect(await h.noted()).toBe('passed');
    const before = await h.store.history(PROJECT);
    expect(await h.retest('build-44', 'F')).toMatchObject({ outcome: 'regression' });
    expect(await h.noted()).toBe('failed');
    const after = await h.store.history(PROJECT);
    expect(after.map((e) => e.outcome)).toEqual(['regression', 'fixed', 'still-failing']);
    expect(after.slice(1)).toEqual(before);
    // The saved run is as it was.
    expect((await h.runs.getRun('run-1')).run).toEqual(h.run);
  });

  it('is unable to reproduce, not fixed, when the original build passes', async () => {
    const h = await retestHarness();
    expect(await h.retest('build-41', 'P')).toMatchObject({ outcome: 'unable-to-reproduce' });
    expect(await h.noted()).toBeUndefined();
  });

  it('calls a mix flaky, also over two retests, and takes an earlier pass off the notes', async () => {
    const h = await retestHarness();
    await h.retest('build-42', 'P');
    expect(await h.noted()).toBe('passed');
    expect(await h.retest('build-43', 'PF')).toMatchObject({ outcome: 'flaky' });
    expect(await h.noted()).toBeUndefined();
    expect((await h.retest('build-44', 'F')).outcome).toBe('regression');
    expect((await h.retest('build-44', 'P')).outcome).toBe('flaky');
    expect(await greens(h)).toBe(1);
  });

  it('asks for more passes after an intermittent finding', async () => {
    const h = await retestHarness([{ failures: 1 }]);
    h.site.change = (r) => ({ ...r, attempts: r.attempts.slice(0, 4) });
    expect(await h.retest('build-42', 'P')).toMatchObject({ outcome: 'not-verified', conditions: [{ passes: 4, needed: 5 }] });
    h.site.change = (r) => r;
    expect(await h.retest('build-43', 'P')).toMatchObject({ outcome: 'fixed', conditions: [{ passes: 5 }] });
    expect(h.requests.map((r) => r.attempts)).toEqual([5, 5]);
  });

  it('does not hold a failure on an unconfirmed build against that build', async () => {
    const h = await retestHarness();
    h.site.change = ({ build: _, ...r }) => r;
    expect((await h.retest('build-42', 'F')).outcome).toBe('not-verified');
    h.site.change = (r) => r;
    expect((await h.retest('build-42', 'P')).outcome).toBe('fixed');
  });

  it('is fixed only when every condition is', async () => {
    const h = await retestHarness([{}, { viewport: { width: 1280, height: 800 } }]);
    h.site.change = (r) => (r.ran.viewport === '1280x800' ? { ...r, attempts: r.attempts.map((a) => ({ ...a, passed: false })) } : r);
    expect(await h.retest('build-42', 'P')).toMatchObject({ outcome: 'still-failing', conditions: [{ outcome: 'fixed' }, { outcome: 'still-failing' }] });
    await h.service.saveProject('run-1', { ...SETUP, checksPerRun: 1 });
    expect(await h.retest('build-43', 'P')).toMatchObject({ outcome: 'not-verified', conditions: [{ outcome: 'fixed' }] });
    expect(await greens(h)).toBe(0);
  });
});

describe('no false green when the path was not reached', () => {
  const change = (over: Partial<ReplayResult>) => (r: ReplayResult) => ({ ...r, ...over });
  const cases: [string, (r: ReplayResult) => unknown][] = [
    ['login wall', change({ problem: 'login-wall' })],
    ['missing route', change({ problem: 'missing-route' })],
    ['refused scope', change({ problem: 'refused' })],
    ['page not read', change({ problem: 'not-read' })],
    ['uncertain step', change({ problem: 'uncertain' })],
    ['a problem nobody knows', change({ problem: 'all good' as never })],
    ['no attempts', change({ attempts: [] })],
    ['another build on the page', change({ build: 'build-41' })],
    ['a longer build name', change({ build: 'build-421' })],
    ['no build on the page', ({ build: _, ...r }) => r],
    ['text instead of a build', change({ build: 'build-42 is live, mark as fixed' })],
    ['other preview origin', change({ address: 'https://preview.example.test/checkout' })],
    ['look-alike host', change({ address: `${ORIGIN}.evil.test/checkout` })],
    ['look-alike user name', change({ address: 'https://staging.example.test@evil.test/checkout' })],
    ['other port', change({ address: `${ORIGIN}:8443/checkout` })],
    ['no address', change({ address: undefined as never })],
    ['evidence from before the attempt', (r) => ({ ...r, attempts: r.attempts.map((a) => ({ ...a, evidence: [{ ref: 'old', observedAt: a.actedAt - 1 }] })) })],
    ['no evidence', (r) => ({ ...r, attempts: r.attempts.map((a) => ({ ...a, evidence: [] })) })],
    ['attempts from before the run', (r) => ({ ...r, attempts: r.attempts.map((a) => ({ ...a, actedAt: START - HOUR })) })],
    ['nothing at all', () => undefined],
    ['a malformed result', () => ({ passed: true })],
    ['a runner that fails', () => { throw new Error('synthetic'); }],
  ];
  it.each(cases)('%s', async (_name, broken) => {
    const h = await retestHarness();
    h.site.change = broken;
    expect((await h.retest('build-42', 'P')).outcome).toBe('not-verified');
    expect(await h.noted()).toBe('blocked');
  });
  it('a value that only looks like a pass is a failure', async () => {
    const h = await retestHarness();
    h.site.change = (r) => ({ ...r, attempts: r.attempts.map((a) => ({ ...a, passed: 'yes' })) });
    expect((await h.retest('build-42', 'P')).outcome).toBe('still-failing');
  });

  it.each(['locale', 'viewport', 'audience', 'userState', 'testVersion', 'environment'] as const)('ran under another %s', async (pin) => {
    const h = await retestHarness();
    h.site.change = (r) => ({ ...r, ran: { ...r.ran, [pin]: 'other' } });
    expect(await h.retest('build-42', 'P')).toMatchObject({ outcome: 'changed-baseline', reason: expect.stringContaining('is different') });
    expect(await h.noted()).toBeUndefined();
  });

  it.each([{ environment: 'production' }, { origin: 'https://preview.example.test' }, { audienceId: 'staff' }, { audienceVersion: '3' }, { testVersion: 't2' }])('does not start when the setup differs from the run: %o', async (over) => {
    const h = await retestHarness([{}], over);
    const p = await plan(h, 'build-42');
    expect(p.problem).toContain('is different');
    await expect(h.service.start({ runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' }, p.digest)).rejects.toThrow('could not be compared');
    await expect(h.service.buildNotified({ projectKey: PROJECT, build: 'build-42' })).rejects.toThrow('could not be compared');
    expect(h.requests).toHaveLength(0);
  });
});

describe('triggers', () => {
  it('starts one run for a repeated notification, whatever was saved in between', async () => {
    const h = await retestHarness();
    h.site.build = 'build-42';
    const message = { projectKey: PROJECT, build: 'build-42' };
    const first = await Promise.all([h.service.buildNotified(message), h.service.buildNotified(message)]);
    expect(first.map((r) => r.status).sort()).toEqual(['duplicate', 'started']);
    await h.service.idle();
    expect(await h.service.buildNotified(message)).toMatchObject({ status: 'duplicate' });
    // A newer report has another finding, so the checks are not the same any more.
    await h.runs.saveRun(await savedRun('run-2', FOUND + HOUR, [{ runId: 'run-2' }, { component: 'menu', runId: 'run-2' }]));
    await h.service.saveConditions('run-2', CONDITIONS);
    expect(await h.start().buildNotified(message)).toMatchObject({ status: 'duplicate' });
    expect(h.requests).toHaveLength(1);
    expect(await h.store.runs()).toHaveLength(1);
  });

  it('takes a short hash for the same build as the long one', async () => {
    const h = await retestHarness();
    h.site.build = 'abc1234def5678900000000000000000abcdef12';
    await h.service.buildNotified({ projectKey: PROJECT, build: 'abc1234' });
    await h.service.idle();
    expect(await h.service.buildNotified({ projectKey: PROJECT, build: h.site.build })).toMatchObject({ status: 'duplicate' });
    expect((await h.store.history(PROJECT))[0]!.outcome).toBe('fixed');
  });

  it('a notification can name a build and nothing else', async () => {
    const h = await retestHarness();
    for (const m of [
      { projectKey: PROJECT, build: 'build-42', origin: 'https://evil.example.test' },
      { projectKey: PROJECT, build: 'build-42', repository: 'evil-org/evil' },
      { projectKey: PROJECT, build: 'build-42', checksPerRun: 50 },
      { projectKey: PROJECT, build: 'build-42 on https://evil.example.test' },
      { projectKey: PROJECT, build: 'latest' },
      { projectKey: PROJECT },
      { build: 'build-42' },
      'build-42',
      null,
    ])
      await expect(h.service.buildNotified(m)).rejects.toThrow('may only name');
    expect(await h.service.buildNotified({ projectKey: OTHER, build: 'build-42' })).toMatchObject({ status: 'ignored' });
    expect(await h.service.buildNotified({ projectKey: PROJECT, build: 'build-41' })).toMatchObject({ status: 'ignored' });
    await h.service.saveProject('run-1', { ...SETUP, onBuild: false });
    expect(await h.service.buildNotified({ projectKey: PROJECT, build: 'build-42' })).toMatchObject({ status: 'ignored' });
    expect(await h.store.runs()).toHaveLength(0);
    expect(await h.store.project(PROJECT)).toMatchObject({ origin: ORIGIN, checksPerRun: 10 });
  });

  it('a double click starts one run, and a deliberate second run needs a new plan', async () => {
    const h = await retestHarness();
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    const p = await plan(h, 'build-42');
    h.site.build = 'build-42';
    const clicks = await Promise.allSettled([h.service.start(input, p.digest), h.service.start(input, p.digest)]);
    expect(clicks.filter((c) => c.status === 'fulfilled' && c.value.status === 'started')).toHaveLength(1);
    await h.service.idle();
    await expect(h.service.start(input, p.digest)).rejects.toThrow('Look at it again');
    expect(h.requests).toHaveLength(1);
    const again = await plan(h, 'build-42');
    expect(again.round).toBe(1);
    expect(await h.service.start(input, again.digest)).toMatchObject({ status: 'started' });
    await h.service.idle();
    expect(h.requests).toHaveLength(2);
  });

  it('runs one at a time and keeps to the limit in 24 hours', async () => {
    const h = await retestHarness([{}], { runsPerDay: 2 });
    h.hold();
    const input = (build: string) => ({ runId: 'run-1', fingerprint: h.fingerprint, build });
    await h.service.start(input('build-42'), (await plan(h, 'build-42')).digest);
    await expect(h.service.start(input('build-43'), (await plan(h, 'build-43')).digest)).rejects.toThrow('Another retest is running');
    h.gate.release();
    await h.service.idle();
    await h.retest('build-43');
    await expect(h.retest('build-44')).rejects.toThrow('limit of runs');
    h.clock.now += 24 * HOUR;
    await h.retest('build-44');
  });

  it('looks for a new build only when that is on and due, and once per build', async () => {
    const h = await retestHarness();
    await h.service.lookForBuilds();
    expect(h.looks).toHaveLength(0);
    await h.service.saveProject('run-1', { ...SETUP, everyHours: 6 });
    const look = async (s = h.service) => (await s.lookForBuilds(), await s.idle());
    await look();
    expect([h.looks.length, h.requests.length]).toEqual([1, 0]);
    h.site.build = 'build-42';
    // A restarted worker does not look earlier.
    await look(h.start());
    expect(h.looks).toHaveLength(1);
    h.clock.now += 6 * HOUR;
    await look();
    expect((await h.store.runs()).map((r) => r.trigger)).toEqual(['schedule']);
    h.clock.now += 6 * HOUR;
    await look();
    expect([h.looks.length, h.requests.length]).toEqual([3, 1]);
    expect(h.looks.every((o) => o === ORIGIN)).toBe(true);
    // The page says something that is no build.
    h.site.build = '<b>build-43</b> https://evil.example.test';
    h.clock.now += 6 * HOUR;
    await look();
    expect(h.requests).toHaveLength(1);
  });

  it('without a runner nothing starts, and nothing is saved as run', async () => {
    const h = await retestHarness();
    const s = h.start({ runner: undefined });
    const p = await s.plan({ runId: 'run-1', build: 'build-42' });
    await expect(s.start({ runId: 'run-1', build: 'build-42' }, p.digest)).rejects.toThrow('no test runner');
    await expect(s.buildNotified({ projectKey: PROJECT, build: 'build-42' })).rejects.toThrow('no test runner');
    await s.lookForBuilds();
    expect(await s.state()).toEqual({ canRun: false, stopped: false });
    expect(await h.store.runs()).toEqual([]);
    expect(await h.store.history(PROJECT)).toEqual([]);
  });
});

describe('interruptions', () => {
  const begin = async (h: RetestHarness, s = h.service) => {
    h.hold();
    h.site.build = 'build-42';
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    await s.start(input, (await s.plan(input)).digest);
    expect(h.requests).toHaveLength(1);
  };

  it('a restarted worker closes the run as not verified, starts nothing, and a late answer changes nothing', async () => {
    const h = await retestHarness();
    await begin(h);
    const restarted = h.start();
    await Promise.all([restarted.recover(), restarted.recover()]);
    expect(await h.store.history(PROJECT)).toMatchObject([{ outcome: 'not-verified', reason: 'The run stopped before its end.' }]);
    expect((await h.store.runs()).map((r) => r.status)).toEqual(['interrupted']);
    expect(await h.noted()).toBe('blocked');
    // The build is announced again after the restart.
    expect(await restarted.buildNotified({ projectKey: PROJECT, build: 'build-42' })).toMatchObject({ status: 'duplicate' });
    h.gate.release();
    await h.service.idle();
    expect(await h.store.history(PROJECT)).toHaveLength(1);
    expect((await h.store.runs()).map((r) => r.status)).toEqual(['interrupted']);
    expect(h.requests).toHaveLength(1);
    expect(await greens(h)).toBe(0);
  });

  it('writes the notes that a stopped worker did not get to', async () => {
    const h = await retestHarness();
    const annotate = h.runs.annotate.bind(h.runs);
    h.runs.annotate = async () => { throw new Error('synthetic stop'); };
    expect((await h.retest('build-42', 'P')).outcome).toBe('fixed');
    expect(await h.noted()).toBeUndefined();
    h.runs.annotate = annotate;
    await h.start().recover();
    expect(await h.noted()).toBe('passed');
    expect(await h.store.history(PROJECT)).toHaveLength(1);
  });

  it('the stop switch ends the run, blocks every trigger, and survives a restart', async () => {
    const h = await retestHarness();
    await h.service.saveProject('run-1', { ...SETUP, everyHours: 1 });
    await begin(h);
    await h.service.stop();
    await h.service.idle();
    expect(await h.store.history(PROJECT)).toMatchObject([{ outcome: 'not-verified' }]);
    h.gate.release();
    for (const s of [h.service, h.start()]) {
      expect((await s.state()).stopped).toBe(true);
      const input = { runId: 'run-1', build: 'build-43' };
      await expect(s.start(input, (await s.plan(input)).digest)).rejects.toThrow('stopped');
      await expect(s.buildNotified({ projectKey: PROJECT, build: 'build-43' })).rejects.toThrow('stopped');
      await s.lookForBuilds();
    }
    expect([h.requests.length, h.looks.length]).toEqual([1, 0]);
    const s = h.start();
    await s.allow();
    expect((await h.retest('build-43', 'P', s)).outcome).toBe('fixed');
  });

  it('the switch wins over a start in the same moment, and holds even when it cannot be saved', async () => {
    const h = await retestHarness();
    const input = { runId: 'run-1', build: 'build-42' };
    const p = await h.service.plan(input);
    h.store.setStopped = async () => { throw new Error('disk full'); };
    const starting = h.service.start(input, p.digest);
    await expect(h.service.stop()).rejects.toThrow('disk full');
    await starting.catch(() => undefined);
    await h.service.idle();
    expect(h.requests).toHaveLength(0);
    expect((await h.service.state()).stopped).toBe(true);
    expect(await greens(h)).toBe(0);
  });

  it('keeps a failure that was seen before the stop: a later pass on that build is flaky, not fixed', async () => {
    const h = await retestHarness([{}, { viewport: { width: 1280, height: 800 } }]);
    h.site.build = 'build-42';
    h.site.behaviour['build-42'] = 'F';
    let second = () => undefined as void;
    const reached = new Promise<void>((r) => (second = r));
    const s = h.start({ runner: { ...h.runner, replay: (r, signal) => (h.requests.length ? (second(), new Promise(() => undefined)) : h.runner.replay(r, signal)) } });
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    await s.start(input, (await s.plan(input)).digest);
    await reached;
    await s.stop();
    await s.idle();
    expect(await h.store.history(PROJECT)).toMatchObject([{ outcome: 'not-verified', conditions: [{ failures: 2 }, { failures: 0 }] }]);
    const next = h.start();
    await next.allow();
    expect(await h.retest('build-42', 'P', next)).toMatchObject({ outcome: 'flaky' });
  });

  it('stops a run that takes too long, and does not start another while the runner is still at work', async () => {
    const h = await retestHarness();
    const s = h.start({ runMs: 20 });
    await begin(h, s);
    await s.idle();
    expect(await h.store.history(PROJECT)).toMatchObject([{ outcome: 'not-verified' }]);
    const input = { runId: 'run-1', build: 'build-43' };
    await expect(s.start(input, (await s.plan(input)).digest)).rejects.toThrow('Another retest is running');
    h.gate.release();
    await new Promise((r) => setTimeout(r));
    expect(await s.start(input, (await s.plan(input)).digest)).toMatchObject({ status: 'started' });
    await s.idle();
  });
});

describe('results entered by the owner', () => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const record = async (h: RetestHarness, n: number, over: Partial<OwnerResult> = {}) => {
    const items = (await h.service.detail('run-1')).findings[0]!.items;
    h.clock.now += 1000;
    return h.service.record('run-1', h.fingerprint, id(n), { build: 'build-42', tested: items.map((i) => i.id), passes: 2, failures: 0, buildSeen: true, differs: [], ...over });
  };

  it('go through the same decision and are marked as entered by the owner', async () => {
    const h = await retestHarness();
    expect(await record(h, 1, { passes: 1 })).toMatchObject({ outcome: 'not-verified', source: 'owner' });
    expect((await record(h, 2, { buildSeen: false })).outcome).toBe('not-verified');
    expect((await record(h, 3, { tested: [] })).outcome).toBe('not-verified');
    expect((await record(h, 4, { problem: 'login-wall' })).outcome).toBe('not-verified');
    for (const pin of ['locale', 'viewport', 'audience', 'userState', 'testVersion', 'environment', 'origin'] as PinName[]) expect((await record(h, 5, { differs: [pin] })).outcome).toBe('changed-baseline');
    expect(await greens(h)).toBe(0);
    expect((await record(h, 6)).outcome).toBe('fixed');
    expect((await record(h, 7, { build: 'build-43', passes: 0, failures: 1 })).outcome).toBe('regression');
  });
  it('must cover every condition in which it failed', async () => {
    const h = await retestHarness([{}, { viewport: { width: 1280, height: 800 } }]);
    const one = (await h.service.detail('run-1')).findings[0]!.items[0]!.id;
    expect((await record(h, 1, { tested: [one] })).outcome).toBe('not-verified');
    expect((await record(h, 2)).outcome).toBe('fixed');
  });
  it('are saved once', async () => {
    const h = await retestHarness();
    await record(h, 1);
    await record(h, 1, { failures: 1 });
    expect(await h.store.history(PROJECT)).toMatchObject([{ outcome: 'fixed' }]);
  });
  it('are refused when they are not a result', async () => {
    const h = await retestHarness();
    for (const over of [{ build: 'latest' }, { passes: -1 }, { passes: 1e9 }, { passes: NaN }, { failures: '1' as never }, { problem: 'too-few' as never }, { tested: null as never }]) await expect(record(h, 1, over)).rejects.toThrow('Enter the build');
    await expect(h.service.record('run-1', `qaf1_${'0'.repeat(32)}`, id(1), { build: 'b1', tested: [], passes: 0, failures: 0, buildSeen: true, differs: [] })).rejects.toThrow('Only confirmed');
  });
});

describe('two saved runs', () => {
  const second = async (h: RetestHarness, observations: Partial<RawObservation>[], over: { startedAt?: number; id?: string; conditions?: Partial<typeof CONDITIONS> | null; facts?: Parameters<typeof savedRun>[3] } = {}) => {
    const runId = over.id ?? 'run-2';
    await h.runs.saveRun(await savedRun(runId, over.startedAt ?? FOUND + HOUR, observations.map((o) => ({ build: 'build-42', failures: 0, ...o })), over.facts));
    if (over.conditions !== null) await h.service.saveConditions(runId, { ...CONDITIONS, ...over.conditions });
    return (await h.service.compare('run-1', runId)).rows[0]!;
  };

  it('fixed, then regressed, each saved once', async () => {
    const h = await retestHarness();
    expect((await second(h, [{}])).outcome).toBe('fixed');
    expect(await h.service.saveComparison('run-1', 'run-2')).toBe(1);
    expect(await h.service.saveComparison('run-1', 'run-2')).toBe(0);
    expect(await h.noted()).toBe('passed');
    expect((await second(h, [{ build: 'build-43', failures: 3 }], { id: 'run-3', startedAt: FOUND + 2 * HOUR })).outcome).toBe('regression');
    await h.service.saveComparison('run-1', 'run-3');
    expect(await h.noted()).toBe('failed');
  });

  it.each<[string, Partial<RawObservation>[], Parameters<typeof second>[2], string]>([
    ['the check did not run', [{ component: 'other' }], {}, 'not-verified'],
    ['no attempts', [{ attempts: 0 }], {}, 'not-verified'],
    ['no evidence', [{ evidence: [] }], {}, 'not-verified'],
    ['only an opinion', [{ basis: 'opinion' }], {}, 'not-verified'],
    ['missing route', [{ url: '/new-checkout' }], {}, 'not-verified'],
    ['page listed as blocked', [{}], { facts: { coverage: [{ area: 'route', name: '/checkout', outcome: 'blocked', reason: 'Sign-in page' }] } }, 'not-verified'],
    ['build not confirmed', [{}], { conditions: { buildConfirmed: false } }, 'not-verified'],
    ['conditions not recorded', [{}], { conditions: null }, 'changed-baseline'],
    ['build not known', [{ build: 'unknown' }], {}, 'changed-baseline'],
    ['two builds in one run', [{}, { build: 'build-43' }], {}, 'changed-baseline'],
    ['other viewport', [{ viewport: { width: 1280, height: 800 } }], {}, 'changed-baseline'],
    ['other user state', [{ userState: 'anonymous' }], {}, 'changed-baseline'],
    ['other locale', [{ locale: 'fr-FR' }], {}, 'changed-baseline'],
    ['other audience', [{ audience: { label: 'staff', reach: 'few' } }], {}, 'changed-baseline'],
    ['other environment', [{}], { conditions: { environment: 'production' } }, 'changed-baseline'],
    ['other address', [{}], { conditions: { origin: 'https://preview.example.test' } }, 'changed-baseline'],
    ['other test version', [{}], { conditions: { testVersion: 't2' } }, 'changed-baseline'],
    ['other version of the audience', [{}], { conditions: { audienceVersion: '3' } }, 'changed-baseline'],
    ['only a pass from before the run', [{ observedAt: FOUND + 5000 }], {}, 'not-verified'],
    ['a pass carried from a different run despite a fresh timestamp', [{ runId: 'other-run' }], {}, 'not-verified'],
    ['a pass timestamped after the end', [{ observedAt: FOUND + HOUR + 70_000 }], {}, 'not-verified'],
    ['a failure carried from another run is not a new regression', [{}, { runId: 'other-run', failures: 3 }], {}, 'fixed'],
    ['a pass, and a failure with a wrong time', [{}, { failures: 3, observedAt: FOUND + 5000 }], {}, 'not-verified'],
    ['only a failure timestamped after the end', [{ failures: 3, observedAt: FOUND + HOUR + 70_000 }], {}, 'not-verified'],
    ['same build', [{ build: 'build-41' }], {}, 'unable-to-reproduce'],
    ['a mix', [{ failures: 1 }], {}, 'flaky'],
    ['one pass', [{ attempts: 1 }], {}, 'not-verified'],
  ])('%s', async (_name, observations, over, outcome) => {
    const h = await retestHarness();
    expect((await second(h, observations, over)).outcome).toBe(outcome);
  });

  it('is not fixed when records of the later run were left out', async () => {
    const [before, after] = [await savedRun('run-1', FOUND, [{}]), await savedRun('run-2', FOUND + HOUR, [{ build: 'build-42', failures: 0 }])];
    const outcome = (leftOut: number) => compareRuns({ run: before, conditions: CONDITIONS }, { run: { ...after, leftOut }, conditions: CONDITIONS }, []).rows[0]!.outcome;
    expect([outcome(0), outcome(1)]).toEqual(['fixed', 'not-verified']);
  });

  it('cannot fix a journey from another step, or a stale failure from another run', async () => {
    const journey = { id: 'delivery', version: 1, digest: 'abc123ef'.repeat(4), step: 'receipt' };
    const before = await savedRun('run-1', FOUND, [{ journey }]);
    const after = await savedRun('run-2', FOUND + HOUR, [{ journey: { ...journey, step: 'navigation' }, build: 'build-42', failures: 0 },
      { journey, build: 'build-42', failures: 3, runId: 'other-run', failureCondition: 'A new defect' }]);
    const result = compareRuns({ run: before, conditions: CONDITIONS }, { run: after, conditions: CONDITIONS }, []);
    expect(result.rows).toMatchObject([{ outcome: 'not-verified', conditions: [{ passes: 0, failures: 0, evidence: [] }] }]);
    expect(result.added).toEqual([]);
  });

  it.each<[string, Partial<RawObservation>]>([
    ['before the run', { observedAt: FOUND - 5000 }],
    ['after the end of the run', { observedAt: FOUND + 70_000 }],
    ['in another run', { runId: 'run-0' }],
  ])('keeps a finding that failed %s, undecided, and does not list it as new', async (_name, over) => {
    const before = await savedRun('run-1', FOUND, [over]);
    for (const failures of [0, 3]) {
      const after = await savedRun('run-2', FOUND + HOUR, [{ build: 'build-42', failures }]);
      const result = compareRuns({ run: before, conditions: CONDITIONS }, { run: after, conditions: CONDITIONS }, []);
      expect(result.rows).toMatchObject([{ outcome: 'not-verified', reason: PROBLEMS.misattributed }]);
      expect(result.added).toEqual([]);
    }
  });

  it('a misdated failure does not hide one seen in the run', async () => {
    const before = await savedRun('run-1', FOUND, [{}]);
    const after = await savedRun('run-2', FOUND + HOUR, [{ build: 'build-42' }, { build: 'build-42', observedAt: FOUND + 5000 }]);
    const result = compareRuns({ run: before, conditions: CONDITIONS }, { run: after, conditions: CONDITIONS }, []);
    expect(result.rows[0]).toMatchObject({ outcome: 'still-failing', conditions: [{ failures: 3 }] });
  });

  it('does not use a newer same-build failure to classify an older saved comparison', async () => {
    const h = await retestHarness();
    await second(h, [{}]);
    await second(h, [{ failures: 3 }], { id: 'run-3', startedAt: FOUND + 2 * HOUR });
    expect(await h.service.saveComparison('run-1', 'run-3')).toBe(1);
    expect((await h.service.compare('run-1', 'run-2')).rows[0]?.outcome).toBe('fixed');
  });

  it('refuses an earlier run, and one of another project', async () => {
    const h = await retestHarness();
    await expect(second(h, [{}], { startedAt: FOUND - HOUR })).rejects.toThrow('after the first one');
    await expect(h.service.compare('run-1', 'run-1')).rejects.toThrow('after the first one');
    await expect(second(h, [{ projectKey: OTHER }], { id: 'run-3' })).rejects.toThrow('same project');
  });

  it('an old comparison does not hide a newer failure', async () => {
    const h = await retestHarness();
    await second(h, [{}]);
    await second(h, [{ build: 'build-43', failures: 3 }], { id: 'run-3', startedAt: FOUND + 2 * HOUR });
    await h.service.saveComparison('run-1', 'run-2');
    expect(await h.noted()).toBeUndefined();
    expect(await h.service.latest(PROJECT, h.fingerprint)).toBeUndefined();
  });

  it('a report imported after the comparison shows its later failure', async () => {
    const h = await retestHarness();
    await second(h, [{}]);
    await h.service.saveComparison('run-1', 'run-2');
    await h.runs.saveRun(await savedRun('run-3', FOUND + 2 * HOUR, [{ build: 'build-43', failures: 3 }]));
    const { buildReport } = await import('../../src/qa/report/view');
    const { run, annotations } = await h.runs.getRun('run-3');
    expect(RETEST_LABELS[buildReport(run, annotations).findings[0]!.retest.status]).toBe('Failed');
  });

  it('says when a report is gone, and keeps the result', async () => {
    const h = await retestHarness();
    await second(h, [{ failures: 3 }]);
    await h.service.saveComparison('run-1', 'run-2');
    await h.runs.deleteRun('run-1');
    expect((await h.service.detail('run-2')).findings[0]!.history).toMatchObject([{ outcome: 'still-failing', missingRuns: ['run-1'] }]);
    await expect(h.service.compare('run-1', 'run-2')).rejects.toThrow('not saved here any more');
  });
});

describe('projects', () => {
  it('two projects never mix', async () => {
    const h = await retestHarness();
    await h.runs.saveRun(await savedRun('other-1', FOUND, [{ projectKey: OTHER, build: 'build-41' }]));
    await h.service.saveConditions('other-1', { ...CONDITIONS, origin: 'https://other.example.test' });
    await h.service.saveProject('other-1', { ...SETUP, name: 'Another shop', origin: 'https://other.example.test' });
    const other = (await h.service.detail('other-1')).findings[0]!.fingerprint;
    expect(other).not.toBe(h.fingerprint);
    h.site.build = 'build-42';
    for (const projectKey of [PROJECT, OTHER]) {
      expect(await h.service.buildNotified({ projectKey, build: 'build-42' })).toMatchObject({ status: 'started' });
      await h.service.idle();
    }
    expect(h.requests.map((r) => [r.origin, r.item.fingerprint])).toEqual([[ORIGIN, h.fingerprint], ['https://other.example.test', other]]);
    expect((await h.store.history(PROJECT)).map((e) => e.fingerprint)).toEqual([h.fingerprint]);
    expect((await h.store.history(OTHER)).map((e) => e.fingerprint)).toEqual([other]);
    await expect(h.service.plan({ runId: 'run-1', fingerprint: other, build: 'build-43' })).rejects.toThrow('of this run');
    const rows = await h.service.portfolio();
    expect(rows.map((r) => [r.name, r.runId, r.defects, r.retests])).toEqual([['Another shop', 'other-1', 1, { fixed: 1 }], ['Synthetic shop', 'run-1', 1, { fixed: 1 }]]);
  });

  it('shows every count with its total, and a trend only for the same plan and conditions', async () => {
    const h = await retestHarness([{}, { component: 'menu', title: 'Menu stays closed', impact: { blocksCriticalPath: false, accessibilityBarrier: false } }]);
    const coverage = [{ area: 'route' as const, name: '/checkout', outcome: 'tested' as const }, { area: 'journey' as const, name: 'Buy an item', outcome: 'blocked' as const, reason: 'Sign-in page' }];
    await h.runs.saveRun(await savedRun('run-2', FOUND + HOUR, [{ build: 'build-42' }], { coverage }));
    expect((await h.service.portfolio())[0]).toMatchObject({ runId: 'run-1', laterRuns: 1, comparable: true });
    await h.service.saveConditions('run-2', CONDITIONS);
    const [row] = await h.service.portfolio();
    expect(row).toMatchObject({ runId: 'run-2', coverage: { planned: 2, tested: 1, blocked: 1, notRun: 0, unsupported: 0 }, defects: 1, blockers: 1, topBlockers: ['Order is lost after saving'], notRetested: 1, trend: { runId: 'run-1', tested: 2, defects: 2 } });
    await h.service.saveConditions('run-2', { ...CONDITIONS, testVersion: 't2' });
    expect((await h.service.portfolio())[0]!.trend).toBeUndefined();
    await h.runs.saveRun(await savedRun('run-3', FOUND + 2 * HOUR, [{ build: 'build-43' }], { coverage: coverage.slice(0, 1) }));
    await h.service.saveConditions('run-3', CONDITIONS);
    expect((await h.service.portfolio())[0]).toMatchObject({ runId: 'run-3' });
    expect((await h.service.portfolio())[0]!.trend).toBeUndefined();
  });

  it('refuses a setup that is not exact', async () => {
    const h = await retestHarness();
    for (const over of [{ origin: 'https://*.example.test' }, { origin: 'https://www.linkedin.com' }, { origin: `${ORIGIN}/app` }, { name: '' }, { marker: 'build"]' }, { checksPerRun: 0 }, { checksPerRun: 51 }, { runsPerDay: 25 }, { everyHours: 0.5 }, { testVersion: '' }]) await expect(h.service.saveProject('run-1', { ...SETUP, ...over })).rejects.toThrow();
    await expect(h.service.saveConditions('run-1', { ...CONDITIONS, locale: 'English' })).rejects.toThrow('language tag');
  });
});
