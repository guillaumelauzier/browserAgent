/** Capability runs in background tabs (#347): several pages at once through the read scheduler. Synthetic projects and pages. */
import { beforeEach, describe, expect, it } from 'vitest';
import { READ_LIMITS } from '../../src/scheduling';
import { AgentError } from '../../src/shared/types/results';
import { over, world, type World } from '../capabilityFixtures';
import { codeOf } from '../projectFixtures';

let w: World;
beforeEach(async () => {
  w = await world();
  await w.edit('alpha', { limits: { maxPages: 20, maxActions: 60, maxMinutes: 30, maxModelCalls: 0 } });
});
const BG = { watchSeconds: 2, background: true };
const PATHS = ['/', '/a', '/b', '/c', '/d'];
const never = () => new Promise<void>(() => undefined);
const begin = async (paths = PATHS, settings: unknown = BG) => {
  const { ref } = await w.review(paths, 'alpha', settings);
  await w.runs.start(ref, 1);
  return ref.planId;
};
const allClosed = () => expect([...w.bg.closed].sort()).toEqual([...w.bg.opened].sort());
const sorted = (xs: string[]) => [...xs].sort();

describe('several pages at once', () => {
  it('checks each page once within the limit, leaves the open tab alone and closes its own', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    for (const p of PATHS) w.pages[p] = { gate };
    const before = w.tabs.tabs.get(1)!.url;
    const id = await begin();
    const busy = await w.until(id, (v) => v.items.filter((i) => i.state === 'running').length === READ_LIMITS.perOrigin && w.visits.length === READ_LIMITS.perOrigin);
    expect(busy.background).toEqual({ running: 3, waiting: 2 });
    open();
    const done = await w.until(id, over);
    expect(done).toMatchObject({ status: 'finished' });
    expect(done.background).toBeUndefined();
    expect(sorted(w.visits)).toEqual(sorted(PATHS.map((p) => w.site('alpha', p))));
    expect(w.bg.most).toBe(READ_LIMITS.perOrigin);
    expect(w.tabs.tabs.get(1)!.url).toBe(before);
    allClosed();
    expect((await w.service.plans(w.ids.alpha)).find((p) => p.id === id)).toMatchObject({ status: 'finished', tabIds: [] });
  });

  it('finds the same as one page after the other', async () => {
    Object.assign(w.pages, { '/a': { failed: ['/app.js'] }, '/b': { status: 404 } });
    const one = await w.until(await begin(PATHS, { watchSeconds: 2 }), over);
    const many = await w.until(await begin(), over);
    const titles = (v: typeof one) => [v.defects, v.hypotheses, v.untested].map((l) => l.map((f) => f.title).sort());
    expect(one.defects.length).toBeGreaterThan(0);
    expect(titles(many)).toEqual(titles(one));
  });

  it('says in the plan what a background tab cannot show, and is refused without a tab host', async () => {
    const r = await w.review(['/'], 'alpha', BG);
    expect(r.plan.steps.join(' ')).toMatch(/at most 3 at once per site.*A background tab is not drawn/s);
    expect((await w.review(['/'])).plan.steps[0]).toMatch(/chosen tab/);
    const none = w.create({ background: undefined });
    expect(await codeOf(w.review(['/'], 'alpha', BG, none))).toMatch(/INVALID_STATE/);
    expect(await codeOf(w.review(['/'], 'alpha', { ...BG, background: 'yes' }))).toMatch(/INVALID/);
  });
});

