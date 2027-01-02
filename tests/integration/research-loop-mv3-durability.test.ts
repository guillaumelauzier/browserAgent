/**
 * MV3 service-worker termination at every step boundary of a pool wave
 * (#174 durability evidence, #42 REC-005 groundwork).
 *
 * Chrome stops an idle extension service worker (about 30 s without events)
 * and may stop one mid-task. Here the "worker" is one ResearchLoopEngine
 * instance whose ports are wrapped by `probe` (./portProbe.ts). At a chosen
 * boundary the worker is killed: every later call of that instance never
 * settles, so no catch block or later write runs, exactly as if the process
 * had gone. A new engine is then constructed over the same persisted stores
 * (repository, scheduler, leases, registry, Drive and Sheets fakes), runs
 * `recover()`, and the loop is driven to the end of two waves.
 *
 * For every boundary the oracle is the fake world, not the engine's report:
 *  - each researcher conversation received each of its prompts exactly once;
 *  - the coordinator received each "Next" and each receipts message exactly once;
 *  - no assignment was lost (every one completed, none duplicated);
 *  - the scheduler queue and running set are empty and no lease is left live;
 *  - a person is asked only where the page cannot tell (typing interrupted
 *    before Send): the turn is held `uncertain` and nothing is retyped until
 *    the person checked the page.
 *
 * Uses the existing v2 pool path on main (poolHarness). Synthetic only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { STEP_LEASE_TTL_MS } from '../../src/research/loop/durability';
import type { ChatTurn, LoopProject, LoopRound } from '../../src/research/loop/types';
import { pool } from './poolHarness';
import { WorkerControl, probe, type CallInfo } from './portProbe';

const WAVES = 2;
const stalls: { boundary: string; stalledMs: number; resumeMs: number; humans: number; reclaimed: number; takenOver: number }[] = [];

type S = Awaited<ReturnType<typeof pool>>;

/** A new engine instance (a fresh service worker) over the harness's durable stores. */
function worker(s: S, ctl: WorkerControl, holder?: string): ResearchLoopEngine {
  const d = s.deps;
  const o = d.orchestration!;
  return new ResearchLoopEngine({
    ...d,
    repo: probe(d.repo, 'repo', ctl),
    chat: probe(d.chat, 'chat', ctl),
    verifier: probe(d.verifier, 'verifier', ctl),
    orchestration: {
      ...o,
      ...(holder && { holder }),
      registry: probe(o.registry, 'registry', ctl),
      scheduler: { ...o.scheduler, store: probe(o.scheduler.store, 'scheduler', ctl) },
      leases: probe(o.leases, 'leases', ctl),
      drive: probe(o.drive, 'drive', ctl),
      sheets: probe(o.sheets, 'sheets', ctl),
      ...(o.rollover && { rollover: probe(o.rollover, 'rollover', ctl) }),
    },
  });
}

