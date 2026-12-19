/**
 * Synthetic scalability benchmark for research scheduling (issue #59).
 *
 * Run with `npm run bench:loop` (vitest.perf.config.ts; not part of `npm test`).
 * Set BENCH_OUT=<file.json> to write the raw results. Nothing here talks to a
 * real provider or Google: all chats, APIs and Drive folders are in-memory fakes.
 *
 * Two parts, because the engines scale differently:
 *
 *  A. Dispatch scheduler (M6 AssignmentDispatcher + SessionGate + memory
 *     repository) with a roster of N researcher sessions and 3 assignments
 *     each (DEFAULT_DELEGATION_LIMITS.maxPerSession). The gate is used with its
 *     default concurrency cap (3) and no minimum interval (no real sleeps).
 *     N = 2, 8, 32, 128 exceeds the product limits (SessionRegistry MAX_SESSIONS
 *     = 20, 10 assignments per round): this measures the components, not a
 *     supported configuration.
 *
 *  B. M7 research loop engine. Its roster is fixed at one coordinator and two
 *     agents per project, so "roster size" N is modelled as N/2 independent
 *     projects driven by the engine's own round-robin `tick()`: 1, 4, 16 and
 *     64 projects, each running setup + two rounds + completion.
 *
 * Assertions are invariants (bounded work, no duplicate sends, concurrency
 * caps, fairness bounds), never timing thresholds. Timings are reported only.
 */
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { AssignmentDispatcher } from '../../src/research/AssignmentDispatcher';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import { ManualAdapter } from '../../src/research/adapters/ManualAdapter';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { DispatchOutcome, DispatchRequest, ResearchAssignment, ResearchPlatformAdapter, ResearchProject, ResearchSession } from '../../src/research/types';
import { Clock, FakeChatWorld, FakeDrive, delegationJson, readTask, reportJson, type Scripted } from '../integration/loopFakes';

const ROSTERS = [2, 8, 32, 128] as const;
const PER_SESSION = 3;
const GATE_CAP = 3;

interface Stats {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

function stats(values: number[]): Stats {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: r(q(0.5)), p95: r(q(0.95)), max: r(s.at(-1) ?? 0) };
}

const mb = (bytes: number) => Math.round((bytes / 1_048_576) * 10) / 10;

const gc = (globalThis as { gc?: () => void }).gc;

class HeapProbe {
  constructor() {
    gc?.();
  }
  readonly base = process.memoryUsage().heapUsed;
  peak = this.base;
  sample() {
    const h = process.memoryUsage().heapUsed;
    if (h > this.peak) this.peak = h;
  }
}

const results: { dispatch: Record<string, unknown>[]; loop: Record<string, unknown>[] } = { dispatch: [], loop: [] };

/* ------------------------------------------------------------------ */
/* A. Dispatch scheduler                                               */
/* ------------------------------------------------------------------ */

class BenchApi implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  running = 0;
  peak = 0;
  perSession = new Map<string, number>();
  peakPerSession = 0;
  readonly starts: { assignmentId: string; session: string; at: number }[] = [];
  constructor(private readonly heap: HeapProbe) {}
  async check() {
    return { ok: true, at: 0 };
  }
  async dispatch(s: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    this.starts.push({ assignmentId: req.assignmentId, session: s.id, at: performance.now() });
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    const n = (this.perSession.get(s.id) ?? 0) + 1;
    this.perSession.set(s.id, n);
    this.peakPerSession = Math.max(this.peakPerSession, n);
    this.heap.sample();
    // A deterministic "network" delay: two macrotask turns.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    this.running--;
    this.perSession.set(s.id, n - 1);
    return { status: 'completed', text: `Synthetic answer to ${req.assignmentId}. ${'x'.repeat(2_000)}`, finishReason: 'stop' };
  }
}

