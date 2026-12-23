// Control, retries, leases, plan and content changes of item runs (issue #345).
import { describe, expect, it, vi } from 'vitest';
import { HandoffRequired, ItemRun, MemoryRecoveryRepository, RunLeaseLost, WriteRejected, type RecoveryRepository, type WriteContext, type WriteReceipt } from '../../src/recovery';
import { backoffMs, DEFAULT_RETRY, isRetryable, retryAfterOf } from '../../src/recovery/rules';
import { AgentError } from '../../src/shared/types/results';
import { ACCOUNT, Harness, issue, job, never, page, plan, ports, sheetRow, tick, type Item } from '../itemRunFixtures';

const offline = () => new TypeError('Failed to fetch');
/** A write port that calls `effect` in place of the normal action for one item. */
const writeWith = (h: Harness, id: string, effect: (key: string, item: Item) => Promise<WriteReceipt>) => async (i: Item, ctx: WriteContext) => void (await ctx.submit((key) => (i.id === id ? effect(key, i) : Promise.resolve(h.world.apply(i, key)))));

describe('retry', () => {
  it('retries a read with growing waits, keeps the count over a restart and then fails it', async () => {
    const h = new Harness();
    const read = vi.fn(async (i: Item) => {
      if (i.id === 'page-1') throw new AgentError('TAB_NOT_FOUND', 'The tab was closed.');
      return 'ok';
    });
    const p = plan([page(1), page(2)]);
    // The second wait would exceed what this worker may wait inline, so it stops and says when to come back.
    const first = await h.open(p, { ports: ports(h.world, { read }), maxInlineWaitMs: 600 });
    const parked = await first.drive();
    expect(parked).toMatchObject({ status: 'running', counts: { pending: 1, confirmed: 1 }, nextAttemptAt: h.clock.t + 1000 });
    expect(h.clock.slept).toEqual([500]);

    const run = await h.open(p, { ports: ports(h.world, { read }) });
    await run.resume();
    const done = await run.drive();
    expect(done).toMatchObject({ status: 'completed', counts: { failed: 1, confirmed: 1 }, unresolved: [{ itemId: 'page-1', why: 'failed', message: 'The tab was closed.' }] });
    expect(h.clock.slept).toEqual([500, 1000, 2000]);
    expect(read.mock.calls.filter(([i]) => i.id === 'page-1')).toHaveLength(DEFAULT_RETRY.maxAttempts);

    // A person can ask for another round.
    read.mockResolvedValue('ok');
    await run.resolve('page-1', 4, 'send');
    await run.resume();
    expect((await run.drive()).counts.confirmed).toBe(2);
  });

  it('honours Retry-After for the whole run, even beyond the longest backoff', async () => {
    const h = new Harness();
    let first = true;
    const write = writeWith(h, 'row-1', async (key, i) => {
      if (first) {
        first = false;
        throw new WriteRejected('429', true, 300_000);
      }
      return h.world.apply(i, key);
    });
    const start = h.clock.t;
    const run = await h.open(plan([sheetRow('row-1'), sheetRow('row-2')]), { ports: ports(h.world, { write }) });
    expect((await run.drive()).nextAttemptAt).toBe(start + 300_000);
    expect(h.world.effects).toHaveLength(0);
    expect(run.ready()).toEqual([]);
    h.clock.t = start + 300_000;
    await run.close();
    const next = await h.open(plan([sheetRow('row-1'), sheetRow('row-2')]), { ports: ports(h.world, { write }) });
    await next.resume();
    expect((await next.drive()).counts.confirmed).toBe(2);
    expect(h.world.effects).toHaveLength(2);
  });

  it('does not retry a refusal by policy or by the person, and bounds a page that keeps stopping the worker', async () => {
    const h = new Harness();
    const write = vi.fn(async () => {
      throw new AgentError('APPROVAL_REJECTED', 'You said no.');
    });
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) });
    expect((await run.drive()).unresolved).toMatchObject([{ why: 'failed' }]);
    expect(write).toHaveBeenCalledTimes(1);

    const g = new Harness();
    let started = 0;
    for (let i = 0; i < 7; i++) {
      const r = await g.open(plan([page(1)]), { ports: ports(g.world, { read: () => (started++, never()) }) });
      if (r.status === 'paused') await r.resume();
      void r.drive();
      await tick(10);
    }
    expect(started).toBe(DEFAULT_RETRY.maxAttempts);
  });

  it('computes bounded waits', () => {
    expect([1, 2, 3, 20].map((n) => backoffMs(n, DEFAULT_RETRY, () => 1))).toEqual([1000, 2000, 4000, 60_000]);
    expect(backoffMs(1, DEFAULT_RETRY, () => 0, 5000)).toBe(5000);
    expect(backoffMs(20, DEFAULT_RETRY, () => 1, 5000)).toBe(60_000);
    expect(retryAfterOf(new AgentError('DATA_SOURCE_ERROR', 'x', true, { retryAfterSec: 7 }))).toBe(7000);
    expect(retryAfterOf(new WriteRejected('x', true, Number.NaN))).toBeUndefined();
    expect(isRetryable(new AgentError('POLICY_BLOCKED', 'x'))).toBe(false);
    expect(isRetryable(offline())).toBe(true);
  });
});