describe('trouble', () => {
  it('waits when the site limits requests, then finishes', async () => {
    w.pages['/a'] = { status: 429 };
    const execute = w.smoke.execute;
    w.smoke.execute = async (action, run) => {
      if (w.visits.filter((u) => u.endsWith('/a')).length) w.pages['/a'] = { status: 200 };
      return execute(action, run);
    };
    const id = await begin();
    expect(await w.until(id, over)).toMatchObject({ status: 'finished' });
    expect(w.visits.filter((u) => u.endsWith('/a'))).toHaveLength(2);
    allClosed();
  });

  it('a closed background tab costs only its own page, which is tried again in another tab', async () => {
    w.pages['/a'] = { errors: [new AgentError('TAB_NOT_FOUND', 'No such tab.', true)] };
    const id = await begin();
    const done = await w.until(id, over);
    expect(done).toMatchObject({ status: 'finished' });
    expect(done.items.every((i) => i.state === 'completed')).toBe(true);
    expect(w.visits.filter((u) => u.endsWith('/a'))).toHaveLength(2);
    allClosed();
  });

  it('pause closes the tabs, resume goes on with the open pages', async () => {
    for (const p of ['/a', '/b', '/c', '/d']) w.pages[p] = { gate: never() };
    const id = await begin();
    await w.until(id, (v) => v.items[0]!.state === 'completed' && w.visits.length >= 3);
    await w.runs.pause(id);
    expect(await w.get(id)).toMatchObject({ status: 'paused' });
    allClosed();
    for (const p of PATHS) delete w.pages[p];
    await w.runs.resume(id);
    expect(await w.until(id, over)).toMatchObject({ status: 'finished' });
    expect(w.visits.filter((u) => u === w.site('alpha', '/'))).toHaveLength(1);
    allClosed();
  });

  it('pause does not wait for a retry that is due later', async () => {
    w.pages['/a'] = { status: 429 };
    // Real sleeping, and a clock that stands still: the retry never comes due by itself.
    const runs = w.create({ runOptions: { random: () => 0 } });
    const { ref } = await w.review(['/', '/a'], 'alpha', BG, runs);
    await runs.start(ref, 1);
    await w.until(ref.planId, (v) => v.status === 'waiting', runs);
    const before = performance.now();
    await runs.pause(ref.planId);
    expect(performance.now() - before).toBeLessThan(1_000);
    expect(await w.get(ref.planId, runs)).toMatchObject({ status: 'paused' });
  });

  it('stop ends every page and closes every tab', async () => {
    for (const p of PATHS) w.pages[p] = { gate: never() };
    const id = await begin();
    await w.until(id, () => w.visits.length === 3);
    await w.runs.cancel(id);
    expect(await w.get(id)).toMatchObject({ status: 'stopped' });
    expect(w.visits).toHaveLength(3);
    allClosed();
  });

  it('a revoked project ends the run: no other page is opened and no result is kept', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    for (const p of PATHS) w.pages[p] = { gate };
    const id = await begin();
    await w.until(id, () => w.visits.length === 3);
    await w.service.end(id, 'cancelled');
    open();
    const v = await w.until(id, over);
    expect(v.status).toBe('stopped');
    expect(v.items.some((i) => i.state === 'completed')).toBe(false);
    expect(w.visits).toHaveLength(3);
    allClosed();
  });
});

describe('restart', () => {
  it('a new worker closes the tabs left open and does not repeat finished pages', async () => {
    for (const p of ['/a', '/b', '/c', '/d']) w.pages[p] = { gate: never() };
    const id = await begin();
    await w.until(id, (v) => v.items[0]!.state === 'completed' && w.visits.length >= 4);
    const left = w.bg.opened.filter((t) => !w.bg.closed.includes(t));
    expect(left.length).toBeGreaterThan(0);
    for (const p of PATHS) delete w.pages[p];
    const next = w.create();
    await next.wake();
    expect(await w.until(id, over, next)).toMatchObject({ status: 'finished' });
    expect(w.bg.closed).toEqual(expect.arrayContaining(left));
    expect(w.visits.filter((u) => u === w.site('alpha', '/'))).toHaveLength(1);
  });

  it('after a browser restart the run ends and asks for a new review', async () => {
    for (const p of PATHS) w.pages[p] = { gate: never() };
    const id = await begin();
    await w.until(id, () => w.visits.length === 3);
    const next = w.create({ browserSession: async () => 'bs_2' });
    await next.wake();
    expect(await w.get(id, next)).toMatchObject({ status: 'stopped', message: expect.stringMatching(/browser was restarted/i) });
    expect(w.visits).toHaveLength(3);
  });
});
