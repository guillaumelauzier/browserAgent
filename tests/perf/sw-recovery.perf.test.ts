/**
 * Synthetic MV3 service-worker recovery benchmark (issue #59).
 *
 * Run with `npm run bench:recovery` (vitest.perf.config.ts; not part of
 * `npm test`). Set BENCH_OUT=<file.json> to write the raw results and
 * BENCH_SHA=<sha> to label them. All chats and Drive folders are in-memory
 * fakes; storage is fake-indexeddb (one fresh IDBFactory per repetition).
 *
 * A suspension is simulated the way the worker experiences it: the engine
 * instance and its database connection are discarded, and a new
 * IndexedDbLoopRepository + ResearchLoopEngine are constructed over the same
 * database, then `recover()` runs (as extension/background/index.ts does on
 * start). Tabs and pages are browser state, so the fake chat world survives.
 * chrome.storage is not involved: the loop engine keeps its state only in
 * IndexedDB (session tabs, which use chrome.storage.local, are an optional
 * dependency and are not wired here).
 *
 * N projects (1, 8, 32, 64) are seeded with engine #1 into these states,
 * assigned round-robin in this order so that N = 1 still has an in-flight send:
 *
 *  0 submitting-seen    Gemini's prompt reached the page, but the worker died
 *                       before recording it (turn left in `submitting`).
 *  1 submitting-unseen  Gemini's turn is `submitting`; the page shows nothing.
 *  2 in-flight          both research prompts `submitted`, replies pending.
 *  3 uncertain          Gemini's turn was already `uncertain` before the crash.
 *  4 paused             the owner paused the loop with research in flight.
 *
 * Measured (p50/p95 over repetitions): construction → database open; and
 * construction → `recover()` resolved, i.e. its first completed tick, after
 * which no turn is left in `submitting` (the recovered state).
 *
 * Invariants asserted on every repetition (never timing thresholds):
 *  - nothing is typed or submitted during recovery;
 *  - every `submitting` turn is reconciled by that first tick: seen → submitted
 *    (acknowledged from history), unseen → uncertain;
 *  - uncertain turns stay uncertain, with no send to that conversation, across
 *    further ticks until a person reconciles them;
 *  - paused projects are not stepped.
 * On the first repetition of each size the run continues: the owner reconciles
 * every uncertain turn ("not sent") and resumes paused loops, and every project
 * must then complete with exactly one copy of each prompt in each conversation.
 */
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { ChatTurn } from '../../src/research/loop/types';
import { Clock, FakeChatWorld, FakeDrive, delegationJson, readTask, reportJson, type Scripted } from '../integration/loopFakes';

const SIZES = [1, 8, 32, 64] as const;
const REPS: Record<(typeof SIZES)[number], number> = { 1: 15, 8: 10, 32: 7, 64: 5 };
const KINDS = ['submitting-seen', 'submitting-unseen', 'in-flight', 'uncertain', 'paused'] as const;
type Kind = (typeof KINDS)[number];
const TIMING = { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 };
/** Agent replies finish after this many page inspections, so research is still running at the crash. */
const AGENT_POLLS = 6;
const HOLD = 1_000_000_000;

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
const pad = (i: number) => String(i).padStart(4, '0');

interface Proj {
  i: number;
  kind: Kind;
  id: string;
  coord: string;
  pplx: string;
  gem: string;
  folder: string;
  /** Gemini's research turn id in round 1 (set for the crash kinds). */
  gemTurn?: string;
}

