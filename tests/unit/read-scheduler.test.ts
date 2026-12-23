import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monitorPressure, pressureOf, READ_LIMITS, ReadScheduler, type Pressure, type ReadLimits, type ReadRequest } from '../../src/scheduling';
import type { ResourceSample } from '../../src/research/loop/resourceMonitor';
import { AgentError } from '../../src/shared/types/results';
import { FakeTabs, harness, manualRead, scope } from '../readSchedulerFixtures';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const flush = () => vi.advanceTimersByTimeAsync(0);
const limited = (retryAfterMs?: number) => new AgentError('DATA_SOURCE_ERROR', 'Too many requests.', true, { status: 429, ...(retryAfterMs !== undefined && { retryAfterMs }) });
const req = <T>(read: ReadRequest<T>['read'], over: Partial<ReadRequest<T>> = {}): ReadRequest<T> => ({ scope: scope(), grant: 'run-1', url: 'https://a.example.test/1', what: 'snapshot', read, ...over });
/** Settles into its value or its error, so that nothing is left unhandled. */
const outcome = <T>(p: Promise<T>) => {
  const o: { value?: T; error?: AgentError } = {};
  p.then((v) => (o.value = v), (e: AgentError) => (o.error = e));
  return o;
};
/** Reads that take `ms` each; records what runs together. */
function load(ms: number) {
  const seen = { total: 0, peak: 0, now: new Map<string, number>(), peaks: new Map<string, number>(), order: [] as string[] };
  const read = (...groups: string[]): ReadRequest<string>['read'] => async () => {
    seen.total++;
    seen.order.push(groups[0]!);
    for (const g of ['all', ...groups]) {
      seen.now.set(g, (seen.now.get(g) ?? 0) + 1);
      seen.peaks.set(g, Math.max(seen.peaks.get(g) ?? 0, seen.now.get(g)!));
    }
    await new Promise((r) => setTimeout(r, ms));
    for (const g of ['all', ...groups]) seen.now.set(g, seen.now.get(g)! - 1);
    return groups.join();
  };
  return { seen, read };
}

