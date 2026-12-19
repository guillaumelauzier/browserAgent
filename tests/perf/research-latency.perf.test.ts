/**
 * Synthetic research-loop latency benchmark (#174, research-orchestration slice R1).
 *
 * Run with `npm run bench:research` (vitest.perf.config.ts; not part of `npm test`).
 * Set BENCH_OUT=<file.json> to write the raw results. Nothing here talks to a
 * real provider, Google or a model: chats and Drive are the in-memory fakes of
 * tests/integration/loopFakes.ts. The numbers describe the engine's own
 * scheduling overhead under a modelled provider, not live ChatGPT, Perplexity,
 * Gemini or Apple Silicon behaviour.
 *
 * A. Reply-completion detection lag (fake clock, discrete-event simulation).
 *    Every reply finishes at a known fake time (`doneAt`): the provider stops
 *    writing and the page goes quiet. The engine runs with its shipped
 *    DEFAULT_TIMING and is woken exactly when it asks to be (`schedule(ms)`),
 *    as the service worker's timer does. Lag = when the engine marks the turn
 *    `replied` − `doneAt`. Overhead = round wall time − the critical path of
 *    pure generation time (what an ideal, zero-latency orchestrator would take).
 *    Each generation time is the modelled value ±20 % (seeded, in 100 ms
 *    steps), so the lag distribution covers every alignment of poll and reply.
 *    Overhead includes the Drive verification wait (`verifyIntervalMs`).
 *
 *    Two modes: `poll` (the engine is woken only by its own timer) and `event`
 *    (#174: a chat page the engine armed with `settleMs` also reports when the
 *    reply has settled, and the background steps the loop then, after a
 *    modelled 50 ms message delay, at most once a second).
 *
 * B. Projects stepped by one tick (real clock). Each page inspection costs a
 *    fixed real delay (modelling the content-script round trip). Measures the
 *    wall time of one `tick()` with 1, 4 and 8 running projects, which shows
 *    whether projects are stepped one after another or concurrently.
 *
 * Assertions are invariants (every reply detected after it finished, none
 * twice, no duplicate sends, every project completes), never timing thresholds.
 */
import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryLoopRepository } from "../../src/research/loop/LoopRepository";
import {
  DEFAULT_TIMING,
  ResearchLoopEngine,
} from "../../src/research/loop/ResearchLoopEngine";
import type { ChatInspection } from "../../src/shared/types/messages";
import {
  Clock,
  FakeChatWorld,
  FakeDrive,
  delegationJson,
  readTask,
  reportJson,
  type Scripted,
} from "../integration/loopFakes";

/* ------------------------------------------------------------------ */
/* Shared                                                              */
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
  const q = (p: number) =>
    s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? 0;
  const r = (x: number) => Math.round(x * 10) / 10;
  return {
    n: s.length,
    mean: r(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)),
    p50: r(q(0.5)),
    p95: r(q(0.95)),
    max: r(s.at(-1) ?? 0),
  };
}

/** Deterministic PRNG (mulberry32) so every run is reproducible. */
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

const pad = (i: number) => String(i).padStart(4, "0");

/** Modelled generation times (synthetic, not measured on any provider). */
const GENERATION_MS = {
  coordinator: 20_000,
  perplexity: 60_000,
  gemini: 90_000,
} as const;

/**
 * FakeChatWorld whose replies finish at a fake time instead of after a number
 * of inspections. Until then the page reports `generating`; at `doneAt` the
 * reply text appears and the page's last DOM change is `doneAt`.
 */
class TimedChatWorld extends FakeChatWorld {
  readonly done: { url: string; doneAt: number }[] = [];
  inspections = 0;
  /** Conversations whose page was asked to report when the reply settles. */
  readonly armed = new Set<string>();
  private readonly due = new Map<string, number>();
  /** Real delay added to every inspection (part B). */
  inspectDelayMs = 0;

  constructor(
    private readonly clk: Clock,
    private readonly genMs: (url: string) => number,
  ) {
    super(clk);
  }

  override async submit(
    tabId: number,
    p: Parameters<FakeChatWorld["submit"]>[1],
    expected: string,
  ) {
    const r = await super.submit(tabId, p, expected);
    const url = this.tabs.get(tabId)!;
    const c = this.conv(url);
    if (c.pending) {
      c.pending.left = Number.POSITIVE_INFINITY;
      this.due.set(c.url, this.clk.now() + this.genMs(c.url));
    }
    return r;
  }