const textOf = (c: CallInfo) => (typeof c.args[2] === 'string' ? c.args[2] : '');
const isAssignment = (c: CallInfo) => textOf(c).includes('[Assignment ');
const isNext2 = (c: CallInfo) => /^Next\n\[bia nonce /.test(textOf(c));
const isReceipts = (c: CallInfo) => textOf(c).includes('verified_receipts');
/** A conversation lease (not the project's step lease, #174 D1). */
const isConversationLease = (c: CallInfo) => !String((c.args[0] as { conversationKey?: string }).conversationKey ?? '').startsWith('step:');

interface Boundary {
  name: string;
  /** Returns true when the worker must die at this call. Called with a per-run memo. */
  at: (phase: 'before' | 'after', c: CallInfo, m: Record<string, number>, result?: unknown) => boolean;
}

const BOUNDARIES: Boundary[] = [
  { name: 'right after the wave is queued (scheduler state persisted, no assignment record yet)', at: (ph, c) => ph === 'after' && c.op === 'scheduler.save' && ((c.args[0] as { queue: unknown[] }).queue?.length ?? 0) > 0 },
  { name: 'after the leases are taken, before the scheduler commit and the dispatch record', at: (ph, c) => ph === 'after' && c.op === 'leases.acquire' && isConversationLease(c) },
  { name: 'after the write-ahead "submitting" record, before typing', at: (ph, c) => ph === 'before' && c.op === 'chat.insert' && isAssignment(c) },
  { name: 'mid-typing: the prompt is in the box, Send not clicked', at: (ph, c) => ph === 'after' && c.op === 'chat.insert' && isAssignment(c) },
  { name: 'after Send, before the acknowledgement is stored', at: (ph, c) => ph === 'after' && c.op === 'chat.submit' && isAssignment(c) },
  {
    name: 'while monitoring researcher replies (pages generating)',
    at: (ph, c, m) => {
      if (ph === 'after' && c.op === 'chat.submit' && isAssignment(c)) m.sent = (m.sent ?? 0) + 1;
      if (ph === 'before' && c.op === 'chat.inspect' && (m.sent ?? 0) >= 4) m.inspect = (m.inspect ?? 0) + 1;
      return (m.inspect ?? 0) === 3;
    },
  },
  {
    name: 'during the Drive delivery check',
    at: (ph, c, m) => {
      if (ph === 'after' && c.op === 'chat.submit' && isAssignment(c)) m.sent = (m.sent ?? 0) + 1;
      return ph === 'before' && c.op.startsWith('drive.') && (m.sent ?? 0) >= 4;
    },
  },
  ...(['before', 'after'] as const).flatMap((point): Boundary[] => [
    { name: `${point} the atomic receipt checkpoint`, at: (ph, c) => ph === point && c.op === 'repo.putCoordinatorCheckpoint' && (c.args[2] as ChatTurn).kind === 'receipts' },
    { name: `${point} the atomic next-wave checkpoint`, at: (ph, c) => ph === point && c.op === 'repo.putCoordinatorCheckpoint' && (c.args[1] as LoopRound).seq === 2 && (c.args[2] as ChatTurn).kind === 'next' },
  ]),
  { name: 'after the verified receipts reached the coordinator, before the ack', at: (ph, c) => ph === 'after' && c.op === 'chat.submit' && isReceipts(c) },
  { name: 'during the master register check', at: (ph, c) => ph === 'before' && c.op.startsWith('sheets.') },
  { name: 'before "Next" (wave 2) is typed, after its write-ahead record', at: (ph, c) => ph === 'before' && c.op === 'chat.insert' && isNext2(c) },
  { name: 'after "Next" (wave 2) was sent, before the ack', at: (ph, c) => ph === 'after' && c.op === 'chat.submit' && isNext2(c) },
];

interface RunResult {
  p: LoopProject;
  restarts: number;
  /** Turn IDs a person was asked about, with what the page showed. */
  humans: { turnId: string; shown: boolean }[];
  /** Turn IDs that, at a kill, were recorded "submitting" and NOT on the page: only these may need a person. */
  unknowable: Set<string>;
  /** Turn IDs that, at a kill, were recorded "submitting" and already on the page (with the number of person decisions so far): must be recovered without a person. */
  visible: Map<string, number>;
  /** Fake time spent waiting with nothing to do (e.g. an orphaned lease running out). */
  stalledMs: number;
  /** Longest fake time from a kill to the next page call of a new worker (includes the dead worker's step lease running out). */
  resumeMs: number;
  /** Durability counters of the last worker (./durability.ts). */
  stats: ResearchLoopEngine['durability'];
}

/**
 * Drives the loop through WAVES waves as the owner would, restarting the
 * worker whenever it is killed. `arm` is called for every new worker (to make
 * it die at a boundary too).
 */
async function run(s: S, arm: (c: WorkerControl) => void = () => undefined, maxSteps = 600): Promise<RunResult> {
  let ctl = new WorkerControl();
  arm(ctl);
  let engine = worker(s, ctl);
  const out: RunResult = { p: undefined as unknown as LoopProject, restarts: 0, humans: [], unknowable: new Set(), visible: new Map(), stalledMs: 0, resumeMs: 0, stats: engine.durability };
  let killedAt: { t: number; calls: number } | undefined;
  /** After a kill: what the durable state and the pages show, then a new worker over the same storage. */
  const restart = async () => {
    out.restarts += 1;
    killedAt ??= { t: s.clock.t, calls: s.world.calls.length };
    for (const t of await s.repo.listTurnsByState('submitting')) {
      if (s.world.userTexts(t.url).includes(t.text)) out.visible.set(t.id, out.humans.length);
      else out.unknowable.add(t.id);
    }
    ctl = new WorkerControl();
    arm(ctl);
    engine = worker(s, ctl);
    const r = await Promise.race([engine.recover().then(() => 'ok' as const), ctl.killed.then(() => 'killed' as const)]);
    if (r === 'killed') await restart();
  };
  /** One engine call; 'killed' when the worker died during it. */
  const call = async <T,>(f: (e: ResearchLoopEngine) => Promise<T>): Promise<T | 'killed'> => {
    const r = await Promise.race([f(engine), ctl.killed.then(() => 'killed' as const)]);
    if (r === 'killed') await restart();
    return r;
  };

  await call((e) => e.linkRegistry(s.id, s.rp.id));
  await call((e) => e.command({ projectId: s.id, action: 'continuous', limit: WAVES }));
  await call((e) => e.start(s.id));
  let idle = 0;
  let lastCalls = -1;
  for (let i = 0; i < maxSteps; i++) {
    // Nothing happening for a while (e.g. an orphaned lease of the dead worker): jump ahead 5 minutes.
    const jump = idle >= 30 ? 5 * 60_000 : 1_000;
    if (jump > 1_000) {
      out.stalledMs += jump;
      idle = 0;
    }
    s.clock.tick(jump);
    const r = await call((e) => e.advance(s.id));
    const calls = s.world.calls.length;
    if (killedAt && calls > killedAt.calls) {
      out.resumeMs = Math.max(out.resumeMs, s.clock.t - killedAt.t);
      killedAt = undefined;
    }
    idle = calls === lastCalls ? idle + 1 : 0;
    lastCalls = calls;
    if (r === 'killed') continue;
    out.p = r;
    if (r.status === 'completed') break;
    const v = await engine.view(s.id);
    // A person checks the page for each message the extension cannot settle on its own.
    for (const t of v.turns.filter((x) => x.state === 'uncertain')) {
      const shown = s.world.userTexts(t.url).includes(t.text);
      out.humans.push({ turnId: t.id, shown });
      await call((e) => e.resolveUncertain(t.id, shown));
    }
    if (r.status === 'awaiting_user' && r.phase === 'ready') await call((e) => e.requestNext(s.id));
    else if (r.status === 'awaiting_user' && !v.turns.some((x) => x.state === 'uncertain')) throw new Error(`stuck: ${r.phase} ${r.blockedReason ?? ''}`);
  }
  out.stats = engine.durability;
  return out;
}

/** Each harness run gets its own seeded nonces (the harness default repeats one nonce). */
function seeded(s: S): S {
  let x = 0x9e3779b9;
  s.deps.orchestration!.random = () => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
    return x / 4_294_967_296;
  };
  return s;
}

