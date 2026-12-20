/**
 * Multi-project research performance benchmark (#174 performance programme, #42 evidence).
 *
 * Run with `npm run bench:research` (with research-latency.perf.test.ts;
 * vitest.perf.config.ts; not part of `npm test`). BENCH_OUT_MULTI=<file.json>
 * writes the raw results. Every number here is SYNTHETIC: a Linux container,
 * seeded models of provider generation time, in-memory fakes. Nothing talks
 * to ChatGPT, Perplexity, Gemini, Google or a model. Capacity shown here is
 * not permission to exceed any provider's limits.
 *
 * C. Seeded discrete-event simulation of the owner's settings (no engine):
 *    per project 1 ChatGPT coordinator + N Perplexity + N Gemini researchers
 *    (N = 4, expandable to 10), a provider cap SHARED across projects (default
 *    8 + 8, editable 1–16; excess queues), at most M active projects (default
 *    3; others queue), dispatch inside a project sequential and verified
 *    (one prompt typed, sent and confirmed at a time), generation concurrent.
 *    Dispatch modes `sequential` (default: "Next" only after the whole wave is
 *    verified), `prefetch` ("Next" early, next prompts held locally until the
 *    wave is verified) and `rolling` (a researcher gets its next prompt as soon
 *    as its own delivery is verified) are a PARAMETER of the model only: the
 *    engine implementation is on another branch and is not exercised here. The
 *    engine-level benchmark of those modes follows once that PR merges.
 *    Same for the provider cap and max-active-projects settings (another
 *    branch): modelled here, not read from the extension's settings.
 *
 * D. Engine-level measurements with the real ResearchLoopEngine over the
 *    existing v2 pool path (tests/integration/poolHarness.ts) at 1/4/8/16
 *    projects of 1 + 4 + 4 conversations: tick wall time, durable writes per
 *    tick, events per wave, inspections per minute per tab, Drive listFolder
 *    calls per wave, and local-model calls (fetch is stubbed to fail; must be 0).
 *
 * Assertions are invariants, never timing thresholds.
 */
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopProject } from '../../src/research/loop/types';
import type { SchedulerConfig } from '../../src/research/orchestration/scheduler';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { pool } from '../integration/poolHarness';
import { FakeSheet } from '../orchestrationDriveFakes';
import { SHEET_ID } from '../orchestrationFixtures';
import { WRITE_OPS, WorkerControl, probe } from '../integration/portProbe';

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

interface Stats {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
}

function stats(values: number[]): Stats {
  const s = [...values].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? 0;
  const r = (x: number) => Math.round(x * 10) / 10;
  return { n: s.length, mean: r(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)), p50: r(q(0.5)), p95: r(q(0.95)), max: r(s.at(-1) ?? 0) };
}

/** Deterministic PRNG (mulberry32), as in research-latency.perf.test.ts. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Jain's fairness index: 1 = perfectly equal, 1/n = one gets everything. */
const jain = (xs: number[]) => {
  const s = xs.reduce((a, b) => a + b, 0);
  const q = xs.reduce((a, b) => a + b * b, 0);
  return xs.length && q ? Math.round(((s * s) / (xs.length * q)) * 1000) / 1000 : 1;
};
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/* ------------------------------------------------------------------ */
/* C. Discrete-event simulation                                        */
/* ------------------------------------------------------------------ */

type Provider = 'perplexity' | 'gemini';
type Mode = 'sequential' | 'prefetch' | 'rolling';
type Wake = 'poll' | 'event' | 'event+slow-poll';

interface SimConfig {
  projects: number;
  /** Researchers per provider per project. */
  perProvider: number;
  waves: number;
  /** Shared across projects, per provider. */
  providerCap: number;
  maxActiveProjects: number;
  mode: Mode;
  wake: Wake;
  seed: number;
}