  override async inspect(
    tabId: number,
    _platform?: unknown,
    opts?: { settleMs?: number },
  ): Promise<ChatInspection> {
    this.inspections += 1;
    if (opts?.settleMs) this.armed.add(this.tabs.get(tabId)!);
    if (this.inspectDelayMs)
      await new Promise((r) => setTimeout(r, this.inspectDelayMs));
    return super.inspect(tabId);
  }

  /** Finishes every reply whose time has come. Returns the conversations that finished. */
  settle(now: number): string[] {
    const finished: string[] = [];
    for (const [url, at] of this.due) {
      if (at > now) continue;
      this.due.delete(url);
      const c = this.conv(url);
      const done = c.pending;
      if (!done) continue;
      delete c.pending;
      if (done.error) c.blocker = { kind: "error", message: done.error };
      else c.messages.push({ role: "assistant", text: done.text });
      c.lastChange = at;
      done.onDone?.();
      this.done.push({ url: c.url, doneAt: at });
      finished.push(c.url);
    }
    return finished;
  }

  nextDue(): number {
    return Math.min(Number.POSITIVE_INFINITY, ...this.due.values());
  }
}

interface ProjectUrls {
  coord: string;
  pplx: string;
  gem: string;
  folder: string;
}

function scriptProject(
  world: TimedChatWorld,
  drive: FakeDrive,
  u: ProjectUrls,
  i: number,
  rounds: number,
) {
  drive.folders.set(u.folder, `Bench ${i}`);
  const replies = [
    "```json\n" +
      JSON.stringify({
        type: "research_config",
        project: `Bench ${i}`,
        perplexity_url: u.pplx,
        gemini_url: u.gem,
        drive_folder: `https://drive.google.com/drive/folders/${u.folder}`,
      }) +
      "\n```",
    ...Array.from({ length: rounds }, (_, r) =>
      delegationJson(`L${pad(i)}-${pad(r + 1)}`, r + 1, [
        { agent: "perplexity", prompt: `Synthetic market prompt ${r + 1}.` },
        { agent: "gemini", prompt: `Synthetic technical prompt ${r + 1}.` },
      ]),
    ),
    JSON.stringify({
      type: "research_complete",
      completion: true,
      final_summary: "Synthetic summary",
      final_deliverables: [],
    }),
  ];
  world.add(u.coord, "chatgpt", (): Scripted | undefined => {
    const text = replies.shift();
    return text === undefined ? undefined : { text };
  });
  for (const [agent, url] of [
    ["perplexity", u.pplx],
    ["gemini", u.gem],
  ] as const) {
    world.add(url, agent, (text: string): Scripted => {
      const task = readTask(text);
      return {
        text: "",
        onDone: () => {
          const file = drive.publish(task.file, { folder: u.folder });
          world.conv(url).messages.at(-1)!.text =
            `Findings for ${task.researchId}.\n${reportJson(task.researchId, agent, file, task.assignmentId)}`;
        },
      };
    });
  }
}

const urlsFor = (i: number, tag: string): ProjectUrls => ({
  coord: `https://chatgpt.com/c/synthetic-${tag}-coord-${pad(i)}`,
  pplx: `https://www.perplexity.ai/search/synthetic-${tag}-pplx-${pad(i)}`,
  gem: `https://gemini.google.com/app/synthetic${tag}gem${pad(i)}`,
  folder: `1${tag}Folder${pad(i)}AbCd`,
});

const results: {
  detection: Record<string, unknown>[];
  tick: Record<string, unknown>[];
} = { detection: [], tick: [] };

/* ------------------------------------------------------------------ */
/* A. Reply-completion detection lag                                   */
/* ------------------------------------------------------------------ */

const ROUNDS = 2;
const RUNS = 12;
const STEP_MS = 100;

type Mode = "poll" | "event";
const EVENT_DELAY_MS = 50;
const EVENT_MIN_GAP_MS = 1_000;