/** A person is asked only about a message recorded as being sent that the page does not show; never about one it shows. */
function assertHumans(r: RunResult) {
  for (const h of r.humans) {
    expect(h.shown).toBe(false);
    expect(r.unknowable.has(h.turnId)).toBe(true);
  }
  for (const [id, from] of r.visible) expect(r.humans.slice(from).some((h) => h.turnId === id)).toBe(false);
}

async function assertExactlyOnce(s: S) {
  const v = await s.engine.view(s.id);
  expect(v.project.status).toBe('completed');
  // Every researcher got each of its prompts exactly once.
  for (const r of s.rp.researchers) {
    const sent = s.prompts(r.id);
    expect(sent).toHaveLength(WAVES);
    expect(new Set(sent).size).toBe(WAVES);
  }
  // The coordinator: one "Next" per wave plus the final one, one receipts message per wave, nothing twice.
  const coord = s.world.userTexts(s.coord);
  expect(s.nexts).toHaveLength(WAVES + 1);
  expect(new Set(s.nexts).size).toBe(WAVES + 1);
  expect(coord.filter((t) => t.includes('verified_receipts'))).toHaveLength(WAVES);
  expect(new Set(coord).size).toBe(coord.length);
  // Durable history must correspond to the actual browser sends, including the final Next.
  expect(v.rounds.map((r) => r.seq)).toEqual([1, 2, 3]);
  expect(v.turns.filter((t) => t.kind === 'next')).toHaveLength(WAVES + 1);
  expect(v.turns.filter((t) => t.kind === 'receipts')).toHaveLength(WAVES);
  // No lost or duplicated assignment.
  const ids = v.assignments.map((a) => a.v2!.assignmentId);
  expect(ids).toHaveLength(WAVES * s.rp.researchers.length);
  expect(new Set(ids).size).toBe(ids.length);
  expect(v.assignments.every((a) => a.status === 'completed')).toBe(true);
  // Shared state is clean: nothing queued or running, no live lease.
  const st = (await s.schedulerStore.load())!;
  expect(st.queue).toEqual([]);
  expect(st.running).toEqual([]);
  expect(await s.leases.live(s.clock.t)).toEqual([]);
}