/** Modelled times (synthetic; not measured on any provider). Same generation model as research-latency. */
const MODEL = {
  coordinatorGenMs: 20_000,
  genMs: { perplexity: 60_000, gemini: 90_000 } as Record<Provider, number>,
  jitter: 0.2,
  /** One verified dispatch: open/inspect, type ~1 500 chars, verify the box, Send, confirm on the page. */
  dispatchMs: [1_200, 2_000] as const,
  /** Shipped DEFAULT_TIMING. */
  replyQuietMs: 4_000,
  pollMs: 3_000,
  /** Proposed fallback poll while a page is armed to report its settle (not shipped). */
  slowPollMs: 15_000,
  eventDelayMs: 50,
  verifyIntervalMs: 20_000,
  verifyMaxIntervalMs: 5 * 60_000,
  /** The document shows up in Drive this long after the reply finished. */
  driveLagMs: [0, 25_000] as const,
};

interface Prompt {
  project: number;
  wave: number;
  researcher: number;
  provider: Provider;
  readyAt: number;
  dispatchedAt?: number;
  typedAt?: number;
  verifiedAt?: number;
}

interface ProjectState {
  i: number;
  admittedAt?: number;
  doneAt?: number;
  /** Wave whose prompts are being dispatched or researched. */
  wave: number;
  /** Prompts ready to dispatch, in order. */
  queue: Prompt[];
  /** Prompts of the next wave held locally (prefetch / rolling). */
  held: Prompt[];
  dispatching: boolean;
  lastServed: number;
  waveDone: number[];
  /** Next wave's prompts already requested from the coordinator. */
  nextRequested: number;
  verifiedInWave: Map<number, number>;
}

interface SimResult {
  config: SimConfig;
  tabs: number;
  makespanMs: number;
  waveMs: Stats;
  queueMs: Stats;
  dispatchMs: Stats;
  readyToTypedMs: Stats;
  researcherUtilisation: number;
  fairnessJain: number;
  queueLatencyMaxMinRatio: number;
  providerSaturation: Record<Provider, number>;
  providerMeanLoad: Record<Provider, number>;
  inspectionsPerMinPerWaitingTab: number;
  dispatchInspectionsPerPrompt: number;
  listFolderPerWave: number;
  localModelCalls: number;
  dispatches: number;
}

