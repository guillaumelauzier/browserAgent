import { describe, expect, it } from 'vitest';
import { IndexedDbLoopRepository, MemoryLoopRepository, type LoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { openDatabase } from '../../src/storage/indexeddb/db';
import type { LoopProject } from '../../src/research/loop/types';
import { COORD, Clock, FOLDER, FakeChatWorld, FakeDrive, GEM, PPLX, delegationJson, readTask, reportJson, type Scripted, isNext } from './loopFakes';

const configJson = (over: Record<string, unknown> = {}) =>
  '```json\n' + JSON.stringify({ type: 'research_config', project: 'DeFi Scoring', description: 'Score DeFi protocols', perplexity_url: PPLX, gemini_url: GEM, drive_folder: `https://drive.google.com/drive/folders/${FOLDER}`, agent_roles: { perplexity: 'Market research', gemini: 'Technical research' }, document_format: 'Google Doc', completion_criteria: 'Two rounds', ...over }) + '\n```';
const completeJson = JSON.stringify({ type: 'research_complete', project: 'DeFi Scoring', completion: true, final_summary: 'Research successfully completed', final_deliverables: ['https://docs.google.com/document/d/1FinalDocAbCdEfGhIj/edit'] });

type AgentBehaviour = 'publish' | 'claim-only' | 'error' | 'silent';

interface Options {
  coordinator?: string[];
  /** Polls before each agent finishes. */
  slow?: { perplexity?: number; gemini?: number };
  behaviour?: { perplexity?: AgentBehaviour; gemini?: AgentBehaviour };
  userUrls?: boolean;
  repo?: LoopRepository;
  autoContinue?: boolean;
}

function setup(o: Options = {}) {
  const clock = new Clock();
  const world = new FakeChatWorld(clock);
  const drive = new FakeDrive(clock);
  const repo = o.repo ?? new MemoryLoopRepository();
  const coordinatorReplies = [...(o.coordinator ?? [configJson(), delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'Research the DeFi risk market.' }, { agent: 'gemini', prompt: 'Research the technical architecture.' }]), delegationJson('DFS-002', 2, [{ agent: 'perplexity', prompt: 'Competitors.' }, { agent: 'gemini', prompt: 'Risks.' }]), completeJson])];
  world.add(COORD, 'chatgpt', (): Scripted | undefined => {
    const text = coordinatorReplies.shift();
    return text === undefined ? undefined : { text, polls: 1 };
  });
  const agent = (name: 'perplexity' | 'gemini') => (text: string): Scripted => {
    const behaviour = o.behaviour?.[name] ?? 'publish';
    const polls = o.slow?.[name] ?? 2;
    if (behaviour === 'error') return { text: '', error: 'Something went wrong while generating the response.', polls };
    if (behaviour === 'silent') return { text: 'I am still thinking…', polls: 10_000 };
    const task = readTask(text);
    if (behaviour === 'claim-only') return { text: `I uploaded the document "${task.file}" to your Google Drive.`, polls };
    let file: ReturnType<FakeDrive['publish']> | undefined;
    return {
      text: '',
      polls,
      get onDone() {
        return () => {
          file = drive.publish(task.file);
          // The agent's reply is written once the document exists.
          const c = world.conv(name === 'perplexity' ? PPLX : GEM);
          c.messages.at(-1)!.text = `Findings for ${task.researchId}…\n${reportJson(task.researchId, name, file, task.assignmentId)}`;
        };
      },
    } as Scripted;
  };
  world.add(PPLX, 'perplexity', agent('perplexity'));
  world.add(GEM, 'gemini', agent('gemini'));
  const notices: string[] = [];
  const scheduled: number[] = [];
  const engine = new ResearchLoopEngine({ repo, chat: world, verifier: drive.verifier(), now: clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 }, notify: (_p, m) => notices.push(m), schedule: (ms) => scheduled.push(ms) });
  const run = async (id: string, steps = 1, ms = 1_000) => {
    let p: LoopProject | undefined;
    for (let i = 0; i < steps; i++) {
      clock.tick(ms);
      p = await engine.advance(id);
    }
    return p!;
  };
  const create = () =>
    engine.create({
      projectName: 'DeFi Scoring',
      coordinatorUrl: COORD,
      ...(o.userUrls && { perplexity: { url: PPLX }, gemini: { url: GEM }, driveFolder: FOLDER }),
      ...(o.autoContinue !== undefined && { autoContinue: o.autoContinue }),
    });
  return { clock, world, drive, repo, engine, run, create, notices, coordinatorReplies, scheduled };
}

