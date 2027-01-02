/**
 * Multi-project research waves at the owner's target roster (#36, #42): every
 * project has 1 ChatGPT coordinator + 4 Perplexity + 4 Gemini researchers, and
 * 1, 3 and 5 projects run under ONE engine with the shared scheduler, leases,
 * fake Drive and fake register (tests/integration/poolHarness.ts).
 *
 * Oracles read the fake pages, Drive and register, not the engine's bookkeeping:
 * - each researcher conversation gets exactly one submitted prompt per wave, and it
 *   carries the coordinator's prompt verbatim (Markdown included) for the agent the
 *   coordinator assigned it to;
 * - each coordinator gets "Next" exactly once per wave, only after its own project's
 *   Drive documents and register rows exist;
 * - nothing of one project reaches another project's conversations;
 * - a conversation is leased by one project only, one live lease at a time;
 * - a project held for the owner (human verification, a swapped conversation, a
 *   misplaced delivery) holds only itself: the other projects finish.
 *
 * Fixture timings are printed for the certification report ([scale-waves] lines);
 * they are not a performance certification. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { conversationKeyOf } from '../../src/research/orchestration/registry';
import { applyCooldown, DEFAULT_SCHEDULER_CONFIG, emptySchedulerState } from '../../src/research/orchestration/scheduler';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { ProjectAdmission } from '../../src/research/loop/projectAdmission';
import type { LoopProject } from '../../src/research/loop/types';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { pool, type PoolOptions } from './poolHarness';

type Pool = Awaited<ReturnType<typeof pool>>;

/** A Markdown prompt with a unique marker, so the oracle can check it arrives verbatim. */
const markdownPrompt = (project: string, wave: number, i: number) =>
  `## Brief ${project} W${wave} A${i}\n\n` +
  `Investigate **topic ${i}** for _wave ${wave}_:\n\n` +
  `1. Collect sources (\`primary\` first).\n2. Compare findings.\n\n` +
  `- keep [links](https://example.com/ref-${i}) as written\n- quote: > exact\n\n` +
  '```text\nkeep this block\n```';

/**
 * N target projects sharing one browser, each with its own Drive folder and
 * register rows (a shared worksheet with a project_id column), linked to the
 * registry. Each coordinator writes Markdown prompts.
 */
async function projects(n: number, opts: Pick<PoolOptions, 'waves' | 'getDb'> & {
  deliverInto?: (tag: string, agentId: string) => string | undefined;
  nestedDeliveries?: boolean;
} = {}): Promise<Pool[]> {
  const out: Pool[] = [];
  for (let i = 0; i < n; i++) {
    const tag = `mw${n}p${i}`;
    const folderId = `1MwFolder${n}${String(i).padStart(3, '0')}AbCdEfGhIjKlMn`;
    out.push(
      await pool({
        tag,
        perplexity: 4,
        gemini: 4,
        folderId,
        integrate: false,
        waves: opts.waves,
        getDb: opts.getDb,
        deliverInto: (agentId) => opts.deliverInto?.(tag, agentId) ?? (opts.nestedDeliveries ? `${folderId}Sub` : folderId),
        ...(out[0] && { shared: out[0].shared }),
      }),
    );
  }
  out[0]!.sheet.values = [[...REGISTER_COLUMNS, 'project_id']];
  for (const s of out) {
    const folderId = s.rp.drive.folderId!;
    out[0]!.legacyDrive.folders.set(folderId, `Folder ${s.rp.id}`);
    if (opts.nestedDeliveries) s.drive.folder(`${folderId}Sub`, folderId);
  }
  for (const s of out) {
    s.world.conv(s.coord).respond = (text) => {
      const r = s.coordinatorScript(text);
      if (r && text.includes('verified_receipts')) {
        const json = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))) as { wave_id: string; receipts: { assignment_id: string; file_id: string; evidence_ids: string[] }[] };
        for (const x of json.receipts) for (const ev of x.evidence_ids) s.sheet.values.push([ev, x.assignment_id, json.wave_id, x.file_id, 'integrated', new Date(s.clock.t).toISOString(), s.rp.id]);
      }
      // The coordinator's prompts are Markdown: rewrite each assignment's prompt and keep the mapping.
      if (r && r.text.includes('"research_assignments"')) {
        const body = r.text.slice(r.text.indexOf('```json') + 7, r.text.lastIndexOf('```'));
        const env = JSON.parse(body) as { wave: number; assignments: { prompt: string }[] };
        env.assignments.forEach((a, i) => (a.prompt = markdownPrompt(s.rp.id, env.wave, i + 1)));
        return { ...r, text: '```json\n' + JSON.stringify(env) + '\n```' };
      }
      return r;
    };
  }
  for (const s of out) await out[0]!.engine.linkRegistry(s.id, s.rp.id);
  return out;
}