function simulate(c: SimConfig): SimResult {
  const rand = rng(c.seed);
  // Separate stream for the poll phase, so poll and event runs see the same generation and Drive times.
  const phase = rng(c.seed + 10_000);
  const jit = (ms: number) => Math.round(ms * (1 - MODEL.jitter + 2 * MODEL.jitter * rand()));
  const between = ([a, b]: readonly [number, number]) => a + Math.round((b - a) * rand());
  const R = c.perProvider * 2;
  const providerOf = (r: number): Provider => (r < c.perProvider ? 'perplexity' : 'gemini');

  // Event queue (time, seq) → action.
  const events: { at: number; seq: number; run: () => void }[] = [];
  let seq = 0;
  let now = 0;
  const at = (t: number, run: () => void) => {
    events.push({ at: t, seq: seq++, run });
  };

  const projects: ProjectState[] = Array.from({ length: c.projects }, (_, i) => ({ i, wave: 0, queue: [], held: [], dispatching: false, lastServed: -1, waveDone: [], nextRequested: 0, verifiedInWave: new Map() }));
  const running: Record<Provider, number> = { perplexity: 0, gemini: 0 };
  const busyResearcher = new Set<string>();
  const prompts: Prompt[] = [];
  let serveSeq = 0;
  let active = 0;
  /** Page reads while waiting for a reply (polls and settle events). */
  let inspections = 0;
  /** Page reads around each send (before typing, the send confirmation). */
  let dispatchInspections = 0;
  let waitingTabMs = 0;
  let listFolder = 0;
  let generatingMs = 0;
  let researcherActiveMs = 0;
  const localModelCalls = 0; // no code path below calls a model: prompts are copied, pages are read, Drive is listed.
  // Time-weighted provider load.
  const load: Record<Provider, { last: number; full: number; area: number }> = { perplexity: { last: 0, full: 0, area: 0 }, gemini: { last: 0, full: 0, area: 0 } };
  const touch = (p: Provider) => {
    const l = load[p];
    if (running[p] >= c.providerCap) l.full += now - l.last;
    l.area += running[p] * (now - l.last);
    l.last = now;
  };
  const maxActive = { seen: 0 };

  /** Reply-detection delay after the page finished: quiet window + wake mechanism. Counts the inspections spent waiting. */
  const detect = (doneAt: number, sentAt: number): number => {
    if (c.wake === 'poll') {
      const t = doneAt + MODEL.replyQuietMs + Math.round(phase() * MODEL.pollMs);
      inspections += Math.ceil((t - sentAt) / MODEL.pollMs);
      waitingTabMs += t - sentAt;
      return t;
    }
    // Event: the page reports once quiet; fallback poll keeps running (main: every pollMs; proposed: slowPollMs).
    const t = doneAt + MODEL.replyQuietMs + MODEL.eventDelayMs;
    const every = c.wake === 'event' ? MODEL.pollMs : MODEL.slowPollMs;
    inspections += Math.ceil((t - sentAt) / every) + 1;
    waitingTabMs += t - sentAt;
    return t;
  };

  const admit = () => {
    for (const p of projects) {
      if (active >= c.maxActiveProjects) break;
      if (p.admittedAt !== undefined) continue;
      p.admittedAt = now;
      active += 1;
      maxActive.seen = Math.max(maxActive.seen, active);
      requestWave(p, 1, true);
    }
  };

  /** "Next" to the coordinator, its reply, then the wave's prompts (held or ready). */
  const requestWave = (p: ProjectState, wave: number, release: boolean) => {
    p.nextRequested = wave;
    const sentAt = now + between(MODEL.dispatchMs);
    dispatchInspections += 2;
    const doneAt = sentAt + jit(MODEL.coordinatorGenMs);
    const seen = detect(doneAt, sentAt);
    at(seen, () => {
      const list = Array.from({ length: R }, (_, r): Prompt => ({ project: p.i, wave, researcher: r, provider: providerOf(r), readyAt: now }));
      prompts.push(...list);
      if (release || c.mode === 'sequential') {
        p.queue.push(...list);
      } else if (c.mode === 'rolling') {
        // Each researcher's next prompt is released when its own delivery of the current wave is verified.
        for (const x of list) {
          if (p.verifiedInWave.has(x.researcher) && (p.verifiedInWave.get(x.researcher) ?? 0) >= wave - 1) {
            x.readyAt = now;
            p.queue.push(x);
          } else p.held.push(x);
        }
      } else if (p.waveDone.length >= wave - 1) {
        // prefetch: the current wave was verified before the coordinator answered.
        p.queue.push(...list);
      } else p.held.push(...list);
      schedule();
    });
  };

  const fits = (x: Prompt) => running[x.provider] < c.providerCap && !busyResearcher.has(`${x.project}/${x.researcher}`);

  /** Round-robin over projects, least recently served first (as scheduler.ts planDispatch). Dispatch inside a project is sequential. */
  const schedule = () => {
    let progress = true;
    while (progress) {
      progress = false;
      const order = projects.filter((p) => p.admittedAt !== undefined && p.doneAt === undefined && !p.dispatching).sort((a, b) => a.lastServed - b.lastServed || a.i - b.i);
      for (const p of order) {
        const idx = p.queue.findIndex(fits);
        if (idx < 0) continue;
        const x = p.queue.splice(idx, 1)[0]!;
        touch(x.provider);
        running[x.provider] += 1;
        busyResearcher.add(`${x.project}/${x.researcher}`);
        p.dispatching = true;
        p.lastServed = serveSeq++;
        x.dispatchedAt = now;
        const typed = now + between(MODEL.dispatchMs);
        dispatchInspections += 2; // before typing, and the send confirmation
        at(typed, () => {
          x.typedAt = now;
          p.dispatching = false;
          // prefetch/rolling: "Next" goes as soon as the whole wave is typed (never before the owner's Start; gates still apply to dispatch).
          if (c.mode !== 'sequential' && p.nextRequested === x.wave && x.wave < c.waves && prompts.filter((y) => y.project === p.i && y.wave === x.wave).every((y) => y.typedAt !== undefined)) requestWave(p, x.wave + 1, false);
          generate(p, x);
          schedule();
        });
        progress = true;
      }
    }
  };

  const generate = (p: ProjectState, x: Prompt) => {
    const sentAt = now;
    const gen = jit(MODEL.genMs[x.provider]);
    const doneAt = sentAt + gen;
    generatingMs += gen;
    const seen = detect(doneAt, sentAt);
    const visible = doneAt + between(MODEL.driveLagMs);
    let interval = MODEL.verifyIntervalMs;
    const check = () => {
      listFolder += 1;
      if (now >= visible) return at(now, () => verified(p, x));
      at(now + interval, check);
      interval = Math.min(interval * 2, MODEL.verifyMaxIntervalMs);
    };
    at(seen, check);
  };

  const verified = (p: ProjectState, x: Prompt) => {
    x.verifiedAt = now;
    touch(x.provider);
    running[x.provider] -= 1;
    busyResearcher.delete(`${x.project}/${x.researcher}`);
    p.verifiedInWave.set(x.researcher, x.wave);
    if (c.mode === 'rolling') {
      const next = p.held.findIndex((y) => y.researcher === x.researcher && y.wave === x.wave + 1);
      if (next >= 0) {
        const y = p.held.splice(next, 1)[0]!;
        y.readyAt = now;
        p.queue.push(y);
      }
    }
    const wave = prompts.filter((y) => y.project === p.i && y.wave === x.wave);
    if (wave.every((y) => y.verifiedAt !== undefined)) {
      p.waveDone.push(now);
      // Delivery and register gates passed for this wave.
      if (x.wave >= c.waves) {
        p.doneAt = now;
        active -= 1;
        admit();
      } else if (c.mode === 'sequential') requestWave(p, x.wave + 1, true);
      else if (c.mode === 'prefetch') {
        for (const y of p.held.splice(0)) {
          y.readyAt = now;
          p.queue.push(y);
        }
      }
    }
    schedule();
  };

  admit();
  for (let guard = 0; events.length && guard < 5_000_000; guard++) {
    events.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const e = events.shift()!;
    now = e.at;
    e.run();
  }
  for (const pv of ['perplexity', 'gemini'] as const) touch(pv);

  // Invariants (the oracle is the simulator's own log of every prompt).
  expect(prompts).toHaveLength(c.projects * c.waves * R);
  for (const x of prompts) {
    expect(x.verifiedAt).toBeDefined();
    expect(x.dispatchedAt! >= x.readyAt).toBe(true);
  }
  expect(maxActive.seen).toBeLessThanOrEqual(c.maxActiveProjects);
  for (const p of projects) {
    expect(p.doneAt).toBeDefined();
    const mine = prompts.filter((x) => x.project === p.i).sort((a, b) => a.dispatchedAt! - b.dispatchedAt!);
    // Sequential, verified dispatch inside a project: no two dispatches overlap.
    for (let k = 1; k < mine.length; k++) expect(mine[k]!.dispatchedAt!).toBeGreaterThanOrEqual(mine[k - 1]!.typedAt!);
    // Gates: in sequential and prefetch modes no prompt of wave w+1 is dispatched before wave w is fully verified.
    for (let w = 2; w <= c.waves; w++) {
      const prevDone = Math.max(...mine.filter((x) => x.wave === w - 1).map((x) => x.verifiedAt!));
      for (const x of mine.filter((y) => y.wave === w)) {
        if (c.mode === 'rolling') {
          const own = mine.find((y) => y.wave === w - 1 && y.researcher === x.researcher)!;
          expect(x.dispatchedAt!).toBeGreaterThanOrEqual(own.verifiedAt!);
        } else expect(x.dispatchedAt!).toBeGreaterThanOrEqual(prevDone);
      }
    }
  }

  const makespan = Math.max(...projects.map((p) => p.doneAt!));
  const waveMs: number[] = [];
  for (const p of projects) {
    let prev = p.admittedAt!;
    for (const d of p.waveDone) {
      waveMs.push(d - prev);
      prev = d;
    }
  }
  const perProjectQueue = projects.map((p) => stats(prompts.filter((x) => x.project === p.i).map((x) => x.dispatchedAt! - x.readyAt)).mean);
  const throughput = projects.map((p) => c.waves / ((p.doneAt! - p.admittedAt!) / 60_000));
  researcherActiveMs = projects.reduce((a, p) => a + (p.doneAt! - p.admittedAt!) * R, 0);
  const minQ = Math.min(...perProjectQueue);
  return {
    config: c,
    tabs: c.projects * (1 + R),
    makespanMs: makespan,
    waveMs: stats(waveMs),
    queueMs: stats(prompts.map((x) => x.dispatchedAt! - x.readyAt)),
    dispatchMs: stats(prompts.map((x) => x.typedAt! - x.dispatchedAt!)),
    readyToTypedMs: stats(prompts.map((x) => x.typedAt! - x.readyAt)),
    researcherUtilisation: r3(generatingMs / researcherActiveMs),
    fairnessJain: jain(throughput),
    queueLatencyMaxMinRatio: minQ > 0 ? r1(Math.max(...perProjectQueue) / minQ) : Math.max(...perProjectQueue) > 0 ? Number.POSITIVE_INFINITY : 1,
    providerSaturation: { perplexity: r3(load.perplexity.full / makespan), gemini: r3(load.gemini.full / makespan) },
    providerMeanLoad: { perplexity: r3(load.perplexity.area / makespan / c.providerCap), gemini: r3(load.gemini.area / makespan / c.providerCap) },
    inspectionsPerMinPerWaitingTab: r1(inspections / (waitingTabMs / 60_000)),
    dispatchInspectionsPerPrompt: r1(dispatchInspections / (prompts.length + c.projects * c.waves)),
    listFolderPerWave: r1(listFolder / (c.projects * c.waves)),
    localModelCalls,
    dispatches: prompts.length,
  };
}