/** Runs until a condition holds (or fails after `max` steps). */
async function until(s: ReturnType<typeof setup>, id: string, cond: (p: LoopProject) => boolean | Promise<boolean>, max = 60): Promise<LoopProject> {
  for (let i = 0; i < max; i++) {
    const p = await s.run(id);
    if (await cond(p)) return p;
  }
  const v = await s.engine.view(id);
  throw new Error(`condition not reached: ${v.project.status}/${v.project.phase} ${v.project.blockedReason ?? ''} ${v.assignments.map((a) => `${a.agent}:${a.status}:${a.error ?? ''}`).join(' | ')}`);
}

describe('research loop: initialisation (7.1)', () => {
  it('sends the setup message once, saves the configuration and asks to confirm coordinator URLs (1, 2)', async () => {
    const s = setup();
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const p = await until(s, p0.id, (x) => x.phase === 'confirming_config');
    const setupMsg = s.world.userTexts(COORD)[0]!;
    expect(setupMsg).toMatch(/research loop setup · ref bia-[0-9a-f]{12}/);
    expect(p.status).toBe('awaiting_user');
    expect(p.proposed).toMatchObject({ perplexityUrl: PPLX, geminiUrl: GEM, driveFolderId: FOLDER });
    expect(p.config.agents.perplexity.url).toBeUndefined();
    expect(p.config).toMatchObject({ documentFormat: 'Google Doc', completionCriteria: 'Two rounds', description: 'Score DeFi protocols' });
    expect(p.config.agents.gemini.role).toBe('Technical research');
    await expect(s.engine.initialize(p0.id)).rejects.toThrow(/already initialised/);

    s.scheduled.length = 0;
    const ok = await s.engine.confirmConfig(p0.id, true);
    // The session check is scheduled at once, not left for the one-minute alarm.
    expect(s.scheduled).toEqual([0]);
    expect(ok.config.agents.perplexity).toMatchObject({ url: PPLX, urlSource: 'coordinator' });
    expect(ok.config.driveFolderId).toBe(FOLDER);
    const ready = await until(s, p0.id, (x) => x.phase === 'requesting_next');
    expect(ready.sessionChecks.coordinator?.ok && ready.sessionChecks.perplexity?.ok && ready.sessionChecks.gemini?.ok).toBe(true);
    expect(s.world.submissions(COORD)).toHaveLength(1);
  });

  it('uses URLs the user typed instead of asking for them, and initialises only once', async () => {
    const s = setup({ userUrls: true, coordinator: [configJson({ perplexity_url: 'https://www.perplexity.ai/search/a-different-thread-999' }), delegationJson('DFS-001', 1, [{ agent: 'perplexity', prompt: 'P' }])] });
    const p0 = await s.create();
    expect(s.world.userTexts(COORD)).toHaveLength(0);
    await s.engine.initialize(p0.id);
    expect(s.world.userTexts(COORD)[0]).toContain(`Perplexity conversation (fixed, use exactly): ${PPLX}`);
    const p = await until(s, p0.id, (x) => x.phase === 'requesting_next' || x.phase === 'researching');
    expect(p.config.agents.perplexity.url).toBe(PPLX);
    expect(p.proposed).toBeUndefined();
    const v = await s.engine.view(p0.id);
    expect(v.events.some((e) => /another Perplexity conversation .* your configured one is kept/.test(e.message))).toBe(true);
    expect(s.world.userTexts(COORD).filter((t) => t.includes('research loop setup'))).toHaveLength(1);
  });

  it('persists the configuration and history in IndexedDB across restarts (3)', async () => {
    const db = () => openDatabase(`loop-${Math.random()}`);
    const handle = db();
    const repo = new IndexedDbLoopRepository(() => handle);
    const s = setup({ userUrls: true, repo });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const again = new IndexedDbLoopRepository(() => handle);
    const d = (await again.detail(p0.id))!;
    expect(d.project.config).toMatchObject({ coordinatorUrl: COORD, driveFolderId: FOLDER, agents: { perplexity: { url: PPLX }, gemini: { url: GEM } } });
    expect(d.project.initializedAt).toBeDefined();
    // Protocol v2 since #35: the first "Next" carries the briefing and a nonce, which the round keeps.
    const next = d.turns.find((t) => t.kind === 'next')!;
    expect(isNext(next.text)).toBe(true);
    expect(next.text).toContain(`[bia nonce ${d.rounds[0]!.protocolV2!.nonce}]`);
    expect(d.assignments).toHaveLength(2);
    expect(d.events.length).toBeGreaterThan(3);
  });

  it('stops before the loop when the Drive folder is inaccessible (F)', async () => {
    const s = setup({ userUrls: true });
    s.drive.folders.clear();
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const p = await until(s, p0.id, (x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/Google Drive: The Google Drive folder was not found/);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(0);
  });
});

describe('research loop: rounds (7.2–7.6)', () => {
  it('runs the whole loop: Next → both agents → Drive verified → Next → … → complete (acceptance)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const done = await until(s, p0.id, (x) => x.status === 'completed', 120);
    expect(done.phase).toBe('completed');
    expect(done.completion).toMatchObject({ summary: 'Research successfully completed', deliverables: ['https://docs.google.com/document/d/1FinalDocAbCdEfGhIj/edit'] });

    // The coordinator got: setup, Next, Next, Next — in its one conversation.
    const coord = s.world.userTexts(COORD);
    expect(coord.map((t) => (isNext(t) ? 'Next' : 'setup'))).toEqual(['setup', 'Next', 'Next', 'Next']);
    // Each agent got exactly its own prompt per round, in its configured conversation.
    const pp = s.world.userTexts(PPLX);
    const gg = s.world.userTexts(GEM);
    expect(pp).toHaveLength(2);
    expect(gg).toHaveLength(2);
    expect(pp[0]).toContain('Research the DeFi risk market.');
    expect(gg[0]).toContain('Research the technical architecture.');
    expect(pp[0]).not.toContain('technical architecture');
    expect(pp[1]).toMatch(/\[Research task DFS-002 · assignment DFS-002-A1 · round 2 · Perplexity/);
    // No other conversation was ever opened.
    expect(new Set(s.world.calls.map((c) => c.url))).toEqual(new Set([COORD, PPLX, GEM]));

    const v = await s.engine.view(p0.id);
    expect(v.rounds.map((r) => [r.researchId ?? null, r.state])).toEqual([
      ['DFS-001', 'completed'],
      ['DFS-002', 'completed'],
      [null, 'final'],
    ]);
    expect(v.assignments).toHaveLength(4);
    for (const a of v.assignments) {
      expect(a.status).toBe('completed');
      expect(a.artifact).toMatchObject({ method: 'drive_api', name: a.expectedFile });
      expect(a.artifact!.fileId).toMatch(/^1DocFile/);
      expect(a.artifact!.webViewLink).toBe(`https://docs.google.com/document/d/${a.artifact!.fileId}/edit`);
      expect(a.artifact!.modifiedTime).toBeTruthy();
      expect(a.report?.fileId).toBe(a.artifact!.fileId);
      expect(a.submittedAt && a.researchDoneAt && a.completedAt).toBeTruthy();
    }
    // Every submitted prompt and coordinator reply is stored.
    expect(v.turns.filter((t) => t.state === 'replied')).toHaveLength(4 + 4);
    expect(v.rounds[0]!.coordinatorReply).toContain('DFS-001');
  });

  it('dispatches to both agents before either finishes, and waits for the slower one (8, 9, 14, A)', async () => {
    const s = setup({ userUrls: true, slow: { perplexity: 2, gemini: 12 } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.run(p0.id, 2);
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);

    const fast = await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.find((a) => a.agent === 'perplexity')!.status === 'completed');
    const v = await s.engine.view(fast.id);
    expect(v.assignments.find((a) => a.agent === 'gemini')!.status).toMatch(/research_in_progress|prompt_submitted/);
    expect(v.nextAction).toBe('Waiting for research.');
    // The barrier holds: still one "Next".
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    await expect(s.engine.requestNext(p0.id)).rejects.toThrow(/Gemini \(DFS-001\) still has no verified document/);

    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
    const after = await s.engine.view(p0.id);
    expect(after.assignments.filter((a) => a.roundId === after.rounds[0]!.id).every((a) => a.status === 'completed')).toBe(true);
  });

  it('asks for a correction once on a malformed delegation, then waits; nothing is dispatched (D, 19)', async () => {
    const s = setup({ userUrls: true, coordinator: [configJson(), 'Let me think about the next steps for DeFi.', 'Still no JSON here.'] });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const p = await until(s, p0.id, (x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/could not be used: The reply contains no research_assignments/);
    const coord = s.world.userTexts(COORD);
    expect(coord).toHaveLength(3);
    expect(coord[2]).toMatch(/Your last reply could not be used/);
    expect(s.world.userTexts(PPLX)).toHaveLength(0);
    expect(s.world.userTexts(GEM)).toHaveLength(0);
    const v = await s.engine.view(p0.id);
    expect(v.rounds[0]!.state).toBe('rejected');
    expect(v.assignments).toHaveLength(0);
  });

  it('does not count a document the agent only claims to have uploaded (G, 20)', async () => {
    const s = setup({ userUrls: true, behaviour: { gemini: 'claim-only' } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'waiting_for_publication'));
    // Keep checking for a while: the document never appears, so the round never advances.
    await s.run(p0.id, 30, 5_000);
    let v = await s.engine.view(p0.id);
    const gem = v.assignments.find((a) => a.agent === 'gemini')!;
    expect(gem.artifact).toBeUndefined();
    expect(gem.status).toBe('waiting_for_publication');
    expect(gem.verification.attempts).toBeGreaterThan(3);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    expect(v.drive).toMatchObject({ expected: 2, verified: 1, missing: ['DFS-001-Gemini-Research'] });

    // After the publication timeout the user is told; the round still does not advance.
    s.clock.tick(31 * 60_000);
    await s.run(p0.id);
    v = await s.engine.view(p0.id);
    expect(v.assignments.find((a) => a.agent === 'gemini')!.status).toBe('timed_out');
    expect(s.notices.some((n) => /document not verified/.test(n))).toBe(true);

    // The user asks Gemini to publish; this time it does.
    s.world.conv(GEM).respond = (text) => {
      const f = s.drive.publish('DFS-001-Gemini-Research');
      return { text: `Done.\n${reportJson('DFS-001', 'gemini', f, 'DFS-001-A2')}`, polls: 1, ...(text && {}) };
    };
    await s.engine.requestPublication(gem.id);
    expect(s.world.userTexts(GEM).at(-1)).toMatch(/could not be found in Google Drive/);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
  });

  it('matches documents to the research id and agent, never an older or misplaced one (10–13)', async () => {
    const s = setup({ userUrls: true, behaviour: { perplexity: 'claim-only', gemini: 'claim-only' } });
    const p0 = await s.create();
    // An older document with the right name, and a new one in another folder.
    s.drive.publish('DFS-001-Perplexity-Research', { modified: s.clock.now() - 3_600_000 });
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.filter((a) => a.status === 'waiting_for_publication').length === 2);
    s.drive.publish('DFS-001-Perplexity-Research', { folder: '1SomeOtherFolderAbCdEf' });
    s.drive.publish('DFS-001-Gemini-Research', { trashed: true });
    s.drive.publish('DFS-000-Gemini-Research');
    await s.run(p0.id, 10, 5_000);
    let v = await s.engine.view(p0.id);
    expect(v.assignments.every((a) => !a.artifact)).toBe(true);

    const good = s.drive.publish('Gemini findings DFS-001 (final)');
    await s.engine.verifyNow(p0.id);
    v = await s.engine.view(p0.id);
    const gem = v.assignments.find((a) => a.agent === 'gemini')!;
    expect(gem.artifact?.fileId).toBe(good.id);
    expect(v.assignments.find((a) => a.agent === 'perplexity')!.artifact).toBeUndefined();
  });

  it('checks the reported file id in Drive and rejects a reported file in the wrong folder', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    const elsewhere = s.drive.publish('DFS-001-Gemini-Research', { folder: '1SomeOtherFolderAbCdEf' });
    s.world.conv(GEM).respond = () => ({ text: reportJson('DFS-001', 'gemini', elsewhere, 'DFS-001-A2'), polls: 1 });
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.verification.attempts > 0));
    const v = await s.engine.view(p0.id);
    const gem = v.assignments.find((a) => a.agent === 'gemini')!;
    // M03: a reported file outside the folder is never accepted in place: the owner gets a reconciliation hold.
    expect(gem.status).toBe('manual_intervention');
    expect(gem.artifact).toBeUndefined();
    expect(gem.deliveryHold).toMatchObject({ kind: 'misplaced', misplaced: { fileName: 'DFS-001-Gemini-Research' } });
    expect(gem.deliveryHold!.instructions).toMatch(/^Move file 'DFS-001-Gemini-Research' into folder '.+' in Google Drive/);
  });

  it('stops dispatching when the coordinator declares completion, and preserves history (16)', async () => {
    const s = setup({ userUrls: true, coordinator: [configJson(), completeJson] });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const p = await until(s, p0.id, (x) => x.status === 'completed');
    expect(p.completion?.summary).toBe('Research successfully completed');
    await s.run(p0.id, 5);
    expect(s.world.submissions()).toHaveLength(2);
    await expect(s.engine.requestNext(p0.id)).rejects.toThrow(/completed/);
  });

  it('with automatic continuation off, waits for "Request Next" after each verified round (15)', async () => {
    const s = setup({ userUrls: true, autoContinue: false });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    const ready = await until(s, p0.id, (x) => x.phase === 'ready');
    expect(ready.status).toBe('awaiting_user');
    await s.engine.start(p0.id);
    await until(s, p0.id, (x) => x.phase === 'ready' && !!x.currentRoundId);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    await s.engine.requestNext(p0.id);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(2);
  });
});

