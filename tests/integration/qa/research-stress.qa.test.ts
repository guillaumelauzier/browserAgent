/**
 * Independent QA (#42): stress and fault injection on the researcher-pool
 * loop, reusing the existing pool harness (tests/integration/poolHarness.ts).
 * Nothing here rebuilds the feature fixtures; it scales and perturbs them.
 *
 * Oracles (independent of the engine's own bookkeeping, read from the fake pages):
 * - each researcher conversation receives exactly one submitted prompt per wave;
 * - each coordinator receives "Next" exactly once per wave;
 * - one live lease per conversation, and a conversation is only ever leased to its own project;
 * - no prompt or receipt crosses projects.
 *
 * FIXTURE results only: fake chat pages, fake Drive and a fake register. Synthetic URLs and IDs.
 */
import { describe, expect, it } from 'vitest';
import { REGISTER_COLUMNS } from '../../../src/research/orchestration/registerGate';
import type { LoopProject } from '../../../src/research/loop/types';
import { pool } from '../poolHarness';

type Pool = Awaited<ReturnType<typeof pool>>;

/** N projects sharing one browser (world, stores), each with its own folder and register rows. */
async function projects(n: number, per = 2): Promise<Pool[]> {
  const out: Pool[] = [];
  for (let i = 0; i < n; i++) {
    const tag = `qa-s${i}`;
    out.push(await pool({ tag, perplexity: per, gemini: per, folderId: `1QaFolder${String(i).padStart(4, '0')}AbCdEfGhIjKl`, integrate: false, ...(out[0] && { shared: out[0].shared }) }));
  }
  out[0]!.sheet.values = [[...REGISTER_COLUMNS, 'project_id']];
  // One engine drives every project, so its session check must see every project's folder.
  for (const s of out) out[0]!.legacyDrive.folders.set(s.rp.drive.folderId!, `QA folder ${s.rp.id}`);
  for (const s of out) {
    s.world.conv(s.coord).respond = (text) => {
      const r = s.coordinatorScript(text);
      if (r && text.includes('verified_receipts')) {
        const json = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))) as { wave_id: string; receipts: { assignment_id: string; file_id: string; evidence_ids: string[] }[] };
        for (const x of json.receipts) for (const ev of x.evidence_ids) s.sheet.values.push([ev, x.assignment_id, json.wave_id, x.file_id, 'integrated', new Date(s.clock.t).toISOString(), s.rp.id]);
      }
      return r;
    };
  }
  for (const s of out) await out[0]!.engine.linkRegistry(s.id, s.rp.id);
  return out;
}

/** Drives every project through one engine until all are back at "ready" (or `stopAt` says stop). */
async function drive(ps: Pool[], opts: { max?: number; each?: (i: number) => Promise<void> | void; stopAt?: (i: number) => boolean } = {}) {
  const a = ps[0]!;
  const keyOwner = new Map<string, string>();
  let maxLive = 0;
  let windowJumps = 0;
  let lastSubmits = -1;
  let idle = 0;
  for (let i = 0; i < (opts.max ?? 400); i++) {
    if (opts.stopAt?.(i)) return { i, maxLive, keyOwner, windowJumps };
    // The default provider budget is 20 starts per provider per hour (scheduler.ts). When nothing has been
    // submitted for 30 ticks and work is queued, jump 10 minutes so the sliding window can roll over.
    const submits = a.world.calls.filter((c) => c.op === 'submit').length;
    idle = submits === lastSubmits ? idle + 1 : 0;
    lastSubmits = submits;
    if (idle >= 30 && ((await a.schedulerStore.load())?.queue.length ?? 0) > 0) {
      a.clock.tick(600_000);
      windowJumps++;
      idle = 0;
    }
    a.clock.tick(1_000);
    await a.engine.tick();
    await opts.each?.(i);
    const live = await a.leases.live(a.clock.t);
    maxLive = Math.max(maxLive, live.length);
    expect(new Set(live.map((l) => l.conversationKey)).size).toBe(live.length);
    for (const l of live) {
      const prev = keyOwner.get(l.conversationKey);
      if (prev) expect(l.projectId).toBe(prev);
      keyOwner.set(l.conversationKey, l.projectId);
    }
    const all = await Promise.all(ps.map((s) => a.repo.getProject(s.id)));
    if (all.every((p) => p!.phase === 'ready')) return { i, maxLive, keyOwner, windowJumps };
  }
  const views = await Promise.all(ps.map((s) => a.engine.view(s.id)));
  throw new Error(`not all ready: ${views.map((v) => `${v.project.status}/${v.project.phase}:${v.project.blockedReason ?? ''}`).join(' | ')}`);
}

