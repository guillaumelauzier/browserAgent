/**
 * The research loop engine driving a researcher pool (opt-in link to a
 * registry project): roster snapshot and nonce in "Next", v2 envelopes,
 * scheduler and leases with the fencing token checked before every send,
 * rollover freeze, Drive delivery receipts and the master register gate.
 * Synthetic only: fake chat pages, fake Drive, fake register.
 */
import { describe, expect, it } from 'vitest';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopProject } from '../../src/research/loop/types';
import { MemoryLeaseStore } from '../../src/research/orchestration/leases';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import { createProject, updateResearcher, type NewResearcherInput, type RegistryProject } from '../../src/research/orchestration/registry';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { MemorySchedulerStateStore } from '../../src/research/orchestration/scheduler';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, SHEET_ID, T0, chatgptUrl, fixtureProject, geminiUrl, perplexityUrl, seqRandom } from '../orchestrationFixtures';
import { Clock, FakeChatWorld, FakeDrive as LegacyDrive, type Conversation, type Scripted } from './loopFakes';

interface PoolOptions {
  /** The coordinator writes the register after the receipts (default true). */
  integrate?: boolean;
  /** Waves before "research_complete" (default 1). */
  waves?: number;
  /** A wrong nonce in the first reply. */
  staleNonce?: boolean;
  /** A custom roster instead of 2 Perplexity + 2 Gemini. */
  researchers?: NewResearcherInput[];
}