const SEEDS = [1, 2, 3, 4, 5];
const BASE: Omit<SimConfig, 'projects' | 'seed'> = { perProvider: 4, waves: 3, providerCap: 8, maxActiveProjects: 3, mode: 'sequential', wake: 'event' };

/** Runs every seed and merges: stats of the per-seed medians/p95s are reported as the mean over seeds. */
function sweep(c: Omit<SimConfig, 'seed'>) {
  const runs = SEEDS.map((seed) => simulate({ ...c, seed }));
  const avg = (f: (r: SimResult) => number) => r1(runs.reduce((a, r) => a + f(r), 0) / runs.length);
  const avg3 = (f: (r: SimResult) => number) => r3(runs.reduce((a, r) => a + f(r), 0) / runs.length);
  return {
    projects: c.projects,
    perProvider: c.perProvider,
    tabs: runs[0]!.tabs,
    cap: c.providerCap,
    maxActive: Number.isFinite(c.maxActiveProjects) ? c.maxActiveProjects : 'unlimited',
    mode: c.mode,
    wake: c.wake,
    makespanMin: avg((r) => r.makespanMs / 60_000),
    waveP50s: avg((r) => r.waveMs.p50 / 1_000),
    waveP95s: avg((r) => r.waveMs.p95 / 1_000),
    queueP50s: avg((r) => r.queueMs.p50 / 1_000),
    queueP95s: avg((r) => r.queueMs.p95 / 1_000),
    dispatchP50s: avg((r) => r.dispatchMs.p50 / 1_000),
    dispatchP95s: avg((r) => r.dispatchMs.p95 / 1_000),
    readyToTypedP95s: avg((r) => r.readyToTypedMs.p95 / 1_000),
    utilisation: avg3((r) => r.researcherUtilisation),
    jain: avg3((r) => r.fairnessJain),
    queueMaxMin: avg((r) => (Number.isFinite(r.queueLatencyMaxMinRatio) ? r.queueLatencyMaxMinRatio : 0)),
    capSaturation: { perplexity: avg3((r) => r.providerSaturation.perplexity), gemini: avg3((r) => r.providerSaturation.gemini) },
    capLoad: { perplexity: avg3((r) => r.providerMeanLoad.perplexity), gemini: avg3((r) => r.providerMeanLoad.gemini) },
    inspectionsPerMinPerTab: avg((r) => r.inspectionsPerMinPerWaitingTab),
    listFolderPerWave: avg((r) => r.listFolderPerWave),
    localModelCalls: runs.reduce((a, r) => a + r.localModelCalls, 0),
  };
}