describe('uncertain writes', () => {
  it('believes "not landed" only after the settle time, so a slow request is not doubled', async () => {
    const h = new Harness();
    const sent: number[] = [];
    const write = writeWith(h, 'row-1', async (key, i) => {
      sent.push(h.clock.t);
      if (sent.length > 1) return h.world.apply(i, key);
      throw new AgentError('TIMEOUT', 'No answer.');
    });
    const reconcile = vi.fn(async (intent) => {
      // The timed out request arrives after the first look.
      if (reconcile.mock.calls.length === 2) h.world.apply(sheetRow('row-1'), intent.key);
      return h.world.find(intent);
    });
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write, reconcile }) });
    const report = await run.drive();
    expect(report.status).toBe('completed');
    expect(h.clock.slept).toEqual([15_000]);
    expect(sent).toHaveLength(1);
    expect(h.world.effects).toHaveLength(1);
  });

  it.each([
    ['another destination', { destination: 'sheet:example/other' }],
    ['another account', { account: 'someone-else@example.test' }],
    ['other content', { contentDigest: 'd-other' }],
    ['no id', { id: '' }],
  ])('a receipt with %s is not a match', async (_n, wrong) => {
    const good = { id: 'x', destination: 'sheet:example/row-1', account: ACCOUNT };
    // Returned by the action itself.
    const h = new Harness();
    const direct = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write: writeWith(h, 'row-1', async () => ({ ...good, ...wrong })) }) });
    expect((await direct.drive()).unresolved).toMatchObject([{ why: 'receipt_mismatch' }]);
    // Found while reconciling.
    const g = new Harness();
    const write = writeWith(g, 'row-1', async () => { throw offline(); });
    const found = await g.open(plan([sheetRow('row-1')]), { ports: ports(g.world, { write, reconcile: async () => ({ landed: 'yes', receipt: { ...good, ...wrong } }) }) });
    expect((await found.drive()).unresolved).toMatchObject([{ why: 'receipt_mismatch' }]);
  });

  it.each([
    ['another destination', { destination: 'sheet:example/other' }],
    ['another account', { account: 'someone-else@example.test' }],
    ['no proof', { proof: ' ' }],
  ])('"not landed" with %s is held, not sent again', async (_n, wrong) => {
    const h = new Harness();
    const effect = vi.fn(async () => { throw offline(); });
    const run = await h.open(plan([sheetRow('row-1')]), {
      settleMs: 0,
      ports: ports(h.world, { write: writeWith(h, 'row-1', effect), reconcile: async () => ({ landed: 'no', destination: 'sheet:example/row-1', account: ACCOUNT, proof: 'row is empty', ...wrong }) }),
    });
    expect((await run.drive()).unresolved).toMatchObject([{ why: 'outcome_unknown' }]);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('is held when the destination cannot be checked, after bounded tries', async () => {
    const h = new Harness();
    const reconcile = vi.fn(async () => { throw offline(); });
    const run = await h.open(plan([job('p')]), { ports: ports(h.world, { write: writeWith(h, 'p', async () => { throw offline(); }), reconcile }) });
    expect((await run.drive()).unresolved).toMatchObject([{ why: 'outcome_unknown' }]);
    expect(reconcile).toHaveBeenCalledTimes(DEFAULT_RETRY.maxAttempts);
  });

  it('allows one submission per attempt and none after the attempt ended', async () => {
    const h = new Harness();
    let late!: WriteContext;
    const write = async (i: Item, ctx: WriteContext) => {
      late = ctx;
      await ctx.submit(async (key) => h.world.apply(i, key));
      await ctx.submit(async (key) => h.world.apply(i, key));
    };
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) });
    expect((await run.drive()).counts.confirmed).toBe(1);
    await expect(late.submit(async (key) => h.world.apply(sheetRow('row-1'), key))).rejects.toThrow(/one submission/);
    expect(h.world.effects).toHaveLength(1);
  });

  it('stores the intent, with its identity, before the action', async () => {
    const h = new Harness();
    const other = h.repo();
    let seen: unknown;
    const write = writeWith(h, 'row-1', async (key, i) => {
      seen = (await other.load('run-1'))!.items[0];
      return h.world.apply(i, key);
    });
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) });
    await run.drive();
    expect(seen).toMatchObject({ itemId: 'row-1', state: 'submitting', intent: { planRevision: 'r1', destination: 'sheet:example/row-1', account: ACCOUNT, contentDigest: 'd-row-1', attempt: 1 } });
    // Payloads are not stored.
    expect(JSON.stringify(await other.load('run-1'))).not.toContain('value of row-1');
  });
});

