/**
 * Worker durability helpers (#174 D1, D2): instance holders, step leases and
 * the orphaned-dispatch decision. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { STEP_LEASE_TTL_MS, StepLeases, StepLeaseLost, acquireOrTakeOver, instanceHolder, isEngineHolder, newDurabilityStats, noSendEvidence, orphanedDispatch, stepLeaseKey } from '../../src/research/loop/durability';
import type { ChatTurn } from '../../src/research/loop/types';
import { MemoryLeaseStore, type ConversationLease } from '../../src/research/orchestration/leases';

const T0 = 1_000_000;
const turn = (o: Partial<ChatTurn> = {}): ChatTurn => ({ id: 't', projectId: 'loop', session: 'perplexity', kind: 'research', text: 'x', url: 'https://www.perplexity.ai/search/fixture', state: 'pending', attempts: 0, createdAt: T0, updatedAt: T0, ...o });
const lease = (o: Partial<ConversationLease> = {}): ConversationLease => ({ conversationKey: 'perplexity:c1', holder: 'research-loop#gen-00000000000000aa', projectId: 'prj', agentId: 'px-1', fencingToken: 3, acquiredAt: T0, expiresAt: T0 + 60_000, ...o });

describe('instance holders', () => {
  it('every engine instance has its own holder; legacy and generation holders are recognised, others are not', () => {
    const a = instanceHolder('research-loop-engine');
    const b = instanceHolder('research-loop-engine');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^research-loop-engine#gen-[0-9a-f]{16}$/);
    expect(isEngineHolder(a, 'research-loop-engine')).toBe(true);
    expect(isEngineHolder('research-loop-engine', 'research-loop-engine')).toBe(true);
    for (const h of ['other-worker', 'synthetic-wave', 'worker-2']) expect(isEngineHolder(h, 'research-loop-engine')).toBe(false);
  });
});

describe('project step leases', () => {
  it('one holder steps a project at a time; the lease is released after the step', async () => {
    const store = new MemoryLeaseStore();
    let now = T0;
    const statsA = newDurabilityStats();
    const statsB = newDurabilityStats();
    const A = new StepLeases(store, 'a#gen-0000000000000001', () => now, statsA);
    const B = new StepLeases(store, 'b#gen-0000000000000002', () => now, statsB);
    let inside = 0;
    let max = 0;
    const work = async () => {
      max = Math.max(max, ++inside);
      await new Promise((r) => setTimeout(r, 1));
      inside -= 1;
      return 'stepped';
    };
    const res = await Promise.all([A.run('loop-1', work, () => 'skipped'), B.run('loop-1', work, () => 'skipped')]);
    expect(res.sort()).toEqual(['skipped', 'stepped']);
    expect(max).toBe(1);
    expect(statsA.stepLeaseRefusals + statsB.stepLeaseRefusals).toBe(1);
    expect(await store.current(stepLeaseKey('loop-1'), now)).toBeUndefined();
    // Different projects are stepped in parallel.
    expect(await Promise.all([A.run('loop-1', work, () => 'skipped'), B.run('loop-2', work, () => 'skipped')])).toEqual(['stepped', 'stepped']);
    void now;
  });

  it('a stalled holder loses the step lease to another worker and is fenced before its side effect', async () => {
    const store = new MemoryLeaseStore();
    let now = T0;
    const stats = newDurabilityStats();
    const A = new StepLeases(store, 'a#gen-0000000000000001', () => now, stats);
    const B = new StepLeases(store, 'b#gen-0000000000000002', () => now, newDurabilityStats());
    let resume!: () => void;
    const stalled = new Promise<void>((r) => (resume = r));
    const stepA = A.run('loop-1', async () => {
      await stalled;
      await A.assertHeld('loop-1');
      return 'sent';
    }, () => 'skipped');
    await new Promise((r) => setTimeout(r, 0));
    now += STEP_LEASE_TTL_MS + 1;
    expect(await B.run('loop-1', async () => 'B stepped', () => 'skipped')).toBe('B stepped');
    // B's step re-took it with a higher token (and released it); A's token is superseded.
    resume();
    await expect(stepA).rejects.toBeInstanceOf(StepLeaseLost);
    expect(stats.stepLeaseLost).toBe(1);
  });

  it('a lease that lapsed during a long step, with nobody else stepping, is simply taken again', async () => {
    const store = new MemoryLeaseStore();
    let now = T0;
    const A = new StepLeases(store, 'a#gen-0000000000000001', () => now, newDurabilityStats());
    const r = await A.run('loop-1', async () => {
      now += STEP_LEASE_TTL_MS * 3;
      return A.lost('loop-1');
    }, () => 'skipped');
    expect(r).toBeUndefined();
  });
});

describe('orphaned dispatch (D2)', () => {
  const base = { projectId: 'prj', running: new Set<string>(), recorded: new Set<string>(), isEngine: (h: string) => isEngineHolder(h, 'research-loop') };
  const w = (t?: ChatTurn) => ({ workItemId: 'prj/w1/a1', conversationKey: 'perplexity:c1', turn: t });

  it('releases an unrecorded engine lease and requeues its slot when nothing may have been sent', () => {
    const r = orphanedDispatch({ ...base, waiting: [w(turn())], live: [lease()], running: new Set(['prj/w1/a1']) });
    expect(r.release.map((l) => l.fencingToken)).toEqual([3]);
    expect(r.requeue).toEqual(['prj/w1/a1']);
  });

  it('never reclaims when the message may have been sent, the lease is recorded, foreign, or of another project', () => {
    for (const t of [turn({ state: 'submitting' }), turn({ state: 'uncertain' }), turn({ state: 'submitted', submittedAt: T0 }), turn({ attemptLog: [{ at: T0, outcome: 'unclear' }] }), turn({ ack: { at: T0, via: 'send_verified' } })]) {
      expect(noSendEvidence(t)).toBe(false);
      expect(orphanedDispatch({ ...base, waiting: [w(t)], live: [lease()], running: new Set(['prj/w1/a1']) })).toEqual({ release: [], requeue: [] });
    }
    expect(orphanedDispatch({ ...base, waiting: [w(turn())], live: [lease()], recorded: new Set(['perplexity:c1#3']) }).release).toEqual([]);
    expect(orphanedDispatch({ ...base, waiting: [w(turn())], live: [lease({ holder: 'other-worker' })] }).release).toEqual([]);
    expect(orphanedDispatch({ ...base, waiting: [w(turn())], live: [lease({ projectId: 'prj-other' })] }).release).toEqual([]);
  });

  it('requeues a committed slot whose lease is already gone', () => {
    expect(orphanedDispatch({ ...base, waiting: [w(turn())], live: [], running: new Set(['prj/w1/a1']) })).toEqual({ release: [], requeue: ['prj/w1/a1'] });
  });

  it('acquireOrTakeOver takes over only an engine generation of the same project', async () => {
    const store = new MemoryLeaseStore();
    const req = { conversationKey: 'perplexity:c1', projectId: 'prj', agentId: 'px-1', now: T0, ttlMs: 60_000 };
    await store.acquire({ ...req, holder: 'research-loop#gen-00000000000000aa' });
    const isEngine = (h: string) => isEngineHolder(h, 'research-loop');
    const r = await acquireOrTakeOver(store, { ...req, holder: 'research-loop#gen-00000000000000bb' }, isEngine);
    expect(r).toMatchObject({ ok: true, lease: { fencingToken: 2, holder: 'research-loop#gen-00000000000000bb' } });
    const k2 = 'perplexity:c2';
    await store.acquire({ ...req, conversationKey: k2, holder: 'other-worker' });
    expect(await acquireOrTakeOver(store, { ...req, conversationKey: k2, holder: 'research-loop#gen-00000000000000bb' }, isEngine)).toMatchObject({ ok: false, reason: 'held', heldBy: 'other-worker' });
  });
});