async function detectionRun(seed: number, mode: Mode) {
  const rand = rng(seed);
  const clock = new Clock();
  const gens: { kind: "coordinator" | "perplexity" | "gemini"; ms: number }[] =
    [];
  const genFor = (url: string) => {
    const kind = url.includes("pplx")
      ? "perplexity"
      : url.includes("gem")
        ? "gemini"
        : "coordinator";
    const ms =
      Math.round((GENERATION_MS[kind] * (0.8 + 0.4 * rand())) / 100) * 100;
    gens.push({ kind, ms });
    return ms;
  };
  const world = new TimedChatWorld(clock, genFor);
  const drive = new FakeDrive(clock);
  const repo = new MemoryLoopRepository();
  const u = urlsFor(seed, "lat");
  scriptProject(world, drive, u, seed, ROUNDS);

  let nextWake = Number.POSITIVE_INFINITY;
  const schedule = (ms: number) => {
    nextWake = Math.min(nextWake, clock.now() + ms);
  };
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: drive.verifier(),
    now: clock.now,
    timing: { ...DEFAULT_TIMING },
    notify: () => undefined,
    schedule,
  });
  const p = await engine.create({
    projectName: "Latency",
    coordinatorUrl: u.coord,
    perplexity: { url: u.pplx },
    gemini: { url: u.gem },
    driveFolder: u.folder,
  });
  const start = clock.now();
  await engine.initialize(p.id);

  const LIMIT = 60 * 60_000;
  let ticks = 0;
  let lastEventWake = Number.NEGATIVE_INFINITY;
  const events: number[] = [];
  while (clock.now() - start < LIMIT) {
    for (const url of world.settle(clock.now())) {
      // The armed page reports once it has been quiet for replyQuietMs (and is not generating).
      if (mode === "event" && world.armed.delete(url))
        events.push(
          world.done.at(-1)!.doneAt +
            DEFAULT_TIMING.replyQuietMs +
            EVENT_DELAY_MS,
        );
    }
    for (let k = events.length - 1; k >= 0; k--) {
      if (events[k]! > clock.now()) continue;
      events.splice(k, 1);
      const at = Math.max(clock.now(), lastEventWake + EVENT_MIN_GAP_MS);
      lastEventWake = at;
      nextWake = Math.min(nextWake, at);
    }
    if (clock.now() >= nextWake) {
      nextWake = Number.POSITIVE_INFINITY;
      ticks += 1;
      await engine.tick();
    }
    const st = (await repo.getProject(p.id))!.status;
    if (st !== "running") break;
    // Jump straight to the next event (a reply finishing or a wake-up) in STEP_MS steps.
    const next = Math.min(nextWake, world.nextDue(), ...events);
    clock.tick(
      Math.max(
        STEP_MS,
        Number.isFinite(next)
          ? Math.ceil((next - clock.now()) / STEP_MS) * STEP_MS
          : STEP_MS,
      ),
    );
  }
  const detail = (await repo.detail(p.id))!;

  // Pair the k-th finished reply of each conversation with the k-th turn sent to it.
  const doneBy = new Map<string, number[]>();
  for (const d of world.done)
    (doneBy.get(d.url) ?? doneBy.set(d.url, []).get(d.url)!).push(d.doneAt);
  const lags: { session: string; lagMs: number }[] = [];
  const sent = detail.turns
    .filter((t) => t.submittedAt !== undefined)
    .sort((a, b) => a.submittedAt! - b.submittedAt!);
  const seen = new Map<string, number>();
  for (const t of sent) {
    const k = seen.get(t.url) ?? 0;
    seen.set(t.url, k + 1);
    const doneAt = doneBy.get(t.url)?.[k];
    if (doneAt === undefined || t.repliedAt === undefined) continue;
    lags.push({ session: t.session, lagMs: t.repliedAt - doneAt });
  }

  // Critical path of pure generation: setup reply, then per round "Next" + the slowest researcher, then the final "Next".
  const coord = gens
    .filter((g) => g.kind === "coordinator")
    .reduce((a, g) => a + g.ms, 0);
  const pp = gens.filter((g) => g.kind === "perplexity").map((g) => g.ms);
  const gm = gens.filter((g) => g.kind === "gemini").map((g) => g.ms);
  const ideal =
    coord + pp.reduce((a, ms, k) => a + Math.max(ms, gm[k] ?? 0), 0);
  const wallMs = detail.project.updatedAt - start;
  return {
    status: detail.project.status,
    lags,
    wallMs,
    ideal,
    ticks,
    inspections: world.inspections,
    submissions: world.submissions().length,
    replies: world.done.length,
  };
}