describe('attempt history (#337)', () => {
  it('keeps times, outcomes, receipts and what settled an uncertain attempt', async () => {
    const h = new Harness();
    let n = 0;
    const write = writeWith(h, 'row-1', async (key, i) => {
      h.clock.t += 10;
      if (++n === 1) throw new WriteRejected('busy', true);
      if (n === 2) throw offline();
      return h.world.apply(i, key);
    });
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) });
    await run.drive();
    const { attempts } = run.item('row-1')!;
    expect(attempts).toMatchObject([
      { attempt: 1, startedAt: 1_000_000, endedAt: 1_000_010, outcome: 'not_performed', errorCode: 'WriteRejected' },
      { attempt: 2, outcome: 'not_performed', errorCode: 'TypeError', settled: { by: 'reconciliation', note: 'listed sheet:example/row-1: no entry' } },
      { attempt: 3, outcome: 'done', receipt: { id: 'sheet-receipt-1' } },
    ]);
    expect(attempts[1]!.settled!.at).toBeGreaterThan(attempts[1]!.endedAt!);
  });

  it('skipping an unclear write does not claim that it did not happen', async () => {
    const h = new Harness();
    h.world.searchable = false;
    const run = await h.open(plan([sheetRow('row-1'), sheetRow('row-2')]), { ports: ports(h.world, { write: async (_i, ctx) => void (await ctx.submit(async () => { throw offline(); })) }) });
    await run.drive();
    await run.resolve('row-1', 1, 'skip');
    await run.resolve('row-2', 1, 'done');
    expect(run.item('row-1')).toMatchObject({ state: 'skipped', attempts: [{ outcome: 'uncertain' }] });
    expect(run.item('row-2')).toMatchObject({ state: 'confirmed', attempts: [{ outcome: 'done', settled: { by: 'person' } }] });
  });

  it('ends attempts cut off by a restart: a read failed, an unsubmitted write was not performed, a submitted one is uncertain', async () => {
    for (const [item, over, outcome] of [
      [page(1), { read: () => never() }, 'failed'],
      [sheetRow('row-1'), { write: () => never<void>() }, 'not_performed'],
      [sheetRow('row-1'), { write: async (_i: Item, ctx: WriteContext) => void (await ctx.submit(() => never())) }, 'uncertain'],
    ] as const) {
      const h = new Harness();
      h.world.searchable = false;
      void (await h.open(plan([item]), { ports: ports(h.world, over) })).drive();
      await tick();
      const run = await h.open(plan([item]));
      expect(run.item(item.id)!.attempts).toMatchObject([{ attempt: 1, outcome, endedAt: h.clock.t }]);
    }
  });
});