async function dispatchBench(roster: number) {
  const heap = new HeapProbe();
  const repo = new MemoryResearchRepository();
  const sessions = new Map<string, ResearchSession>();
  const mk = (id: string, role: ResearchSession['role']): ResearchSession => ({ id, name: id, platform: 'custom', role, transport: 'api', api: { baseUrl: 'https://api.example.test/v1', model: 'synthetic', timeoutMs: 60_000 }, enabled: true, consentAt: 1, consentOrigin: 'https://api.example.test', createdAt: 1, updatedAt: 1 });
  sessions.set('coord', mk('coord', 'coordinator'));
  const researcherIds = Array.from({ length: roster }, (_, i) => `r${String(i).padStart(3, '0')}`);
  for (const id of researcherIds) sessions.set(id, mk(id, 'researcher'));
  const project: ResearchProject = { id: 'p1', title: 'Bench', question: 'Synthetic question?', coordinatorId: 'coord', researcherIds, sessionNames: Object.fromEntries([...sessions.keys()].map((k) => [k, k])), maxRounds: 3, autoDispatch: true, budget: {}, status: 'running', createdAt: 1, updatedAt: 1 };
  await repo.putProject(project);
  await repo.putRun({ id: 'run1', projectId: 'p1', round: 1, status: 'collecting', corrections: 0, final: false, startedAt: 1 });
  // Issue order is round-robin over sessions: every session's k-th request before any (k+1)-th.
  const assignments: ResearchAssignment[] = [];
  for (let k = 0; k < PER_SESSION; k++) {
    for (const [i, sessionId] of researcherIds.entries()) {
      const id = `a-${sessionId}-${k}`;
      assignments.push({ id, projectId: 'p1', runId: 'run1', kind: 'research', order: k * roster + i, sessionId, prompt: `Synthetic prompt ${k} for ${sessionId}`, idempotencyKey: `k-${id}`, state: 'pending', attempts: 0, updatedAt: 1 });
    }
  }
  for (const a of assignments) await repo.putAssignment(a);
  const api = new BenchApi(heap);
  let n = 0;
  const dispatcher = new AssignmentDispatcher({ repo, sessions: { record: async (id) => sessions.get(id)! }, adapters: { api, manual: new ManualAdapter() }, gate: new SessionGate({ minIntervalMs: 0, maxConcurrent: GATE_CAP }), newId: () => `resp-${++n}` });

  const issued = new Map<string, number>();
  const done = new Map<string, number>();
  const t0 = performance.now();
  const runs = assignments.map((a) => {
    issued.set(a.id, performance.now());
    return dispatcher.dispatch(a.id).then((r) => {
      done.set(a.id, performance.now());
      heap.sample();
      return r;
    });
  });
  const out = await Promise.all(runs);
  const wallMs = performance.now() - t0;

  const startAt = new Map(api.starts.map((s) => [s.assignmentId, s.at]));
  const ordinal = new Map(api.starts.map((s, i) => [s.assignmentId, i]));
  const wait = assignments.map((a) => startAt.get(a.id)! - issued.get(a.id)!);
  const latency = assignments.map((a) => done.get(a.id)! - issued.get(a.id)!);
  const perSessionMaxWait = researcherIds.map((sid) => Math.max(...assignments.filter((a) => a.sessionId === sid).map((a) => startAt.get(a.id)! - issued.get(a.id)!)));
  const mean = perSessionMaxWait.reduce((x, y) => x + y, 0) / perSessionMaxWait.length;
  // Fairness bound: the k-th request of every session starts among the first k*N starts.
  const worstOrdinalRatio = Math.max(...assignments.map((a) => (ordinal.get(a.id)! + 1) / ((Number(a.id.split('-').at(-1)) + 1) * roster)));

  return {
    out,
    api,
    row: {
      roster,
      assignments: assignments.length,
      adapterCalls: api.starts.length,
      peakConcurrent: api.peak,
      peakPerSession: api.peakPerSession,
      wallMs: Math.round(wallMs * 10) / 10,
      latencyMs: stats(latency),
      queueWaitMs: stats(wait),
      maxPerSessionWaitOverMean: Math.round((Math.max(...perSessionMaxWait) / mean) * 100) / 100,
      worstStartOrdinalOverBound: Math.round(worstOrdinalRatio * 1000) / 1000,
      heapBaseMB: mb(heap.base),
      heapPeakMB: mb(heap.peak),
      heapGrowthMB: mb(heap.peak - heap.base),
    },
    worstOrdinalRatio,
  };
}