/* ------------------------------------------------------------------ */
/* B. Projects stepped by one tick                                     */
/* ------------------------------------------------------------------ */

const INSPECT_DELAY_MS = 25;

async function tickRun(projects: number) {
  const clock = new Clock();
  const world = new TimedChatWorld(clock, () => 10 * 60_000);
  const drive = new FakeDrive(clock);
  const repo = new MemoryLoopRepository();
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: drive.verifier(),
    now: clock.now,
    timing: { ...DEFAULT_TIMING },
    notify: () => undefined,
    schedule: () => undefined,
  });
  for (let i = 0; i < projects; i++) {
    const u = urlsFor(i, "tick");
    scriptProject(world, drive, u, i, 1);
    const p = await engine.create({
      projectName: `Tick ${i}`,
      coordinatorUrl: u.coord,
      perplexity: { url: u.pplx },
      gemini: { url: u.gem },
      driveFolder: u.folder,
    });
    await engine.initialize(p.id);
  }
  // Every project is now waiting for its (long) setup reply: one tick inspects each coordinator page once.
  world.inspectDelayMs = INSPECT_DELAY_MS;
  const samples: number[] = [];
  for (let k = 0; k < 5; k++) {
    clock.tick(DEFAULT_TIMING.pollIntervalMs);
    const before = world.inspections;
    const t0 = performance.now();
    await engine.tick();
    samples.push(performance.now() - t0);
    expect(world.inspections - before).toBe(projects);
  }
  return {
    projects,
    inspectDelayMs: INSPECT_DELAY_MS,
    tickMs: stats(samples),
    perProjectMs: Math.round((stats(samples).p50 / projects) * 10) / 10,
  };
}

/* ------------------------------------------------------------------ */

describe("research loop latency (synthetic, #174 R1)", () => {
  afterAll(() => {
    if (process.env.BENCH_OUT)
      writeFileSync(
        process.env.BENCH_OUT,
        JSON.stringify(
          { timing: DEFAULT_TIMING, generationMs: GENERATION_MS, ...results },
          null,
          2,
        ),
      );
  });

  for (const mode of ["poll", "event"] as const)
    it(`A. ${mode}: detects every finished reply once, after it finished; reports the lag`, async () => {
      const all: { session: string; lagMs: number }[] = [];
      const overhead: number[] = [];
      const wall: number[] = [];
      const ideal: number[] = [];
      const inspectionsPerReply: number[] = [];
      for (let seed = 1; seed <= RUNS; seed++) {
        const r = await detectionRun(seed, mode);
        expect(r.status).toBe("completed");
        // Setup + ROUNDS × (Next + 2 researchers) + final Next.
        expect(r.replies).toBe(1 + ROUNDS * 3 + 1);
        expect(r.submissions).toBe(r.replies);
        expect(r.lags).toHaveLength(r.replies);
        for (const l of r.lags) expect(l.lagMs).toBeGreaterThanOrEqual(0);
        all.push(...r.lags);
        overhead.push(r.wallMs - r.ideal);
        wall.push(r.wallMs);
        ideal.push(r.ideal);
        inspectionsPerReply.push(r.inspections / r.replies);
      }
      const by = (s: string) =>
        stats(all.filter((l) => l.session === s).map((l) => l.lagMs));
      const row = {
        mode,
        runs: RUNS,
        rounds: ROUNDS,
        replyLagMs: stats(all.map((l) => l.lagMs)),
        coordinatorLagMs: by("coordinator"),
        researcherLagMs: stats(
          all.filter((l) => l.session !== "coordinator").map((l) => l.lagMs),
        ),
        projectWallMs: stats(wall),
        idealWallMs: stats(ideal),
        overheadMs: stats(overhead),
        inspectionsPerReply: stats(inspectionsPerReply),
      };
      results.detection.push(row);
      console.log(`[bench:research] A ${mode}`, JSON.stringify(row));
    });

  it("B. one tick inspects every running project once; reports tick wall time", async () => {
    for (const n of [1, 4, 8]) {
      const row = await tickRun(n);
      results.tick.push(row);
      console.log("[bench:research] B", JSON.stringify(row));
    }
  });
});