describe('pause, cancel, handoff', () => {
  it('pauses a read in flight without counting it, and resumes', async () => {
    const h = new Harness();
    let calls = 0;
    const read = async () => (++calls === 1 ? never<string>() : 'ok');
    const run = await h.open(plan([page(1)]), { ports: ports(h.world, { read }) });
    const driving = run.drive();
    await tick();
    await run.pause();
    expect((await driving)).toMatchObject({ status: 'paused', pauseReason: 'person', counts: { pending: 1 } });
    expect(run.item('page-1')).toMatchObject({ attempt: 1, uncounted: 1 });
    await run.resume();
    expect((await run.drive()).status).toBe('completed');
  });

  it('lets a submission that started finish, then stays paused', async () => {
    const h = new Harness();
    let finish!: () => void;
    const write = writeWith(h, 'row-1', (key, i) => new Promise((r) => (finish = () => r(h.world.apply(i, key)))));
    const run = await h.open(plan([sheetRow('row-1'), sheetRow('row-2')]), { ports: ports(h.world, { write }) });
    const driving = run.drive();
    await tick();
    const paused = run.pause();
    await tick();
    finish();
    await paused;
    expect(await driving).toMatchObject({ status: 'paused', counts: { confirmed: 1, pending: 1 } });
    expect(h.world.effects).toHaveLength(1);
  });

  it.each(['backoff', 'handoff', 'read', 'approval', 'intent'] as const)('cancel while waiting (%s): nothing more is sent and only owned tabs are closed', async (where) => {
    const h = new Harness();
    const memory = h.repo();
    let run!: ItemRun<Item['payload']>;
    let cancelled: Promise<void> | undefined;
    const own = async (_i: Item, ctx: { own(t: string, id: string): Promise<void> }) => {
      await ctx.own('tab', '41'); // tab 7 belongs to the user and is never registered
      if (where === 'backoff') throw offline();
      if (where === 'handoff') throw new HandoffRequired('challenge', 'Solve the CAPTCHA.');
      return never<string>();
    };
    const write = async (i: Item, ctx: WriteContext) => {
      await ctx.own('tab', '41');
      if (where === 'approval') return never<void>();
      await ctx.submit(async (key) => h.world.apply(i, key));
    };
    const repo: RecoveryRepository = Object.assign(Object.create(memory) as RecoveryRepository, {
      commit: async (q: Parameters<RecoveryRepository['commit']>[0]) => {
        await memory.commit(q);
        if (where === 'intent' && q.items?.[0]?.state === 'submitting') cancelled = run.cancel();
      },
    });
    const isWrite = where === 'approval' || where === 'intent';
    const p = plan(isWrite ? [sheetRow('row-1'), sheetRow('row-2')] : [page(1), sheetRow('row-2', { after: ['page-1'] })]);
    run = await h.open(p, {
      repo, ports: ports(h.world, { read: own, write }),
      sleep: (_ms, signal) => new Promise((r) => signal.addEventListener('abort', () => r())),
    });
    const driving = run.drive();
    await tick();
    await (cancelled ?? run.cancel());
    const report = await driving;
    expect(run.report().status).toBe('cancelled');
    expect(report.counts.submitting + report.counts.uncertain).toBe(0);
    expect(h.world.effects).toEqual([]);
    expect(h.world.closed).toEqual(['41']);
    await expect(run.resume()).rejects.toThrow(/cancelled/);
    // Also after a restart.
    const again = await h.open(p);
    expect((await again.drive()).status).toBe('cancelled');
    expect(h.world.effects).toEqual([]);
  });

  it('hands a login or challenge to a person, keeps the tab open, and continues after a restart', async () => {
    const h = new Harness();
    let blocked = true;
    const read = async (_i: Item, ctx: { own(t: string, id: string): Promise<void> }) => {
      await ctx.own('tab', '41');
      if (blocked) throw new HandoffRequired('challenge', 'Solve the CAPTCHA in the tab.');
      return 'ok';
    };
    const run = await h.open(plan([page(1)]), { ports: ports(h.world, { read }) });
    expect(await run.drive()).toMatchObject({ status: 'handoff', handoff: { kind: 'challenge', itemId: 'page-1' } });
    expect(h.world.closed).toEqual([]);
    blocked = false;
    const next = await h.open(plan([page(1)]), { ports: ports(h.world, { read }) });
    expect(next.report()).toMatchObject({ status: 'handoff', handoff: { kind: 'challenge' } });
    await next.resume();
    expect((await next.drive()).status).toBe('completed');
    expect(h.world.closed).toEqual(['41']);
  });

  it('a login wall after submitting leaves the write uncertain until the person signed in', async () => {
    const h = new Harness();
    const write = writeWith(h, 'p', async (key, i) => {
      h.world.apply(i, key);
      h.world.account = undefined;
      throw new AgentError('AUTH_REQUIRED', 'Sign in again.');
    });
    const run = await h.open(plan([job('p')]), { ports: ports(h.world, { write }) });
    expect(await run.drive()).toMatchObject({ status: 'handoff', handoff: { kind: 'login' }, unresolved: [{ why: 'uncertain' }] });
    h.world.account = ACCOUNT;
    await run.resume();
    expect(await run.drive()).toMatchObject({ status: 'completed', unresolved: [] });
    expect(h.world.effects).toHaveLength(1);
  });

  it('never closes a tab id from an earlier browser session', async () => {
    const h = new Harness();
    const read = async (_i: Item, ctx: { own(t: string, id: string): Promise<void> }) => {
      await ctx.own('tab', '41');
      return never<string>();
    };
    void (await h.open(plan([page(1)]), { ports: ports(h.world, { read }) })).drive();
    await tick();
    const run = await h.open(plan([page(1)]), { browserSession: 'session-2' });
    await run.resume();
    expect(await run.drive()).toMatchObject({ status: 'completed', unreleased: [] });
    expect(h.world.closed).toEqual([]);
  });

  it('closes a tab that finished opening after the run was cancelled', async () => {
    const h = new Harness();
    let opened!: () => Promise<void>;
    const read = (_i: Item, ctx: { own(t: string, id: string): Promise<void> }) => ((opened = () => ctx.own('tab', '42')), never<string>());
    const run = await h.open(plan([page(1)]), { ports: ports(h.world, { read }) });
    void run.drive();
    await tick();
    await run.cancel();
    await opened();
    expect(h.world.closed).toEqual(['42']);
  });

  it('reports an owned resource it could not release', async () => {
    const h = new Harness();
    const read = async (_i: Item, ctx: { own(t: string, id: string): Promise<void> }) => ctx.own('tab', '41');
    const run = await h.open(plan([page(1)]), { ports: ports(h.world, { read, release: async () => { throw new Error('busy'); } }) });
    expect((await run.drive()).unreleased).toEqual([{ type: 'tab', id: '41', session: 'session-1' }]);
  });
});