const projectOfUrl = (ps: Pool[]) => {
  const m = new Map<string, string>();
  for (const s of ps) {
    m.set(s.coord, s.rp.id);
    for (const r of s.rp.researchers) m.set(r.conversationUrl!, s.rp.id);
  }
  return m;
};

/** Drives every project through the one engine until `done` (default: every project back at "ready"). */
async function run(ps: Pool[], opts: { max?: number; advanceQuotaClock?: boolean; done?: (all: LoopProject[]) => boolean; each?: (i: number) => Promise<void> | void } = {}) {
  const a = ps[0]!;
  const keyOwner = new Map<string, string>();
  let maxLive = 0;
  const maxLiveByProvider = { gemini: 0, perplexity: 0 };
  let windowJumps = 0;
  let lastSubmits = -1;
  let idle = 0;
  const done = opts.done ?? ((all) => all.every((p) => p.phase === 'ready'));
  const owner = projectOfUrl(ps);
  const coords = new Set(ps.map((s) => s.coord));
  /** Engine tick of each project's first researcher prompt: the fairness probe. */
  const firstPromptTick = new Map<string, number>();
  let seenCalls = 0;
  for (let i = 0; i < (opts.max ?? 600); i++) {
    const submits = a.world.calls.filter((c) => c.op === 'submit').length;
    idle = submits === lastSubmits ? idle + 1 : 0;
    lastSubmits = submits;
    // The synthetic clock can pass an exhausted sliding window without changing the quota.
    if (opts.advanceQuotaClock && idle >= 6) {
      const state = await a.schedulerStore.load();
      if (state?.queue.length && ![...a.world.convs.values()].some((c) => c.pending)) {
        const eligibleAt = [...new Set(state.queue.map((item) => item.provider))].map((provider) => {
          const budget = DEFAULT_SCHEDULER_CONFIG.budgets[provider];
          const starts = state.starts.filter((x) => x.provider === provider && x.at + budget.windowMs > a.clock.t);
          return starts.length >= budget.maxPerWindow ? Math.min(...starts.map((x) => x.at)) + budget.windowMs : a.clock.t;
        });
        const wait = Math.min(...eligibleAt) - a.clock.t;
        if (wait > 0) {
          a.clock.tick(wait);
          windowJumps++;
          idle = 0;
        }
      }
    } else if (idle >= 30 && ((await a.schedulerStore.load())?.queue.length ?? 0) > 0) {
      a.clock.tick(600_000);
      windowJumps++;
      idle = 0;
    }
    a.clock.tick(1_000);
    await a.engine.tick();
    await opts.each?.(i);
    for (const c of a.world.calls.slice(seenCalls)) {
      const pid = owner.get(c.url);
      if (c.op === 'submit' && pid && !coords.has(c.url) && !firstPromptTick.has(pid)) firstPromptTick.set(pid, i);
    }
    seenCalls = a.world.calls.length;
    const live = await a.leases.live(a.clock.t);
    maxLive = Math.max(maxLive, live.length);
    for (const provider of ['gemini', 'perplexity'] as const) {
      maxLiveByProvider[provider] = Math.max(maxLiveByProvider[provider], live.filter((l) => l.conversationKey.startsWith(`${provider}:`)).length);
    }
    expect(new Set(live.map((l) => l.conversationKey)).size, 'one live lease per conversation').toBe(live.length);
    for (const l of live) {
      const prev = keyOwner.get(l.conversationKey);
      if (prev) expect(l.projectId, 'a conversation leased by two projects').toBe(prev);
      keyOwner.set(l.conversationKey, l.projectId);
    }
    const all = (await Promise.all(ps.map((s) => a.repo.getProject(s.id)))) as LoopProject[];
    if (done(all)) return { ticks: i + 1, maxLive, maxLiveByProvider, keyOwner, windowJumps, firstPromptTick };
  }
  const views = await Promise.all(ps.map((s) => a.engine.view(s.id)));
  throw new Error(`not done: ${views.map((v) => `${v.project.status}/${v.project.phase}:${v.project.blockedReason ?? ''}`).join(' | ')}`);
}