describe('research loop: failures and recovery (7.8)', () => {
  it('an agent error marks only that agent failed; a retry of an answered prompt needs confirmation (C)', async () => {
    const s = setup({ userUrls: true, behaviour: { perplexity: 'error' } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'perplexity' && a.status === 'failed'));
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'completed'));
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    await expect(s.engine.retryAgent(p0.id, 'perplexity')).rejects.toThrow(/Confirm to send it again/);
    s.world.conv(PPLX).blocker = undefined;
    s.world.conv(PPLX).respond = (text) => {
      const t = readTask(text);
      const f = s.drive.publish(t.file);
      return { text: reportJson(t.researchId, 'perplexity', f), polls: 1 };
    };
    await s.engine.retryAgent(p0.id, 'perplexity', { confirmDuplicate: true });
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
    const sent = s.world.userTexts(PPLX);
    expect(sent).toHaveLength(2);
    // The resend is the same request with a fresh marker, so the two can be told apart.
    expect(sent[1]!.replace(/bia-[0-9a-f]{12}/, 'M')).toBe(sent[0]!.replace(/bia-[0-9a-f]{12}/, 'M'));
    expect(sent[1]!.match(/bia-[0-9a-f]{12}/)![0]).not.toBe(sent[0]!.match(/bia-[0-9a-f]{12}/)![0]);
  });

  it('a signed-out agent holds the loop for the user; the other agent\'s work is kept, nothing is retyped (#66)', async () => {
    const s = setup({ userUrls: true });
    s.world.conv(GEM).blocker = { kind: 'login', message: 'You are signed out of this site. Sign in, then resume.' };
    const p0 = await s.create();
    s.world.conv(GEM).blocker = undefined;
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    s.world.conv(GEM).blocker = { kind: 'login', message: 'You are signed out of this site. Sign in, then resume.' };
    // Before #66 the loop kept running past a signed-out required agent; it now waits for the owner.
    const held = await until(s, p0.id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Gemini is signed out/);
    const v = await s.engine.view(p0.id);
    const gem = v.assignments.find((a) => a.agent === 'gemini')!;
    expect(gem.status).toBe('auth_required');
    s.world.conv(GEM).blocker = undefined;
    await s.engine.retryAgent(p0.id, 'gemini');
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
    // Each agent got its prompt exactly once.
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);
  });

  it('pauses when the coordinator conversation changes unexpectedly (E)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    s.world.conv(COORD).redirectTo = 'https://chatgpt.com/';
    const p = await until(s, p0.id, (x) => x.status === 'paused');
    expect(p.blockedReason).toMatch(/not the configured conversation/);
    const nexts = s.world.userTexts(COORD).filter(isNext).length;
    await s.run(p0.id, 5);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(nexts);
    s.world.conv(COORD).redirectTo = undefined;
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === nexts + 1);
  });

  it('after a restart mid-send, finds the message in the conversation instead of sending it again (17, 18, H)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    // Simulate a crash right after Gemini's prompt went out but before it was recorded as sent.
    const repo = s.repo as MemoryLoopRepository;
    const gemTurn = [...repo.turns.values()].find((t) => t.session === 'gemini' && t.kind === 'research')!;
    if (gemTurn.state === 'pending') {
      s.world.conv(GEM).messages.push({ role: 'user', text: gemTurn.text });
      s.world.conv(GEM).pending = { ...s.world.conv(GEM).respond(gemTurn.text, s.world.conv(GEM))!, left: 2 };
    }
    gemTurn.state = 'submitting';
    gemTurn.baseline = { userCount: 0, assistantCount: 0 };
    repo.turns.set(gemTurn.id, gemTurn);

    // A fresh engine: the service worker restarted.
    const engine2 = new ResearchLoopEngine({ repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000 } });
    await engine2.recover();
    for (let i = 0; i < 40 && s.world.userTexts(COORD).filter(isNext).length < 2; i++) {
      s.clock.tick(1_000);
      await engine2.advance(p0.id);
    }
    expect(s.world.userTexts(GEM)).toHaveLength(1);
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(2);
    const v = await engine2.view(p0.id);
    expect(v.events.some((e) => /interrupted message is in the conversation; it is not sent again/.test(e.message))).toBe(true);
  });

  it('after a restart mid-send with no trace on the page, waits for the user instead of resending (17)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const repo = s.repo as MemoryLoopRepository;
    const turn = [...repo.turns.values()].find((t) => t.session === 'perplexity' && t.kind === 'research')!;
    // Pretend it was only recorded (write-ahead), the page shows nothing.
    s.world.conv(PPLX).messages = [];
    s.world.conv(PPLX).pending = undefined;
    repo.turns.set(turn.id, { ...turn, state: 'submitting', baseline: { userCount: 0, assistantCount: 0 } });
    await s.run(p0.id, 3);
    const v = await s.engine.view(p0.id);
    expect(v.turns.find((t) => t.id === turn.id)!.state).toBe('uncertain');
    expect(v.assignments.find((a) => a.agent === 'perplexity')!.status).toBe('manual_intervention');
    expect(s.world.userTexts(PPLX)).toHaveLength(0);
    await expect(s.engine.retryAgent(p0.id, 'perplexity')).rejects.toThrow(/may already have received/);
    await s.engine.resolveUncertain(turn.id, false);
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
  });

  it('an unclear Send click is checked against the page and never repeated automatically (17)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    s.world.conv(PPLX).unclearSubmit = true;
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.run(p0.id, 5);
    const v = await s.engine.view(p0.id);
    const pp = v.assignments.find((a) => a.agent === 'perplexity')!;
    expect(pp.status).toBe('manual_intervention');
    expect(s.world.submissions(PPLX)).toHaveLength(1);
    await s.run(p0.id, 5);
    expect(s.world.submissions(PPLX)).toHaveLength(1);
  });

  it('a prompt that cannot be typed completely is never sent (6, 7)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    s.world.conv(GEM).failTyping = true;
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'failed'));
    expect(s.world.submissions(GEM)).toHaveLength(0);
    expect(s.world.calls.filter((c) => c.op === 'insert' && c.url === GEM)).toHaveLength(3);
    s.world.conv(GEM).failTyping = false;
    await s.engine.retryAgent(p0.id, 'gemini');
    expect(s.world.submissions(GEM)).toHaveLength(1);
  });

  it('pause sends nothing new; resume continues; stop is final', async () => {
    const s = setup({ userUrls: true, slow: { perplexity: 4, gemini: 4 } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.engine.pause(p0.id);
    const before = s.world.submissions().length;
    await s.run(p0.id, 20);
    expect(s.world.submissions().length).toBe(before);
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
    await s.engine.stop(p0.id);
    const n = s.world.submissions().length;
    await s.run(p0.id, 10);
    expect(s.world.submissions().length).toBe(n);
    const v = await s.engine.view(p0.id);
    expect(v.project.status).toBe('stopped');
    expect(v.events.some((e) => /Stopped by you/.test(e.message))).toBe(true);
  });

  it('a Drive sign-in problem stops advancement and asks the user (F)', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    s.drive.authError = true;
    const p = await until(s, p0.id, (x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/Connect Google Drive/);
    s.drive.authError = false;
    expect((await s.engine.verifyNow(p0.id)).status).toBe('awaiting_user');
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter(isNext).length === 2);
  });

  it('the user can confirm a document the extension cannot read; it is recorded as user-attested', async () => {
    const s = setup({ userUrls: true, behaviour: { gemini: 'claim-only' } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'waiting_for_publication'));
    const gem = (await s.engine.view(p0.id)).assignments.find((a) => a.agent === 'gemini')!;
    await expect(s.engine.attestPublication(gem.id, 'not a link')).rejects.toThrow(/Paste the Google Docs/);
    await s.engine.attestPublication(gem.id, 'https://docs.google.com/document/d/1SharedDocAbCdEfGhIj/edit');
    const v = await s.engine.view(p0.id);
    expect(v.assignments.find((a) => a.id === gem.id)!.artifact).toMatchObject({ method: 'user_attested', content: 'not_checked', fileId: '1SharedDocAbCdEfGhIj' });
  });

  it('refuses to change a conversation that still has a message outstanding', async () => {
    const s = setup({ userUrls: true, slow: { gemini: 50 } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, () => s.world.userTexts(GEM).length === 1);
    await s.engine.pause(p0.id);
    await expect(s.engine.updateConfig(p0.id, { projectName: 'DeFi Scoring', coordinatorUrl: COORD, gemini: { url: 'https://gemini.google.com/app/another000thread' } })).rejects.toThrow(/still outstanding/);
  });
});