/** No local model is called anywhere on these paths: any fetch (an Ollama/LM Studio call would be one) fails the test. */
let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is not allowed in this test')));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('MV3 worker termination at every step boundary of a wave (synthetic)', () => {
  it('baseline: two waves with no termination send everything exactly once, with no person asked', async () => {
    const s = seeded(await pool({ waves: WAVES, tag: 'mv3-base' }));
    const r = await run(s);
    expect(r.restarts).toBe(0);
    expect(r.humans).toEqual([]);
    expect(r.stalledMs).toBe(0);
    await assertExactlyOnce(s);
  }, 20_000);

  for (const b of BOUNDARIES) {
    it(`killed ${b.name}: a new worker recovers; nothing is sent twice or lost`, async () => {
      const s = seeded(await pool({ waves: WAVES, tag: 'mv3-kill' }));
      let fired = 0;
      const r = await run(s, (ctl) => {
        if (fired) return;
        const memo: Record<string, number> = {};
        ctl.hook = (phase, c, result) => {
          if (!fired && b.at(phase, c, memo, result)) {
            fired += 1;
            ctl.kill();
          }
        };
      });
      expect(fired).toBe(1);
      expect(r.restarts).toBe(1);
      assertHumans(r);
      // Liveness (#174 D2): whatever the boundary, a new worker goes on once the dead worker's short step lease
      // has run out. Orphaned conversation leases (killed between acquire and the scheduler commit) are reclaimed,
      // not waited out (that took a whole lease lifetime, 95 min, before the fix).
      expect(r.stalledMs).toBe(0);
      expect(r.resumeMs).toBeLessThanOrEqual(STEP_LEASE_TTL_MS + 2_000);
      // The orphaned lease is released by the new worker, never taken over while a send may have happened.
      if (b.name.startsWith('after the leases are taken')) expect(r.stats.leasesReclaimed).toBeGreaterThan(0);
      stalls.push({ boundary: b.name, stalledMs: r.stalledMs, resumeMs: r.resumeMs, humans: r.humans.length, reclaimed: r.stats.leasesReclaimed, takenOver: r.stats.leasesTakenOver });
      await assertExactlyOnce(s);
    });
  }

  it('rechecks the preceding wave before a recovered Next can be typed', async () => {
    const s = seeded(await pool({ waves: 2, tag: 'mv3-stale-gate' }));
    let fileId: string | undefined;
    let interrupted = false;
    const r = await run(s, (ctl) => {
      if (interrupted) return;
      ctl.hook = (phase, call) => {
        if (phase !== 'after' || call.op !== 'repo.putCoordinatorCheckpoint' ||
            (call.args[1] as LoopRound).seq !== 2 || (call.args[2] as ChatTurn).kind !== 'next') return;
        interrupted = true;
        fileId = s.sheet.values[1]![3]!;
        s.drive.trash(fileId);
        ctl.kill();
      };
    }).catch((error: unknown) => error);
    expect(interrupted).toBe(true);
    expect(s.nexts).toHaveLength(1);
    expect(r).toBeInstanceOf(Error);
    expect(await s.repo.getProject(s.id)).toMatchObject({
      status: 'awaiting_user',
      phase: 'requesting_next',
      blockedReason: expect.stringContaining('wave W-001 could not be reconciled'),
    });
    expect(s.world.userTexts(s.coord).filter((text) => text.includes('verified_receipts'))).toHaveLength(1);

    // Repair the existing delivery. The same saved Next can proceed after Resume.
    s.drive.nodes.get(fileId!)!.trashed = false;
    const engine = s.restart();
    await engine.resume(s.id);
    for (let i = 0; i < 80 && (await s.repo.getProject(s.id))?.status !== 'completed'; i++) {
      s.clock.tick(1_000);
      await engine.tick();
    }
    await assertExactlyOnce(s);
  }, 20_000);

  it('a worker that dies at the next boundary every time it starts still sends exactly once', async () => {
    const s = seeded(await pool({ waves: WAVES, tag: 'mv3-many' }));
    let k = 0;
    const r = await run(s, (ctl) => {
      const b = BOUNDARIES[k];
      if (!b) return;
      const memo: Record<string, number> = {};
      ctl.hook = (phase, c, result) => {
        if (!ctl.dead && b.at(phase, c, memo, result)) {
          k += 1;
          ctl.kill();
        }
      };
    });
    // Some boundaries are reached only once per run (e.g. the first queue write): the worker dies at each one it reaches.
    expect(r.restarts).toBe(k);
    expect(k).toBeGreaterThanOrEqual(5);
    assertHumans(r);
    await assertExactlyOnce(s);
  });

  it('reports the recovery stall per boundary', () => {
    // Informational: an orphaned lease of the dead worker keeps its conversation until the lease runs out.
    console.log('[mv3-durability] stalls', JSON.stringify(stalls));
  });
});

