/**
 * PERF-14 (#174): per-origin cap for local model servers in the M6 SessionGate.
 * Synthetic: no network, no real model server.
 */
import { describe, expect, it } from 'vitest';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { SessionGate, isLocalOrigin, originKey } from '../../src/research/adapters/SessionGate';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import type { DispatchOutcome, DispatchRequest, ResearchAssignment, ResearchPlatformAdapter, ResearchProject, ResearchSession } from '../../src/research/types';

const LOCAL = 'http://localhost:11434/v1';
const REMOTE = 'https://api.example.test/v1';
const turn = () => new Promise<void>((r) => setImmediate(r));

/** Counts running jobs overall and per label; each job yields a few turns. */
class Probe {
  running = new Map<string, number>();
  peak = new Map<string, number>();
  total = 0;
  peakTotal = 0;
  order: string[] = [];
  job(label: string, id: string, turns = 3) {
    return async () => {
      this.order.push(id);
      this.total++;
      this.peakTotal = Math.max(this.peakTotal, this.total);
      const n = (this.running.get(label) ?? 0) + 1;
      this.running.set(label, n);
      this.peak.set(label, Math.max(this.peak.get(label) ?? 0, n));
      for (let i = 0; i < turns; i++) await turn();
      this.running.set(label, n - 1);
      this.total--;
      return id;
    };
  }
}

describe('SessionGate origin helpers', () => {
  it('recognises local origins', () => {
    for (const u of ['http://localhost:11434', 'http://127.0.0.1:8080/v1', 'http://[::1]:11434', 'https://studio.local/v1', 'http://ollama.localhost:11434']) expect(isLocalOrigin(u)).toBe(true);
    for (const u of [REMOTE, 'https://api.perplexity.ai', 'https://local.example.test', 'https://example.localhost.test', 'not a url', '']) expect(isLocalOrigin(u)).toBe(false);
  });

  it('keys loopback names together per port', () => {
    expect(originKey('http://localhost:11434/v1')).toBe(originKey('http://127.0.0.1:11434'));
    expect(originKey('http://[::1]:11434')).toBe(originKey('http://localhost:11434'));
    expect(originKey('http://localhost:11434')).not.toBe(originKey('http://localhost:8080'));
    expect(originKey('https://studio.local/v1')).toBe('https://studio.local');
    expect(originKey('nope')).toBeUndefined();
  });
});

describe('SessionGate per-origin cap (PERF-14)', () => {
  it('runs one request at a time on a local origin by default', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    const p = new Probe();
    await Promise.all(['a', 'b', 'c', 'd', 'e'].map((s) => gate.run(s, p.job('local', s), LOCAL)));
    expect(p.peak.get('local')).toBe(1);
    expect(p.order).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('peak on a local origin equals a configured cap, never above the overall cap', async () => {
    for (const [local, overall, want] of [
      [2, 3, 2],
      [4, 3, 3],
      [0, 3, 1],
    ] as const) {
      const gate = new SessionGate({ minIntervalMs: 0, maxConcurrent: overall, localMaxConcurrent: local });
      const p = new Probe();
      await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((s) => gate.run(s, p.job('local', s), LOCAL)));
      expect(p.peak.get('local')).toBe(want);
    }
  });

  it('leaves remote origins on the overall cap', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    const p = new Probe();
    await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((s) => gate.run(s, p.job('remote', s), REMOTE)));
    expect(p.peak.get('remote')).toBe(3);
    // No origin given: as before.
    const q = new Probe();
    await Promise.all(['a', 'b', 'c', 'd'].map((s) => gate.run(s, q.job('none', s))));
    expect(q.peak.get('none')).toBe(3);
  });

  it('treats localhost and 127.0.0.1 on one port as one server, other ports separately', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    const p = new Probe();
    await Promise.all([
      gate.run('a', p.job('11434', 'a'), 'http://localhost:11434/v1'),
      gate.run('b', p.job('11434', 'b'), 'http://127.0.0.1:11434/v1'),
      gate.run('c', p.job('8080', 'c'), 'http://localhost:8080/v1'),
      gate.run('d', p.job('8080', 'd'), 'http://[::1]:8080/v1'),
    ]);
    expect(p.peak.get('11434')).toBe(1);
    expect(p.peak.get('8080')).toBe(1);
    expect(p.peakTotal).toBe(2);
  });

  it('is fair on a mixed roster: queued local requests never block remote ones, and none starve', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    const p = new Probe();
    const runs: Promise<string>[] = [];
    // Interleaved arrival, local first so local waiters sit at the head of the queue.
    for (let i = 0; i < 6; i++) {
      runs.push(gate.run(`l${i}`, p.job('local', `l${i}`, 4), LOCAL));
      runs.push(gate.run(`r${i}`, p.job('remote', `r${i}`, 1), REMOTE));
    }
    const done = await Promise.all(runs);
    expect(done).toHaveLength(12);
    expect(p.peak.get('local')).toBe(1);
    expect(p.peakTotal).toBeLessThanOrEqual(3);
    // Remote work used the two slots the local server could not: it finished long before the local queue.
    const lastRemote = p.order.lastIndexOf('r5');
    expect(lastRemote).toBeLessThan(p.order.indexOf('l5'));
    // Local requests still ran in arrival order, all of them.
    expect(p.order.filter((x) => x.startsWith('l'))).toEqual(['l0', 'l1', 'l2', 'l3', 'l4', 'l5']);
  });

  it('a local request waiting for the overall cap is not overtaken forever by later remote ones', async () => {
    const gate = new SessionGate({ minIntervalMs: 0, maxConcurrent: 2 });
    const p = new Probe();
    const runs: Promise<string>[] = [];
    runs.push(gate.run('r0', p.job('remote', 'r0', 5), REMOTE));
    runs.push(gate.run('r1', p.job('remote', 'r1', 5), REMOTE));
    runs.push(gate.run('l0', p.job('local', 'l0', 1), LOCAL));
    for (let i = 2; i < 8; i++) runs.push(gate.run(`r${i}`, p.job('remote', `r${i}`, 5), REMOTE));
    await Promise.all(runs);
    // l0 arrived third: it takes the first freed slot.
    expect(p.order.indexOf('l0')).toBe(2);
  });

  it('keeps per-session serialisation and the minimum interval with an origin', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const gate = new SessionGate({ minIntervalMs: 1000, now: () => t, sleep: async (ms) => void (sleeps.push(ms), (t += ms)) });
    const p = new Probe();
    await Promise.all([gate.run('s', p.job('s', 's1'), LOCAL), gate.run('s', p.job('s', 's2'), LOCAL)]);
    expect(p.peak.get('s')).toBe(1);
    expect(p.order).toEqual(['s1', 's2']);
    expect(sleeps).toEqual([1000]);
  });

  it('releases the local slot after a failure', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    await expect(gate.run('a', async () => Promise.reject(new Error('x')), LOCAL)).rejects.toThrow('x');
    expect(await gate.run('b', async () => 'next', LOCAL)).toBe('next');
  });
});