/** Seeds N projects with engine #1 over a fresh fake-indexeddb, then "crashes". */
async function seed(n: number, factory: IDBFactory, dbName: string) {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock);
  const projs: Proj[] = [];
  for (let i = 0; i < n; i++) {
    const kind = KINDS[i % KINDS.length]!;
    const u = { coord: `https://chatgpt.com/c/synthetic-rec-coord-${pad(i)}`, pplx: `https://www.perplexity.ai/search/synthetic-rec-pplx-${pad(i)}`, gem: `https://gemini.google.com/app/syntheticrecgem${pad(i)}`, folder: `1RecFolder${pad(i)}AbCd` };
    drive.folders.set(u.folder, `Recovery ${i}`);
    const replies = [
      '```json\n' + JSON.stringify({ type: 'research_config', project: `Recovery ${i}`, perplexity_url: u.pplx, gemini_url: u.gem, drive_folder: `https://drive.google.com/drive/folders/${u.folder}` }) + '\n```',
      delegationJson(`R${pad(i)}-001`, 1, [{ agent: 'perplexity', prompt: 'Synthetic market prompt.' }, { agent: 'gemini', prompt: 'Synthetic technical prompt.' }]),
      delegationJson(`R${pad(i)}-002`, 2, [{ agent: 'perplexity', prompt: 'Synthetic follow-up.' }, { agent: 'gemini', prompt: 'Synthetic risks.' }]),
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
          polls: AGENT_POLLS,
          onDone: () => {
            const file = drive.publish(task.file, { folder: u.folder });
            world.conv(url).messages.at(-1)!.text = `Findings for ${task.researchId}.\n${reportJson(task.researchId, agent, file, task.assignmentId)}`;
          },
        };
      });
    }
    projs.push({ i, kind, id: '', ...u });
  }

  const db1 = await openDatabase(dbName, factory);
  const repo1 = new IndexedDbLoopRepository(() => Promise.resolve(db1));
  const engine1 = new ResearchLoopEngine({ repo: repo1, chat: world, verifier: drive.verifier(), now: clock.now, timing: TIMING, notify: () => undefined, schedule: () => undefined });
  for (const p of projs) {
    p.id = (await engine1.create({ projectName: `Recovery ${p.i}`, coordinatorUrl: p.coord, perplexity: { url: p.pplx }, gemini: { url: p.gem }, driveFolder: p.folder })).id;
    await engine1.initialize(p.id);
  }
  // Keep Gemini "busy" for the crash kinds so its round-1 prompt stays prepared (pending) until the crash.
  const crashKinds: Kind[] = ['submitting-seen', 'submitting-unseen', 'uncertain'];
  const held = projs.filter((p) => crashKinds.includes(p.kind));
  const ready = async () => {
    const research = (await Promise.all(projs.map((p) => repo1.detail(p.id, 0)))).map((d) => d!.turns.filter((t) => t.kind === 'research'));
    return projs.every((p, k) => {
      const t = research[k]!;
      const want = crashKinds.includes(p.kind) ? { submitted: 1, pending: 1 } : { submitted: 2, pending: 0 };
      return t.length === 2 && t.filter((x) => x.state === 'submitted').length === want.submitted && t.filter((x) => x.state === 'pending').length === want.pending;
    });
  };
  let seeded = false;
  for (let tick = 0; tick < 60 && !seeded; tick++) {
    for (const p of held) {
      const c = world.conv(p.gem);
      // Hold only once the session check (which needs a non-generating page) is behind us.
      const proj = (await repo1.getProject(p.id))!;
      if (proj.phase === 'researching' || proj.phase === 'requesting_next') c.pending ??= { text: 'earlier answer', left: HOLD };
    }
    clock.tick(1_000);
    await engine1.tick();
    seeded = await ready();
  }
  if (!seeded) throw new Error('seeding did not reach the crash state');
  for (const p of projs.filter((x) => x.kind === 'paused')) await engine1.pause(p.id);

  // The crash. Engine #1 is mid-send for the crash kinds when the worker is suspended.
  for (const p of held) {
    const conv = world.conv(p.gem);
    delete conv.pending;
    conv.lastChange = clock.now();
    const turn = (await repo1.detail(p.id, 0))!.turns.find((t) => t.kind === 'research' && t.session === 'gemini')!;
    p.gemTurn = turn.id;
    const baseline = { userCount: conv.messages.filter((m) => m.role === 'user').length, assistantCount: conv.messages.filter((m) => m.role === 'assistant').length };
    if (p.kind === 'submitting-seen') {
      // The message reached the page; the reply starts. The worker died before recording it.
      conv.messages.push({ role: 'user', text: turn.text });
      conv.pending = { ...conv.respond(turn.text, conv)!, left: AGENT_POLLS };
    }
    const crashed: ChatTurn = { ...turn, state: p.kind === 'uncertain' ? 'uncertain' : 'submitting', baseline, attempts: turn.attempts + 1 };
    if (p.kind === 'uncertain') {
      crashed.error = 'The extension stopped while sending this message, and the conversation does not show it. It may or may not have been sent: confirm before it is sent again.';
      crashed.attemptLog = [...(turn.attemptLog ?? []), { at: clock.now(), outcome: 'interrupted' }, { at: clock.now(), outcome: 'not_found_after_restart' }];
    }
    await repo1.putTurn(crashed);
  }
  db1.close();
  return { clock, world, drive, projs };
}

const results: Record<string, unknown>[] = [];

