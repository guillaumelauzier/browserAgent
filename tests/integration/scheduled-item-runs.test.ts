import { describe, expect, it, vi } from 'vitest';
import { WriteRejected } from '../../src/recovery';
import { driveRun, READ_LIMITS, ReadScheduler, scheduledPorts, type ScheduledPorts } from '../../src/scheduling';
import { AgentError } from '../../src/shared/types/results';
import { ACCOUNT, Harness, never, page, plan, ports, sheetRow, tick, type Item, type Payload } from '../itemRunFixtures';
import { FakeAccess, FakeSessionArea, FakeTabs, scope } from '../readSchedulerFixtures';
import { audit, PAGES, REPORTS } from '../siteAuditFixture';

const access = { scope: scope('project-a', { account: ACCOUNT }), grant: 'run-1', url: (i: Item) => (i.kind === 'read' ? i.destination : 'https://sheet.example.test/') };

/** An item run behind a scheduler. `restart` makes a new worker over the same storage, browser and world. */
function setup(over: Partial<ScheduledPorts<Payload>> = {}, { realTime = false, timeoutMs = 5_000 } = {}) {
  const h = new Harness();
  if (realTime) {
    h.clock.now = () => Date.now();
    h.clock.sleep = async (ms) => {
      h.clock.slept.push(ms);
      await wait(ms);
    };
  }
  const grants = new FakeAccess();
  const tabs = new FakeTabs();
  const area = new FakeSessionArea();
  const worker = async (items: Item[], more: Partial<ScheduledPorts<Payload>> = {}, holder?: string) => {
    const scheduler = new ReadScheduler({ authorize: grants.authorize, tabs, tabLedger: area, now: h.clock.now, timeoutMs });
    const run = await h.open(plan(items), { ports: scheduledPorts<Payload>({ ...ports(h.world), ...over, ...more } as ScheduledPorts<Payload>, scheduler, access), ...(holder && { holder }) });
    return { scheduler, run, drive: () => driveRun(run, scheduler, access, { now: h.clock.now, sleep: (ms) => h.clock.sleep(ms, new AbortController().signal) }) };
  };
  return { h, grants, tabs, area, worker };
}
const pages = (n: number) => Array.from({ length: n }, (_, i) => page(i + 1));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('item runs through the read scheduler', () => {
  it('reads run together within the bounds; dependent items keep their order; writes run one at a time', async () => {
    const log: string[] = [];
    let reading = 0;
    let peak = 0;
    let writing = 0;
    // Hold the first reads until all slots are observable. An IndexedDB turn
    // on a busy runner can take longer than the old 2 ms mock response.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const s = setup({
      read: async (i) => {
        peak = Math.max(peak, ++reading);
        await gate;
        reading--;
        log.push(i.id);
        return i.id;
      },
      write: async (i, ctx) => {
        expect(++writing).toBe(1);
        await wait(3);
        await ctx.submit(async (key) => s.h.world.apply(i, key));
        writing--;
        log.push(i.id);
      },
    });
    const items = [...pages(6), sheetRow('row-1', { after: ['page-1', 'page-6'] }), sheetRow('row-2', { after: ['row-1'] }), page(7, { after: ['row-2'] }), sheetRow('row-3')];
    const { drive } = await s.worker(items);
    const running = drive();
    try {
      await vi.waitFor(() => expect(reading).toBe(READ_LIMITS.perOrigin), { timeout: 2000, interval: 10 });
    } finally {
      release();
    }
    const report = await running;
    expect(report).toMatchObject({ status: 'completed', completedNow: 10, unresolved: [] });
    expect(peak).toBe(READ_LIMITS.perOrigin);
    const at = (id: string) => log.indexOf(id);
    expect(at('row-1')).toBeGreaterThan(Math.max(at('page-1'), at('page-6')));
    expect(at('row-2')).toBeGreaterThan(at('row-1'));
    expect(at('page-7')).toBeGreaterThan(at('row-2'));
    expect(s.h.world.effects).toHaveLength(3);
  });

  it('two runs of one scope share a read of the same page', async () => {
    const s = setup();
    const scheduler = new ReadScheduler({ authorize: s.grants.authorize });
    let reads = 0;
    // Hold the read until the second run has joined it: on a busy runner that
    // run can start later than any fixed response time.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const p = scheduledPorts<Payload>({ ...ports(s.h.world), read: async () => {
      reads++;
      await gate;
      return 'page';
    } }, scheduler, access);
    const [a, b] = [await s.h.open(plan([page(1)], { runId: 'a' }), { ports: p }), await s.h.open(plan([page(1)], { runId: 'b' }), { ports: p })];
    const running = Promise.all([driveRun(a, scheduler, access), driveRun(b, scheduler, { ...access, grant: 'run-2' })]);
    try {
      await vi.waitFor(() => expect(scheduler.stats().joined).toBe(1), { timeout: 2000, interval: 10 });
    } finally {
      release();
    }
    await running;
    expect([a.item('page-1')!.result, b.item('page-1')!.result]).toEqual(['page', 'page']);
    expect(reads).toBe(1);
  });

  it('a 429 with Retry-After holds the run back once, and every page is read in the end', async () => {
    const started: number[] = [];
    let refusedAt = 0;
    const s = setup({
      read: async (i) => {
        started.push(Date.now());
        if (i.id === 'page-2' && !refusedAt) {
          refusedAt = Date.now();
          throw new AgentError('DATA_SOURCE_ERROR', 'Too many requests.', true, { status: 429, retryAfterMs: 150 });
        }
        return i.id;
      },
    }, { realTime: true });
    const { drive } = await s.worker(pages(8));
    expect(await drive()).toMatchObject({ status: 'completed', completedNow: 8 });
    expect(started).toHaveLength(9);
    // Only the reads that started together with the refused one came before the wait was over.
    expect(started.filter((t) => t < refusedAt + 150).length).toBeLessThanOrEqual(READ_LIMITS.perOrigin);
  });

  it('a long Retry-After is returned to the caller for an alarm', async () => {
    const s = setup({ read: async () => Promise.reject(new AgentError('DATA_SOURCE_ERROR', 'Too many requests.', true, { status: 429, retryAfterMs: 600_000 })) });
    const { drive, scheduler } = await s.worker(pages(5));
    const t0 = s.h.clock.t;
    const report = await drive();
    expect(report.status).toBe('running');
    expect(report.nextAttemptAt).toBe(t0 + 600_000);
    expect(s.h.clock.slept).toEqual([]);
    expect(scheduler.stats().started).toBeLessThanOrEqual(READ_LIMITS.perOrigin);
  });

  it('authorization revoked in the middle: nothing more is read or written, and the run waits for a person', async () => {
    let over = false;
    const s = setup({
      read: async (i) => {
        s.h.world.reads.push(i.id);
        await wait(2);
        if (!over && s.h.world.reads.length >= 5) s.grants.revoked.add('run-1');
        return 'secret';
      },
    });
    const { run, drive } = await s.worker([...pages(20), sheetRow('row-1')]);
    // The write is ready at once, so it may land before the authorization goes.
    const report = await drive();
    expect(report).toMatchObject({ status: 'handoff', handoff: { kind: 'permission' } });
    const read = s.h.world.reads.length;
    expect(read).toBeLessThanOrEqual(5 + READ_LIMITS.perOrigin);
    // Results that came back after the revocation were not stored.
    const stored = pages(20).filter((p) => run.item(p.id)!.result === 'secret').length;
    expect(stored).toBeLessThan(read);
    over = true;
    s.grants.revoked.clear();
    await run.resume();
    expect(await drive()).toMatchObject({ status: 'completed' });
    expect(s.h.world.count('sheet:example/row-1')).toBe(1);
  });

  it('authorization revoked while a write waited for its approval: nothing is sent', async () => {
    const s = setup({
      write: async (i, ctx) => {
        await wait(2);
        s.grants.revoked.add('run-1');
        await ctx.submit(async (key) => s.h.world.apply(i, key));
      },
    });
    const { run, drive } = await s.worker([sheetRow('row-1')]);
    expect(await drive()).toMatchObject({ status: 'handoff' });
    expect(s.h.world.effects).toEqual([]);
    expect(run.item('row-1')).toMatchObject({ state: 'pending' });
    expect(run.item('row-1')!.intent).toBeUndefined();
  });

  it('a slow page is tried again and does not hold back the others', async () => {
    const seen = new Map<string, number>();
    const s = setup({
      read: async (i, ctx) => {
        seen.set(i.id, (seen.get(i.id) ?? 0) + 1);
        await ctx.tab();
        if (i.id === 'page-1' && seen.get(i.id) === 1) return never();
        return i.id;
      },
    }, { timeoutMs: 40 });
    const { drive } = await s.worker(pages(10));
    const report = await drive();
    expect(report.status).toBe('completed');
    expect([...seen.values()].reduce((a, b) => a + b)).toBe(11);
    expect(s.tabs.open_.size).toBe(0);
  });

  it('cancelling the run stops its waiting reads and closes its tabs', async () => {
    const s = setup({
      read: async (i, ctx) => {
        s.h.world.reads.push(i.id);
        await ctx.tab();
        return never();
      },
    });
    const { run, drive, scheduler } = await s.worker([...pages(10), sheetRow('row-1', { after: ['page-1'] })]);
    const done = drive();
    await tick();
    await run.cancel();
    expect(await done).toMatchObject({ status: 'cancelled' });
    expect(s.h.world.reads).toHaveLength(READ_LIMITS.perOrigin);
    expect(s.h.world.effects).toEqual([]);
    expect(s.tabs.open_.size).toBe(0);
    expect(scheduler.stats()).toMatchObject({ queued: 0, running: 0 });
  });

  it('stopping the scheduler pauses the run without using up attempts; it can go on later', async () => {
    let hang = true;
    const s = setup({
      read: async (i, ctx) => {
        await ctx.tab();
        return hang ? never() : i.id;
      },
    });
    const { run, drive, scheduler } = await s.worker(pages(6));
    const done = drive();
    await tick();
    scheduler.stop('project-a');
    expect(await done).toMatchObject({ status: 'paused', pauseReason: 'person' });
    expect(run.item('page-1')!.attempts).toMatchObject([{ outcome: 'not_performed' }]);
    expect(run.item('page-1')!.uncounted).toBe(1);
    expect(await drive()).toMatchObject({ status: 'paused' });
    hang = false;
    scheduler.resume('project-a');
    await run.resume();
    expect(await drive()).toMatchObject({ status: 'completed' });
  });

  it('worker stopped in the middle of parallel reads and a write: finished pages are not read again, nothing is written twice, old tabs are closed', async () => {
    const s = setup();
    const reads: string[] = [];
    let dead = false;
    const items = [...pages(12), sheetRow('row-1', { after: ['page-1'] }), sheetRow('row-2', { after: ['page-12'] })];
    const first = await s.worker(items, {
      read: async (i, ctx) => {
        if (dead) return never();
        reads.push(i.id);
        await ctx.tab();
        if (reads.length > 7) return never();
        return i.id;
      },
      write: async (i, ctx) => void (await ctx.submit(async (key) => {
        s.h.world.apply(i, key);
        dead = true;
        return never(); // it landed, and the worker never learned it
      })),
    });
    void first.drive().catch(() => undefined);
    await tick(200);
    dead = true;
    const settled = pages(12).filter((p) => first.run.item(p.id)!.state === 'confirmed').map((p) => p.id);
    expect(settled.length).toBeGreaterThan(2);
    expect(s.tabs.open_.size).toBeGreaterThan(0);
    const user = await s.tabs.open(scope('user'));

    const again: string[] = [];
    const second = await s.worker(items, { read: async (i, ctx) => {
      again.push(i.id);
      await ctx.tab();
      return i.id;
    } });
    expect(second.run.status).toBe('paused');
    await second.run.resume();
    expect(await second.drive()).toMatchObject({ status: 'completed', skippedAlreadyDone: settled.length });
    expect(again.sort()).toEqual(pages(12).map((p) => p.id).filter((id) => !settled.includes(id)).sort());
    expect(s.h.world.count('sheet:example/row-1')).toBe(1);
    expect(s.h.world.count('sheet:example/row-2')).toBe(1);
    expect([...s.tabs.open_.keys()]).toEqual([user]);
  });

  it('a refused write is retried by the run, still one at a time', async () => {
    let refused = 0;
    const s = setup({
      write: async (i, ctx) => void (await ctx.submit(async (key) => {
        if (i.id === 'row-1' && refused++ === 0) throw new WriteRejected('busy', true, 1_000);
        return s.h.world.apply(i, key);
      })),
    });
    const { drive } = await s.worker([sheetRow('row-1'), sheetRow('row-2')]);
    expect(await drive()).toMatchObject({ status: 'completed' });
    expect(s.h.world.effects).toHaveLength(2);
  });
});

describe('controlled 100-page site', () => {
  it('gives the results of the sequential run with one request per page, one action per report and bounded tabs', async () => {
    const h = new Harness();
    const one = await audit('sequential', h.repo(), { scale: 0.1 });
    const many = await audit('scheduled', h.repo(), { scale: 0.1, together: READ_LIMITS.perOrigin });
    expect(many.results).toEqual({ ...(one.results as object) });
    for (const m of [one, many]) {
      expect(m).toMatchObject({ status: 'completed', requests: PAGES, uniquePages: PAGES, actions: REPORTS, duplicateActions: 0, actionsAtOnce: 1, tabsLeft: 0 });
    }
    expect(one).toMatchObject({ peakTabs: 1, peakRequestsAtOnce: 1 });
    expect(many.peakTabs).toBe(READ_LIMITS.perOrigin);
    expect(many.tabsOpened).toBe(READ_LIMITS.perOrigin);
    expect(many.peakRequestsAtOnce).toBe(READ_LIMITS.perOrigin);
  });
});