async function pool(o: PoolOptions = {}) {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock.t);
  drive.folder(FOLDER_ID);
  const sheet = new FakeSheet();
  sheet.values = [[...REGISTER_COLUMNS]];
  const registry = new MemoryRegistryStore();
  const project = o.researchers
    ? createProject({ id: 'prj-pool', name: 'Fixture pool', coordinatorUrl: chatgptUrl('pool-coord-1'), researchers: o.researchers, drive: { folderId: FOLDER_ID, registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H' } }, T0, seqRandom('poolx'))
    : fixtureProject({ id: 'prj-pool', tag: 'pool', perplexity: 2, gemini: 2 });
  const rp: RegistryProject = await registry.save(project, null);
  const leases = new MemoryLeaseStore();
  const schedulerStore = new MemorySchedulerStateStore();
  const rollover = new RolloverManager({ intents: new MemoryRolloverStore(), registry, now: clock.now });
  const repo = new MemoryLoopRepository();
  const coord = rp.coordinator.active.conversationUrl;

  let waveNo = 0;
  let staleLeft = o.staleNonce ? 1 : 0;
  const nexts: string[] = [];
  world.add(coord, 'chatgpt', (text): Scripted => {
    const nonce = text.match(/\[bia nonce ([a-z0-9-]+)\]/)?.[1] ?? text.match(/Copy the nonce (n-[a-z0-9]+)/)?.[1];
    if (nonce) {
      nexts.push(text);
      const echo = staleLeft-- > 0 ? 'n-stale0000000000' : nonce;
      if (waveNo >= (o.waves ?? 1)) return { text: '```json\n' + JSON.stringify({ type: 'research_complete', protocol: 'bia.assignments/v2', project_id: rp.id, nonce: echo, final_summary: 'Done', final_deliverables: [] }) + '\n```', polls: 1 };
      const w = waveNo + 1;
      const waveId = `W-00${w}`;
      if (echo === nonce) waveNo = w;
      const assignments = rp.researchers.map((r, i) => ({ assignment_id: `${waveId}-A${i + 1}`, agent_id: r.id, provider: r.provider, objective: `Objective ${i + 1}`, prompt: `Research topic ${i + 1} of wave ${w}.`, deliverables: ['Doc'], expected_file: `${waveId}-A${i + 1}-Report`, evidence_ids: [`EV-${w}-${i + 1}`], completion_requirements: [] }));
      return { text: '```json\n' + JSON.stringify({ type: 'research_assignments', protocol: 'bia.assignments/v2', project_id: rp.id, wave_id: waveId, wave: w, nonce: echo, assignments, completion: false }) + '\n```', polls: 1 };
    }
    if (text.includes('verified_receipts')) {
      if (o.integrate !== false) integrate(text);
      return { text: 'Register updated.', polls: 1 };
    }
    return { text: 'Noted.', polls: 1 };
  });

  /** What the coordinator does with the receipts: one register row per evidence ID. */
  const integrate = (text: string) => {
    const json = JSON.parse(text.slice(text.indexOf('```json') + 7, text.lastIndexOf('```'))) as { wave_id: string; receipts: { assignment_id: string; file_id: string; evidence_ids: string[] }[] };
    for (const r of json.receipts) for (const ev of r.evidence_ids) sheet.values.push([ev, r.assignment_id, json.wave_id, r.file_id, 'integrated', new Date(clock.t).toISOString()]);
  };

  const researcher = (agentId: string) => (text: string): Scripted => {
    const assignmentId = text.match(/\[Assignment (\S+)/)![1]!;
    const file = text.match(/named exactly "([^"]+)"/)![1]!;
    const waveId = text.match(/wave (W-\d+)/)![1]!;
    const evidence = (text.match(/evidence IDs ([^ ]+(?:, [^ ]+)*) in the document/)?.[1] ?? '').split(', ').filter(Boolean);
    drive.now = clock.t;
    const id = drive.doc(file, FOLDER_ID, `Report for ${assignmentId}. Evidence ${evidence.join(' ')}. ` + 'Synthetic findings. '.repeat(20));
    return { text: 'Findings.\n```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: assignmentId, agent_id: agentId, wave_id: waveId, document_title: file, drive_url: `https://docs.google.com/document/d/${id}/edit`, file_id: id, evidence_ids: evidence, status: 'published' }) + '\n```', polls: 2 };
  };
  const convs = new Map<string, Conversation>();
  for (const r of rp.researchers) convs.set(r.id, world.add(r.conversationUrl!, r.provider, researcher(r.id)));

  const legacyDrive = new LegacyDrive(clock);
  legacyDrive.folders.set(FOLDER_ID, 'Fixture pool folder');
  const engine = new ResearchLoopEngine({
    repo,
    chat: world,
    verifier: legacyDrive.verifier(),
    now: clock.now,
    timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 },
    orchestration: { registry, scheduler: { store: schedulerStore }, leases, drive, sheets: sheet, rollover, random: () => 0.5 },
  });
  const created = await engine.create({ projectName: 'Pool loop', coordinatorUrl: coord, perplexity: { url: perplexityUrl('legacy-px') }, gemini: { url: geminiUrl('legacy-gm') }, autoContinue: false });
  // A loop that was initialised earlier and is between rounds.
  const ready: LoopProject = { ...(await repo.getProject(created.id))!, initializedAt: clock.t, phase: 'ready', status: 'awaiting_user' };
  await repo.putProject(ready);
  const id = created.id;

  const step = async (n = 1) => {
    let p: LoopProject | undefined;
    for (let i = 0; i < n; i++) {
      clock.tick(1_000);
      p = await engine.advance(id);
    }
    return p!;
  };
  const until = async (cond: (p: LoopProject) => boolean, max = 80) => {
    for (let i = 0; i < max; i++) {
      const p = await step();
      if (cond(p)) return p;
    }
    const v = await engine.view(id);
    throw new Error(`not reached: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} ${v.assignments.map((a) => `${a.v2?.agentId}:${a.status}:${a.error ?? ''}`).join(' | ')}`);
  };
  const prompts = (agentId: string) => world.userTexts(rp.researchers.find((r) => r.id === agentId)!.conversationUrl!);
  return { clock, world, drive, legacyDrive, sheet, registry, rp, leases, schedulerStore, rollover, repo, engine, id, step, until, nexts, convs, prompts, coord };
}

describe('research loop with a researcher pool (opt-in)', () => {
  it('runs a full wave: nonce "Next", pool dispatch under leases, receipts, register gate', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);

    // "Next" carried the briefing (roster IDs, never URLs) and a nonce.
    expect(s.nexts).toHaveLength(1);
    expect(s.nexts[0]).toMatch(/bia\.assignments\/v2/);
    expect(s.nexts[0]).toMatch(/\[bia nonce n-[a-z0-9]{16}\]$/);
    for (const r of s.rp.researchers) {
      expect(s.nexts[0]).toContain(r.id);
      expect(s.nexts[0]).not.toContain(r.conversationUrl!);
    }
    // Each researcher's own conversation got exactly its assignment; the legacy agents got nothing.
    for (const [i, r] of s.rp.researchers.entries()) expect(s.prompts(r.id)).toEqual([expect.stringContaining(`[Assignment W-001-A${i + 1} `)]);
    expect(s.world.calls.some((c) => c.url.includes('legacy'))).toBe(false);

    const v = await s.engine.view(s.id);
    expect(v.assignments).toHaveLength(4);
    for (const a of v.assignments) {
      expect(a.status).toBe('completed');
      expect(a.v2?.receipt).toMatchObject({ method: 'drive_api', content: 'checked', waveId: 'W-001' });
      expect(a.v2?.finished).toBe(true);
      expect(a.v2?.lease).toBeUndefined();
      expect(await s.leases.current(a.v2!.conversationKey, s.clock.t)).toBeUndefined();
    }
    // Receipts went to the coordinator (IDs only), and the register now has one row per evidence ID.
    const coordTexts = s.world.userTexts(s.coord);
    expect(coordTexts.at(-1)).toMatch(/verified_receipts/);
    expect(coordTexts.at(-1)).not.toMatch(/docs\.google\.com/);
    expect(s.sheet.values).toHaveLength(5);
    expect(s.sheet.calls.every((c) => c.startsWith('getValues:'))).toBe(true);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(p.orchestration?.briefedGeneration).toBe(1);
    expect(p.orchestration?.registerSnapshot).toHaveLength(4);

    // The next wave: no second briefing, a new nonce, then completion.
    await s.engine.requestNext(s.id);
    const done = await s.until((x) => x.status === 'completed');
    expect(done.phase).toBe('completed');
    expect(s.nexts).toHaveLength(2);
    expect(s.nexts[1]).toMatch(/^Next\n\[bia nonce /);
  });

  it('keeps "Next" blocked until the master register records the wave', async () => {
    const s = await pool({ integrate: false });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    expect(p.blockedReason).toMatch(/master register does not record wave W-001/);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/master register/);
    expect(s.nexts).toHaveLength(1);

    // The owner fixes the register, then resumes: the gate is checked again (read-only) and opens.
    for (const a of (await s.engine.view(s.id)).assignments) s.sheet.values.push([a.v2!.evidenceIds[0]!, a.v2!.assignmentId, 'W-001', a.v2!.receipt!.fileId, 'integrated', new Date(s.clock.t).toISOString()]);
    const after = await s.engine.resume(s.id);
    expect(after.phase).toBe('ready');
    const rounds = (await s.repo.detail(s.id))!.rounds;
    expect(rounds.at(-1)!.state).toBe('completed');
    expect(rounds.at(-1)!.wave?.gate?.open).toBe(true);
  });

  it('never types into a conversation whose lease was taken over; sends once it is free again', async () => {
    const s = await pool();
    const first = s.rp.researchers[0]!;
    const conv = s.convs.get(first.id)!;
    // The page is busy, so nothing is typed in the step that leases it (the session check reads it once first).
    conv.pending = { text: 'earlier answer', polls: 4, left: 4 };
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    await s.step(1);
    const a = (await s.engine.view(s.id)).assignments.find((x) => x.v2?.agentId === first.id)!;
    expect(a.v2?.lease).toBeDefined();
    expect(s.prompts(first.id)).toEqual([]);

    // Another worker takes the conversation over (our lease released, a new token issued).
    await s.leases.release(a.v2!.conversationKey, a.v2!.lease!.fencingToken, s.clock.t);
    const other = await s.leases.acquire({ conversationKey: a.v2!.conversationKey, projectId: s.rp.id, agentId: first.id, holder: 'other-worker', now: s.clock.t, ttlMs: 60_000 });
    expect(other.ok).toBe(true);
    delete conv.pending;
    await s.step(3);
    expect(s.prompts(first.id)).toEqual([]);
    const turn = (await s.repo.detail(s.id))!.turns.find((t) => t.assignmentId === a.id)!;
    expect(turn.state).toBe('pending');
    expect(turn.error).toMatch(/in use elsewhere/);

    // The other worker is done: the assignment is sent with a fresh token.
    if (other.ok) await s.leases.release(other.lease.conversationKey, other.lease.fencingToken, s.clock.t);
    await s.until((x) => x.phase === 'ready');
    expect(s.prompts(first.id)).toHaveLength(1);
  });

  it('holds "Next" while a coordinator rollover is in progress', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    const intent = await s.rollover.begin(s.rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    await s.engine.start(s.id);
    // The pool's session check runs first; "Next" is then held.
    const p = await s.until((x) => x.status !== 'running', 5);
    expect(p.status).toBe('awaiting_user');
    expect(p.blockedReason).toMatch(/rollover is in progress/);
    expect(s.world.userTexts(s.coord)).toEqual([]);

    await s.rollover.rollback(intent.id, 'owner cancelled');
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.nexts).toHaveLength(1);
  });

  it('rejects a reply that does not echo the nonce, and dispatches nothing', async () => {
    const s = await pool({ staleNonce: true });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    const coord = s.world.userTexts(s.coord);
    expect(coord[1]).toMatch(/nonce mismatch/);
    expect(coord[1]).toMatch(/Copy the nonce n-/);
    const v = await s.engine.view(s.id);
    expect(v.rounds.at(-1)!.researchId).toBe('W-001');
    expect(v.assignments).toHaveLength(4);
  });

  it('lets an optional researcher fail without blocking the wave; required ones still gate it', async () => {
    const s = await pool();
    const optional = s.rp.researchers[3]!;
    const rp = await s.registry.save(updateResearcher(s.rp, optional.id, { required: false }, s.clock.t), s.rp.revision);
    s.rp.researchers.splice(0, 4, ...rp.researchers);
    // The optional researcher reports that it could not publish.
    s.convs.get(optional.id)!.respond = (text) => ({ text: '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: text.match(/\[Assignment (\S+)/)![1], agent_id: optional.id, status: 'failed' }) + '\n```', polls: 1 });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.phase === 'ready');
    expect(p.status).toBe('awaiting_user');
    const v = await s.engine.view(s.id);
    expect(v.assignments.find((a) => a.v2?.agentId === optional.id)!.status).toBe('failed');
    expect(s.world.userTexts(s.coord).at(-1)).toMatch(/Not delivered \(optional researchers, do not record\): W-001-A4/);
    expect(s.sheet.values).toHaveLength(4);
  });

  it('refuses links that could not pass the gates, and links only between waves', async () => {
    const s = await pool();
    await expect(s.engine.linkRegistry(s.id, 'prj-missing')).rejects.toThrow(/No such researcher-pool project/);
    const noRegister = await s.registry.save({ ...s.rp, drive: { ...s.rp.drive, registerSpreadsheetId: undefined as unknown as string } }, s.rp.revision);
    await expect(s.engine.linkRegistry(s.id, noRegister.id)).rejects.toThrow(/no master register/);
    await s.registry.save({ ...noRegister, drive: { ...noRegister.drive, registerSpreadsheetId: SHEET_ID } }, noRegister.revision);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.engine.pause(s.id);
    await expect(s.engine.linkRegistry(s.id, null)).rejects.toThrow(/never changes protocol halfway/);
  });

  it('gives conversations and scheduler slots back when the loop is stopped', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.step(1);
    await s.engine.stop(s.id);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(await s.leases.live(s.clock.t)).toEqual([]);
  });
  describe('session check of pool conversations', () => {
    const signIn = { kind: 'login' as const, message: 'Sign in to continue.' };

    it('checks every researcher conversation before the first "Next" and blocks on a required one that cannot be used', async () => {
      const s = await pool();
      const [, px1] = s.rp.researchers;
      s.convs.get(px1!.id)!.blocker = signIn;
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      const p = await s.until((x) => x.status !== 'running', 5);
      expect(p.status).toBe('awaiting_user');
      expect(p.phase).toBe('checking_sessions');
      expect(p.blockedReason).toMatch(new RegExp(`Researcher .*\\(${px1!.id}\\): Sign in to continue`));
      // Nothing went to the coordinator, and the loop's two legacy agents were never opened.
      expect(s.world.userTexts(s.coord)).toEqual([]);
      expect(s.world.calls.some((c) => c.url.includes('legacy'))).toBe(false);
      const checks = p.orchestration!.researcherChecks!;
      expect(Object.keys(checks).sort()).toEqual(s.rp.researchers.map((r) => r.id).sort());
      expect(checks[px1!.id]).toMatchObject({ ok: false, message: 'Sign in to continue.' });
      expect(Object.values(checks).filter((c) => c.ok)).toHaveLength(3);

      // Signed in again: resuming checks again and the wave starts.
      delete s.convs.get(px1!.id)!.blocker;
      await s.engine.resume(s.id);
      await s.until((x) => x.phase === 'ready');
      expect(s.nexts).toHaveLength(1);
      expect((await s.engine.view(s.id)).project.orchestration!.researcherChecks![px1!.id]!.ok).toBe(true);
    });

    it('warns about an optional researcher that cannot be used, and counts one at its usage limit as usable', async () => {
      const s = await pool();
      const [px0, , gm0, gm1] = s.rp.researchers;
      const rp = await s.registry.save(updateResearcher(s.rp, gm1!.id, { required: false }, s.clock.t), s.rp.revision);
      s.rp.researchers.splice(0, 4, ...rp.researchers);
      s.convs.get(gm1!.id)!.blocker = signIn;
      s.convs.get(gm0!.id)!.blocker = { kind: 'rate_limit', message: 'You have reached your usage limit. Try again in 5 minutes.' };
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      const p = await s.until((x) => x.phase === 'researching', 5);
      const checks = p.orchestration!.researcherChecks!;
      expect(checks[gm1!.id]!.ok).toBe(false);
      expect(checks[gm0!.id]).toMatchObject({ ok: true, message: expect.stringMatching(/usage limit/) });
      expect(checks[px0!.id]!.ok).toBe(true);
      const v = await s.engine.view(s.id);
      expect(v.events.some((e) => e.level === 'warning' && e.message.includes(`Optional researcher`) && e.message.includes(gm1!.id))).toBe(true);
    });

    it('checks a researcher whose conversation changed between waves before the next "Next"', async () => {
      const s = await pool({ waves: 2 });
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'ready');
      expect(s.nexts).toHaveLength(1);
      const moved = s.rp.researchers[2]!;
      const url = geminiUrl('pool-moved-1');
      const rp = await s.registry.save(updateResearcher((await s.registry.get(s.rp.id))!, moved.id, { conversationUrl: url }, s.clock.t), (await s.registry.get(s.rp.id))!.revision);
      s.rp.researchers.splice(0, 4, ...rp.researchers);
      const conv = s.world.add(url, 'gemini', () => undefined);
      conv.blocker = signIn;
      await s.engine.requestNext(s.id);
      const p = await s.until((x) => x.status !== 'running', 5);
      expect(p.phase).toBe('checking_sessions');
      expect(p.blockedReason).toMatch(/Sign in to continue/);
      expect(s.nexts).toHaveLength(1);
      expect(p.orchestration!.researcherChecks![moved.id]).toMatchObject({ ok: false, url });
    });
  });

  describe('usage limits (scheduler cooldowns)', () => {
    const limit = (minutes: number) => ({ kind: 'rate_limit' as const, message: `You have reached your usage limit. Try again in ${minutes} minutes.` });

    it('cools down only the conversation at its limit, then sends once the time has passed', async () => {
      const s = await pool();
      const first = s.rp.researchers[0]!;
      const conv = s.convs.get(first.id)!;
      conv.blocker = limit(5);
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching', 10);
      await s.step(2);
      expect(s.prompts(first.id)).toEqual([]);
      // The other Perplexity researcher is not held: the limit is per conversation, not per provider.
      expect(s.prompts(s.rp.researchers[1]!.id)).toHaveLength(1);
      const state = (await s.schedulerStore.load())!;
      expect(state.cooldowns).toEqual([expect.objectContaining({ scope: 'conversation', key: expect.stringMatching(/^perplexity:/), reason: expect.stringMatching(/usage limit/) })]);
      // Five minutes from the notice, as the page said.
      expect(state.cooldowns[0]!.until - s.clock.t).toBeLessThanOrEqual(5 * 60_000);
      // The unsent assignment gave its slot back; it is queued again, not running.
      expect(state.running.map((r) => r.item.agentId)).not.toContain(first.id);
      expect(state.queue.map((q) => q.agentId)).toContain(first.id);
      const v = await s.engine.view(s.id);
      expect(v.project.capabilities?.perplexity?.quota?.state ?? 'unknown').not.toBe('blocked');
      const turn = v.turns.find((t) => t.researcherId === first.id)!;
      expect(turn.state).toBe('pending');
      expect(turn.error).toMatch(/usage limit until about/);
      expect(v.events.some((e) => /no new work goes to its conversation until about/.test(e.message))).toBe(true);

      // The notice goes away; the prompt still waits for the cooldown, then is sent once.
      delete conv.blocker;
      await s.step(2);
      expect(s.prompts(first.id)).toEqual([]);
      s.clock.tick(5 * 60_000);
      await s.until((x) => x.phase === 'ready');
      expect(s.prompts(first.id)).toHaveLength(1);
    });

    it('treats a second conversation at its limit on the same account as an account-wide limit', async () => {
      const s = await pool({
        researchers: [
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-0'), role: 'A' },
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-1'), role: 'B' },
          { provider: 'perplexity', conversationUrl: perplexityUrl('acct-px-2'), role: 'C' },
          { provider: 'gemini', conversationUrl: geminiUrl('acct-gm-1', 1), role: 'D' },
          { provider: 'gemini', conversationUrl: geminiUrl('acct-gm-2', 2), role: 'E' },
        ],
      });
      const [px0, px1, px2, gm1, gm2] = s.rp.researchers;
      s.convs.get(px0!.id)!.blocker = limit(20);
      s.convs.get(px1!.id)!.blocker = limit(20);
      // Busy in the first research step, so it is not sent before the limit is known (the session check reads it once first).
      s.convs.get(px2!.id)!.pending = { text: 'earlier answer', polls: 3, left: 3 };
      s.convs.get(gm1!.id)!.blocker = limit(20);
      await s.engine.linkRegistry(s.id, s.rp.id);
      await s.engine.start(s.id);
      await s.until((x) => x.phase === 'researching', 10);
      await s.step(4);
      const cooling = (await s.schedulerStore.load())!.cooldowns.map((c) => c.key);
      const key = (r: typeof px0) => cooling.find((k) => k.includes(r!.conversationUrl!.split('fixture-')[1]!));
      // Both Perplexity conversations at the limit, and the third one on the same account.
      expect(key(px0)).toBeDefined();
      expect(key(px1)).toBeDefined();
      expect(key(px2)).toBeDefined();
      expect(s.prompts(px2!.id)).toEqual([]);
      // Gemini account 1 is at its limit; account 2 is another account and keeps working.
      expect(key(gm1)).toBeDefined();
      expect(key(gm2)).toBeUndefined();
      expect(s.prompts(gm2!.id)).toHaveLength(1);
      const v = await s.engine.view(s.id);
      expect(v.events.some((e) => /the limit is the account's/.test(e.message))).toBe(true);
    });
  });
});
