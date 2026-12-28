/**
 * Concurrent workers and contended scheduler state (#174 defects D1 and D3; REC-008).
 *
 *  - D1: two live engine instances over the same storage step the same
 *    projects at the same moment. The oracle is the fake pages: no message,
 *    coordinator or researcher, is ever sent twice.
 *  - D3: 16 projects stepped concurrently, by one engine and by two engines
 *    whose scheduler compare-and-sets race each other. No project is blocked
 *    for the owner, nothing is sent twice, and contention only defers a step.
 *
 * Synthetic only (poolHarness fakes). Nothing here talks to a site or a model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { SchedulerContention, mutateSchedulerState, transientStepError } from '../../src/research/loop/durability';
import { TurnConflictError } from '../../src/research/loop/LoopRepository';
import type { LoopProject } from '../../src/research/loop/types';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { MemorySchedulerStateStore, SchedulerError, emptySchedulerState, type SchedulerConfig, type SchedulerStateStore } from '../../src/research/orchestration/scheduler';
import { FakeSheet } from '../orchestrationDriveFakes';
import { SHEET_ID } from '../orchestrationFixtures';
import { pool } from './poolHarness';

type S = Awaited<ReturnType<typeof pool>>;

/** Seeded nonces per harness (the harness default repeats one nonce). */
function seeded(s: S, seed = 0x9e3779b9): S {
  let x = seed;
  s.deps.orchestration!.random = () => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
    return x / 4_294_967_296;
  };
  return s;
}

/** An engine instance over the harness's stores. `schedulerStore` lets a test give it its own view of the shared state. */
function engineOver(s: S, holder: string, schedulerStore?: SchedulerStateStore, config?: SchedulerConfig): ResearchLoopEngine {
  const o = s.deps.orchestration!;
  return new ResearchLoopEngine({ ...s.deps, orchestration: { ...o, holder, scheduler: { ...o.scheduler, ...(schedulerStore && { store: schedulerStore }), ...(config && { config }) } } });
}

/** A second process's handle on the same scheduler state: a different object, so the in-process lock does not serialise the two. */
const otherHandle = (store: SchedulerStateStore): SchedulerStateStore => ({ load: (id) => store.load(id), save: (st, id) => store.save(st, id) });