describe('account', () => {
  it('stops before a write when another account is signed in, and continues when it is back', async () => {
    const h = new Harness();
    const run = await h.open(plan([page(1), sheetRow('row-1')]), {
      ports: ports(h.world, { write: async (i, ctx) => {
        if (h.clock.t === 1_000_000) h.world.account = 'someone-else@example.test'; // changed while the approval was open
        await ctx.submit(async (key) => h.world.apply(i, key));
      } }),
    });
    expect(await run.drive()).toMatchObject({ status: 'paused', pauseReason: 'account_changed', counts: { pending: 1, confirmed: 1 } });
    expect(h.world.effects).toEqual([]);
    h.clock.t++;
    h.world.account = ACCOUNT;
    await run.resume();
    expect((await run.drive()).status).toBe('completed');
    expect(h.world.effects).toMatchObject([{ account: ACCOUNT }]);
  });

  it('does not keep what was read while the account changed', async () => {
    const h = new Harness();
    const read = async () => ((h.world.account = 'someone-else@example.test'), 'their data');
    const run = await h.open(plan([page(1)]), { ports: ports(h.world, { read }) });
    expect(await run.drive()).toMatchObject({ pauseReason: 'account_changed', counts: { pending: 1 } });
    expect(run.item('page-1')!.result).toBeUndefined();
  });

  it('does not reconcile under another account: not seeing the write there proves nothing', async () => {
    const h = new Harness();
    const reconcile = vi.fn(async (i) => h.world.find(i));
    const write = writeWith(h, 'row-1', async (key, i) => {
      h.world.apply(i, key);
      h.world.account = 'someone-else@example.test';
      throw offline();
    });
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write, reconcile }) });
    expect(await run.drive()).toMatchObject({ pauseReason: 'account_changed', unresolved: [{ why: 'uncertain' }] });
    const next = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { reconcile }) });
    expect(next.item('row-1')!.state).toBe('uncertain');
    expect(reconcile).not.toHaveBeenCalled();
    h.world.account = ACCOUNT;
    await next.resume();
    expect((await next.drive()).status).toBe('completed');
    expect(h.world.effects).toHaveLength(1);
  });

  it('refuses to open a run under a plan for another account', async () => {
    const h = new Harness();
    await (await h.open(plan([page(1)]))).close();
    const r = await ItemRun.open(h.deps(), plan([page(1)], { account: 'someone-else@example.test' }));
    expect(r).toMatchObject({ ok: false, reason: 'other_account' });
    // The refusal gave the lease back.
    expect((await ItemRun.open(h.deps(), plan([page(1)]))).ok).toBe(true);
  });
});