describe('bounds', () => {
  it('holds the overall, per-origin and per-project limits, and reads everything', async () => {
    const { scheduler } = harness();
    const { seen, read } = load(10);
    const all: Promise<string>[] = [];
    for (const p of ['p1', 'p2', 'p3']) for (const o of ['a', 'b', 'c']) for (let i = 0; i < 5; i++) all.push(scheduler.read(req(read(p, `origin-${o}`), { scope: scope(p), url: `https://${o}.example.test/${p}/${i}` })));
    expect(scheduler.stats()).toMatchObject({ running: 5, queued: 40, limit: 5 });
    await vi.runAllTimersAsync();
    expect(await Promise.all(all)).toHaveLength(45);
    expect(seen.total).toBe(45);
    expect(seen.peaks.get('all')).toBe(READ_LIMITS.global);
    for (const o of ['a', 'b', 'c']) expect(seen.peaks.get(`origin-${o}`)).toBeLessThanOrEqual(READ_LIMITS.perOrigin);
    for (const p of ['p1', 'p2', 'p3']) expect(seen.peaks.get(p)).toBeLessThanOrEqual(READ_LIMITS.perProject);
    expect(scheduler.stats()).toMatchObject({ running: 0, queued: 0, projects: {}, origins: {} });
  });

  it('one site gets at most perOrigin reads, one project at most perProject', async () => {
    const { scheduler } = harness();
    const { seen, read } = load(10);
    for (let i = 0; i < 12; i++) void scheduler.read(req(read('one'), { url: `https://a.example.test/${i}` }));
    await vi.runAllTimersAsync();
    expect(seen.peaks.get('all')).toBe(3);
    for (let i = 0; i < 12; i++) void scheduler.read(req(read('two'), { url: `https://s${i}.example.test/` }));
    await vi.runAllTimersAsync();
    expect(seen.peaks.get('two')).toBe(4);
  });

  it('limits can be lowered while it runs, never raised', async () => {
    let limits: Partial<ReadLimits> = { global: 50, perOrigin: 50, perProject: NaN };
    const { scheduler } = harness({ limits: () => limits });
    expect(scheduler.limits()).toEqual(READ_LIMITS);
    limits = { global: 2, perOrigin: 0 };
    expect(scheduler.limits()).toEqual({ global: 2, perOrigin: 1, perProject: 4 });
  });

  it('projects take turns: a large one does not hold back a small one', async () => {
    const { scheduler } = harness({ limits: () => ({ global: 1 }) });
    const { seen, read } = load(1);
    for (let i = 0; i < 20; i++) void scheduler.read(req(read('big'), { scope: scope('big'), url: `https://a.example.test/${i}` }));
    for (let i = 0; i < 3; i++) void scheduler.read(req(read('small'), { scope: scope('small'), url: `https://b.example.test/${i}` }));
    await vi.runAllTimersAsync();
    expect(seen.order.slice(0, 7)).toEqual(['big', 'small', 'big', 'small', 'big', 'small', 'big']);
  });

  it('a slow site keeps only its own places', async () => {
    const { scheduler } = harness();
    const slow = Array.from({ length: 6 }, (_, i) => outcome(scheduler.read(req(() => new Promise(() => undefined), { url: `https://slow.example.test/${i}` }))));
    const fast = Array.from({ length: 10 }, (_, i) => outcome(scheduler.read(req(load(10).read('fast'), { scope: scope('other'), url: `https://fast.example.test/${i}` }))));
    await vi.advanceTimersByTimeAsync(100);
    expect(fast.every((o) => o.value === 'fast')).toBe(true);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(slow.map((o) => o.error?.code)).toEqual(Array(6).fill('TIMEOUT'));
    expect(scheduler.stats().running).toBe(0);
  });

  it('refuses more waiting reads than the queue holds', async () => {
    const { scheduler } = harness();
    const never = () => new Promise(() => undefined);
    const all = Array.from({ length: 1_005 }, (_, i) => outcome(scheduler.read(req(never, { url: `https://a.example.test/${i}` }))));
    await flush();
    expect(all.filter((o) => o.error)).toHaveLength(2);
    expect(all.at(-1)!.error).toMatchObject({ retryable: true, details: { kind: 'queue_full' } });
  });

  it.each([
    ['https://chatgpt.com/c/synthetic-1', /research loop/],
    ['https://www.linkedin.com/in/synthetic-person', /manually/],
    ['https://sheets.googleapis.com/v4/spreadsheets/x', /own scheduler/],
    ['chrome://settings', /cannot be read/],
    ['file:///etc/hosts', /cannot be read/],
  ])('refuses %s, which has its own order and limits or cannot be read', async (url, why) => {
    const { scheduler, access } = harness();
    const read = vi.fn();
    await expect(scheduler.read(req(read, { url }))).rejects.toThrow(why);
    expect(read).not.toHaveBeenCalled();
    expect(access.asked).toEqual([]);
  });
});