const names = (text: string, id: string) => new RegExp(`${id.replace(/[-]/g, '\\-')}(?![0-9a-z])`).test(text);

/** Page-level oracle for the projects that finished `waves` waves. */
function assertWaves(all: Pool[], finished: Pool[], waves = 1) {
  for (const s of finished) {
    s.rp.researchers.forEach((r, i) => {
      const subs = s.world.submissions(r.conversationUrl!);
      expect(subs, `${s.rp.id}/${r.id} submissions`).toHaveLength(waves);
      // The coordinator's Markdown prompt for this agent arrives verbatim, in its own conversation only.
      for (let w = 1; w <= waves; w++) expect(subs[w - 1]!.text, `${s.rp.id}/${r.id} prompt`).toContain(markdownPrompt(s.rp.id, w, i + 1));
    });
    expect(s.nexts, `${s.rp.id} Next`).toHaveLength(waves);
  }
  for (const s of all) {
    for (const other of all) {
      if (other === s) continue;
      for (const r of s.rp.researchers) expect(s.world.userTexts(r.conversationUrl!).some((t) => names(t, other.rp.id)), `${other.rp.id} leaked into ${s.rp.id}`).toBe(false);
      expect(s.world.userTexts(s.coord).some((t) => names(t, other.rp.id)), `${other.rp.id} leaked into ${s.rp.id} coordinator`).toBe(false);
    }
  }
}