describe('leases', () => {
  it('a second worker cannot continue a run that is held; after expiry it can, and the first one is fenced off', async () => {
    const h = new Harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = ports(h.world, { write: async (i, ctx) => {
      await gate; // an approval or a slow page
      await ctx.submit(async (key) => h.world.apply(i, key));
    } });
    const a = await h.open(plan([sheetRow('row-1')]), { ports: slow });
    const aDriving = a.drive();
    await tick();
    expect(await ItemRun.open(h.deps(), plan([sheetRow('row-1')]))).toMatchObject({ ok: false, reason: 'held', expiresAt: expect.any(Number) as number });

    h.clock.t += 60_001;
    const b = await h.open(plan([sheetRow('row-1')]), {}, false);
    await b.resume();
    expect((await b.drive()).status).toBe('completed');
    expect(h.world.effects).toHaveLength(1);

    release();
    await expect(aDriving).rejects.toBeInstanceOf(RunLeaseLost);
    expect(h.world.effects).toHaveLength(1);
    await expect(a.pause()).rejects.toBeInstanceOf(RunLeaseLost);
    expect((await h.repo().load('run-1'))!.run.status).toBe('completed');
  });

  it('a worker whose lease ran out does not write even when nobody took over', async () => {
    const h = new Harness();
    const write = async (i: Item, ctx: WriteContext) => {
      h.clock.t += 60_001;
      await ctx.submit(async (key) => h.world.apply(i, key));
    };
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) });
    await expect(run.drive()).rejects.toThrow(/expired/);
    expect(h.world.effects).toEqual([]);
  });

  it('renews the lease while an item takes long', async () => {
    const h = new Harness();
    let beat!: () => void;
    const every = (tickFn: () => void) => ((beat = tickFn), () => undefined);
    let done!: (v: string) => void;
    const run = await h.open(plan([page(1)]), { every, ports: ports(h.world, { read: () => new Promise((r) => (done = r)) }) });
    const driving = run.drive();
    await tick();
    for (let i = 0; i < 4; i++) {
      h.clock.t += 30_000;
      beat();
      await tick(5);
    }
    done('ok');
    expect((await driving).status).toBe('completed');
  });

  it('two project runs work at the same time without sharing progress; a project cannot open the other one’s run', async () => {
    const h = new Harness();
    const pa = plan([page(1), sheetRow('row-1'), issue('a')]);
    const pb = plan([page(1), sheetRow('row-1', { destination: 'sheet:other/row-1' }), issue('b')], { runId: 'run-2', projectId: 'project-b' });
    const [a, b] = [await h.open(pa), await h.open(pb)];
    const [ra, rb] = await Promise.all([a.drive(), b.drive()]);
    expect([ra, rb].map((r) => [r.projectId, r.status, r.completedNow])).toEqual([['project-a', 'completed', 3], ['project-b', 'completed', 3]]);
    expect(h.world.effects.map((e) => e.destination).sort()).toEqual(['issue:example/a', 'issue:example/b', 'sheet:example/row-1', 'sheet:other/row-1']);
    expect(await ItemRun.open(h.deps(), plan([page(1)], { projectId: 'project-b' }), { previousWorkerGone: true })).toMatchObject({ ok: false, reason: 'cross_project' });
    expect((await h.repo().list()).map((r) => r.id).sort()).toEqual(['run-1', 'run-2']);
  });
});

