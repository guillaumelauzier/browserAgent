/**
 * Multi-project scheduling and exclusive conversation leases (#36), through
 * the shared scheduler state store and lease store, with two or three
 * projects running at once:
 *
 *  - fairness: no project starves behind another's backlog;
 *  - per-provider and per-account concurrency limits hold across projects;
 *  - one conversation configured in two projects is refused at configuration
 *    time, and is never leased to both even when a roster is forged;
 *  - an expired lease is reclaimed after a simulated crash, and fencing keeps
 *    the stale holder from submitting;
 *  - usage-limit cooldowns (#120) hold every project sharing the account.
 *
 * Synthetic only: fixture projects, fake chat pages, no network.
 */
import { describe, expect, it } from 'vitest';
import { previewDraft, draftFromProject } from '../../src/research/orchestration/configDraft';
import { ASSIGNMENT_PROTOCOL, type AssignmentV2, type WaveEnvelope } from '../../src/research/orchestration/assignmentProtocol';
import { IndexedDbLeaseStore, MemoryLeaseStore, type ConversationLease, type LeaseStore } from '../../src/research/orchestration/leases';
import { createProject, snapshotRoster, type NewResearcherInput, type RegistryProject, type RosterSnapshot } from '../../src/research/orchestration/registry';
import { IndexedDbRegistryStore, MemoryRegistryStore, type RegistryStore } from '../../src/research/orchestration/RegistryStore';
import {
  IndexedDbSchedulerStateStore,
  MemorySchedulerStateStore,
  SchedulerError,
  accountKeyOf,
  acquireForPlan,
  activeCooldown,
  applyCooldown,
  commitDispatch,
  emptySchedulerState,
  enqueueWave,
  markFinished,
  planDispatch,
  reclaimStale,
  recordQuotaCooldown,
  type SchedulerConfig,
  type SchedulerState,
  type SchedulerStateStore,
  type WorkItem,
} from '../../src/research/orchestration/scheduler';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { pool } from './poolHarness';

const HOUR = 60 * 60 * 1_000;
const TTL = 60_000;

function config(o: Partial<SchedulerConfig> = {}, px: Partial<SchedulerConfig['budgets']['perplexity']> = {}, gm: Partial<SchedulerConfig['budgets']['gemini']> = {}): SchedulerConfig {
  return {
    budgets: {
      perplexity: { maxConcurrent: 100, maxPerWindow: 10_000, windowMs: HOUR, ...px },
      gemini: { maxConcurrent: 100, maxPerWindow: 10_000, windowMs: HOUR, ...gm },
    },
    maxParallelPerProject: 100,
    maxStartsPerTick: 100,
    ...o,
  };
}