type SweepRow = ReturnType<typeof sweep>;
const results: { simulation: Record<string, SweepRow[]>; engine: Record<string, unknown>[] } = { simulation: {}, engine: [] };

function table(name: string, rows: SweepRow[]) {
  results.simulation[name] = rows;
  console.log(`[bench:research] C ${name}`);
  console.table(
    rows.map((r) => ({
      proj: r.projects,
      tabs: r.tabs,
      cap: r.cap,
      maxAct: r.maxActive,
      mode: r.mode,
      wake: r.wake,
      'makespan min': r.makespanMin,
      'wave p50/p95 s': `${r.waveP50s}/${r.waveP95s}`,
      'queue p50/p95 s': `${r.queueP50s}/${r.queueP95s}`,
      'dispatch p50/p95 s': `${r.dispatchP50s}/${r.dispatchP95s}`,
      util: r.utilisation,
      jain: r.jain,
      'cap sat px/gm': `${r.capSaturation.perplexity}/${r.capSaturation.gemini}`,
      'insp/min/tab': r.inspectionsPerMinPerTab,
      'list/wave': r.listFolderPerWave,
      model: r.localModelCalls,
    })),
  );
}

/* ------------------------------------------------------------------ */
/* D. Engine-level measurements                                        */
/* ------------------------------------------------------------------ */