/** Every message on every page is unique (coordinator and researchers). */
function assertNothingTwice(all: S[]) {
  for (const s of all) {
    for (const r of s.rp.researchers) expect(new Set(s.prompts(r.id)).size).toBe(s.prompts(r.id).length);
    const coord = s.world.userTexts(s.coord);
    expect(new Set(coord).size).toBe(coord.length);
  }
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is not allowed in this test')));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('D1 / REC-008: two live engine instances over the same storage (synthetic)', () => {
  for (const order of ['A first', 'B first'] as const) {
    it(`stepping the same project at the same moment never sends a message twice (${order}, two waves)`, async () => {
      const s = seeded(await pool({ waves: 2, tag: `race-${order[0]!.toLowerCase()}` }));
      const A = engineOver(s, 'worker-a');
      const B = engineOver(s, 'worker-b');
      await A.linkRegistry(s.id, s.rp.id);
      await A.start(s.id);
      let p: LoopProject | undefined;
      for (let i = 0; i < 400; i++) {
        s.clock.tick(1_000);
        const [a, b] = await Promise.all(order === 'A first' ? [A.advance(s.id), B.advance(s.id)] : [B.advance(s.id), A.advance(s.id)]);
        p = (await s.repo.getProject(s.id))!;
        void a;
        void b;
        if (p.status === 'completed') break;
        if (p.status === 'awaiting_user' && p.phase === 'ready') await (i % 2 ? A : B).requestNext(s.id);
        else if (p.status === 'awaiting_user') throw new Error(`stuck: ${p.phase} ${p.blockedReason ?? ''}`);
      }
      expect(p!.status).toBe('completed');
      // Oracle, the pages: each researcher got each of its prompts once; each "Next" and receipts message went once.
      for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(2);
      expect(s.nexts).toHaveLength(3);
      expect(new Set(s.nexts).size).toBe(3);
      expect(s.world.userTexts(s.coord).filter((t) => t.includes('verified_receipts'))).toHaveLength(2);
      assertNothingTwice([s]);
      // The two instances really contended: one was refused the project's step lease while the other stepped it.
      expect(A.durability.stepLeaseRefusals + B.durability.stepLeaseRefusals).toBeGreaterThan(0);
      expect(await s.leases.live(s.clock.t)).toEqual([]);
    });
  }

  it('the repro of the report (1 wave, concurrent advance): the first "Next" is sent once, not 3 times', async () => {
    const s = await pool({ waves: 1, tag: 'race' });
    const A = engineOver(s, 'worker-a');
    const B = engineOver(s, 'worker-b');
    await A.linkRegistry(s.id, s.rp.id);
    await A.start(s.id);
    let p: LoopProject | undefined;
    for (let i = 0; i < 200; i++) {
      s.clock.tick(1000);
      [p] = await Promise.all([A.advance(s.id), B.advance(s.id)]);
      if (p.status === 'awaiting_user') break;
    }
    expect((await s.repo.getProject(s.id))!.phase).toBe('ready');
    expect(s.nexts).toHaveLength(1);
    expect(s.world.userTexts(s.coord).filter((t) => t.startsWith('Next') || t.includes('\nNext'))).toHaveLength(1);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
    assertNothingTwice([s]);
  });

  it('a losing instance cannot write a turn back over the winner (compare-and-set on turns)', async () => {
    const s = await pool({ tag: 'turn-cas' });
    const t = { id: 't1', projectId: s.id, session: 'coordinator' as const, kind: 'next' as const, text: 'x', url: s.coord, state: 'pending' as const, attempts: 0, createdAt: 0, updatedAt: 0 };
    await s.repo.putTurn({ ...t });
    const a = (await s.repo.getTurn('t1'))!;
    const b = (await s.repo.getTurn('t1'))!;
    a.state = 'submitted';
    await s.repo.putTurn(a);
    b.state = 'pending';
    await expect(s.repo.putTurn(b)).rejects.toBeInstanceOf(TurnConflictError);
    expect((await s.repo.getTurn('t1'))!.state).toBe('submitted');
    expect(transientStepError(new TurnConflictError('t1'))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */

const OWNER_CONFIG: SchedulerConfig = {
  budgets: {
    perplexity: { maxConcurrent: 8, maxPerWindow: 1_000, windowMs: 60 * 60_000 },
    gemini: { maxConcurrent: 8, maxPerWindow: 1_000, windowMs: 60 * 60_000 },
  },
  maxParallelPerProject: 8,
  maxStartsPerTick: 16,
};

/** `n` projects (1 + 2 + 2 each, own register) sharing one world, scheduler and lease store. */
async function projects(n: number, tag: string): Promise<S[]> {
  const first = await pool({ waves: 1, tag: `${tag}-0` });
  const all = [first];
  const sheets = new Map<string, FakeSheet>([[SHEET_ID, first.sheet]]);
  for (let i = 1; i < n; i++) {
    const sheet = new FakeSheet();
    sheet.values = [[...REGISTER_COLUMNS]];
    const folderId = `fixtureFolderC${String(i).padStart(4, '0')}`;
    const s = await pool({ waves: 1, tag: `${tag}-${i}`, folderId, shared: { ...first.shared, sheet } });
    const id = `fixtureSheetC${String(i).padStart(4, '0')}`;
    const rp = (await first.registry.get(s.rp.id))!;
    await first.registry.save({ ...rp, revision: rp.revision + 1, drive: { ...rp.drive, registerSpreadsheetId: id } }, rp.revision);
    sheets.set(id, sheet);
    first.legacyDrive.folders.set(folderId, 'Fixture pool folder');
    all.push(s);
  }
  let nonce = 11;
  const o = first.deps.orchestration!;
  o.sheets = { getValues: (id: string, range: string) => sheets.get(id)!.getValues(id, range) };
  o.random = () => (nonce = (nonce * 48271) % 2_147_483_647) / 2_147_483_647;
  return all;
}

/** Ticks every engine concurrently until every project reached "ready"; counts owner blocks (anything else awaiting the owner). */
async function driveAll(all: S[], engines: ResearchLoopEngine[]): Promise<{ blocks: string[]; ticks: number }> {
  const first = all[0]!;
  for (const s of all) {
    await engines[0]!.linkRegistry(s.id, s.rp.id);
    await engines[0]!.start(s.id);
  }
  const blocks: string[] = [];
  let ticks = 0;
  for (; ticks < 600; ticks++) {
    first.clock.tick(1_000);
    // One engine: its own tick. Several: each steps a share of the projects, and the shares rotate every tick,
    // so the engines race on the shared scheduler state and hand projects (and their leases) to each other.
    if (engines.length === 1) await engines[0]!.tick();
    else await Promise.all(all.map((s, i) => engines[(i + ticks) % engines.length]!.advance(s.id)));
    const ps = await Promise.all(all.map((s) => first.repo.getProject(s.id) as Promise<LoopProject>));
    if (ps.every((p) => p.status === 'awaiting_user' && p.phase === 'ready')) break;
    for (const p of ps) {
      if (p.status === 'awaiting_user' && p.phase !== 'ready') {
        blocks.push(p.blockedReason ?? p.phase);
        await engines[0]!.resume(p.id);
      }
    }
  }
  return { blocks, ticks };
}

describe('D3: scheduler compare-and-set under concurrent projects (synthetic)', () => {
  it('16 concurrent projects in one engine: 0 owner blocks, 0 duplicate sends, no contention left over', async () => {
    const all = await projects(16, 'cas1');
    const e = engineOver(all[0]!, 'worker', undefined, OWNER_CONFIG);
    const r = await driveAll(all, [e]);
    expect(r.blocks).toEqual([]);
    for (const s of all) for (const res of s.rp.researchers) expect(s.prompts(res.id)).toHaveLength(1);
    assertNothingTwice(all);
    // Inside one process scheduler changes are serialised: no compare-and-set ever fails.
    expect(e.durability.schedulerCasRetries).toBe(0);
    expect(e.durability.schedulerDeferrals).toBe(0);
    const st = (await all[0]!.schedulerStore.load())!;
    expect(st.queue).toEqual([]);
    expect(st.running).toEqual([]);
  }, 20_000);

  it('16 concurrent projects, two engines racing on the shared scheduler state: 0 owner blocks, 0 duplicate sends', async () => {
    const all = await projects(16, 'cas2');
    const store = all[0]!.schedulerStore;
    const A = engineOver(all[0]!, 'worker-a', store, OWNER_CONFIG);
    const B = engineOver(all[0]!, 'worker-b', otherHandle(store), OWNER_CONFIG);
    const r = await driveAll(all, [A, B]);
    expect(r.blocks).toEqual([]);
    for (const s of all) for (const res of s.rp.researchers) expect(s.prompts(res.id)).toHaveLength(1);
    assertNothingTwice(all);
    // The two processes did contend, and contention was absorbed by retries (or deferred steps), never by the owner.
    expect(A.durability.schedulerCasRetries + B.durability.schedulerCasRetries).toBeGreaterThan(0);
    expect(await all[0]!.leases.live(all[0]!.clock.t)).toEqual([]);
    console.log('[d3] two engines', JSON.stringify({ ticks: r.ticks, a: A.durability, b: B.durability }));
  }, 20_000);

  it('retries with jittered backoff; on exhaustion the step is deferred, not blocked', async () => {
    const store = new MemorySchedulerStateStore();
    let fail = 3;
    const flaky: SchedulerStateStore = {
      load: (id) => store.load(id),
      save: async (st, id) => {
        if (fail-- > 0) throw new SchedulerError('The scheduler state was changed elsewhere (test).', 'conflict');
        return store.save(st, id);
      },
    };
    const waits: number[] = [];
    const stats = { schedulerCasRetries: 0, schedulerDeferrals: 0, turnWriteConflicts: 0, stepLeaseRefusals: 0, stepLeaseLost: 0, leasesTakenOver: 0, leasesReclaimed: 0 };
    const saved = await mutateSchedulerState(flaky, undefined, (s) => ({ ...s, serveSeq: s.serveSeq + 1 }), { sleep: async (ms) => void waits.push(ms), random: () => 0.999, stats });
    expect(saved.serveSeq).toBe(1);
    expect(stats.schedulerCasRetries).toBe(3);
    // Exponential, capped, jittered (random 0.999 → just under the bound).
    expect(waits).toEqual([3, 7, 15]);
    fail = 100;
    const err = await mutateSchedulerState(flaky, undefined, (s) => s, { sleep: async () => undefined, stats }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchedulerContention);
    expect(transientStepError(err, stats)).toBe(true);
    expect(stats.schedulerDeferrals).toBe(1);
    // A non-conflict error is never retried.
    const bad: SchedulerStateStore = { load: async () => emptySchedulerState(), save: async () => Promise.reject(new SchedulerError('bad', 'invalid')) };
    await expect(mutateSchedulerState(bad, undefined, (s) => s)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('an engine whose scheduler stays contended through every retry defers the wave; the owner is never asked', async () => {
    const s = seeded(await pool({ waves: 1, tag: 'cas-exhaust' }));
    let contended = 20; // more than one mutation's retry budget
    const store = s.schedulerStore;
    const busy: SchedulerStateStore = {
      load: (id) => store.load(id),
      save: async (st, id) => {
        if (st.queue.length > 0 && contended-- > 0) throw new SchedulerError('The scheduler state was changed elsewhere (test).', 'conflict');
        return store.save(st, id);
      },
    };
    const e = engineOver(s, 'worker', busy);
    await e.linkRegistry(s.id, s.rp.id);
    await e.start(s.id);
    let p: LoopProject | undefined;
    for (let i = 0; i < 200; i++) {
      s.clock.tick(1_000);
      p = await e.advance(s.id);
      if (p.status === 'awaiting_user') break;
    }
    expect(p!.phase).toBe('ready');
    expect(p!.blockedReason ?? '').not.toMatch(/changed elsewhere/);
    expect(e.durability.schedulerDeferrals).toBeGreaterThan(0);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
    assertNothingTwice([s]);
  });
});
