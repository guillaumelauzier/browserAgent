/**
 * Loop store read/write latency at project scale (issue #59).
 *
 * Run with `npm run bench:idb` (vitest.perf.config.ts; not part of `npm test`).
 * BENCH_OUT=<file.json> writes the raw results; BENCH_SHA=<sha> labels them.
 *
 * IMPORTANT: storage here is fake-indexeddb, a pure-JavaScript implementation
 * running in Node. It is NOT representative of Chrome's IndexedDB (LevelDB on
 * disk, a separate browser process, structured clone across IPC, and storage
 * throttling for an MV3 service worker). Numbers are only useful relative to
 * each other: how an operation scales with the number of projects and events,
 * and how it compares with the in-memory repository on the same machine.
 *
 * Records are realistic: one loop is run to completion with the engine and
 * fakes (two rounds, four assignments, every turn with its prompt and reply),
 * and its detail is copied P times with fresh ids. Each project's timeline is
 * padded to EVENTS_PER_PROJECT events. Then, for P = 1, 8, 32, 64:
 *
 *   getProject, putProject, getTurn, putTurn   (what every step does)
 *   addEvent                                   (each write also reads the project's events to enforce the 2 000 cap)
 *   detail(projectId)                          (read by verification and the side panel; per project)
 *   listProjects, listTurnsByState            (full-store reads in tick() and recover())
 *
 * plus addEvent on one project already holding 2 000 events (the cap).
 * Assertions only check that what was written reads back; no timing thresholds.
 */
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { IndexedDbLoopRepository, MemoryLoopRepository, type LoopRepository } from '../../src/research/loop/LoopRepository';
import type { ChatTurn, LoopEvent, LoopProjectDetail } from '../../src/research/loop/types';
import { setup, until } from '../integration/loopHarness';

const SIZES = [1, 8, 32, 64] as const;
const EVENTS_PER_PROJECT = 300;
const EVENT_CAP = 2_000;
const SAMPLES = { point: 200, detail: 64, list: 30, cap: 100 } as const;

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

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

let template: LoopProjectDetail;

beforeAll(async () => {
  const s = setup({ userUrls: true });
  const p0 = await s.create();
  await s.engine.initialize(p0.id);
  await until(s, p0.id, (x) => x.status === 'completed', 200);
  template = (await s.repo.detail(p0.id, 10_000))!;
});

/** A copy of the template with every id suffixed, so references stay consistent. */
function copyOf(i: number): LoopProjectDetail {
  const d = JSON.parse(JSON.stringify(template).replace(UUID, (m) => `${m}-${i}`)) as LoopProjectDetail;
  const base = d.events;
  for (let k = d.events.length; k < EVENTS_PER_PROJECT; k++) {
    const e = base[k % base.length]!;
    d.events.push({ ...e, id: `${d.project.id}-pad-${k}`, at: e.at + k });
  }
  return d;
}

async function fill(repo: LoopRepository, d: LoopProjectDetail) {
  await repo.putProject(d.project);
  for (const r of d.rounds) await repo.putRound(r);
  for (const a of d.assignments) await repo.putAssignment(a);
  // Turn writes are compare-and-set (#174 D1): a new store has no version yet, so a seed turn (copied from a run,
  // where it was stored before) goes in without one, as a copy (putTurn sets the version on what it is given).
  for (const t of d.turns) {
    const seed: ChatTurn = { ...t };
    delete seed.version;
    await repo.putTurn(seed);
  }
  for (const e of d.events) await repo.addEvent(e);
}

async function time(n: number, fn: (k: number) => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let k = 0; k < n; k++) {
    const t = performance.now();
    await fn(k);
    out.push(performance.now() - t);
  }
  return out;
}

