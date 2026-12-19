import { describe, expect, it } from 'vitest';
import { ASSIGNMENT_PROTOCOL, type AssignmentV2, type WaveEnvelope } from '../../src/research/orchestration/assignmentProtocol';
import { IndexedDbLeaseStore, MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { addResearcher, snapshotRoster, type RegistryProject, type RosterSnapshot } from '../../src/research/orchestration/registry';
import {
  DEFAULT_SCHEDULER_CONFIG,
  IndexedDbSchedulerStateStore,
  MemorySchedulerStateStore,
  SchedulerError,
  acquireForPlan,
  applyCooldown,
  blockAgent,
  commitDispatch,
  emptySchedulerState,
  enqueueWave,
  markFinished,
  planDispatch,
  setProjectBlocked,
  unblockAgent,
  type SchedulerConfig,
  type SchedulerState,
  type SchedulerStateStore,
} from '../../src/research/orchestration/scheduler';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { FOLDER_ID, T0, fixtureProject, perplexityUrl, seqRandom } from '../orchestrationFixtures';

const HOUR = 60 * 60 * 1_000;

function config(overrides: Partial<SchedulerConfig> = {}, px: Partial<SchedulerConfig['budgets']['perplexity']> = {}, gm: Partial<SchedulerConfig['budgets']['gemini']> = {}): SchedulerConfig {
  return {
    budgets: {
      perplexity: { maxConcurrent: 100, maxPerWindow: 10_000, windowMs: HOUR, ...px },
      gemini: { maxConcurrent: 100, maxPerWindow: 10_000, windowMs: HOUR, ...gm },
    },
    maxParallelPerProject: 100,
    maxStartsPerTick: 100,
    ...overrides,
  };
}

function wave(p: RegistryProject, waveId: string, now = T0, perAgent = 1, agents?: readonly string[]): { roster: RosterSnapshot; envelope: WaveEnvelope } {
  const roster = snapshotRoster(p, waveId, now);
  const assignments: AssignmentV2[] = roster.agents
    .filter((a) => !agents || agents.includes(a.agentId))
    .flatMap((a) =>
      Array.from({ length: perAgent }, (_, k) => ({
        assignmentId: `${waveId}-${a.agentId}-${k}`,
        agentId: a.agentId,
        provider: a.provider,
        required: a.required,
        objective: 'Synthetic objective',
        prompt: 'Synthetic prompt',
        deliverables: [],
        expectedFile: `${waveId}-${a.agentId}-${k}`,
        driveFolderId: FOLDER_ID,
        evidenceIds: [],
        completionRequirements: [],
      })),
    );
  return { roster, envelope: { protocol: ASSIGNMENT_PROTOCOL, projectId: p.id, waveId, wave: 1, nonce: 'n-fixture0000', assignments } };
}

function enqueue(s: SchedulerState, p: RegistryProject, waveId: string, now = T0, perAgent = 1): SchedulerState {
  const { roster, envelope } = wave(p, waveId, now, perAgent);
  return enqueueWave(s, envelope, roster, now);
}

/** One scheduler tick: plan, start, and (optionally) finish everything started. */
function tick(s: SchedulerState, cfg: SchedulerConfig, now: number, finish = true) {
  const plan = planDispatch(s, cfg, now);
  let next = commitDispatch(s, plan.start, now, cfg);
  if (finish) for (const it of plan.start) next = markFinished(next, it.id);
  return { plan, state: next };
}

describe('wave enqueue against the roster snapshot (#36)', () => {
  it.each([
    [4, 4],
    [10, 10],
  ])('queues a %i+%i roster with researcher affinity', (px, gm) => {
    const p = fixtureProject({ perplexity: px, gemini: gm, tag: `r${px}` });
    const { roster, envelope } = wave(p, 'W-1', T0, 2);
    const s = enqueueWave(emptySchedulerState(), envelope, roster, T0);
    expect(s.queue).toHaveLength((px + gm) * 2);
    const convOf = new Map(roster.agents.map((a) => [a.agentId, a.conversationKey]));
    for (const it of s.queue) expect(it.conversationKey).toBe(convOf.get(it.agentId));

    // Drain it: every item starts exactly once, always on its own researcher's
    // conversation, never two at once on one conversation.
    let state = s;
    const started: string[] = [];
    for (let i = 0; i < 10 && state.queue.length; i++) {
      const plan = planDispatch(state, config(), T0 + i);
      const convs = plan.start.map((x) => x.conversationKey);
      expect(new Set(convs).size).toBe(convs.length);
      for (const it of plan.start) expect(it.conversationKey).toBe(convOf.get(it.agentId));
      started.push(...plan.start.map((x) => x.id));
      state = commitDispatch(state, plan.start, T0 + i);
      for (const it of plan.start) state = markFinished(state, it.id);
    }
    expect(state.queue).toHaveLength(0);
    expect(new Set(started).size).toBe((px + gm) * 2);
  });

  it('rejects researchers outside the snapshot; agents added between waves join the next wave', () => {
    let p = fixtureProject({ perplexity: 2, gemini: 2, tag: 'add' });
    const w1 = snapshotRoster(p, 'W-1', T0);
    p = addResearcher(p, { provider: 'perplexity', conversationUrl: perplexityUrl('add-px-new') }, T0 + 1, seqRandom('new'));
    const newId = p.researchers.at(-1)!.id;
    expect(w1.agents.map((a) => a.agentId)).not.toContain(newId);

    const e1 = wave(p, 'W-1', T0 + 2).envelope; // includes the new agent
    expect(() => enqueueWave(emptySchedulerState(), e1, w1, T0 + 2)).toThrow(SchedulerError);
    try {
      enqueueWave(emptySchedulerState(), e1, w1, T0 + 2);
    } catch (e) {
      expect((e as SchedulerError).code).toBe('roster');
    }
    // The frozen roster still accepts the original agents.
    const original = { ...e1, assignments: e1.assignments.filter((a) => a.agentId !== newId) };
    let s = enqueueWave(emptySchedulerState(), original, w1, T0 + 2);
    expect(s.queue.some((i) => i.agentId === newId)).toBe(false);

    // Wave 2 snapshots the new roster and the new agent is scheduled.
    const w2 = wave(p, 'W-2', T0 + 3);
    s = enqueueWave(s, w2.envelope, w2.roster, T0 + 3);
    expect(s.queue.filter((i) => i.agentId === newId)).toHaveLength(1);
  });

  it('rejects provider mismatch, duplicate waves, foreign rosters and conversations of another project', () => {
    const a = fixtureProject({ perplexity: 2, gemini: 1, tag: 'dupa' });
    const b = fixtureProject({ perplexity: 2, gemini: 1, tag: 'dupb' });
    const { roster, envelope } = wave(a, 'W-1');
    const bad = { ...envelope, assignments: envelope.assignments.map((x, i) => (i === 0 ? { ...x, provider: 'gemini' as const } : x)) };
    expect(() => enqueueWave(emptySchedulerState(), bad, roster, T0)).toThrow(/not a gemini researcher/);
    const s = enqueueWave(emptySchedulerState(), envelope, roster, T0);
    expect(() => enqueueWave(s, envelope, roster, T0)).toThrow(/already queued/);
    expect(() => enqueueWave(s, { ...envelope, projectId: b.id }, roster, T0)).toThrow(/different project/);
    expect(() => enqueueWave(s, { ...envelope, waveId: 'W-9' }, roster, T0)).toThrow(/does not match/);
    // Project B claiming a conversation already queued for project A (synthetic clash).
    const wb = wave(b, 'W-1');
    const clashing = { ...wb.roster, agents: wb.roster.agents.map((x, i) => (i === 0 ? { ...x, conversationKey: roster.agents[0]!.conversationKey } : x)) };
    expect(() => enqueueWave(s, wb.envelope, clashing, T0)).toThrow(/another project/);
  });
});

describe('fair dispatch across projects (#36)', () => {
  it('serves three projects fairly over many ticks without starvation', () => {
    const projects = ['fa', 'fb', 'fc'].map((tag, i) => fixtureProject({ perplexity: 4 + i * 3, gemini: 4 + i * 3, tag }));
    let s = emptySchedulerState();
    // Unequal backlogs: 24, 42 and 60 items.
    for (const p of projects) s = enqueue(s, p, 'W-1', T0, 3);
    const cfg = config({ maxStartsPerTick: 3 }, { maxConcurrent: 2 }, { maxConcurrent: 2 });
    const served = new Map(projects.map((p) => [p.id, 0]));
    let ticks = 0;
    let maxGap = 0;
    while (s.queue.length && ticks < 500) {
      const r = tick(s, cfg, T0 + ticks * 1_000);
      for (const it of r.plan.start) served.set(it.projectId, served.get(it.projectId)! + 1);
      s = r.state;
      ticks++;
      const backlogged = projects.filter((p) => s.queue.some((i) => i.projectId === p.id)).map((p) => served.get(p.id)!);
      if (backlogged.length > 1) maxGap = Math.max(maxGap, Math.max(...backlogged) - Math.min(...backlogged));
      if (r.plan.start.length === 0) break;
    }
    expect(s.queue).toHaveLength(0);
    expect([...served.values()]).toEqual([24, 42, 60]);
    // While projects are all still waiting, their served counts never drift apart by more than one.
    expect(maxGap).toBeLessThanOrEqual(1);
  });

  it('a large, high-priority backlog cannot starve a small project', () => {
    const big = fixtureProject({ perplexity: 10, gemini: 10, tag: 'big' });
    const small = fixtureProject({ perplexity: 1, gemini: 0, tag: 'small' });
    let s = enqueue(emptySchedulerState(), big, 'W-1', T0, 3);
    s = { ...s, queue: s.queue.map((i) => ({ ...i, priority: 100 })) };
    s = enqueue(s, small, 'W-1', T0 + 5);
    const plan = planDispatch(s, config({ maxStartsPerTick: 2 }), T0 + 10);
    expect(plan.start.map((i) => i.projectId).sort()).toEqual([big.id, small.id].sort());
  });

  it('orders a project by priority then age, deterministically', () => {
    const p = fixtureProject({ perplexity: 3, gemini: 0, tag: 'prio' });
    let s = enqueue(emptySchedulerState(), p, 'W-1');
    s = { ...s, queue: s.queue.map((i, k) => ({ ...i, priority: k === 2 ? 90 : 10 })) };
    const plan = planDispatch(s, config({ maxStartsPerTick: 1 }), T0);
    expect(plan.start[0]!.id).toBe(s.queue[2]!.id);
    expect(planDispatch(s, config({ maxStartsPerTick: 1 }), T0)).toEqual(plan);
  });

  it('respects per-project parallelism', () => {
    const a = fixtureProject({ perplexity: 4, gemini: 4, tag: 'para' });
    const b = fixtureProject({ perplexity: 4, gemini: 4, tag: 'parb' });
    let s = enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1');
    const cfg = config({ maxParallelPerProject: 3 });
    const plan = planDispatch(s, cfg, T0);
    expect(plan.start.filter((i) => i.projectId === a.id)).toHaveLength(3);
    expect(plan.start.filter((i) => i.projectId === b.id)).toHaveLength(3);
    s = commitDispatch(s, plan.start, T0);
    expect(planDispatch(s, cfg, T0 + 1).start).toHaveLength(0);
    expect(planDispatch(s, cfg, T0 + 1).deferred.every((d) => d.reason === 'project_parallelism')).toBe(true);
  });
});

describe('provider budgets (#36)', () => {
  it('caps concurrent runs per provider', () => {
    const p = fixtureProject({ perplexity: 6, gemini: 6, tag: 'conc' });
    let s = enqueue(emptySchedulerState(), p, 'W-1');
    const cfg = config({}, { maxConcurrent: 2 }, { maxConcurrent: 3 });
    const plan = planDispatch(s, cfg, T0);
    expect(plan.start.filter((i) => i.provider === 'perplexity')).toHaveLength(2);
    expect(plan.start.filter((i) => i.provider === 'gemini')).toHaveLength(3);
    s = commitDispatch(s, plan.start, T0, cfg);
    expect(planDispatch(s, cfg, T0 + 1).start).toHaveLength(0);
    s = markFinished(s, plan.start.find((i) => i.provider === 'perplexity')!.id);
    expect(planDispatch(s, cfg, T0 + 2).start.map((i) => i.provider)).toEqual(['perplexity']);
  });

  it('caps starts per sliding window even when runs finish', () => {
    const p = fixtureProject({ perplexity: 6, gemini: 0, tag: 'win' });
    let s = enqueue(emptySchedulerState(), p, 'W-1');
    const cfg = config({}, { maxPerWindow: 3, windowMs: 10 * 60_000 });
    let r = tick(s, cfg, T0);
    expect(r.plan.start).toHaveLength(3);
    s = r.state;
    r = tick(s, cfg, T0 + 5 * 60_000);
    expect(r.plan.start).toHaveLength(0);
    expect(r.plan.deferred.every((d) => d.reason === 'provider_window')).toBe(true);
    r = tick(s, cfg, T0 + 10 * 60_000 + 1);
    expect(r.plan.start).toHaveLength(3);
  });

  it('rejects an invalid configuration', () => {
    expect(() => planDispatch(emptySchedulerState(), config({ maxParallelPerProject: 0 }), T0)).toThrow(SchedulerError);
    expect(() => planDispatch(emptySchedulerState(), config({}, { windowMs: 0 }), T0)).toThrow(SchedulerError);
    expect(() => planDispatch(emptySchedulerState(), config({}, {}, { maxConcurrentPerAccount: 1.5 }), T0)).toThrow(SchedulerError);
    expect(() => planDispatch(emptySchedulerState(), config({}, {}, { maxConcurrentPerAccount: -1 }), T0)).toThrow(SchedulerError);
    expect(planDispatch(emptySchedulerState(), config({}, {}, { maxConcurrentPerAccount: 2 }), T0).start).toEqual([]);
  });
});

describe('cooldowns, blocked agents and leases (#36)', () => {
  it('a provider quota cooldown pauses that provider only; other projects and providers keep going', () => {
    const a = fixtureProject({ perplexity: 2, gemini: 2, tag: 'cda' });
    const b = fixtureProject({ perplexity: 2, gemini: 2, tag: 'cdb' });
    let s = enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1');
    s = applyCooldown(s, { scope: 'provider', key: 'perplexity', until: T0 + 30 * 60_000, reason: 'usage limit notice' }, T0);
    const plan = planDispatch(s, config(), T0 + 1);
    expect(plan.start).toHaveLength(4);
    expect(plan.start.every((i) => i.provider === 'gemini')).toBe(true);
    expect(new Set(plan.start.map((i) => i.projectId))).toEqual(new Set([a.id, b.id]));
    expect(plan.deferred.filter((d) => d.reason === 'provider_cooldown')).toHaveLength(4);
    s = commitDispatch(s, plan.start, T0 + 1);
    expect(planDispatch(s, config(), T0 + 30 * 60_000 + 1).start.every((i) => i.provider === 'perplexity')).toBe(true);
  });

  it('a conversation cooldown pauses one researcher only and keeps the later deadline', () => {
    const p = fixtureProject({ perplexity: 3, gemini: 0, tag: 'cdc' });
    let s = enqueue(emptySchedulerState(), p, 'W-1');
    const key = s.queue[0]!.conversationKey;
    s = applyCooldown(s, { scope: 'conversation', key, until: T0 + 60_000, reason: 'quota' }, T0);
    s = applyCooldown(s, { scope: 'conversation', key, until: T0 + 30_000, reason: 'shorter' }, T0);
    expect(s.cooldowns).toEqual([{ scope: 'conversation', key, until: T0 + 60_000, reason: 'quota' }]);
    const plan = planDispatch(s, config(), T0 + 1);
    expect(plan.start).toHaveLength(2);
    expect(plan.start.some((i) => i.conversationKey === key)).toBe(false);
    expect(plan.deferred).toEqual([{ itemId: s.queue[0]!.id, reason: 'conversation_cooldown' }]);
    expect(() => applyCooldown(s, { scope: 'provider', key: 'gemini', until: T0 + 30 * 24 * HOUR, reason: 'x' }, T0)).toThrow(SchedulerError);
  });

  it('a blocked agent in project A does not stall project B or A’s other researchers', () => {
    const a = fixtureProject({ perplexity: 2, gemini: 1, tag: 'bla' });
    const b = fixtureProject({ perplexity: 2, gemini: 1, tag: 'blb' });
    let s = enqueue(enqueue(emptySchedulerState(), a, 'W-1', T0, 2), b, 'W-1', T0, 2);
    const stuck = a.researchers[0]!.id;
    s = blockAgent(s, { projectId: a.id, agentId: stuck, reason: 'sign-in required' });
    const cfg = config({ maxStartsPerTick: 100 });
    let state = s;
    for (let i = 0; i < 5; i++) state = tick(state, cfg, T0 + i).state;
    expect(state.queue.filter((i) => i.projectId === b.id)).toHaveLength(0);
    expect(state.queue.map((i) => i.agentId)).toEqual([stuck, stuck]);
    expect(planDispatch(state, cfg, T0 + 10).deferred.every((d) => d.reason === 'agent_blocked')).toBe(true);
    state = unblockAgent(state, a.id, stuck);
    expect(planDispatch(state, cfg, T0 + 11).start.map((i) => i.agentId)).toEqual([stuck]);
  });

  it('a blocked project does not stall others', () => {
    const a = fixtureProject({ perplexity: 1, gemini: 1, tag: 'bpa' });
    const b = fixtureProject({ perplexity: 1, gemini: 1, tag: 'bpb' });
    let s = enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1');
    s = setProjectBlocked(s, a.id, true);
    const plan = planDispatch(s, config(), T0);
    expect(plan.start.every((i) => i.projectId === b.id)).toBe(true);
    expect(plan.start).toHaveLength(2);
    expect(planDispatch(setProjectBlocked(s, a.id, false), config(), T0).start).toHaveLength(4);
  });

  it('never picks a conversation leased elsewhere, or two items of one researcher at once', () => {
    const p = fixtureProject({ perplexity: 2, gemini: 0, tag: 'lsd' });
    const s = enqueue(emptySchedulerState(), p, 'W-1', T0, 3);
    const [k0, k1] = [...new Set(s.queue.map((i) => i.conversationKey))];
    const plan = planDispatch(s, config(), T0, [{ conversationKey: k0!, expiresAt: T0 + 1_000 }]);
    expect(plan.start.map((i) => i.conversationKey)).toEqual([k1]);
    // Expired leases no longer hold.
    expect(planDispatch(s, config(), T0 + 1_000, [{ conversationKey: k0!, expiresAt: T0 + 1_000 }]).start).toHaveLength(2);
  });

  it('two workers racing on the same plan start each conversation once', async () => {
    const db = await openDatabase(`sched-leases-${Math.random()}`);
    const leases = new IndexedDbLeaseStore(async () => db);
    const a = fixtureProject({ perplexity: 4, gemini: 4, tag: 'race' });
    const s = enqueue(emptySchedulerState(), a, 'W-1');
    const plan = planDispatch(s, config(), T0);
    const [w1, w2] = await Promise.all([acquireForPlan(plan, leases, 'worker-1', T0, 60_000), acquireForPlan(plan, leases, 'worker-2', T0, 60_000)]);
    expect(w1.started.length + w2.started.length).toBe(plan.start.length);
    const owners = [...w1.started, ...w2.started].map((x) => x.item.conversationKey);
    expect(new Set(owners).size).toBe(owners.length);
    expect(w1.lost.length + w2.lost.length).toBe(plan.start.length);
    // A worker's next plan sees the other's leases and skips them.
    const live = await leases.live(T0 + 1);
    expect(planDispatch(s, config(), T0 + 1, live).start).toHaveLength(0);
    db.close();
  });

  it('memory lease store: stale worker cannot submit after the scheduler restarts its item', async () => {
    const leases = new MemoryLeaseStore();
    const p = fixtureProject({ perplexity: 1, gemini: 0, tag: 'stale' });
    let s = enqueue(emptySchedulerState(), p, 'W-1');
    const plan = planDispatch(s, config(), T0);
    const first = await acquireForPlan(plan, leases, 'worker-1', T0, 10_000);
    s = commitDispatch(s, first.started.map((x) => x.item), T0);
    // Worker 1 hangs; its lease expires; the item is handed back and retried by worker 2.
    s = markFinished(s, first.started[0]!.item.id, { requeue: true });
    const retry = await acquireForPlan(planDispatch(s, config(), T0 + 10_001, await leases.live(T0 + 10_001)), leases, 'worker-2', T0 + 10_001, 10_000);
    expect(retry.started).toHaveLength(1);
    const key = retry.started[0]!.item.conversationKey;
    expect(await leases.validateFence(key, first.started[0]!.lease.fencingToken, T0 + 10_002)).toEqual({ ok: false, reason: 'superseded' });
    expect(await leases.validateFence(key, retry.started[0]!.lease.fencingToken, T0 + 10_002)).toMatchObject({ ok: true });
  });
});

const stateStores: [string, () => Promise<{ store: SchedulerStateStore; reopen: () => Promise<SchedulerStateStore> }>][] = [
  [
    'memory',
    async () => {
      const store = new MemorySchedulerStateStore();
      return { store, reopen: async () => store };
    },
  ],
  [
    'indexeddb',
    async () => {
      const name = `sched-${Math.random()}`;
      const db = await openDatabase(name);
      return {
        store: new IndexedDbSchedulerStateStore(async () => db),
        reopen: async () => {
          db.close();
          const db2 = await openDatabase(name);
          return new IndexedDbSchedulerStateStore(async () => db2);
        },
      };
    },
  ],
];

describe.each(stateStores)('scheduler persistence (#36, %s)', (_name, make) => {
  it('round-trips queue, running work, cooldowns and budget windows across a restart', async () => {
    const { store, reopen } = await make();
    const a = fixtureProject({ perplexity: 4, gemini: 4, tag: 'pa' });
    const b = fixtureProject({ perplexity: 4, gemini: 4, tag: 'pb' });
    const cfg = config({ maxStartsPerTick: 3 }, { maxPerWindow: 4 });
    let s = enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1');
    s = applyCooldown(s, { scope: 'provider', key: 'gemini', until: T0 + HOUR, reason: 'usage limit' }, T0);
    s = blockAgent(s, { projectId: b.id, agentId: b.researchers[1]!.id, reason: 'blocked' });
    const p1 = planDispatch(s, cfg, T0);
    s = commitDispatch(s, p1.start, T0, cfg);
    const saved = await store.save(s);
    expect(saved.revision).toBe(1);

    const restarted = await reopen();
    const loaded = await restarted.load();
    expect(loaded).toEqual(saved);
    // Same decisions after the restart as before it.
    expect(planDispatch(loaded!, cfg, T0 + 1)).toEqual(planDispatch(saved, cfg, T0 + 1));
    expect(loaded!.cooldowns).toHaveLength(1);
    expect(loaded!.running).toHaveLength(3);
    expect(loaded!.starts).toHaveLength(3);
    // The window remembered across the restart: only one more Perplexity start.
    const p2 = planDispatch(loaded!, cfg, T0 + 1);
    expect(p2.start.filter((i) => i.provider === 'perplexity')).toHaveLength(1);
    expect(p2.start.some((i) => i.provider === 'gemini')).toBe(false);
  });

  it('refuses a save based on a stale revision', async () => {
    const { store } = await make();
    const first = await store.save(emptySchedulerState());
    await store.save(first);
    await expect(store.save(first)).rejects.toMatchObject({ code: 'conflict' });
    await expect(store.save({ ...first, queue: 'x' } as unknown as SchedulerState)).rejects.toMatchObject({ code: 'invalid' });
    expect(await store.load('other-pool')).toBeUndefined();
  });
});

describe('defaults', () => {
  it('the default configuration is valid', () => {
    expect(planDispatch(emptySchedulerState(), DEFAULT_SCHEDULER_CONFIG, T0)).toEqual({ start: [], deferred: [] });
  });
});