describe('multi-project waves at the target roster (1 coordinator + 4 Perplexity + 4 Gemini each)', () => {
  it('three projects complete ten continuous waves through browser and IndexedDB restart', async () => {
    const waves = 10;
    const dbName = 'research-acceptance-three-projects';
    let db = await openDatabase(dbName);
    try {
      const ps = await projects(3, { waves, nestedDeliveries: true, getDb: async () => db });
      const a = ps[0]!;
      const confirmedFiles = new Set<string>();
      const receiptsByProject = new Map<string, number>();
      const sendsByProvider = { gemini: [] as number[], perplexity: [] as number[] };
      for (const s of ps) {
        const { id, drive: { folderId } } = s.rp;
        for (const researcher of s.rp.researchers) {
          const thread = s.world.conv(researcher.conversationUrl!);
          const respond = thread.respond;
          thread.respond = (text, c) => {
            sendsByProvider[researcher.provider].push(s.clock.t);
            return respond(text, c);
          };
        }
        const conversation = s.world.conv(s.coord);
        const respond = conversation.respond;
        let receipts = 0;
        let sheetReadsAtReceipt = 0;
        conversation.respond = (text, c) => {
          if (text.includes('[bia nonce ')) {
            expect(s.nexts.length).toBe(receipts);
            if (receipts) {
              expect(s.sheet.calls.length).toBeGreaterThan(sheetReadsAtReceipt);
              expect(s.sheet.values.filter((row) => row[6] === id)).toHaveLength(receipts * 8);
            }
          }
          if (text.includes('verified_receipts')) {
            receipts++;
            expect(s.nexts).toHaveLength(receipts);
            const expectedWave = `W-${String(receipts).padStart(3, '0')}`;
            const body = JSON.parse(text.slice(text.lastIndexOf('```json') + 7, text.lastIndexOf('```'))) as {
              project_id: string;
              wave_id: string;
              receipts: { assignment_id: string; agent_id: string; file_id: string; evidence_ids: string[] }[];
            };
            expect(body.project_id).toBe(id);
            expect(body.wave_id).toBe(expectedWave);
            expect(body.receipts.map((r) => r.agent_id).sort()).toEqual(s.rp.researchers.map((r) => r.id).sort());
            for (const receipt of body.receipts) {
              const index = s.rp.researchers.findIndex((r) => r.id === receipt.agent_id) + 1;
              const assignmentId = `${expectedWave}-A${index}`;
              expect(receipt.assignment_id).toBe(assignmentId);
              expect(receipt.evidence_ids).toEqual([`EV-${receipts}-${index}`]);
              expect(confirmedFiles.has(receipt.file_id)).toBe(false);
              const file = s.drive.nodes.get(receipt.file_id);
              expect(file).toMatchObject({ name: `${assignmentId}-Report`, parents: [`${folderId}Sub`], trashed: false });
              expect(file?.text).toContain(assignmentId);
              expect(file?.text).toContain(receipt.evidence_ids[0]);
              expect(s.drive.nodes.get(`${folderId}Sub`)?.parents).toEqual([folderId]);
              expect(s.drive.calls).toContain(`fileMeta:${receipt.file_id}`);
              expect(s.drive.calls).toContain(`readText:${receipt.file_id}`);
              confirmedFiles.add(receipt.file_id);
            }
            expect(s.drive.calls).toContain(`listFolder:${folderId}`);
            sheetReadsAtReceipt = s.sheet.calls.length;
            receiptsByProject.set(id, receipts);
          }
          return respond(text, c);
        };
        await a.engine.command({ projectId: s.id, action: 'continuous', limit: waves - 1 });
        await a.engine.start(s.id);
      }
      const oldTabIds = new Set<number>();
      let resumed = false;
      const stats = await run(ps, {
        max: 500,
        advanceQuotaClock: true,
        each: async () => {
          const saved = await a.repo.listProjects();
          const unexpectedHold = saved.find((p) => p.status === 'awaiting_user' && p.phase !== 'ready');
          if (unexpectedHold) throw new Error(`${unexpectedHold.phase}: ${unexpectedHold.blockedReason}`);
          if (resumed || !ps.some((s) => receiptsByProject.get(s.rp.id) === 5)) return;
          expect(saved.every((p) => p.status === 'running')).toBe(true);
          for (const id of a.world.tabs.keys()) oldTabIds.add(id);
          expect(oldTabIds.size).toBe(27);
          a.world.tabs.clear();
          db.close();
          db = await openDatabase(dbName);
          a.restart();
          await a.engine.recover();
          resumed = true;
        },
      });
      expect(resumed).toBe(true);
      expect(a.world.tabs.size).toBe(27);
      expect([...a.world.tabs.keys()].some((id) => oldTabIds.has(id))).toBe(false);
      assertWaves(ps, ps, waves);
      for (const s of ps) {
        expect(receiptsByProject.get(s.rp.id)).toBe(waves);
        expect(a.sheet.values.filter((row) => row[6] === s.rp.id)).toHaveLength(waves * 8);
        const view = await a.engine.view(s.id);
        expect(view.project).toMatchObject({ phase: 'ready', status: 'awaiting_user', autoRoundsStarted: waves - 1 });
        expect(view.rounds.map((r) => [r.state, r.wave?.gate?.open])).toEqual(Array.from({ length: waves }, () => ['completed', true]));
        expect(view.assignments).toHaveLength(waves * 8);
        expect(view.assignments.every((assignment) => assignment.status === 'completed')).toBe(true);
        for (const [i, researcher] of s.rp.researchers.entries()) {
          const sends = a.world.userTexts(researcher.conversationUrl!);
          const prompts = sends.map((text) => text.slice(text.indexOf('\n\n') + 2, text.indexOf('\n\n---\n')));
          expect(prompts).toEqual(Array.from({ length: waves }, (_, w) => markdownPrompt(s.rp.id, w + 1, i + 1)));
        }
      }
      expect(confirmedFiles.size).toBe(240);
      expect(a.drive.nodes.size).toBe(246); // 240 documents plus 3 roots and their subfolders
      expect(a.sheet.values).toHaveLength(241);
      expect(a.world.submissions()).toHaveLength(300); // 240 prompts + 30 requests + 30 receipts
      expect(await a.leases.live(a.clock.t)).toEqual([]);
      expect(await a.schedulerStore.load()).toMatchObject({ queue: [], running: [] });
      expect(stats.windowJumps).toBeGreaterThan(0);
      for (const provider of ['gemini', 'perplexity'] as const) {
        expect(stats.maxLiveByProvider[provider]).toBeGreaterThan(0);
        const budget = DEFAULT_SCHEDULER_CONFIG.budgets[provider];
        expect(stats.maxLiveByProvider[provider]).toBeLessThanOrEqual(budget.maxConcurrent);
        const sends = sendsByProvider[provider];
        expect(sends).toHaveLength(120);
        for (const [i, sentAt] of sends.entries()) {
          expect(sends.slice(0, i + 1).filter((time) => time > sentAt - budget.windowMs).length).toBeLessThanOrEqual(budget.maxPerWindow);
        }
      }
      console.info(`[research-acceptance] projects=3 waves=30 researcher_sends=240 docs=240 register_rows=240 coordinator_requests=30 receipts=30 browser_restarts=1 engine_ticks=${stats.ticks} max_gemini=${stats.maxLiveByProvider.gemini} max_perplexity=${stats.maxLiveByProvider.perplexity} quota_clock_jumps=${stats.windowJumps}`);
    } finally {
      db.close();
    }
  }, 240_000);

  for (const n of [1, 3, 5]) {
    it(`${n} project(s), ${n * 8} researchers: one wave each, Markdown prompts verbatim, fair start, exclusive leases, every gate opens`, async () => {
      const ps = await projects(n);
      for (const s of ps) await ps[0]!.engine.start(s.id);
      const t0 = performance.now();
      const { ticks, maxLive, keyOwner, windowJumps, firstPromptTick } = await run(ps);
      const wall = Math.round(performance.now() - t0);
      assertWaves(ps, ps);
      expect(new Set(keyOwner.values()).size).toBe(n);
      // Provider caps (owner decision 2026-12-19): at most 8 Perplexity + 8 Gemini conversations at once, across projects.
      expect(maxLive).toBeLessThanOrEqual(16);
      // Fairness: every project's first researcher prompt goes out within 2 engine ticks of the first project's.
      expect(firstPromptTick.size).toBe(n);
      const starts = [...firstPromptTick.values()];
      const startSpread = Math.max(...starts) - Math.min(...starts);
      expect(startSpread, `first-prompt ticks ${JSON.stringify(Object.fromEntries(firstPromptTick))}`).toBeLessThanOrEqual(2);
      for (const s of ps) expect((await s.engine.view(s.id)).rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
      const a = ps[0]!;
      expect(await a.leases.live(a.clock.t)).toEqual([]);
      expect((await a.schedulerStore.load())!.queue).toEqual([]);
      console.info(`[scale-waves] projects=${n} researchers=${n * 8} engine_ticks=${ticks} wall_ms=${wall} max_live_leases=${maxLive} provider_window_jumps=${windowJumps} first_prompt_tick_spread=${startSpread}`);
    }, 120_000);
  }

  it('5 projects with the default 3 active slots: two queue, never more than 3 run, and all five finish their wave', async () => {
    const ps = await projects(5);
    const admission = new ProjectAdmission({ maxActive: () => 3 });
    ps[0]!.deps.admission = admission;
    for (const s of ps) await ps[0]!.engine.start(s.id);
    let maxActive = 0;
    let maxQueued = 0;
    const t0 = performance.now();
    const { ticks, maxLive } = await run(ps, {
      each: async () => {
        const v = await admission.view();
        maxActive = Math.max(maxActive, v.active.length);
        maxQueued = Math.max(maxQueued, v.queue.length);
      },
    });
    assertWaves(ps, ps);
    expect(maxActive).toBe(3);
    expect(maxQueued).toBe(2);
    expect(maxLive).toBeLessThanOrEqual(16);
    for (const s of ps) expect((await s.engine.view(s.id)).rounds.at(-1)!.wave!.gate).toMatchObject({ open: true, problems: [] });
    console.info(`[scale-waves] projects=5 slots=3 engine_ticks=${ticks} wall_ms=${Math.round(performance.now() - t0)} max_live_leases=${maxLive}`);
  }, 120_000);

  it('a project with only cooled-down researchers yields to another project before the cooldown expires', async () => {
    const ps = await projects(2);
    const [held, healthy] = ps as [Pool, Pool];
    held.deps.admission = new ProjectAdmission({ maxActive: () => 1 });
    const now = held.clock.t;
    const until = now + 60 * 60_000;
    const blockedState = held.rp.researchers.reduce((state, researcher) => applyCooldown(state, {
      scope: 'conversation', key: conversationKeyOf(researcher.conversationUrl)!, until, reason: 'fixture provider quota',
    }, now), emptySchedulerState());
    await held.schedulerStore.save(blockedState);
    await held.engine.start(held.id);
    // Let the first project acquire the slot and build its frozen dispatch queue.
    for (let i = 0; i < 10; i++) {
      held.clock.tick(1_000);
      await held.engine.tick();
    }
    expect((await held.repo.getProject(held.id))?.phase).toBe('researching');
    await held.engine.start(healthy.id);
    await run(ps, { max: 100, done: (all) => all.find((p) => p.id === healthy.id)?.phase === 'ready' });
    expect(held.clock.t).toBeLessThan(until);
    expect(held.rp.researchers.flatMap((r) => held.world.submissions(r.conversationUrl!))).toEqual([]);
    assertWaves(ps, [healthy]);
  }, 30_000);

  it('three projects waiting for the owner to move a misplaced document do not keep every project slot from the other two', async () => {
    const outside = '1MwOutsideAnyProjectFolderXyz';
    const seen = new Map<string, string>();
    const firstAgent = (tag: string, agentId: string) => (seen.has(tag) || seen.set(tag, agentId), seen.get(tag) === agentId);
    const held = (tag: string) => ['mw5p0', 'mw5p1', 'mw5p2'].includes(tag);
    const ps = await projects(5, { deliverInto: (tag, agentId) => (held(tag) && firstAgent(tag, agentId) ? outside : undefined) });
    ps[0]!.drive.folder(outside);
    const admission = new ProjectAdmission({ maxActive: () => 3 });
    ps[0]!.deps.admission = admission;
    for (const s of ps) await ps[0]!.engine.start(s.id);
    await run(ps, { max: 200, done: (all) => [ps[3]!, ps[4]!].every((s) => all.find((p) => p.id === s.id)!.phase === 'ready') });
    assertWaves(ps, [ps[3]!, ps[4]!]);
    // Nothing of the held projects moved on: their documents are still outside their folders.
    for (const s of ps.slice(0, 3)) {
      expect((await s.repo.getProject(s.id))!).toMatchObject({ status: 'running', phase: 'researching' });
      expect(s.nexts).toHaveLength(1);
    }
    // The owner moves the three files and presses "Recheck Drive": every project finishes, with no second prompt.
    const files = await ps[0]!.drive.listFolder(outside);
    expect(files).toHaveLength(3);
    for (const s of ps.slice(0, 3)) {
      const a = (await s.engine.view(s.id)).assignments.find((x) => x.status === 'manual_intervention')!;
      s.drive.move(a.deliveryHold!.misplaced!.fileId, s.rp.drive.folderId!);
    }
    for (const s of ps.slice(0, 3)) await ps[0]!.engine.verifyNow(s.id);
    await run(ps);
    assertWaves(ps, ps);
  }, 120_000);

  it('5 projects: a CAPTCHA in one, a swapped conversation in another and a misplaced Drive document in a third hold only those three; the other two finish; after the owner fixes them, all finish without a duplicate', async () => {
    let misplace = true;
    const ps = await projects(5, { deliverInto: (tag, agentId) => (misplace && tag === 'mw5p4' && agentId === ps[4]!.rp.researchers[2]!.id ? '1MwOutsideAnyProjectFolderXyz' : undefined) });
    // A real folder in the owner's Drive that belongs to no project.
    ps[0]!.drive.folder('1MwOutsideAnyProjectFolderXyz');
    const captcha = ps[1]!.rp.researchers[0]!;
    const swapped = ps[2]!.rp.researchers[5]!;
    ps[1]!.convs.get(captcha.id)!.blocker = { kind: 'captcha', message: 'Verify you are human.' };
    // Before its prompt is typed, the Gemini tab now shows another conversation than the configured one.
    ps[2]!.world.conv(swapped.conversationUrl!).redirectTo = 'https://gemini.google.com/app/fakeotherconversation';

    for (const s of ps) await ps[0]!.engine.start(s.id);
    const unaffected = [ps[0]!, ps[3]!];
    const isReady = (p: LoopProject | undefined) => p?.phase === 'ready';
    await run(ps, { done: (all) => unaffected.every((s) => isReady(all.find((p) => p.id === s.id))) && all.filter((p) => p.status === 'awaiting_user').length >= 3 });
    // Let the held projects sit for a while: nothing is typed into the blocked or swapped conversations.
    await run(ps, { max: 40, done: () => false }).catch(() => undefined);

    assertWaves(ps, unaffected);
    expect(ps[1]!.world.submissions(captcha.conversationUrl!)).toHaveLength(0);
    expect(ps[2]!.world.submissions(swapped.conversationUrl!)).toHaveLength(0);
    // Human verification and a swapped conversation wait for the owner.
    for (const s of [ps[1]!, ps[2]!]) expect((await s.repo.getProject(s.id))!.status, s.rp.id).toBe('awaiting_user');
    // The misplaced document is in Drive, but outside the project's folder: the wave stays unverified.
    const p4 = (await ps[4]!.repo.getProject(ps[4]!.id))!;
    expect(p4.phase).toBe('researching');
    expect((await ps[4]!.engine.view(ps[4]!.id)).rounds.at(-1)?.wave?.gate?.open ?? false).toBe(false);
    // No held project asked for the next wave: the only coordinator message carrying a nonce is the opening request.
    // A project held at start (the session check runs before the opening request) sent nothing at all.
    for (const s of [ps[1]!, ps[2]!, ps[4]!]) expect(s.nexts.length, `${s.rp.id} Next`).toBeLessThanOrEqual(1);

    // The owner completes the check, re-opens the right conversation and moves the document; then resumes.
    delete ps[1]!.convs.get(captcha.id)!.blocker;
    delete ps[2]!.world.conv(swapped.conversationUrl!).redirectTo;
    misplace = false;
    const d4 = ps[4]!.drive;
    for (const f of await d4.listFolder('1MwOutsideAnyProjectFolderXyz')) d4.move(f.id, ps[4]!.rp.drive.folderId!);
    // The two projects waiting for the owner are resumed. The misplaced document's assignment asked the owner to move the
    // file and press "Recheck Drive" (the extension never moves files): that re-runs the read-only check.
    const held4 = (await ps[4]!.engine.view(ps[4]!.id)).assignments.find((x) => x.v2?.agentId === ps[4]!.rp.researchers[2]!.id)!;
    expect(held4.status).toBe('manual_intervention');
    expect(held4.error).toMatch(/not in the authorized folder.*Recheck Drive/s);
    for (const s of [ps[1]!, ps[2]!]) await ps[0]!.engine.resume(s.id);
    await ps[0]!.engine.verifyNow(ps[4]!.id);
    await run(ps, {
      max: 600,
      each: async () => {
        // A project held again for the owner is resumed again (the owner re-checks after each fix).
        for (const s of [ps[1]!, ps[2]!, ps[4]!]) {
          const p = (await s.repo.getProject(s.id))!;
          if (p.status === 'awaiting_user' && p.phase !== 'ready') await ps[0]!.engine.resume(s.id).catch(() => undefined);
        }
      },
    });
    assertWaves(ps, ps);
  }, 120_000);

  it('3 projects: a pause, a worker restart and a resume mid-wave send nothing twice', async () => {
    const ps = await projects(3);
    for (const s of ps) for (const r of s.rp.researchers.slice(0, 3)) s.convs.get(r.id)!.pending = { text: 'earlier answer', polls: 20, left: 20 };
    for (const s of ps) await ps[0]!.engine.start(s.id);
    await run(ps, { max: 8, done: () => false }).catch(() => undefined);
    await ps[0]!.engine.pause(ps[1]!.id);
    await run(ps, { max: 5, done: () => false }).catch(() => undefined);
    ps[0]!.restart();
    await ps[0]!.engine.recover();
    await run(ps, { max: 5, done: () => false }).catch(() => undefined);
    await ps[0]!.engine.resume(ps[1]!.id);
    await run(ps);
    assertWaves(ps, ps);
  }, 120_000);
});