class CountingApi implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  running = new Map<string, number>();
  peak = new Map<string, number>();
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    const o = new URL(s.api!.baseUrl).origin;
    const n = (this.running.get(o) ?? 0) + 1;
    this.running.set(o, n);
    this.peak.set(o, Math.max(this.peak.get(o) ?? 0, n));
    await turn();
    await turn();
    this.running.set(o, n - 1);
    return { status: 'completed', text: `Synthetic findings for ${req.assignmentId}.`, finishReason: 'stop' };
  }
}

describe('AssignmentDispatcher passes the session origin to the gate (PERF-14)', () => {
  it('caps a local roster at 1 and leaves a remote roster at 3', async () => {
    const repo = new MemoryResearchRepository();
    const mk = (id: string, baseUrl: string): ResearchSession => ({ id, name: id, platform: 'custom', role: 'researcher', transport: 'api', api: { baseUrl, model: 'synthetic', timeoutMs: 60_000 }, enabled: true, consentAt: 1, consentOrigin: new URL(baseUrl).origin, createdAt: 1, updatedAt: 1 });
    const ids = ['l1', 'l2', 'l3', 'r1', 'r2', 'r3', 'r4'];
    const sessions = new Map(ids.map((id) => [id, mk(id, id.startsWith('l') ? LOCAL : REMOTE)]));
    const project: ResearchProject = { id: 'p1', title: 'Synthetic', question: 'Synthetic question?', coordinatorId: 'l1', researcherIds: ids, sessionNames: Object.fromEntries(ids.map((i) => [i, i])), maxRounds: 1, autoDispatch: true, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 };
    await repo.putProject(project);
    await repo.putRun({ id: 'run1', projectId: 'p1', round: 1, status: 'collecting', corrections: 0, final: false, startedAt: 1 });
    const assignments: ResearchAssignment[] = ids.map((sid, i) => ({ id: `a-${sid}`, projectId: 'p1', runId: 'run1', kind: 'research', order: i, sessionId: sid, prompt: 'Synthetic prompt', idempotencyKey: `k-${sid}`, state: 'pending', attempts: 0, updatedAt: 1 }));
    for (const a of assignments) await repo.putAssignment(a);
    const api = new CountingApi();
    let n = 0;
    const d = new AssignmentDispatcher({ repo, sessions: { record: async (id) => sessions.get(id)! }, adapters: { api, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0 }), newId: () => `resp-${++n}` });
    const done = await Promise.all(assignments.map((a) => d.dispatch(a.id)));
    expect(done.every((a) => a.state === 'completed' && a.attempts === 1)).toBe(true);
    expect(api.peak.get('http://localhost:11434')).toBe(1);
    expect(api.peak.get('https://api.example.test')).toBeGreaterThanOrEqual(2);
    expect(api.peak.get('https://api.example.test')).toBeLessThanOrEqual(3);
  });
});