function project(tag: string, researchers: NewResearcherInput[]): RegistryProject {
  return createProject({ id: `prj-${tag}`, name: `Fixture ${tag}`, coordinatorUrl: chatgptUrl(`${tag}-coord`), researchers, drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' } }, T0, seqRandom(`${tag}x`));
}

function wave(p: RegistryProject, waveId: string, perAgent = 1, roster: RosterSnapshot = snapshotRoster(p, waveId, T0)): { roster: RosterSnapshot; envelope: WaveEnvelope } {
  const assignments: AssignmentV2[] = roster.agents.flatMap((a) =>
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

const enqueue = (s: SchedulerState, p: RegistryProject, waveId: string, perAgent = 1) => {
  const { roster, envelope } = wave(p, waveId, perAgent);
  return enqueueWave(s, envelope, roster, T0);
};

/** In-flight work of one worker: the item and its lease. */
interface Job {
  item: WorkItem;
  lease: ConversationLease;
  doneAt: number;
}

/**
 * One scheduling worker over the shared, durable stores, as the engine uses
 * them: load the state, reclaim crashed work, plan against the live leases,
 * take the leases, commit with compare-and-set; finish work after `workMs`
 * with the fence checked right before the "submit", then release.
 */
function worker(holder: string, stores: { state: SchedulerStateStore; leases: LeaseStore }, cfg: SchedulerConfig, workMs: (it: WorkItem) => number) {
  const jobs: Job[] = [];
  const submitted: WorkItem[] = [];
  /** Finishes work that is due (or all of it): fence first, then submit, then release. */
  const finish = async (now: number, all = false) => {
    for (const j of jobs.filter((x) => all || x.doneAt <= now)) {
      jobs.splice(jobs.indexOf(j), 1);
      const fence = await stores.leases.validateFence(j.item.conversationKey, j.lease.fencingToken, now);
      if (!fence.ok) continue;
      submitted.push(j.item);
      await stores.leases.release(j.item.conversationKey, j.lease.fencingToken, now);
      const st = (await stores.state.load())!;
      await stores.state.save(markFinished(st, j.item.id));
    }
  };
  return {
    jobs,
    submitted,
    finish,
    async tick(now: number) {
      await finish(now);
      // Renew what is still running.
      for (const j of jobs) {
        const r = await stores.leases.renew({ conversationKey: j.item.conversationKey, holder, fencingToken: j.lease.fencingToken, now, ttlMs: TTL });
        if (r.ok) j.lease = r.lease;
      }
      const live = await stores.leases.live(now);
      const loaded = (await stores.state.load()) ?? emptySchedulerState();
      const { state } = reclaimStale(loaded, live, now);
      const plan = planDispatch(state, cfg, now, live);
      const { started } = await acquireForPlan(plan, stores.leases, holder, now, TTL);
      const saved = await stores.state.save(commitDispatch(state, started.map((x) => x.item), now, cfg));
      for (const x of started) jobs.push({ ...x, doneAt: now + workMs(x.item) });
      return { plan, started: started.map((x) => x.item), state: saved };
    },
  };
}

async function idbStores() {
  const db = await openDatabase(`multi-${Math.random()}`);
  return { db, state: new IndexedDbSchedulerStateStore(async () => db) as SchedulerStateStore, leases: new IndexedDbLeaseStore(async () => db) as LeaseStore, registry: new IndexedDbRegistryStore(async () => db) as RegistryStore };
}

describe('fair scheduling across projects (#36)', () => {
  it('three projects, one with a large backlog: every project is served every round and none starves', async () => {
    const { db, state, leases } = await idbStores();
    const big = fixtureProject({ tag: 'big', perplexity: 4, gemini: 4 });
    const small = fixtureProject({ tag: 'small', perplexity: 1, gemini: 1 });
    const mid = fixtureProject({ tag: 'mid', perplexity: 2, gemini: 0 });
    let s = enqueue(emptySchedulerState(), big, 'W-1', 10); // 80 items
    s = enqueue(s, small, 'W-1', 3); // 6 items
    s = enqueue(s, mid, 'W-1', 3); // 6 items
    await state.save(s);
    // Three starts per tick and four per provider at once: the big project could fill every slot alone.
    const cfg = config({ maxStartsPerTick: 3 }, { maxConcurrent: 4 }, { maxConcurrent: 4 });
    const w = worker('worker-1', { state, leases }, cfg, () => 5_000);
    const firstStart = new Map<string, number>();
    const doneAt = new Map<string, number>();
    let t = T0;
    for (let i = 0; i < 200; i++) {
      t += 1_000;
      const { plan, started } = await w.tick(t);
      for (const it of started) if (!firstStart.has(it.projectId)) firstStart.set(it.projectId, t);
      // Whenever a project has work that fits, a tick never starts two items of one project before one of another.
      const per = new Map<string, number>();
      for (const it of started) per.set(it.projectId, (per.get(it.projectId) ?? 0) + 1);
      if (per.size > 1) expect(Math.max(...per.values()) - Math.min(...per.values())).toBeLessThanOrEqual(1);
      expect(plan.start.length).toBeLessThanOrEqual(3);
      for (const p of [big, small, mid]) if (!doneAt.has(p.id) && w.submitted.filter((x) => x.projectId === p.id).length === (p === big ? 80 : 6)) doneAt.set(p.id, t);
      if (doneAt.size === 3) break;
    }
    expect(doneAt.size).toBe(3);
    // All three started in the very first tick.
    expect([...firstStart.values()]).toEqual([T0 + 1_000, T0 + 1_000, T0 + 1_000]);
    // The small projects finish long before the big backlog does.
    expect(doneAt.get(small.id)!).toBeLessThan(doneAt.get(big.id)!);
    expect(doneAt.get(mid.id)!).toBeLessThan(doneAt.get(big.id)!);
    // Every item ran exactly once.
    expect(w.submitted).toHaveLength(92);
    expect(new Set(w.submitted.map((x) => x.id)).size).toBe(92);
    const final = (await state.load())!;
    expect(final.queue).toEqual([]);
    expect(final.running).toEqual([]);
    db.close();
  });

  it('a blocked project, a blocked researcher or a cooling provider holds back only its own work', async () => {
    const a = fixtureProject({ tag: 'blk-a', perplexity: 2, gemini: 2 });
    const b = fixtureProject({ tag: 'blk-b', perplexity: 2, gemini: 2 });
    const c = fixtureProject({ tag: 'blk-c', perplexity: 2, gemini: 2 });
    let s = enqueue(enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1'), c, 'W-1');
    s = { ...s, blockedProjects: [a.id], blockedAgents: [{ projectId: b.id, agentId: b.researchers[0]!.id, reason: 'Sign in' }] };
    s = applyCooldown(s, { scope: 'provider', key: 'gemini', until: T0 + 60_000, reason: 'synthetic' }, T0);
    const plan = planDispatch(s, config(), T0);
    const started = plan.start.map((i) => `${i.projectId}/${i.agentId}`).sort();
    expect(started).toEqual([`${b.id}/${b.researchers[1]!.id}`, `${c.id}/${c.researchers[0]!.id}`, `${c.id}/${c.researchers[1]!.id}`].sort());
    const reasons = new Map(plan.deferred.map((d) => [d.itemId, d.reason]));
    expect([...reasons.values()].filter((r) => r === 'project_blocked')).toHaveLength(4);
    expect([...reasons.values()].filter((r) => r === 'agent_blocked')).toHaveLength(1);
    expect([...reasons.values()].filter((r) => r === 'provider_cooldown')).toHaveLength(4);
  });
});

describe('concurrency limits across projects (#36)', () => {
  it('per-provider and per-account caps hold at every tick, counted across all projects', async () => {
    const state = new MemorySchedulerStateStore();
    const leases = new MemoryLeaseStore();
    // Gemini on two accounts (u1, u2) in both projects; Perplexity in both.
    const roster = (tag: string): NewResearcherInput[] => [
      { provider: 'perplexity', conversationUrl: perplexityUrl(`${tag}-px-0`) },
      { provider: 'perplexity', conversationUrl: perplexityUrl(`${tag}-px-1`) },
      { provider: 'perplexity', conversationUrl: perplexityUrl(`${tag}-px-2`) },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-0`, 1) },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-1`, 1) },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-2`, 2) },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-3`, 2) },
    ];
    const a = project('cap-a', roster('cap-a'));
    const b = project('cap-b', roster('cap-b'));
    await state.save(enqueue(enqueue(emptySchedulerState(), a, 'W-1', 3), b, 'W-1', 3));
    const cfg = config({}, { maxConcurrent: 2 }, { maxConcurrent: 3, maxConcurrentPerAccount: 1 });
    const w = worker('worker-1', { state, leases }, cfg, (it) => (it.provider === 'gemini' ? 7_000 : 4_000));
    let t = T0;
    let sawBothAccounts = false;
    for (let i = 0; i < 400 && w.submitted.length < 42; i++) {
      t += 1_000;
      const { state: st } = await w.tick(t);
      const running = st.running.map((r) => r.item);
      expect(running.filter((x) => x.provider === 'perplexity').length).toBeLessThanOrEqual(2);
      expect(running.filter((x) => x.provider === 'gemini').length).toBeLessThanOrEqual(3);
      const perAccount = new Map<string, number>();
      for (const x of running.filter((y) => y.provider === 'gemini')) perAccount.set(accountKeyOf(x.conversationKey), (perAccount.get(accountKeyOf(x.conversationKey)) ?? 0) + 1);
      for (const n of perAccount.values()) expect(n).toBeLessThanOrEqual(1);
      if (perAccount.size === 2) sawBothAccounts = true;
      // One conversation never runs two items, whatever the project.
      expect(new Set(running.map((x) => x.conversationKey)).size).toBe(running.length);
    }
    expect(w.submitted).toHaveLength(42);
    // The per-account cap is not a provider cap: two Gemini accounts ran side by side.
    expect(sawBothAccounts).toBe(true);
    // The account cap is reported as such.
    const queued = enqueue(emptySchedulerState(), a, 'W-2');
    const busyU1 = commitDispatch(queued, [queued.queue.find((x) => x.agentId === a.researchers[3]!.id)!], T0, cfg);
    const probe = planDispatch(busyU1, cfg, T0);
    expect(probe.deferred.find((d) => d.itemId.includes(a.researchers[4]!.id))?.reason).toBe('account_concurrency');
    expect(probe.start.some((x) => x.agentId === a.researchers[5]!.id)).toBe(true);
  });

  it('accountKeyOf: a Gemini /u/N index is its own account; other providers have one account', () => {
    expect(accountKeyOf('gemini:u1:app:fixture-a')).toBe('gemini:u1');
    expect(accountKeyOf('gemini:u12:gem:x/y')).toBe('gemini:u12');
    expect(accountKeyOf('gemini:app:legacy')).toBe('gemini:u0');
    expect(accountKeyOf('perplexity:search:fixture-a')).toBe('perplexity');
    expect(accountKeyOf('chatgpt:c:fixture-a')).toBe('chatgpt');
  });
});

describe('one conversation in two projects (#36)', () => {
  it.each([
    ['memory', async () => ({ registry: new MemoryRegistryStore() as RegistryStore, close: () => undefined })],
    [
      'indexeddb',
      async () => {
        const { db, registry } = await idbStores();
        return { registry, close: () => db.close() };
      },
    ],
  ])('is refused at configuration time (%s registry), in the editor preview and in the store', async (_n, make) => {
    const { registry, close } = await make();
    const a = await registry.save(fixtureProject({ tag: 'dup-a', perplexity: 2, gemini: 2 }), null);
    const shared = a.researchers[1]!.conversationUrl!;
    // A second project reusing A's researcher conversation.
    const b = project('dup-b', [{ provider: 'perplexity', conversationUrl: shared }, { provider: 'gemini', conversationUrl: geminiUrl('dup-b-gm') }]);
    await expect(registry.save(b, null)).rejects.toThrow(/use the same conversation/);
    // A second project whose coordinator is A's coordinator.
    const c = project('dup-c', [{ provider: 'perplexity', conversationUrl: perplexityUrl('dup-c-px') }]);
    c.coordinator.active.conversationUrl = a.coordinator.active.conversationUrl;
    await expect(registry.save(c, null)).rejects.toThrow(/use the same conversation/);
    // Editing an existing project to point at A's conversation is refused too.
    const d = await registry.save(project('dup-d', [{ provider: 'gemini', conversationUrl: geminiUrl('dup-d-gm') }]), null);
    const draft = draftFromProject(d);
    draft.rows[0]!.conversationUrl = a.researchers[2]!.conversationUrl!;
    expect(previewDraft(draft, d, await registry.list(), T0)).toMatchObject({ ok: false, problems: [expect.stringMatching(/same conversation/)] });
    const forged = structuredClone(d);
    forged.researchers[0]!.conversationUrl = a.researchers[2]!.conversationUrl!;
    await expect(registry.save(forged, d.revision)).rejects.toThrow(/use the same conversation/);
    // Nothing of the refused saves was stored.
    expect((await registry.list()).map((p) => p.id).sort()).toEqual([a.id, d.id].sort());
    expect((await registry.get(d.id))!.researchers[0]!.conversationUrl).toBe(geminiUrl('dup-d-gm'));
    close();
  });

  it('even with forged rosters, the scheduler and the lease store never give one conversation to both projects', async () => {
    const leases = new MemoryLeaseStore();
    const a = fixtureProject({ tag: 'forge-a', perplexity: 1, gemini: 0 });
    const b = fixtureProject({ tag: 'forge-b', perplexity: 1, gemini: 0 });
    // B's roster is forged to carry A's conversation key (the registry would have refused it).
    const real = snapshotRoster(b, 'W-1', T0);
    const forgedRoster: RosterSnapshot = { ...real, agents: real.agents.map((x) => ({ ...x, conversationKey: snapshotRoster(a, 'W-1', T0).agents[0]!.conversationKey })) };
    let s = enqueue(emptySchedulerState(), a, 'W-1');
    const forged = wave(b, 'W-1', 1, forgedRoster);
    // While A has the conversation queued or running, B's wave is refused outright.
    expect(() => enqueueWave(s, forged.envelope, forged.roster, T0)).toThrow(SchedulerError);
    try {
      enqueueWave(s, forged.envelope, forged.roster, T0);
    } catch (e) {
      expect((e as SchedulerError).code).toBe('cross_project');
    }
    // A runs and finishes: the conversation stays bound to A in the lease store.
    const first = await acquireForPlan(planDispatch(s, config(), T0), leases, 'worker-1', T0, TTL);
    s = commitDispatch(s, first.started.map((x) => x.item), T0);
    await leases.release(first.started[0]!.item.conversationKey, first.started[0]!.lease.fencingToken, T0 + 1);
    s = markFinished(s, first.started[0]!.item.id);
    // Now the scheduler accepts B's forged wave (nothing of A is queued), but the lease is refused: B never drives A's conversation.
    s = enqueueWave(s, forged.envelope, forged.roster, T0 + 2);
    const plan = planDispatch(s, config(), T0 + 2, await leases.live(T0 + 2));
    expect(plan.start).toHaveLength(1);
    const second = await acquireForPlan(plan, leases, 'worker-2', T0 + 2, TTL);
    expect(second.started).toEqual([]);
    expect(second.lost.map((x) => x.projectId)).toEqual([b.id]);
    expect(await leases.acquire({ conversationKey: plan.start[0]!.conversationKey, projectId: b.id, agentId: b.researchers[0]!.id, holder: 'worker-2', now: T0 + 3, ttlMs: TTL })).toMatchObject({ ok: false, reason: 'cross_project', projectId: a.id });
  });
});

describe('lease expiry and reclaim after a crash (#36)', () => {
  it('a crashed worker’s items are reclaimed after its leases expire; its stale tokens cannot submit, renew or release', async () => {
    const name = `crash-${Math.random()}`;
    let db = await openDatabase(name);
    const stores = () => ({ state: new IndexedDbSchedulerStateStore(async () => db) as SchedulerStateStore, leases: new IndexedDbLeaseStore(async () => db) as LeaseStore });
    const a = fixtureProject({ tag: 'crash-a', perplexity: 2, gemini: 1 });
    const b = fixtureProject({ tag: 'crash-b', perplexity: 1, gemini: 1 });
    await stores().state.save(enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1'));

    // Worker 1 starts everything, then crashes without renewing or finishing.
    const w1 = worker('worker-1', stores(), config(), () => 10 * TTL);
    const { started } = await w1.tick(T0);
    expect(started).toHaveLength(5);
    const stale = new Map(w1.jobs.map((j) => [j.item.id, j.lease]));

    // A restart: the stores are reopened. Before the leases expire nothing is reclaimed and nothing is planned again.
    db.close();
    db = await openDatabase(name);
    const w2 = worker('worker-2', stores(), config(), () => 1_000);
    const early = await w2.tick(T0 + TTL - 1);
    expect(early.started).toEqual([]);
    expect(early.state.running).toHaveLength(5);

    // After expiry, worker 2 reclaims and restarts every item on the same researcher (affinity), with higher tokens.
    const late = await w2.tick(T0 + TTL + 1);
    expect(late.started.map((x) => x.id).sort()).toEqual([...stale.keys()].sort());
    for (const j of w2.jobs) {
      const old = stale.get(j.item.id)!;
      expect(j.lease.fencingToken).toBeGreaterThan(old.fencingToken);
      expect(j.item.agentId).toBe(old.agentId);
      expect(j.item.conversationKey).toBe(old.conversationKey);
    }

    // Worker 1 comes back: every stale token is refused before it can submit.
    const s2 = stores();
    for (const [, old] of stale) {
      const now = T0 + TTL + 2;
      expect(await s2.leases.validateFence(old.conversationKey, old.fencingToken, now)).toEqual({ ok: false, reason: 'superseded' });
      expect(await s2.leases.renew({ conversationKey: old.conversationKey, holder: 'worker-1', fencingToken: old.fencingToken, now, ttlMs: TTL })).toEqual({ ok: false, reason: 'superseded' });
      expect((await s2.leases.release(old.conversationKey, old.fencingToken, now)).ok).toBe(false);
    }
    // Worker 1's own finishing path submits nothing; worker 2 completes each item once.
    await w1.finish(T0 + TTL + 3, true);
    expect(w1.submitted).toEqual([]);
    await w2.tick(T0 + TTL + 2_000);
    expect(w2.submitted.map((x) => x.id).sort()).toEqual([...stale.keys()].sort());
    const final = (await s2.state.load())!;
    expect(final.queue).toEqual([]);
    expect(final.running).toEqual([]);
    db.close();
  });

  it('reclaim leaves live work alone, even work leased by another worker', () => {
    const a = fixtureProject({ tag: 'live-a', perplexity: 2, gemini: 0 });
    let s = enqueue(emptySchedulerState(), a, 'W-1');
    s = commitDispatch(s, s.queue, T0);
    const [k0, k1] = s.running.map((r) => r.item.conversationKey);
    const r = reclaimStale(s, [{ conversationKey: k0!, projectId: a.id, expiresAt: T0 + 10 }], T0 + 5);
    expect(r.reclaimed.map((x) => x.conversationKey)).toEqual([k1]);
    expect(r.state.running.map((x) => x.item.conversationKey)).toEqual([k0]);
    expect(r.state.queue.map((x) => x.conversationKey)).toEqual([k1]);
    // A lease of the same conversation held for another project does not count as this item's.
    expect(reclaimStale(s, [{ conversationKey: k0!, projectId: 'prj-other', expiresAt: T0 + 10 }], T0 + 5).reclaimed).toHaveLength(2);
  });
});

describe('usage-limit cooldowns across projects sharing an account (#120, #36)', () => {
  const roster = (tag: string): NewResearcherInput[] => [
    { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-u1a`, 1) },
    { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-u1b`, 1) },
    { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-u2`, 2) },
    { provider: 'perplexity', conversationUrl: perplexityUrl(`${tag}-px`) },
  ];

  it('ignores a persisted draft-only conversation cooldown, but keeps real and shared holds', () => {
    const a = project('draft-cd', roster('draft-cd'));
    const key = snapshotRoster(a, 'W-1', T0).agents[3]!.conversationKey;
    const s = enqueue(emptySchedulerState(), a, 'W-1');
    const until = T0 + HOUR;
    const reason = 'Usage limit notice: Your query is 1,133 characters over the limit. Shorten it to submit.';
    s.cooldowns.push({ scope: 'conversation', key, until, reason });
    expect(activeCooldown(s, key, 'perplexity', T0)).toBeUndefined();
    expect(planDispatch(s, config(), T0).start.some(x => x.conversationKey === key)).toBe(true);
    const real = recordQuotaCooldown(s, { conversationKey: key, until: T0 + 300_000, reason: 'Genuine usage limit' }, T0);
    expect(activeCooldown(real.state, key, 'perplexity', T0)).toMatchObject({ until: T0 + 300_000, reason: 'Genuine usage limit' });
    s.cooldowns.push({ scope: 'account', key: 'perplexity', until, reason: 'Shared account limit' });
    expect(activeCooldown(s, key, 'perplexity', T0)).toMatchObject({ scope: 'account' });
    expect(planDispatch(s, config(), T0).start.some(x => x.conversationKey === key)).toBe(false);
  });

  it('a second notice on the same account in another project makes the limit account-wide for every project', () => {
    const a = project('cd-a', roster('cd-a'));
    const b = project('cd-b', roster('cd-b'));
    const c = project('cd-c', roster('cd-c'));
    let s = enqueue(enqueue(enqueue(emptySchedulerState(), a, 'W-1'), b, 'W-1'), c, 'W-1');
    const key = (p: RegistryProject, i: number) => snapshotRoster(p, 'W-1', T0).agents[i]!.conversationKey;
    const until = T0 + 20 * 60_000;

    // Project A's first u1 conversation hits its limit: only that conversation waits.
    let r = recordQuotaCooldown(s, { conversationKey: key(a, 0), until, reason: 'Synthetic limit' }, T0);
    expect(r.scope).toBe('conversation');
    s = r.state;
    let plan = planDispatch(s, config(), T0);
    expect(plan.deferred).toEqual([{ itemId: expect.stringContaining(a.researchers[0]!.id), reason: 'conversation_cooldown' }]);
    // A repeated notice keeps the first deadline and adds nothing.
    expect(recordQuotaCooldown(s, { conversationKey: key(a, 0), until: until + HOUR, reason: 'again' }, T0 + 1)).toEqual({ state: s });

    // Project B's u1 conversation hits the limit too: the limit is the account's, for A, B and C alike.
    r = recordQuotaCooldown(s, { conversationKey: key(b, 0), until, reason: 'Synthetic limit', accountReason: 'Same account' }, T0 + 1_000, [key(b, 0), key(b, 1), key(b, 2)]);
    expect(r.scope).toBe('account');
    s = r.state;
    expect(s.cooldowns.filter((x) => x.scope === 'account')).toEqual([expect.objectContaining({ key: 'gemini:u1', until })]);
    // B's own sibling on u1 shows the reason; B's u2 conversation is another account and gets no cooldown.
    expect(s.cooldowns.some((x) => x.scope === 'conversation' && x.key === key(b, 1))).toBe(true);
    expect(s.cooldowns.some((x) => x.key === key(b, 2))).toBe(false);

    plan = planDispatch(s, config(), T0 + 1_000);
    const started = new Set(plan.start.map((x) => x.conversationKey));
    for (const p of [a, b, c]) {
      // Every u1 conversation of every project waits; u2 and Perplexity keep going.
      expect(started.has(key(p, 0))).toBe(false);
      expect(started.has(key(p, 1))).toBe(false);
      expect(started.has(key(p, 2))).toBe(true);
      expect(started.has(key(p, 3))).toBe(true);
    }
    expect(plan.deferred.find((d) => d.itemId.includes(c.researchers[1]!.id))?.reason).toBe('account_cooldown');
    // The engine's pre-send hold sees the account cooldown for a project that never saw a notice.
    expect(activeCooldown(s, key(c, 0), 'gemini', T0 + 1_000)).toMatchObject({ scope: 'account', key: 'gemini:u1' });
    expect(activeCooldown(s, key(c, 2), 'gemini', T0 + 1_000)).toBeUndefined();

    // Once the deadline passes, all of them run again.
    expect(planDispatch(s, config(), until).start).toHaveLength(12);
  });

  it('through the engine: project B’s notice on an account already limited in project A holds A’s other conversation on it', async () => {
    const limit = { kind: 'rate_limit' as const, message: 'You have reached your usage limit. Try again in 20 minutes.' };
    const researchers = (tag: string): NewResearcherInput[] => [
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-0`, 1), role: 'A' },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-1`, 1), role: 'B' },
      { provider: 'gemini', conversationUrl: geminiUrl(`${tag}-gm-2`, 2), role: 'C' },
    ];
    const a = await pool({ tag: 'xacct-a', researchers: researchers('xacct-a') });
    const b = await pool({ tag: 'xacct-b', researchers: researchers('xacct-b'), shared: a.shared });
    const [a0, a1] = a.rp.researchers;
    const [b0, , b2] = b.rp.researchers;
    a.convs.get(a0!.id)!.blocker = limit;
    // A's second u1 conversation is busy with an earlier answer, so its prompt is not typed before B's notice.
    a.convs.get(a1!.id)!.pending = { text: 'earlier answer', polls: 40, left: 40 };
    b.convs.get(b0!.id)!.blocker = limit;

    await a.engine.linkRegistry(a.id, a.rp.id);
    await a.engine.start(a.id);
    await a.until((x) => x.phase === 'researching', 10);
    await a.step(3);
    let st = (await a.schedulerStore.load())!;
    // Only A's own conversation so far: no account-wide limit from a single notice.
    expect(st.cooldowns.filter((x) => x.scope === 'account')).toEqual([]);

    await b.engine.linkRegistry(b.id, b.rp.id);
    await b.engine.start(b.id);
    await b.until((x) => x.phase === 'researching', 10);
    await b.step(4);
    st = (await a.schedulerStore.load())!;
    expect(st.cooldowns.filter((x) => x.scope === 'account').map((x) => x.key)).toEqual(['gemini:u1']);
    expect((await b.engine.view(b.id)).events.some((e) => /the limit is the account's/.test(e.message))).toBe(true);

    // A's second u1 conversation becomes free: it still waits for the account, though A itself saw only one notice.
    a.convs.get(a1!.id)!.pending!.left = 1;
    await a.step(6);
    expect(a.prompts(a1!.id)).toEqual([]);
    expect((await a.engine.view(a.id)).turns.find((t) => t.researcherId === a1!.id)?.error ?? '').toMatch(/usage limit until about/);
    // The other account keeps working in both projects.
    expect(a.prompts(a.rp.researchers[2]!.id)).toHaveLength(1);
    expect(b.prompts(b2!.id)).toHaveLength(1);
  });
});