describe('changed target or plan', () => {
  const dest = 'sheet:example/row-1';
  it('holds a write whose target changed, also after a restart; a person can accept what they saw', async () => {
    const h = new Harness();
    h.world.versions.set(dest, 'v1');
    const p = plan([sheetRow('row-1', { targetVersion: 'v1' })]);
    await (await h.open(p)).close();
    h.world.versions.set(dest, 'v2');
    const run = await h.open(p);
    await run.resume();
    expect((await run.drive()).unresolved).toMatchObject([{ why: 'content_changed' }]);
    expect(h.world.effects).toEqual([]);

    await run.resolve('row-1', 1, 'send');
    h.world.versions.set(dest, 'v3'); // changed again: the decision was about v2
    await run.resume();
    expect((await run.drive()).unresolved).toMatchObject([{ why: 'content_changed' }]);
    await expect(run.resolve('row-1', 1, 'send')).rejects.toThrow(/not waiting/); // an answer to the earlier question
    await run.resolve('row-1', 2, 'send');
    await run.resume();
    expect((await run.drive()).status).toBe('completed');
    expect(h.world.effects).toHaveLength(1);
  });

  it('a changed plan stops the run until it is adopted; done work stays done or is held', async () => {
    const h = new Harness();
    const old = [page(1), page(2), sheetRow('row-1'), sheetRow('row-2'), sheetRow('row-3')];
    const first = await h.open(plan(old), { ports: ports(h.world, { write: async (i, ctx) => {
      if (i.id === 'row-3') throw new AgentError('POLICY_BLOCKED', 'no');
      await ctx.submit(async (key) => h.world.apply(i, key));
    } }) });
    await first.drive();
    expect(h.world.effects).toHaveLength(2);

    const next = plan([page(1), page(2, { contentDigest: 'read-2b' }), sheetRow('row-1'), sheetRow('row-2', { contentDigest: 'd-new' }), issue('new')], { revision: 'r2' });
    const run = await h.open(next);
    expect(run.report()).toMatchObject({ status: 'paused', pauseReason: 'plan_changed', planRevision: 'r1' });
    await expect(run.resume()).rejects.toThrow(/plan changed/i);
    expect(run.ready()).toEqual([]);
    await run.adoptPlan();
    await run.resume();
    const report = await run.drive();
    expect(h.world.reads).toEqual(['page-1', 'page-2', 'page-2']); // only the changed page is read again
    expect(h.world.effects.map((e) => e.destination)).toEqual(['sheet:example/row-1', 'sheet:example/row-2', 'issue:example/new']);
    expect(report).toMatchObject({ planRevision: 'r2', status: 'paused', unresolved: [{ itemId: 'row-2', why: 'plan_changed' }] });
    expect(run.item('row-3')).toMatchObject({ state: 'skipped', settledBy: 'plan' });
  });

  it.each(['the same content', 'other content'])('a skipped write that may have gone through is not sent by a new plan with %s', async (which) => {
    const h = new Harness();
    h.world.searchable = false;
    const run = await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write: writeWith(h, 'row-1', async (key, i) => {
      h.world.apply(i, key);
      throw offline();
    }) }) });
    await run.drive();
    await run.resolve('row-1', 1, 'skip');
    await run.close();
    const other = which === 'other content';
    const next = await h.open(plan([sheetRow('row-1', other ? { contentDigest: 'd-new' } : {}), page(1)], { revision: 'r2' }));
    await next.adoptPlan();
    await next.resume();
    await next.drive();
    expect(h.world.effects).toHaveLength(1);
    expect(next.item('row-1')).toMatchObject(other ? { state: 'held', hold: { reason: 'plan_changed' } } : { state: 'skipped', settledBy: 'person' });
  });

  it('notices different items under the same revision', async () => {
    const h = new Harness();
    await (await h.open(plan([page(1)]))).close();
    expect((await h.open(plan([page(1), page(2)]))).report().pauseReason).toBe('plan_changed');
  });

  it.each(['before', 'after'] as const)('reconciles an interrupted write against what was sent, %s the new plan is adopted', async (when) => {
    const h = new Harness();
    const write = writeWith(h, 'row-1', async (key, i) => {
      h.world.apply(i, key);
      return never();
    });
    void (await h.open(plan([sheetRow('row-1')]), { ports: ports(h.world, { write }) })).drive();
    await tick();
    h.clock.t += 60_000;
    const seen: unknown[] = [];
    const reconcile = vi.fn(async (intent, item) => {
      if (when === 'after' && !seen.length) {
        seen.push('offline');
        throw offline();
      }
      seen.push([intent.destination, item]);
      return h.world.find(intent);
    });
    const moved = plan([sheetRow('row-1', { destination: 'sheet:example/moved' })], { revision: 'r2' });
    const run = await h.open(moved, { ports: ports(h.world, { reconcile }) });
    expect(run.item('row-1')!.state).toBe(when === 'before' ? 'confirmed' : 'uncertain');
    await run.adoptPlan();
    await run.resume();
    await run.drive();
    expect(seen.at(-1)).toEqual([dest, undefined]);
    expect(run.item('row-1')).toMatchObject({ state: 'held', hold: { reason: 'plan_changed' } });
    expect(h.world.effects).toHaveLength(1);
  });

  it('an interrupted write that left the plan is still reconciled and never sent', async () => {
    const h = new Harness();
    void (await h.open(plan([sheetRow('row-1'), page(1)]), { ports: ports(h.world, { write: writeWith(h, 'row-1', () => never()) }) })).drive();
    await tick();
    const run = await h.open(plan([page(1)], { revision: 'r2' }));
    await run.adoptPlan();
    expect(run.report().unresolved).toMatchObject([{ itemId: 'row-1', why: 'uncertain' }]);
    await run.resume();
    expect(await run.drive()).toMatchObject({ status: 'completed', counts: { skipped: 1, confirmed: 1 } });
    expect(h.world.effects).toEqual([]);
  });

  it.each([
    ['a duplicate id', plan([page(1), page(1)]), /twice/],
    ['an order that cannot work', plan([page(1, { after: ['page-2'] }), page(2)]), /not earlier/],
    ['no account', plan([page(1)], { account: '' }), /account/],
  ])('refuses a plan with %s', async (_n, p, message) => {
    const r = await ItemRun.open(new Harness().deps(), p);
    expect(r).toMatchObject({ ok: false, reason: 'invalid', error: expect.stringMatching(message) as string });
  });
});