describe('memory pressure', () => {
  it('goes down to one read and no idle tabs, and back up', async () => {
    let pressure: Pressure = 'normal';
    const { scheduler, tabs } = harness({ pressure: () => pressure });
    const { seen, read } = load(10);
    const withTab: ReadRequest<string>['read'] = async (ctx) => {
      await ctx.tab();
      return read('x')(ctx);
    };
    const go = (n: number) => Array.from({ length: n }, (_, i) => scheduler.read(req(withTab, { url: `https://a.example.test/${seen.total}-${i}` })));
    go(6);
    await vi.advanceTimersByTimeAsync(15);
    expect(seen.peaks.get('all')).toBe(3);
    pressure = 'high';
    await vi.advanceTimersByTimeAsync(20);
    seen.peaks.clear();
    const slow = go(3);
    await vi.advanceTimersByTimeAsync(5);
    expect(scheduler.stats()).toMatchObject({ running: 1, queued: 2, limit: 1, pressure: 'high' });
    await vi.advanceTimersByTimeAsync(40);
    await Promise.all(slow);
    expect(seen.peaks.get('all')).toBe(1);
    expect(tabs.open_.size).toBe(0);
    pressure = 'normal';
    seen.peaks.clear();
    go(3);
    await vi.advanceTimersByTimeAsync(20);
    expect(seen.peaks.get('all')).toBe(3);
  });

  it('is read from the resource monitor', () => {
    const s = (over: Partial<ResourceSample>): ResourceSample => ({ at: 0, reason: 'x', tabs: { open: 1, loading: 0, discarded: 0, loopBound: 0, loopBoundDiscarded: 0 }, notes: [], ...over });
    expect(pressureOf(undefined)).toBe('normal');
    expect(pressureOf(s({ heap: { usedMB: 1, limitMB: 10, percent: 79 }, eventLoopLagMs: 249 }))).toBe('normal');
    expect(pressureOf(s({ heap: { usedMB: 8, limitMB: 10, percent: 80 } }))).toBe('high');
    expect(pressureOf(s({ eventLoopLagMs: 250 }))).toBe('high');
    const request = vi.fn(async () => s({}));
    expect(monitorPressure({ latest: () => s({ eventLoopLagMs: 900 }), request })()).toBe('high');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('identical reads', () => {
  it('share one request, and each reader gets its own copy', async () => {
    const { scheduler } = harness();
    const m = manualRead<{ title: string }>();
    const a = scheduler.read(req(m.read));
    const b = scheduler.read(req(m.read, { grant: 'run-2' }));
    await flush();
    const c = scheduler.read(req(m.read)); // joins a read that is under way
    m.resolve({ title: 'Page' });
    const [x, y, z] = await Promise.all([a, b, c]);
    expect(m.calls).toHaveLength(1);
    expect(scheduler.stats()).toMatchObject({ started: 1, joined: 2 });
    x.title = 'changed by its reader';
    expect([y, z]).toEqual([{ title: 'Page' }, { title: 'Page' }]);
  });

  it.each([
    ['project', { scope: scope('project-b') }],
    ['environment', { scope: scope('project-a', { environmentId: 'production' }) }],
    ['account', { scope: scope('project-a', { account: 'other@example.test' }) }],
    ['address', { url: 'https://a.example.test/2' }],
    ['kind of read', { what: 'text' }],
  ])('are not shared with another %s', async (_n, over) => {
    const { scheduler } = harness();
    const one = vi.fn(async () => 'one');
    const two = vi.fn(async () => 'two');
    expect(await Promise.all([scheduler.read(req(one)), scheduler.read(req(two, over))])).toEqual(['one', 'two']);
  });

  it('nothing is kept: a read after the first has ended reads again', async () => {
    const { scheduler } = harness();
    const read = vi.fn(async () => 'x');
    await scheduler.read(req(read));
    await scheduler.read(req(read));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a request made after a sensitive action never gets a read begun before it', async () => {
    const { scheduler } = harness();
    const before = manualRead();
    const old = outcome(scheduler.read(req(before.read)));
    await flush();
    await scheduler.action({ scope: scope(), grant: 'run-1', url: 'https://a.example.test/1', run: async () => undefined });
    expect(await scheduler.read(req(async () => 'after'))).toBe('after');
    before.resolve('before');
    await flush();
    expect(old.value).toBe('before');
  });
});

describe('cancellation and late answers', () => {
  it('cancelling one reader leaves the read to the others', async () => {
    const { scheduler } = harness();
    const m = manualRead();
    const ctrl = new AbortController();
    const first = outcome(scheduler.read(req(m.read, { signal: ctrl.signal })));
    const second = outcome(scheduler.read(req(m.read)));
    await flush();
    ctrl.abort();
    await flush();
    expect(first.error).toMatchObject({ details: { kind: 'cancelled' } });
    expect(m.calls[0]!.aborted).toBe(false);
    m.resolve('page');
    await flush();
    expect(second.value).toBe('page');
    expect(m.calls).toHaveLength(1);
  });

  it('when the last reader leaves, the read is aborted, its tab closed and its late answer dropped', async () => {
    const { scheduler, tabs } = harness();
    let late!: (v: string) => void;
    let signal!: AbortSignal;
    const ctrl = new AbortController();
    const o = outcome(scheduler.read(req<string>(async (ctx) => {
      signal = ctx.signal;
      await ctx.tab();
      return new Promise((r) => (late = r));
    }, { signal: ctrl.signal })));
    await flush();
    expect(tabs.open_.size).toBe(1);
    ctrl.abort();
    await flush();
    expect(signal.aborted).toBe(true);
    expect(tabs.open_.size).toBe(0);
    late('too late');
    await flush();
    expect(o).toEqual({ error: expect.objectContaining({ details: { kind: 'cancelled' } }) });
    expect(scheduler.stats()).toMatchObject({ running: 0, tabs: 0 });
    // The next read opens the page again instead of getting the old answer.
    expect(await scheduler.read(req(async () => 'fresh'))).toBe('fresh');
  });

  it('a waiting read that is cancelled never starts', async () => {
    const { scheduler } = harness({ limits: () => ({ global: 1 }) });
    const m = manualRead();
    void scheduler.read(req(m.read));
    const ctrl = new AbortController();
    const read = vi.fn();
    const o = outcome(scheduler.read(req(read, { url: 'https://a.example.test/2', signal: ctrl.signal })));
    await flush();
    ctrl.abort();
    m.resolve('x');
    await flush();
    expect(o.error).toBeDefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('a read that takes too long fails, and keeps its slot until its tab is closed', async () => {
    const { scheduler, tabs } = harness({ timeoutMs: 1_000, graceMs: 200, limits: () => ({ global: 1 }) });
    let closed!: () => void;
    const close = tabs.close.bind(tabs);
    tabs.close = async (id) => {
      await new Promise<void>((r) => (closed = r));
      return close(id);
    };
    const o = outcome(scheduler.read(req(async (ctx) => {
      await ctx.tab();
      return new Promise(() => undefined);
    })));
    const next = vi.fn(async () => 'next');
    void scheduler.read(req(next, { url: 'https://a.example.test/2' }));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(next).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(o.error).toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(next).toHaveBeenCalledTimes(1);
    closed();
    await flush();
    expect(scheduler.stats().tabs).toBe(0);
  });

  it('when the reader it ran for has left and the read fails, the others read for themselves', async () => {
    const { scheduler } = harness();
    const m = manualRead();
    const ctrl = new AbortController();
    void outcome(scheduler.read(req(m.read, { signal: ctrl.signal })));
    const own = vi.fn(async () => 'own');
    const second = outcome(scheduler.read(req(own, { grant: 'run-2' })));
    await flush();
    ctrl.abort();
    m.reject(new AgentError('POLICY_BLOCKED', 'The run of the first reader has ended.', false));
    await flush();
    expect(second.value).toBe('own');
    expect(own).toHaveBeenCalledTimes(1);
  });
});

describe('authorization', () => {
  it('is asked right before the read starts, not when it was queued', async () => {
    const { scheduler, access } = harness({ limits: () => ({ global: 1 }) });
    const m = manualRead();
    void scheduler.read(req(m.read));
    const read = vi.fn();
    const o = outcome(scheduler.read(req(read, { grant: 'run-2', url: 'https://a.example.test/2' })));
    await flush();
    expect(access.asked.map((a) => a.grant)).toEqual(['run-1']);
    access.revoked.add('run-2');
    m.resolve('x');
    await flush();
    expect(o.error).toMatchObject({ code: 'PERMISSION_REQUIRED', message: 'The run was ended.' });
    expect(read).not.toHaveBeenCalled();
  });

  it('a reader revoked during the read gets neither the result nor the error; the others do', async () => {
    const { scheduler, access } = harness();
    for (const end of ['resolve', 'reject'] as const) {
      const m = manualRead();
      const url = `https://a.example.test/${end}`;
      const kept = outcome(scheduler.read(req(m.read, { url })));
      const gone = outcome(scheduler.read(req(m.read, { url, grant: 'run-2' })));
      await flush();
      access.revoked.add('run-2');
      m[end](end === 'resolve' ? 'secret page' : (new AgentError('NOT_FOUND', 'secret page', false) as never));
      await flush();
      expect(gone.value).toBeUndefined();
      expect(gone.error?.message).toBe('The run was ended.');
      expect(end === 'resolve' ? kept.value : kept.error?.message).toBe('secret page');
      expect(m.calls).toHaveLength(1);
      access.revoked.clear();
    }
  });

  it('the reader it runs for is revoked before the start: the read runs for the next one', async () => {
    const { scheduler, access } = harness();
    access.revoked.add('run-1');
    const first = vi.fn(async () => 'first');
    const a = outcome(scheduler.read(req(first)));
    const b = outcome(scheduler.read(req(async () => 'second', { grant: 'run-2' })));
    await flush();
    expect(first).not.toHaveBeenCalled();
    expect(a.error).toBeDefined();
    expect(b.value).toBe('second');
  });

  it('a check that fails counts as a refusal', async () => {
    const read = vi.fn();
    const scheduler = new ReadScheduler({ authorize: async () => Promise.reject(new Error('database gone')) });
    await expect(scheduler.read(req(read))).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(read).not.toHaveBeenCalled();
    const run = vi.fn();
    await expect(scheduler.action({ scope: scope(), grant: 'g', url: 'https://a.example.test/', run })).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(run).not.toHaveBeenCalled();
  });

  it('a cancel while the last check runs still wins', async () => {
    const { scheduler, access } = harness();
    const ctrl = new AbortController();
    access.onAsk = (r) => void (r.phase === 'deliver' && ctrl.abort());
    const o = outcome(scheduler.read(req(async () => 'x', { signal: ctrl.signal })));
    await flush();
    expect(o).toEqual({ error: expect.objectContaining({ details: { kind: 'cancelled' } }) });
  });
});

describe('rate limits', () => {
  it('after a 429 nothing goes to that site until Retry-After is over; other sites go on', async () => {
    const { scheduler } = harness();
    const at: number[] = [];
    const t0 = Date.now();
    const a = (i: number) => outcome(scheduler.read(req(async () => {
      at.push(Date.now() - t0);
      return i;
    }, { url: `https://a.example.test/${i}` })));
    const first = outcome(scheduler.read(req(async () => Promise.reject(limited(7_000)), { url: 'https://a.example.test/first' })));
    await flush();
    expect(first.error).toMatchObject({ details: { status: 429 } });
    const waiting = [a(1), a(2), a(3)];
    expect(await scheduler.read(req(async () => 'other site', { url: 'https://b.example.test/' }))).toBe('other site');
    expect(scheduler.stats().origins['https://a.example.test']).toMatchObject({ queued: 3, pausedUntil: t0 + 7_000 });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(at).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(waiting.map((o) => o.value)).toEqual([1, 2, 3]);
    expect(Math.min(...at)).toBeGreaterThanOrEqual(7_000);
  });

  it('starts again with one read at a time and grows with every success', async () => {
    const { scheduler } = harness();
    const { seen, read } = load(10);
    void outcome(scheduler.read(req(async () => Promise.reject(limited(1_000)), { url: 'https://a.example.test/first' })));
    await flush();
    for (let i = 0; i < 12; i++) void scheduler.read(req(read('x'), { url: `https://a.example.test/${i}` }));
    const now: number[] = [];
    await vi.advanceTimersByTimeAsync(1_005);
    for (let i = 0; i < 4; i++) {
      now.push(seen.now.get('all')!);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(now).toEqual([1, 2, 3, 3]);
  });

  it('a wait that ends while the queue is looked at does not leave the reads waiting for ever', async () => {
    // The clock moves with every look at it, so for some of these waits the end falls between two looks.
    for (let wait = 1; wait <= 60; wait++) {
      let t = 0;
      const { scheduler } = harness({ now: () => ++t, limits: () => ({ perOrigin: 1 }) });
      outcome(scheduler.read(req(async () => Promise.reject(limited(wait)))));
      const next = outcome(scheduler.read(req(async () => 'read', { url: 'https://a.example.test/2' })));
      await vi.runAllTimersAsync();
      expect({ wait, ...next }).toEqual({ wait, value: 'read' });
    }
  });

  it('a 429 without Retry-After backs off, longer each time', async () => {
    const { scheduler } = harness(); // random: 1, so the full wait
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const o = outcome(scheduler.read(req(async () => Promise.reject(limited()), { url: `https://a.example.test/${i}` })));
      await flush();
      expect(o.error).toBeDefined();
      waits.push(scheduler.stats().origins['https://a.example.test']!.pausedUntil! - Date.now());
      await vi.advanceTimersByTimeAsync(waits.at(-1)!);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000]);
  });

  it('a long Retry-After is handed to the waiting readers, not slept through and not shortened', async () => {
    const { scheduler } = harness();
    void outcome(scheduler.read(req(async () => Promise.reject(limited(3_600_000)), { url: 'https://a.example.test/first' })));
    await flush();
    const read = vi.fn();
    const o = outcome(scheduler.read(req(read)));
    await flush();
    expect(o.error).toMatchObject({ retryable: true, details: { kind: 'rate_limit', retryAfterMs: 3_600_000 } });
    expect(read).not.toHaveBeenCalled();
  });

  it('coalesced readers cause one request, also when it is refused with 429', async () => {
    const { scheduler } = harness();
    const read = vi.fn(async () => Promise.reject(limited(1_000)));
    const all = [1, 2, 3].map(() => outcome(scheduler.read(req(read))));
    await vi.runAllTimersAsync();
    expect(all.every((o) => o.error)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('sensitive actions', () => {
  const act = (run: () => Promise<unknown>, over = {}) => ({ scope: scope(), grant: 'run-1', url: 'https://a.example.test/', run, ...over });

  it('run one at a time in the order asked, also across projects, while reads go on', async () => {
    const { scheduler } = harness();
    const { read } = load(10);
    const log: string[] = [];
    const one = (n: string, p: string) => scheduler.action(act(async () => {
      log.push(`start ${n}`);
      await new Promise((r) => setTimeout(r, 10));
      log.push(`end ${n}`);
    }, { scope: scope(p) }));
    const all = [one('1', 'p1'), one('2', 'p2'), one('3', 'p1')];
    for (let i = 0; i < 3; i++) void scheduler.read(req(read('r'), { url: `https://a.example.test/${i}` }));
    await flush();
    expect(scheduler.stats()).toMatchObject({ actionRunning: true, actionsQueued: 2, running: 3 });
    await vi.runAllTimersAsync();
    await Promise.all(all);
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
  });

  it('a failed or refused action does not block the next one', async () => {
    const { scheduler, access } = harness();
    access.revoked.add('gone');
    const never = vi.fn();
    const a = outcome(scheduler.action(act(async () => Promise.reject(new Error('x')))));
    const b = outcome(scheduler.action(act(never, { grant: 'gone' })));
    const c = outcome(scheduler.action(act(async () => 'done')));
    await flush();
    expect([a.error?.message, b.error?.code, c.value]).toEqual(['x', 'PERMISSION_REQUIRED', 'done']);
    expect(never).not.toHaveBeenCalled();
  });

  it('a waiting action can be cancelled; one that has started finishes', async () => {
    const { scheduler } = harness();
    const c1 = new AbortController();
    const c2 = new AbortController();
    const first = outcome(scheduler.action(act(() => new Promise((r) => setTimeout(() => r('landed'), 10)), { signal: c1.signal })));
    const never = vi.fn();
    const second = outcome(scheduler.action(act(never, { signal: c2.signal })));
    await flush();
    c1.abort();
    c2.abort();
    await vi.runAllTimersAsync();
    expect(first.value).toBe('landed');
    expect(second.error).toBeDefined();
    expect(never).not.toHaveBeenCalled();
  });
});

describe('stop controls', () => {
  it('pause starts nothing new for the project, and resume goes on', async () => {
    const { scheduler } = harness();
    const { seen, read } = load(10);
    for (let i = 0; i < 6; i++) void scheduler.read(req(read('a'), { url: `https://a.example.test/${i}` }));
    await flush();
    scheduler.pause('project-a');
    const other = outcome(scheduler.read(req(read('b'), { scope: scope('project-b'), url: 'https://b.example.test/' })));
    const action = outcome(scheduler.action({ scope: scope(), grant: 'g', url: 'https://a.example.test/', run: async () => 'done' }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.total).toBe(4);
    expect(other.value).toBe('b');
    expect(action).toEqual({});
    expect(scheduler.stats().projects['project-a']).toEqual({ queued: 3, running: 0, state: 'paused' });
    scheduler.resume('project-a');
    await vi.runAllTimersAsync();
    expect(seen.total).toBe(7);
    expect(action.value).toBe('done');
  });

  it('a pause during the authorization check holds the read back', async () => {
    const { scheduler, access } = harness();
    access.onAsk = () => scheduler.pause();
    const read = vi.fn(async () => 'x');
    const o = outcome(scheduler.read(req(read)));
    await flush();
    expect(read).not.toHaveBeenCalled();
    delete access.onAsk;
    scheduler.resume();
    await flush();
    expect(o.value).toBe('x');
  });

  it('stop ends reads and waiting actions, closes the tabs and refuses new work until resume', async () => {
    const { scheduler, tabs } = harness();
    const running = outcome(scheduler.read(req(async (ctx) => {
      await ctx.tab();
      return new Promise(() => undefined);
    })));
    const landed = outcome(scheduler.action({ scope: scope(), grant: 'g', url: 'https://a.example.test/', run: () => new Promise((r) => setTimeout(() => r('landed'), 10)) }));
    const never = vi.fn();
    const waiting = outcome(scheduler.action({ scope: scope(), grant: 'g', url: 'https://a.example.test/', run: never }));
    const other = manualRead();
    const kept = outcome(scheduler.read(req(other.read, { scope: scope('project-b') })));
    await flush();
    scheduler.stop('project-a');
    await vi.advanceTimersByTimeAsync(6_000);
    expect([running, waiting].map((o) => o.error?.details)).toEqual([{ kind: 'stopped' }, { kind: 'stopped' }]);
    expect(landed.value).toBe('landed'); // interrupting it would make its outcome unknown
    expect(never).not.toHaveBeenCalled();
    expect(tabs.open_.size).toBe(0);
    other.resolve('b');
    await flush();
    expect(kept.value).toBe('b');
    await expect(scheduler.read(req(async () => 'x'))).rejects.toMatchObject({ details: { kind: 'stopped' } });
    scheduler.resume('project-a');
    expect(await scheduler.read(req(async () => 'x'))).toBe('x');
  });
});

describe('tabs', () => {
  const inTab: ReadRequest<number>['read'] = async (ctx) => {
    const id = await ctx.tab();
    expect(await ctx.tab()).toBe(id);
    await new Promise((r) => setTimeout(r, 10));
    return id;
  };

  it('are reused within a scope, one read at a time, and closed when idle', async () => {
    const { scheduler, tabs } = harness();
    const busy = new Set<number>();
    const read: ReadRequest<number>['read'] = async (ctx) => {
      const id = await ctx.tab();
      expect(busy.has(id)).toBe(false);
      busy.add(id);
      await new Promise((r) => setTimeout(r, 10));
      busy.delete(id);
      return id;
    };
    for (let i = 0; i < 30; i++) void scheduler.read(req(read, { url: `https://a.example.test/${i}` }));
    await vi.advanceTimersByTimeAsync(110);
    expect(tabs.opened).toBe(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tabs.open_.size).toBe(0);
  });

  it('are never handed from one project or account to another, and never exceed the limit', async () => {
    const { scheduler, tabs } = harness();
    const used = new Map<number, Set<string>>();
    const all = [];
    for (let i = 0; i < 40; i++) {
      const s = scope(`p${i % 4}`, { account: `user${i % 8}@example.test` });
      all.push(scheduler.read(req(async (ctx) => {
        const id = await ctx.tab();
        used.set(id, (used.get(id) ?? new Set()).add(`${s.projectId}/${s.account}`));
        await new Promise((r) => setTimeout(r, 10 + (i % 7)));
      }, { scope: s, url: `https://s${i % 9}.example.test/${i}` })));
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(all);
    expect([...used.values()].every((s) => s.size === 1)).toBe(true);
    expect(tabs.peak).toBeLessThanOrEqual(READ_LIMITS.global);
    expect(scheduler.stats().peakTabs).toBeLessThanOrEqual(READ_LIMITS.global);
  });

  it('a tab whose read failed is closed, not reused', async () => {
    const { scheduler, tabs } = harness();
    await expect(scheduler.read(req(async (ctx) => {
      await ctx.tab();
      throw new AgentError('TAB_NOT_FOUND', 'The tab was closed.', false);
    }))).rejects.toThrow();
    expect(tabs.closed).toEqual([1]);
    const again = outcome(scheduler.read(req(inTab, { url: 'https://a.example.test/2' })));
    await vi.advanceTimersByTimeAsync(20);
    expect(again.value).toBe(2);
  });

  it('after a worker restart the tabs left open are closed; after a browser restart nothing is', async () => {
    const h = harness();
    void h.scheduler.read(req(() => new Promise(() => undefined)));
    void h.scheduler.read(req(async (ctx) => {
      await ctx.tab();
      return new Promise(() => undefined);
    }, { url: 'https://a.example.test/2' }));
    await flush();
    expect(h.tabs.open_.size).toBe(1);

    // A new worker, same browser session. A tab the user opened stays.
    const user = await h.tabs.open(scope('user'));
    const next = new ReadScheduler({ authorize: h.access.authorize, tabs: h.tabs, tabLedger: h.area });
    await next.recoverTabs();
    expect([...h.tabs.open_.keys()]).toEqual([user]);

    // Browser restart: session storage is empty, and id 1 is a user's tab now.
    const ledgerBefore = structuredClone(h.area.data);
    expect(Object.values(ledgerBefore)[0]).toEqual([]);
    const browser2 = new FakeTabs(1);
    await browser2.open(scope('user'));
    const h2 = harness({ tabs: browser2 });
    await h2.scheduler.recoverTabs();
    expect(browser2.closed).toEqual([]);
  });
});