async function measure(repo: LoopRepository, details: LoopProjectDetail[]) {
  const P = details.length;
  const pick = (k: number) => details[k % P]!;
  const turnOf = (k: number) => {
    const d = pick(k);
    return d.turns[k % d.turns.length]!;
  };
  let ev = 0;
  // Turn writes are compare-and-set (#174 D1): each timed put carries the stored version (read before timing) and
  // gets the next one back, so every sample is a successful write, never a conflict.
  const live = new Map<string, ChatTurn>();
  for (let k = 0; k < SAMPLES.point; k++) {
    const id = turnOf(k).id;
    if (!live.has(id)) live.set(id, (await repo.getTurn(id))!);
  }
  const row = {
    getProject: stats(await time(SAMPLES.point, (k) => repo.getProject(pick(k).project.id))),
    putProject: stats(await time(SAMPLES.point, (k) => repo.putProject({ ...pick(k).project, updatedAt: pick(k).project.updatedAt + 1 }))),
    getTurn: stats(await time(SAMPLES.point, (k) => repo.getTurn(turnOf(k).id))),
    putTurn: stats(
      await time(SAMPLES.point, (k) => {
        const t = live.get(turnOf(k).id)!;
        t.updatedAt += 1;
        return repo.putTurn(t);
      }),
    ),
    addEvent: stats(await time(SAMPLES.point, (k) => repo.addEvent({ id: `bench-ev-${++ev}`, projectId: pick(k).project.id, at: 2_000_000_000_000 + ev, level: 'info', message: 'Synthetic benchmark event.' }))),
    detail: stats(await time(SAMPLES.detail, (k) => repo.detail(pick(k).project.id))),
    listProjects: stats(await time(SAMPLES.list, () => repo.listProjects())),
    listTurnsByState: stats(await time(SAMPLES.list, () => repo.listTurnsByState('submitting'))),
  };
  return row;
}

const results: { scale: Record<string, unknown>[]; eventCap: Record<string, unknown>[] } = { scale: [], eventCap: [] };

describe('loop store latency: fake-indexeddb vs in-memory, 1/8/32/64 projects', () => {
  it.each(SIZES)('%i projects: records round-trip; latency recorded', async (P) => {
    const details = Array.from({ length: P }, (_, i) => copyOf(i));
    const db = await openDatabase(`idb-latency-${P}`, new IDBFactory());
    const idb = new IndexedDbLoopRepository(() => Promise.resolve(db));
    const mem = new MemoryLoopRepository();
    const t0 = performance.now();
    for (const d of details) await fill(idb, d);
    const fillMs = performance.now() - t0;
    for (const d of details) await fill(mem, d);

    // What was written reads back, for every project.
    for (const d of details) {
      const back = (await idb.detail(d.project.id, EVENT_CAP))!;
      expect(back.turns.map((t) => t.id).sort()).toEqual(d.turns.map((t) => t.id).sort());
      expect(back.assignments).toHaveLength(d.assignments.length);
      expect(back.events).toHaveLength(EVENTS_PER_PROJECT);
    }
    expect(await idb.listProjects()).toHaveLength(P);

    const idbRow = await measure(idb, details);
    const memRow = await measure(mem, details);
    const records = details.reduce((n, d) => n + 1 + d.rounds.length + d.assignments.length + d.turns.length + d.events.length, 0);
    const bytes = details.reduce((n, d) => n + JSON.stringify(d).length, 0);
    results.scale.push({ projects: P, records, approxJsonMB: Math.round((bytes / 1_048_576) * 100) / 100, perProject: { rounds: template.rounds.length, assignments: template.assignments.length, turns: template.turns.length, events: EVENTS_PER_PROJECT }, fillMs: Math.round(fillMs), fakeIndexedDb: idbRow, memory: memRow });
    db.close();
  });

  it('addEvent at the 2 000-event cap: the oldest event is dropped, the newest kept', async () => {
    const db = await openDatabase('idb-latency-cap', new IDBFactory());
    const idb = new IndexedDbLoopRepository(() => Promise.resolve(db));
    const d = copyOf(0);
    await idb.putProject(d.project);
    const ev = (k: number): LoopEvent => ({ id: `cap-ev-${k}`, projectId: d.project.id, at: 1_900_000_000_000 + k, level: 'info', message: `Synthetic event ${k}.` });
    const toCap = await time(EVENT_CAP, (k) => idb.addEvent(ev(k)));
    const atCap = await time(SAMPLES.cap, (k) => idb.addEvent(ev(EVENT_CAP + k)));
    const back = (await idb.detail(d.project.id, 10_000))!;
    expect(back.events).toHaveLength(EVENT_CAP);
    expect(back.events[0]!.id).toBe(`cap-ev-${SAMPLES.cap}`);
    expect(back.events.at(-1)!.id).toBe(`cap-ev-${EVENT_CAP + SAMPLES.cap - 1}`);
    results.eventCap.push({ cap: EVENT_CAP, first100: stats(toCap.slice(0, 100)), last100BeforeCap: stats(toCap.slice(-100)), atCap: stats(atCap) });
    db.close();
  });
});

afterAll(() => {
  const env = { node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, sha: process.env.BENCH_SHA ?? 'unset', at: new Date().toISOString(), storage: 'fake-indexeddb (Node); not representative of Chrome IndexedDB' };
  const report = { env, samples: SAMPLES, ...results };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, `${JSON.stringify(report, null, 2)}\n`);
});