describe('for a scheduler (#347)', () => {
  it('reads run at the same time, writes one after the other, and dependent items wait', async () => {
    const h = new Harness();
    let reading = 0;
    let writing = 0;
    const peak = { read: 0, write: 0 };
    const p = ports(h.world, {
      read: async (i) => {
        peak.read = Math.max(peak.read, ++reading);
        await tick(3);
        reading--;
        return i.id;
      },
      write: async (i, ctx) => {
        peak.write = Math.max(peak.write, ++writing);
        await tick(3);
        expect(ctx.result('page-1')).toBe(i.id === 'row-1' ? 'page-1' : undefined);
        await ctx.submit(async (key) => h.world.apply(i, key));
        writing--;
      },
    });
    const run = await h.open(plan([page(1), page(2), page(3), sheetRow('row-1', { after: ['page-1'] }), sheetRow('row-2'), sheetRow('row-3')]), { ports: p });
    expect(run.ready().map((i) => i.id)).toEqual(['page-1', 'page-2', 'page-3', 'row-2', 'row-3']);
    await expect(run.execute('row-1')).rejects.toThrow(/cannot run now/);
    const all = run.ready().map((i) => run.execute(i.id));
    await expect(run.execute('page-1')).rejects.toThrow(/already/);
    await Promise.all(all);
    expect(run.ready().map((i) => i.id)).toEqual(['row-1']);
    expect((await run.drive()).status).toBe('completed');
    expect(peak).toEqual({ read: 3, write: 1 });
  });

  it('lists what a failed item blocks', async () => {
    const h = new Harness();
    const read = async () => { throw new AgentError('RESTRICTED_PAGE', 'no'); };
    const run = await h.open(plan([page(1), sheetRow('row-1', { after: ['page-1'] })]), { ports: ports(h.world, { read }) });
    expect(await run.drive()).toMatchObject({ pauseReason: 'needs_person', unresolved: [{ why: 'failed' }, { itemId: 'row-1', why: 'blocked' }] });
    await run.resolve('row-1', 0, 'skip');
    await run.resume();
    expect((await run.drive()).status).toBe('completed');
  });
});

describe('repository', () => {
  it('works the same in memory, reports the restart duration and deletes only a free run', async () => {
    const h = new Harness();
    const repo = new MemoryRecoveryRepository();
    const stuck = ports(h.world, { write: async (i, ctx) => void (await ctx.submit(async (key) => (h.world.apply(i, key), never()))) });
    void (await h.open(plan([page(1), sheetRow('row-1')]), { repo, ports: stuck })).drive();
    await tick();
    const reconcile = async (intent: Parameters<ReturnType<typeof ports>['reconcile']>[0]) => ((h.clock.t += 250), h.world.find(intent));
    const run = await h.open(plan([page(1), sheetRow('row-1')]), { repo, ports: ports(h.world, { reconcile }) });
    expect(run.report()).toMatchObject({ completedNow: 1, skippedAlreadyDone: 1, restart: { count: 1, durationMs: 250, alreadySettled: 1, interrupted: 1 } });
    expect(await repo.delete('run-1', h.clock.t)).toBe(false);
    await run.close();
    await expect(run.resume()).rejects.toThrow(/closed/);
    expect(await repo.delete('run-1', h.clock.t)).toBe(true);
    expect(await repo.load('run-1')).toBeUndefined();
    expect(repo.items.size + repo.leases.size).toBe(0);
  });

  it('IndexedDB: a commit without the lease changes nothing, a free run is deleted, a newer record is refused', async () => {
    const h = new Harness();
    const run = await h.open(plan([page(1)]));
    const repo = h.repo();
    const before = (await repo.load('run-1'))!;
    const changed = { ...before.run, status: 'completed' as const };
    await expect(repo.commit({ runId: 'run-1', holder: 'someone', fencingToken: 1, now: h.clock.t, ttlMs: 1000, run: changed, items: [{ ...before.items[0]!, state: 'confirmed' }] })).rejects.toBeInstanceOf(RunLeaseLost);
    expect(await repo.load('run-1')).toEqual(before);
    expect(await repo.delete('run-1', h.clock.t)).toBe(false);
    await repo.commit({ runId: 'run-1', holder: 'worker-1', fencingToken: 1, now: h.clock.t, ttlMs: 60_000, run: { ...before.run, schemaVersion: 99 } });
    await run.close();
    expect(await ItemRun.open(h.deps(), plan([page(1)]))).toMatchObject({ ok: false, reason: 'newer_version' });
    expect(await repo.delete('run-1', h.clock.t)).toBe(true);
    expect(await repo.load('run-1')).toBeUndefined();
  });

  it('refuses a result that is too large and fails that read only', async () => {
    const h = new Harness();
    const run = await h.open(plan([page(1), page(2)]), { ports: ports(h.world, { read: async (i) => (i.id === 'page-1' ? 'x'.repeat(100_001) : 'ok') }) });
    expect((await run.drive()).counts).toMatchObject({ failed: 1, confirmed: 1 });
  });
});