/** Whether a text names a project ID as a whole token (prj-qa-s1 is a prefix of prj-qa-s10). */
const names = (text: string, id: string) => new RegExp(`${id.replace(/[-]/g, '\\-')}(?![0-9a-z])`).test(text);

/** The page-level oracle: submitted prompts per researcher, "Next" per coordinator, nothing foreign. */
function assertOnePerWave(ps: Pool[], waves = 1) {
  for (const s of ps) {
    for (const r of s.rp.researchers) {
      expect(s.world.submissions(r.conversationUrl!), `${s.rp.id}/${r.id}`).toHaveLength(waves);
      for (const other of ps) if (other !== s) expect(s.prompts(r.id).some((t) => names(t, other.rp.id))).toBe(false);
    }
    expect(s.nexts, s.rp.id).toHaveLength(waves);
    for (const other of ps) if (other !== s) expect(s.world.userTexts(s.coord).some((t) => names(t, other.rp.id))).toBe(false);
  }
}

async function startAll(ps: Pool[]) {
  for (const s of ps) await ps[0]!.engine.start(s.id);
}

describe('QA stress: concurrent projects under one engine', () => {
  for (const n of [1, 4, 8, 16]) {
    it(`${n} project(s) x (2 Perplexity + 2 Gemini): one wave each, leases exclusive, one prompt per researcher, every gate opens`, async () => {
      const ps = await projects(n);
      await startAll(ps);
      const t0 = performance.now();
      const { maxLive, keyOwner, windowJumps } = await drive(ps, { max: 400 + n * 40 });
      const ms = performance.now() - t0;
      assertOnePerWave(ps);
      expect(new Set(keyOwner.values()).size).toBe(n);
      if (n > 1) expect(maxLive).toBeGreaterThan(1);
      for (const s of ps) expect((await s.engine.view(s.id)).rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
      const a = ps[0]!;
      expect(await a.leases.live(a.clock.t)).toEqual([]);
      const sched = (await a.schedulerStore.load())!;
      expect(sched.running).toEqual([]);
      expect(sched.queue).toEqual([]);
      // Recorded for the QA report (fixture wall time, not a performance certification).
      console.info(`[qa-stress] projects=${n} researchers=${n * 4} wall_ms=${ms.toFixed(0)} max_live_leases=${maxLive} provider_window_jumps=${windowJumps}`);
      // 16 x 4 = 64 starts exceed one hourly window of 20 per provider: the rest must wait for the window, not be lost.
      if (n * 2 > 20) expect(windowJumps).toBeGreaterThan(0);
    }, 120_000);
  }
});

describe('QA fault injection: restarts mid-wave', () => {
  for (const n of [4, 16]) {
    it(`${n} projects: a service-worker restart mid-wave (new engine, same stores) sends nothing twice and finishes every wave`, async () => {
      const ps = await projects(n);
      // Half the researchers are slow, so the restart lands with prompts typed and replies outstanding.
      for (const s of ps) for (const r of s.rp.researchers.slice(0, 2)) s.convs.get(r.id)!.pending = { text: 'earlier answer', polls: 30, left: 30 };
      await startAll(ps);
      await drive(ps, { stopAt: (i) => i === 12 });
      ps[0]!.restart();
      await ps[0]!.engine.recover();
      await drive(ps, { max: 600 });
      assertOnePerWave(ps);
    }, 120_000);
  }

  it('repeated worker restarts every 3 ticks (8 projects) never duplicate a prompt or a "Next"', async () => {
    const ps = await projects(8);
    await startAll(ps);
    await drive(ps, {
      max: 800,
      each: async (i) => {
        if (i % 3 === 2) {
          ps[0]!.restart();
          await ps[0]!.engine.recover();
        }
      },
    });
    assertOnePerWave(ps);
  }, 120_000);

  it('an uncertain submit just before a worker restart is held for the owner, never re-typed', async () => {
    const ps = await projects(2);
    const victim = ps[0]!.rp.researchers[0]!;
    ps[0]!.world.conv(victim.conversationUrl!).unclearSubmit = true;
    await startAll(ps);
    await drive(ps, { stopAt: (i) => i === 8 });
    ps[0]!.restart();
    await ps[0]!.engine.recover();
    // The rest of the projects finish; the victim's project waits on the uncertain message.
    for (let i = 0; i < 200; i++) {
      ps[0]!.clock.tick(1_000);
      await ps[0]!.engine.tick();
    }
    expect(ps[0]!.world.submissions(victim.conversationUrl!)).toHaveLength(1);
    expect((await ps[0]!.repo.getProject(ps[1]!.id))!.phase).toBe('ready');
    assertOnePerWave([ps[1]!]);
  }, 60_000);
});

describe('QA: emergency stop during active research', () => {
  it('8 projects mid-wave: every loop stops, nothing more is submitted, leases and scheduler slots are released', async () => {
    const ps = await projects(8);
    for (const s of ps) for (const r of s.rp.researchers) s.convs.get(r.id)!.pending = { text: 'earlier answer', polls: 40, left: 40 };
    await startAll(ps);
    await drive(ps, { stopAt: (i) => i === 10 });
    const a = ps[0]!;
    const before = a.world.calls.filter((c) => c.op === 'submit').length;
    const res = await a.engine.emergencyStopAll();
    expect(res.failed).toEqual([]);
    expect(res.stopped.sort()).toEqual(ps.map((s) => s.id).sort());
    for (let i = 0; i < 100; i++) {
      a.clock.tick(1_000);
      await a.engine.tick();
    }
    a.restart();
    await a.engine.recover();
    for (let i = 0; i < 20; i++) {
      a.clock.tick(1_000);
      await a.engine.tick();
    }
    expect(a.world.calls.filter((c) => c.op === 'submit').length).toBe(before);
    for (const s of ps) expect((await a.repo.getProject(s.id))!.status).toBe('stopped');
    expect(await a.leases.live(a.clock.t)).toEqual([]);
    const sched = (await a.schedulerStore.load())!;
    expect(sched.running).toEqual([]);
  }, 60_000);

  // QA-BUG-STOP-2 (fixed, #265): emergencyStopAll stopped projects one by one through each project's lock, so a step waiting
  // on a slow page delayed the stop of every later project. The stop intents are now recorded first, the stops run
  // concurrently, and in-flight page operations are no longer awaited once the stop is requested.
  it('a step stuck on a hung page does not prevent the emergency stop of the other projects', async () => {
    const ps = await projects(4);
    await startAll(ps);
    const a = ps[0]!;
    // Project 0's next typing hangs (a frozen page): its engine lock stays held.
    const hungUrls = new Set([ps[0]!.coord, ...ps[0]!.rp.researchers.map((r) => r.conversationUrl!)]);
    let hit = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const world = a.world as unknown as { insert: (tabId: number, p: string, text: string) => Promise<unknown>; byTab: (id: number) => { url: string } };
    const realInsert = world.insert.bind(world);
    world.insert = async (tabId, p, text) => {
      if (hungUrls.has(world.byTab(tabId).url)) {
        hit = true;
        await gate;
      }
      return realInsert(tabId, p, text);
    };
    a.clock.tick(1_000);
    void a.engine.tick();
    for (let i = 0; i < 50 && !hit; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hit).toBe(true);
    const outcome = await Promise.race([a.engine.emergencyStopAll().then((r) => ({ done: true as const, r })), new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), 2_000))]);
    const statuses = await Promise.all(ps.map(async (s) => (await a.repo.getProject(s.id))!.status as LoopProject['status']));
    release();
    // Expected: the emergency stop returns promptly and every other project is stopped even while project 0 hangs.
    expect(outcome.done).toBe(true);
    expect(statuses.slice(1).every((x) => x === 'stopped')).toBe(true);
  }, 30_000);
});