async function recoveryBench(n: number, rep: number, full: boolean) {
  const factory = new IDBFactory();
  const dbName = `sw-recovery-${n}-${rep}`;
  const { clock, world, drive, projs } = await seed(n, factory, dbName);
  const submitsBefore = world.submissions().length;
  const insertsBefore = world.calls.filter((c) => c.op === 'insert').length;
  const steps: string[] = [];
  const stepMs: number[] = [];

  // Restart: construct everything again over the same database, as a woken worker does.
  clock.tick(1_000);
  const t0 = performance.now();
  let tOpen = 0;
  const getDb = (() => {
    let db: Promise<IDBDatabase> | undefined;
    return () =>
      (db ??= openDatabase(dbName, factory).then((x) => {
        tOpen = performance.now();
        return x;
      }));
  })();
  const repo = new IndexedDbLoopRepository(getDb);
  const engine = new ResearchLoopEngine({ repo, chat: world, verifier: drive.verifier(), now: clock.now, timing: TIMING, notify: () => undefined, schedule: () => undefined });
  const advance = engine.advance.bind(engine);
  engine.advance = async (id: string) => {
    steps.push(id);
    const t = performance.now();
    const r = await advance(id);
    stepMs.push(performance.now() - t);
    return r;
  };
  await engine.recover();
  const t1 = performance.now();
  const firstTick = { steps: steps.length, stepMs: [...stepMs] };

  // Invariants right after the first tick.
  expect(world.submissions().length, 'nothing submitted during recovery').toBe(submitsBefore);
  expect(world.calls.filter((c) => c.op === 'insert').length, 'nothing typed during recovery').toBe(insertsBefore);
  expect(await repo.listTurnsByState('submitting'), 'every interrupted send reconciled by the first tick').toHaveLength(0);
  const paused = new Set(projs.filter((p) => p.kind === 'paused').map((p) => p.id));
  expect(steps.filter((id) => paused.has(id)), 'paused projects are not stepped').toHaveLength(0);
  expect(new Set(steps).size, 'every running project stepped once').toBe(projs.length - paused.size);
  for (const p of projs) {
    const proj = (await repo.getProject(p.id))!;
    expect(proj.status, `${p.kind} project ${p.i}`).toBe(p.kind === 'paused' ? 'paused' : 'running');
    if (!p.gemTurn) continue;
    const t = (await repo.getTurn(p.gemTurn))!;
    if (p.kind === 'submitting-seen') {
      expect(t.state).toBe('submitted');
      expect(t.ack?.via).toBe('found_in_history');
    } else {
      expect(t.state, `${p.kind} turn stays uncertain`).toBe('uncertain');
    }
  }

  // Uncertain turns stay uncertain, and nothing goes to those conversations, until a person decides.
  const uncertain = projs.filter((p) => p.kind === 'submitting-unseen' || p.kind === 'uncertain');
  const gemUserTexts = (p: Proj) => world.userTexts(p.gem).length;
  const before = new Map(uncertain.map((p) => [p.id, gemUserTexts(p)]));
  for (let k = 0; k < 10; k++) {
    clock.tick(1_000);
    await engine.tick();
  }
  for (const p of uncertain) {
    expect((await repo.getTurn(p.gemTurn!))!.state).toBe('uncertain');
    expect(gemUserTexts(p)).toBe(before.get(p.id));
  }

  let ticksToComplete = 0;
  if (full) {
    // The owner checked each conversation: not sent. Paused loops are resumed.
    for (const p of uncertain) await engine.resolveUncertain(p.gemTurn!, false);
    for (const id of paused) await engine.resume(id);
    for (let k = 1; k <= 400; k++) {
      clock.tick(1_000);
      await engine.tick();
      const all = await repo.listProjects();
      if (all.every((x) => x.status === 'completed')) {
        ticksToComplete = k;
        break;
      }
    }
    const final = await repo.listProjects();
    expect(final.map((x) => x.status)).toEqual(final.map(() => 'completed'));
    for (const p of projs) {
      // Exactly one copy of every message in each conversation: setup + 3 × Next, and 2 prompts per agent.
      expect(world.userTexts(p.coord), `coordinator ${p.i}`).toHaveLength(4);
      expect(world.userTexts(p.pplx), `perplexity ${p.i}`).toHaveLength(2);
      expect(world.userTexts(p.gem), `gemini ${p.i} (${p.kind})`).toHaveLength(2);
      expect(new Set(world.userTexts(p.gem)).size).toBe(2);
    }
  }
  const tally = Object.fromEntries(KINDS.map((k) => [k, projs.filter((p) => p.kind === k).length]));
  return { openMs: tOpen - t0, recoverMs: t1 - t0, firstTick, ticksToComplete, tally };
}

describe('service-worker recovery over fake-indexeddb at 1/8/32/64 projects', () => {
  it('warm-up (not recorded)', async () => {
    await recoveryBench(8, -1, false);
  });

  it.each(SIZES)('%i projects: interrupted sends reconciled, nothing resent, uncertain held until a person decides', async (n) => {
    const open: number[] = [];
    const recover: number[] = [];
    let ticksToComplete = 0;
    let tally: Record<string, number> = {};
    let firstTickSteps = 0;
    const stepMs: number[] = [];
    for (let rep = 0; rep < REPS[n]; rep++) {
      const r = await recoveryBench(n, rep, rep === 0);
      open.push(r.openMs);
      recover.push(r.recoverMs);
      stepMs.push(...r.firstTick.stepMs);
      if (rep === 0) {
        ticksToComplete = r.ticksToComplete;
        tally = r.tally;
        firstTickSteps = r.firstTick.steps;
        expect(ticksToComplete).toBeGreaterThan(0);
      }
    }
    results.push({ projects: n, repetitions: REPS[n], kinds: tally, firstTickSteps, dbOpenMs: stats(open), recoverMs: stats(recover), firstTickStepMs: stats(stepMs), ticksToCompleteAfterReconcile: ticksToComplete });
  });
});

afterAll(() => {
  const env = { node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString(), storage: 'fake-indexeddb (Node); not representative of Chrome IndexedDB' };
  const report = { env, recovery: results };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(report, null, 2)}\n`);
});