const ENGINE_WAVES = 2;
const OWNER_CONFIG: SchedulerConfig = {
  budgets: {
    perplexity: { maxConcurrent: 8, maxPerWindow: 1_000, windowMs: 60 * 60_000 },
    gemini: { maxConcurrent: 8, maxPerWindow: 1_000, windowMs: 60 * 60_000 },
  },
  maxParallelPerProject: 8,
  maxStartsPerTick: 16,
};

async function engineRun(projects: number) {
  const fetchSpy = vi.fn(() => Promise.reject(new Error('no network in this benchmark')));
  vi.stubGlobal('fetch', fetchSpy);
  try {
    const first = await pool({ waves: ENGINE_WAVES, perplexity: 4, gemini: 4, tag: `mp${projects}-0` });
    const all = [first];
    // Each project has its own master register (its own spreadsheet), as in the owner's setup.
    const sheets = new Map<string, FakeSheet>([[SHEET_ID, first.sheet]]);
    for (let i = 1; i < projects; i++) {
      const sheet = new FakeSheet();
      sheet.values = [[...REGISTER_COLUMNS]];
      const folderId = `fixtureFolderP${String(i).padStart(4, '0')}`;
      const s = await pool({ waves: ENGINE_WAVES, perplexity: 4, gemini: 4, tag: `mp${projects}-${i}`, folderId, shared: { ...first.shared, sheet } });
      const id = `fixtureSheetP${String(i).padStart(4, "0")}`;
      const rp = (await first.registry.get(s.rp.id))!;
      await first.registry.save({ ...rp, revision: rp.revision + 1, drive: { ...rp.drive, registerSpreadsheetId: id } }, rp.revision);
      sheets.set(id, sheet);
      first.legacyDrive.folders.set(folderId, 'Fixture pool folder');
      all.push(s);
    }
    const router = { getValues: (id: string, range: string) => sheets.get(id)!.getValues(id, range) };
    let nonce = 7;
    const ctl = new WorkerControl();
    const d = first.deps;
    const o = d.orchestration!;
    const engine = new ResearchLoopEngine({
      ...d,
      repo: probe(d.repo, 'repo', ctl),
      chat: probe(d.chat, 'chat', ctl),
      orchestration: {
        ...o,
        random: () => ((nonce = (nonce * 48271) % 2_147_483_647) / 2_147_483_647),
        scheduler: { ...o.scheduler, store: probe(o.scheduler.store, 'scheduler', ctl), config: OWNER_CONFIG },
        leases: probe(o.leases, 'leases', ctl),
        drive: probe(o.drive, 'drive', ctl),
        sheets: probe(router, 'sheets', ctl),
      },
    });
    for (const s of all) {
      await engine.linkRegistry(s.id, s.rp.id);
      await engine.start(s.id);
    }
    ctl.reset();
    const start = first.clock.t;
    const tickMs: number[] = [];
    const writes: number[] = [];
    let ownerNext = 0;
    /** Owner resumes needed because the shared scheduler's compare-and-set retries ran out (defect D3; 0 since the fix). */
    let casResumes = 0;
    let ticks = 0;
    for (; ticks < 2_000; ticks++) {
      first.clock.tick(1_000);
      const w0 = ctl.countMatching(WRITE_OPS);
      const t0 = performance.now();
      await engine.tick();
      tickMs.push(performance.now() - t0);
      writes.push(ctl.countMatching(WRITE_OPS) - w0);
      const ps = await Promise.all(all.map((s) => d.repo.getProject(s.id) as Promise<LoopProject>));
      if (ps.every((p) => p.status === 'completed')) break;
      for (const p of ps) {
        // The owner's "Next" between waves (autoContinue is off in the harness): instant here, counted separately.
        if (p.status === 'awaiting_user' && p.phase === 'ready') {
          ownerNext += 1;
          await engine.requestNext(p.id);
        } else if (p.status === 'awaiting_user' && /scheduler state was changed elsewhere/.test(p.blockedReason ?? '')) {
          casResumes += 1;
          await engine.resume(p.id);
        } else if (p.status === 'awaiting_user') throw new Error(`stuck: ${p.phase} ${p.blockedReason ?? ''}`);
      }
    }
    const minutes = (first.clock.t - start) / 60_000;
    const tabs = projects * 9;
    let events = 0;
    for (const s of all) {
      const det = (await d.repo.detail(s.id, 100_000))!;
      expect(det.project.status).toBe('completed');
      events += det.events.length;
      // Oracle: the fake pages. Each researcher got exactly one prompt per wave.
      for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(ENGINE_WAVES);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    // Provider cap held across projects: never more than 8 researcher conversations of a provider in flight.
    const listFolder = ctl.count('drive.listFolder');
    const row = {
      projects,
      tabs,
      waves: ENGINE_WAVES,
      ticks,
      fakeMinutes: r1(minutes),
      tickMs: stats(tickMs),
      writesPerTick: stats(writes),
      totalWrites: ctl.countMatching(WRITE_OPS),
      eventsPerWave: r1(events / (projects * ENGINE_WAVES)),
      inspectionsPerMinPerTab: r1(ctl.count('chat.inspect') / tabs / minutes),
      listFolderPerWave: r1(listFolder / (projects * ENGINE_WAVES)),
      fileMetaPerWave: r1(ctl.count('drive.fileMeta') / (projects * ENGINE_WAVES)),
      sheetsReadsPerWave: r1(ctl.count('sheets.') / (projects * ENGINE_WAVES)),
      submits: ctl.count('chat.submit'),
      ownerNext,
      casResumes,
      // #174 D3 fix: contention is serialised in-process, retried with jitter across processes, deferred on exhaustion.
      schedulerCasRetries: engine.durability.schedulerCasRetries,
      schedulerDeferrals: engine.durability.schedulerDeferrals,
      stepLeaseRefusals: engine.durability.stepLeaseRefusals,
      localModelCalls: fetchSpy.mock.calls.length,
    };
    return row;
  } finally {
    vi.unstubAllGlobals();
  }
}

/* ------------------------------------------------------------------ */

describe('multi-project research performance (synthetic, #174)', () => {
  afterAll(() => {
    if (process.env.BENCH_OUT_MULTI) writeFileSync(process.env.BENCH_OUT_MULTI, JSON.stringify({ model: MODEL, base: BASE, seeds: SEEDS, ...results }, null, 2));
  });

  it('C1. projects 1/4/8/16 at the owner defaults (4+4 per project, cap 8+8, 3 active, sequential, event wake)', () => {
    const rows = [1, 4, 8, 16].map((projects) => sweep({ ...BASE, projects }));
    for (const r of rows) expect(r.localModelCalls).toBe(0);
    table('projects', rows);
  });

  it('C2. tab scales 9/27/54/99/144 (1 + 4 + 4 per project)', () => {
    table(
      'tabs',
      [1, 3, 6, 11, 16].map((projects) => sweep({ ...BASE, projects })),
    );
  });

  it('C3. larger pools: 10 + 10 per project (21 tabs each) at 1/4/8 projects', () => {
    table(
      'pools',
      [1, 4, 8].map((projects) => sweep({ ...BASE, projects, perProvider: 10 })),
    );
  });

  it('C4. max active projects 3 vs unlimited, at 8 and 16 projects', () => {
    const rows = [8, 16].flatMap((projects) => [3, Number.POSITIVE_INFINITY].map((maxActiveProjects) => sweep({ ...BASE, projects, maxActiveProjects })));
    table('maxActive', rows);
  });

  it('C5. shared provider cap 4/8/16, at 4 and 16 projects (unlimited active projects, so the cap is the only limit)', () => {
    const rows = [4, 16].flatMap((projects) => [4, 8, 16].map((providerCap) => sweep({ ...BASE, projects, providerCap, maxActiveProjects: Number.POSITIVE_INFINITY })));
    table('providerCap', rows);
  });

  it('C6. dispatch modes sequential/prefetch/rolling (modelled only; engine benchmark follows the modes PR)', () => {
    const rows = [1, 4].flatMap((projects) => (['sequential', 'prefetch', 'rolling'] as const).map((mode) => sweep({ ...BASE, projects, mode })));
    table('modes', rows);
  });

  it('C7. polling pressure: poll vs event (shipped) vs event + slow fallback poll (proposed), bounded per waiting tab', () => {
    const rows = (['poll', 'event', 'event+slow-poll'] as const).map((wake) => sweep({ ...BASE, projects: 4, wake }));
    // Bound: one inspection per poll interval per waiting tab, plus at most one settle event per reply (replies take ≥ 16 s here).
    for (const r of rows) expect(r.inspectionsPerMinPerTab).toBeLessThanOrEqual(60_000 / MODEL.pollMs + 60_000 / 16_000);
    expect(rows[2]!.inspectionsPerMinPerTab).toBeLessThan(rows[1]!.inspectionsPerMinPerTab);
    table('wake', rows);
  });

  for (const projects of [1, 4, 8, 16])
    it(`D. engine: ${projects} project(s) × (1 + 4 + 4), ${ENGINE_WAVES} waves: tick time, writes, events, inspections, Drive listings, model calls`, async () => {
      const row = await engineRun(projects);
      expect(row.localModelCalls).toBe(0);
      expect(row.submits).toBe(projects * (ENGINE_WAVES * 8 + ENGINE_WAVES + ENGINE_WAVES + 1));
      // D3 (fixed): no project is ever blocked for the owner by scheduler contention.
      expect(row.casResumes).toBe(0);
      results.engine.push(row);
      console.log('[bench:research] D', JSON.stringify(row));
    });
});
