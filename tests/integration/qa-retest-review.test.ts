/** #357: what the service does with the runner's opinion of a plan. Synthetic runner, no browser. */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { ReplayItem, ReplayReview, ReplayRunner } from '../../src/qa/retest/runner';
import { PROJECT } from '../fixtures/qa/observations';
import { retestHarness, type RetestHarness } from '../fixtures/qa/retestHarness';

const phone = {};
const laptop = { viewport: { width: 1280, height: 800 } };
const other = { component: 'menu', rule: 'opens', failureCondition: 'The menu stays closed', title: 'Menu stays closed' };

const using = (h: RetestHarness, over: Partial<ReplayRunner>, runMs?: number) => h.start({ runner: { ...h.runner, ...over }, ...(runMs && { runMs }) });
const saying = (say: (i: ReplayItem) => string | undefined, more: Partial<ReplayReview> = {}): Partial<ReplayRunner> => ({ review: async (_p, items) => ({ refused: items.map(say), ...more }) });

describe('the plan', () => {
  it('names a finding that cannot be replayed with its reason, and does not start it', async () => {
    const h = await retestHarness();
    const s = using(h, saying(() => 'Synthetic reason.'));
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    const p = await s.plan(input);
    expect(p).toMatchObject({ items: [], cut: 1, blocked: 'This finding cannot be replayed. Synthetic reason.', leftOut: [{ fingerprint: h.fingerprint, why: 'not-replayable', reason: 'Synthetic reason.' }] });
    await expect(s.start(input, p.digest)).rejects.toThrow('cannot be replayed');
    await expect(s.start({ runId: 'run-1', build: 'build-42' }, (await s.plan({ runId: 'run-1', build: 'build-42' })).digest)).rejects.toThrow('No finding of this run can be replayed');
    await expect(s.buildNotified({ projectKey: PROJECT, build: 'build-42' })).rejects.toThrow('can be replayed');
    expect([h.requests, await h.store.runs(), await h.store.history(PROJECT)]).toEqual([[], [], []]);
  });

  it('is not started for a related finding when the chosen one cannot be replayed', async () => {
    const h = await retestHarness([phone, other]);
    const s = using(h, saying((i) => (i.fingerprint === h.fingerprint ? 'Synthetic reason.' : undefined)));
    const p = await s.plan({ runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' });
    expect(p.items).toHaveLength(1);
    expect(p.blocked).toContain('This finding cannot be replayed');
    // Asked for all findings, the other one runs and the first is reported.
    const all = await s.plan({ runId: 'run-1', build: 'build-42' });
    expect(all).toMatchObject({ items: [{ component: 'menu' }], leftOut: [{ why: 'not-replayable' }] });
    expect(all.blocked).toBeUndefined();
  });

  it('a condition that cannot be replayed keeps the finding from being fixed', async () => {
    const h = await retestHarness([phone, laptop]);
    const s = using(h, saying((i) => (i.before.viewport === '1280x800' ? 'Synthetic reason.' : undefined)));
    expect(await h.retest('build-42', 'P', s)).toMatchObject({ outcome: 'not-verified', reason: 'Not every condition in which it failed was replayed.' });
    expect(h.requests).toHaveLength(1);
  });

  it.each<[string, Partial<ReplayReview>, string]>([
    ['the setup', { problem: 'Synthetic problem.' }, 'Synthetic problem.'],
    ['the page limit of the project', { limits: { pages: 1, ms: 60_000 } }, 'opens 2 pages, and the project allows 1'],
  ])('%s can stop every trigger', async (_n, more, why) => {
    const h = await retestHarness();
    const s = using(h, saying(() => undefined, more));
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    const p = await s.plan(input);
    expect(p.blocked).toContain(why);
    await expect(s.start(input, p.digest)).rejects.toThrow(why);
    await expect(s.buildNotified({ projectKey: PROJECT, build: 'build-42' })).rejects.toThrow(why);
    expect(h.requests).toEqual([]);
  });
});

describe('the browser', () => {
  it('is not used while other work holds it, and no look is spent', async () => {
    const h = await retestHarness([phone], { everyHours: 6 });
    let busy: string | undefined = 'An agent task is running.';
    const s = using(h, { busy: () => busy });
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    await expect(s.start(input, (await s.plan(input)).digest)).rejects.toThrow('An agent task is running.');
    await s.lookForBuilds();
    expect([h.looks, h.requests, await h.store.runs()]).toEqual([[], [], []]);
    busy = undefined;
    await s.lookForBuilds();
    expect(h.looks).toHaveLength(1);
  });

  it('is reported as taken for as long as the runner is at work', async () => {
    const h = await retestHarness();
    expect(h.service.activeLabel()).toBeUndefined();
    h.hold();
    const input = { runId: 'run-1', fingerprint: h.fingerprint, build: 'build-42' };
    await h.service.start(input, (await h.service.plan(input)).digest);
    await expect.poll(() => h.requests.length).toBe(1);
    expect(h.service.activeLabel()).toContain('A QA retest is running');
    h.gate.release();
    await h.service.idle();
    await expect.poll(() => h.service.activeLabel()).toBeUndefined();
  });

  it('is left when the time limit of the project is over', async () => {
    const h = await retestHarness();
    const s = using(h, { ...saying(() => undefined, { limits: { pages: 10, ms: 20 } }), replay: () => new Promise(() => undefined) });
    expect(await h.retest('build-42', 'P', s)).toMatchObject({ outcome: 'not-verified', reason: 'The run stopped before its end.' });
  });
});