describe('QA: emergency stop racing an in-flight send', () => {
  // QA-BUG-STOP-1 (fixed, #265): stop() waited for the in-flight step, which went on to submit the prompt it was typing.
  // The stop is now recorded outside the lock and checked right before Send (and before typing).
  it('a prompt being typed when the owner presses emergency stop is not submitted afterwards', async () => {
    const ps = await projects(1);
    const s = ps[0]!;
    const world = s.world as unknown as { insert: (tabId: number, p: string, text: string) => Promise<unknown> };
    const realInsert = world.insert.bind(world);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let hit = false;
    world.insert = async (tabId, p, text) => {
      if (!hit) {
        hit = true;
        await gate;
      }
      return realInsert(tabId, p, text);
    };
    // Start types the coordinator's "Next"; the page is slow to accept the text.
    await s.engine.start(s.id);
    let starting: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < 40 && !hit; i++) {
      s.clock.tick(1_000);
      starting = s.engine.tick();
      await Promise.race([starting, new Promise((r) => setTimeout(r, 20))]);
    }
    expect(hit).toBe(true);
    const before = s.world.calls.filter((c) => c.op === 'submit').length;
    // The owner presses emergency stop while the page is still typing.
    const stopping = s.engine.emergencyStopAll();
    release();
    await Promise.all([starting, stopping]);
    for (let i = 0; i < 20; i++) {
      s.clock.tick(1_000);
      await s.engine.tick();
    }
    const after = s.world.calls.filter((c) => c.op === 'submit').length;
    expect((await s.repo.getProject(s.id))!.status).toBe('stopped');
    // Expected by the emergency-stop contract ("Nothing new is sent"): no submit after the stop was requested.
    expect(after - before).toBe(0);
  });
});

describe('QA: duplicate submission prevention (owner double actions)', () => {
  it('Start pressed twice concurrently and a doubled tick dispatch each prompt once', async () => {
    const ps = await projects(1);
    const s = ps[0]!;
    await Promise.allSettled([s.engine.start(s.id), s.engine.start(s.id)]);
    for (let i = 0; i < 150; i++) {
      s.clock.tick(1_000);
      await Promise.all([s.engine.tick(), s.engine.tick()]);
      if ((await s.repo.getProject(s.id))!.phase === 'ready') break;
    }
    assertOnePerWave(ps);
  });

  it('"Next" requested twice at once from two engines (two worker instances) is sent once', async () => {
    const ps = await projects(1);
    const s = ps[0]!;
    await s.engine.start(s.id);
    await drive(ps);
    const first = s.engine;
    s.restart();
    const second = s.engine;
    const r = await Promise.allSettled([first.requestNext(s.id), second.requestNext(s.id)]);
    expect(r.filter((x) => x.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await Promise.all([first.tick(), second.tick()]);
    }
    expect(s.nexts).toHaveLength(2);
    expect(s.world.submissions(s.coord).filter((c) => /bia nonce|Copy the nonce/.test(c.text ?? ''))).toHaveLength(2);
  });
});