describe('A. dispatch scheduler at roster sizes 2/8/32/128', () => {
  it('warm-up (not recorded)', async () => {
    await dispatchBench(8);
  });

  it.each(ROSTERS)('roster %i: every assignment sent once, cap held, no session starved', async (roster) => {
    const { out, api, row, worstOrdinalRatio } = await dispatchBench(roster);
    results.dispatch.push(row);
    // Bounded work: exactly one send per assignment, all completed.
    expect(api.starts.length).toBe(roster * PER_SESSION);
    expect(new Set(api.starts.map((s) => s.assignmentId)).size).toBe(roster * PER_SESSION);
    expect(out.every((a) => a.state === 'completed' && a.attempts === 1)).toBe(true);
    // Backpressure: never more than the gate's cap at once, never two at once per session.
    expect(api.peak).toBeLessThanOrEqual(GATE_CAP);
    expect(api.peakPerSession).toBe(1);
    // Fairness: no request waits behind more than k rounds of the roster.
    expect(worstOrdinalRatio).toBeLessThanOrEqual(1);
  });
});

/* ------------------------------------------------------------------ */
/* B. Research loop engine, N/2 concurrent projects                    */
/* ------------------------------------------------------------------ */

const pad = (i: number) => String(i).padStart(4, '0');

async function loopBench(roster: number) {
  const projects = roster / 2;
  const heap = new HeapProbe();
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock);
  const repo = new MemoryLoopRepository();
  const urls = Array.from({ length: projects }, (_, i) => ({
    coord: `https://chatgpt.com/c/synthetic-bench-coord-${pad(i)}`,
    pplx: `https://www.perplexity.ai/search/synthetic-bench-pplx-${pad(i)}`,
    gem: `https://gemini.google.com/app/syntheticbenchgem${pad(i)}`,
    folder: `1BenchFolder${pad(i)}AbCd`,
  }));
  for (const [i, u] of urls.entries()) {
    drive.folders.set(u.folder, `Bench ${i}`);
    const replies = [
      '```json\n' + JSON.stringify({ type: 'research_config', project: `Bench ${i}`, perplexity_url: u.pplx, gemini_url: u.gem, drive_folder: `https://drive.google.com/drive/folders/${u.folder}` }) + '\n```',
      delegationJson(`B${pad(i)}-001`, 1, [{ agent: 'perplexity', prompt: 'Synthetic market prompt.' }, { agent: 'gemini', prompt: 'Synthetic technical prompt.' }]),
      delegationJson(`B${pad(i)}-002`, 2, [{ agent: 'perplexity', prompt: 'Synthetic follow-up.' }, { agent: 'gemini', prompt: 'Synthetic risks.' }]),
      JSON.stringify({ type: 'research_complete', completion: true, final_summary: 'Synthetic summary', final_deliverables: [] }),
    ];
    world.add(u.coord, 'chatgpt', (): Scripted | undefined => {
      const text = replies.shift();
      return text === undefined ? undefined : { text, polls: 1 };
    });
    for (const [agent, url] of [['perplexity', u.pplx], ['gemini', u.gem]] as const) {
      world.add(url, agent, (text: string): Scripted => {
        const task = readTask(text);
        return {
          text: '',
          polls: 2,
          onDone: () => {
            const file = drive.publish(task.file, { folder: u.folder });
            world.conv(url).messages.at(-1)!.text = `Findings for ${task.researchId}.\n${reportJson(task.researchId, agent, file, task.assignmentId)}`;
          },
        };
      });
    }
  }
  const engine = new ResearchLoopEngine({ repo, chat: world, verifier: drive.verifier(), now: clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 }, notify: () => undefined, schedule: () => undefined });

  // Every step the engine's own tick() takes is timed; queue wait is the time from the tick start to the step start.
  const stepMs: number[] = [];
  const waitMs: number[] = [];
  const stepsBy = new Map<string, number[]>();
  let tickStart = 0;
  let tickNo = 0;
  const advance = engine.advance.bind(engine);
  engine.advance = async (id: string) => {
    const t = performance.now();
    waitMs.push(t - tickStart);
    (stepsBy.get(id) ?? stepsBy.set(id, []).get(id)!).push(tickNo);
    const r = await advance(id);
    stepMs.push(performance.now() - t);
    return r;
  };

  const ids: string[] = [];
  for (const u of urls) {
    const p = await engine.create({ projectName: 'Bench', coordinatorUrl: u.coord, perplexity: { url: u.pplx }, gemini: { url: u.gem }, driveFolder: u.folder });
    ids.push(p.id);
  }
  for (const id of ids) await engine.initialize(id);

  const MAX_TICKS = 400;
  const t0 = performance.now();
  let completedAt = 0;
  for (tickNo = 1; tickNo <= MAX_TICKS; tickNo++) {
    clock.tick(1_000);
    tickStart = performance.now();
    await engine.tick();
    heap.sample();
    const all = await repo.listProjects();
    if (all.every((p) => p.status === 'completed')) {
      completedAt = tickNo;
      break;
    }
    if (all.some((p) => p.status !== 'running' && p.status !== 'completed')) break;
  }
  const wallMs = performance.now() - t0;
  const final = await repo.listProjects();

  // Fairness: the longest run of ticks a running project went without a step (1 = stepped every tick).
  let maxGap = 0;
  for (const ticks of stepsBy.values()) for (let i = 1; i < ticks.length; i++) maxGap = Math.max(maxGap, ticks[i]! - ticks[i - 1]!);
  const stepsPerProject = [...stepsBy.values()].map((t) => t.length);

  return {
    final,
    world,
    urls,
    completedAt,
    maxGap,
    row: {
      roster,
      projects,
      ticksToComplete: completedAt,
      steps: stepMs.length,
      stepsPerProject: { min: Math.min(...stepsPerProject), max: Math.max(...stepsPerProject) },
      stepLatencyMs: stats(stepMs),
      queueWaitMs: stats(waitMs),
      maxTickGapPerProject: maxGap,
      wallMs: Math.round(wallMs * 10) / 10,
      heapBaseMB: mb(heap.base),
      heapPeakMB: mb(heap.peak),
      heapGrowthMB: mb(heap.peak - heap.base),
    },
  };
}

describe('B. research loop engine: N/2 projects of 1 coordinator + 2 agents', () => {
  it('warm-up (not recorded)', async () => {
    await loopBench(8);
  });

  it.each(ROSTERS)('roster %i: every project completes with exactly the expected sends, round-robin steps', async (roster) => {
    const { final, world, urls, completedAt, maxGap, row } = await loopBench(roster);
    results.loop.push(row);
    expect(final.map((p) => p.status)).toEqual(final.map(() => 'completed'));
    expect(completedAt).toBeGreaterThan(0);
    for (const u of urls) {
      // Bounded work: setup + three "Next" to the coordinator, one prompt per assignment, nothing resent.
      expect(world.submissions(u.coord)).toHaveLength(4);
      expect(world.submissions(u.pplx)).toHaveLength(2);
      expect(world.submissions(u.gem)).toHaveLength(2);
    }
    // Fairness: tick() steps every running project once per tick; none is skipped.
    expect(maxGap).toBe(1);
  });
});

afterAll(() => {
  const env = { node: process.version, gcExposed: !!gc, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString() };
  const report = { env, ...results };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(report, null, 2)}\n`);
});