describe('save-time session opening (#66)', () => {
  it('opens configured tabs without submitting any messages or starting the loop', async () => {
    const s = setup();
    const p = await s.engine.create({ projectName: 'Synthetic project', coordinatorUrl: COORD, perplexity: { url: PPLX }, gemini: { url: GEM }, autoOpenOnSave: true });
    expect(Object.keys(p.tabs).sort()).toEqual(['coordinator', 'gemini', 'perplexity']);
    expect(p.status).toBe('draft');
    expect(p.tabOpenWarning).toBeUndefined();
    for (const url of [COORD, PPLX, GEM]) expect(s.world.userTexts(url)).toHaveLength(0);
    expect((await s.repo.getProject(p.id))?.tabs).toEqual(p.tabs);
  });
  it('does not open tabs by default', async () => {
    const s = setup({ userUrls: true });
    const p = await s.create();
    expect(p.tabs).toEqual({});
  });
  it('refuses overlapping project conversations before saving or opening anything', async () => {
    const s = setup();
    await s.create();
    // Since #43 the overlap is refused at save time (it used to be saved with a tab warning).
    await expect(s.engine.create({ projectName: 'Other synthetic project', coordinatorUrl: COORD, autoOpenOnSave: true })).rejects.toThrow(/already used/);
    expect(await s.repo.listProjects()).toHaveLength(1);
    expect(s.world.calls.filter((c) => c.op === 'open')).toEqual([]);
  });
});