describe('leases and fencing across worker instances (synthetic)', () => {
  it('two workers acquiring the same conversation at once: exactly one lease; tokens never reused', async () => {
    const s = await pool({ tag: 'mv3-lease' });
    const key = 'perplexity:fixture-mv3-lease';
    const req = (holder: string) => s.leases.acquire({ conversationKey: key, projectId: s.rp.id, agentId: 'px-1', holder, now: s.clock.t, ttlMs: 60_000 });
    const results = await Promise.all([req('worker-a'), req('worker-b'), req('worker-a'), req('worker-b')]);
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    const first = ok[0]!.ok ? ok[0]!.lease.fencingToken : -1;
    // The lease lapses (the holder's worker died without releasing it); another worker takes it with a higher token.
    s.clock.tick(61_000);
    const taken = await req('worker-b');
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(taken.lease.fencingToken).toBeGreaterThan(first);
    // The dead worker's token is refused right before a send.
    expect(await s.leases.validateFence(key, first, s.clock.t)).toEqual({ ok: false, reason: 'superseded' });
    expect((await s.leases.validateFence(key, taken.lease.fencingToken, s.clock.t)).ok).toBe(true);
  });

  it('a worker that stalls after its write-ahead record (zombie) and a new worker: the zombie is fenced before Send; one send after a person checks', async () => {
    const s = seeded(await pool({ waves: 1, tag: 'mv3-zombie' }));
    // Worker A links and starts the wave, then stalls inside its first researcher insert (after the write-ahead record).
    const a = new WorkerControl();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let stalled = false;
    const engineA = worker(s, a, 'worker-a');
    await engineA.linkRegistry(s.id, s.rp.id);
    await engineA.start(s.id);
    // Wrap A's chat port so its first assignment insert waits on the gate.
    const chat = s.deps.chat;
    const origInsert = chat.insert.bind(chat);
    let target: string | undefined;
    chat.insert = async (tabId, platform, text) => {
      if (!stalled && text.includes('[Assignment ')) {
        stalled = true;
        target = text;
        await gate;
      }
      return origInsert(tabId, platform, text);
    };
    let stepA: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < 40 && !stalled; i++) {
      s.clock.tick(1_000);
      stepA = engineA.advance(s.id);
      await Promise.race([stepA, new Promise((r) => setTimeout(r, 0))]);
    }
    expect(stalled).toBe(true);
    // Worker B starts over the same storage while A is stalled. A's in-memory lock is A's only, but A also holds the
    // project's durable step lease (#174 D1): B steps the project only once that short lease has run out.
    const engineB = worker(s, new WorkerControl(), 'worker-b');
    await engineB.recover();
    let held: ChatTurn[] = [];
    for (let i = 0; i < 60 && !held.length; i++) {
      s.clock.tick(1_000);
      await engineB.advance(s.id);
      held = (await engineB.view(s.id)).turns.filter((t) => t.state === 'uncertain');
    }
    expect(engineB.durability.stepLeaseRefusals).toBeGreaterThan(0);
    // B saw the write-ahead record, could not find the message on the page, and holds it for a person instead of typing.
    expect(held.map((t) => t.text)).toEqual([target]);
    const conv = held[0]!.url;
    expect(s.world.userTexts(conv)).toEqual([]);
    // A wakes up with its prompt typed, checks its step lease right before Send, finds it superseded, and does not click Send.
    release();
    await stepA;
    expect(s.world.userTexts(conv)).toEqual([]);
    expect(s.world.calls.filter((c) => c.op === 'submit' && c.text === target)).toEqual([]);
    // A's stale write of the turn was refused (compare-and-set): B's "uncertain" record stands.
    expect((await engineB.view(s.id)).turns.find((t) => t.id === held[0]!.id)!.state).toBe('uncertain');
    // The person checks the page (not there), and B sends it exactly once.
    await engineB.resolveUncertain(held[0]!.id, s.world.userTexts(conv).includes(target!));
    for (let i = 0; i < 200; i++) {
      s.clock.tick(1_000);
      const p = await engineB.advance(s.id);
      if (p.status === 'awaiting_user' && p.phase === 'ready') break;
    }
    expect(s.world.userTexts(conv)).toEqual([target]);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
  });
});
