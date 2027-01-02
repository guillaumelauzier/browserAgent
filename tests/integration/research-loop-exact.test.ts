/**
 * Exact mode end to end on fakes (P0 "Exact Continuous Research Loop"):
 * 1 ChatGPT coordinator + 4 Perplexity + 4 Gemini researchers. Synthetic only;
 * fixture-certified, live NOT executed.
 */
import { describe, expect, it, vi } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import type { ChatInspection } from '../../src/shared/types/messages';
import { ExactLoop, EXACT_PAGE_SETTLE, type ExactHost } from '../../src/research/loop/exactLoop';
import type { ChatTurn, LoopRound, LoopProject } from '../../src/research/loop/types';
import { chatgptUrl } from '../orchestrationFixtures';
import { LABELS, exactLoop, promptOf, waveReply } from './exactHarness';

const order = (h: Awaited<ReturnType<typeof exactLoop>>) => h.rp.researchers.map((r) => r.conversationUrl!);

describe('exact loop: full wave', () => {
  it('adopts an initially streaming answer in place after restart and dispatches eight exact prompts once', async () => {
    const h = await exactLoop({ waves: 1 });
    const chat = h.world.conv(h.coord);
    chat.messages[1]!.text = 'Partial answer';
    const original = h.world.inspect.bind(h.world);
    let streaming = true;
    vi.spyOn(h.world, 'inspect').mockImplementation(async (tab) => {
      const read = await original(tab);
      return read.url === h.coord ? { ...read, generating: streaming } : read;
    });
    await h.engine.start(h.id);
    await h.until(async () => (await h.repo.detail(h.id))!.turns.some((t) => t.kind === 'adopt' && t.state === 'submitted'));
    expect(h.typed()).toEqual([]);
    h.restart();
    streaming = false;
    chat.messages[1]!.text = waveReply(1);
    chat.lastChange = h.clock.now();
    await h.until(() => h.submitted().length === 8);
    expect(h.submitted().map(({ text }) => text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).']);
  });

  it('holds after restart when the adopted owner prompt was edited beyond its preview', async () => {
    const h = await exactLoop({ waves: 1 });
    const chat = h.world.conv(h.coord);
    const prefix = 'Synthetic owner instructions. '.repeat(30);
    chat.messages[0]!.text = prefix + 'First request';
    await h.engine.start(h.id);
    await h.until(async () => (await h.repo.detail(h.id))!.turns.some((t) => t.kind === 'adopt' && t.state === 'submitted'));
    h.restart();
    chat.messages[0]!.text = prefix + 'Different request';
    chat.lastChange = h.clock.now();
    await h.until((p) => p.status === 'awaiting_user' && /COORDINATOR_REPLY_UNBOUND/.test(p.blockedReason ?? ''));
    expect(h.typed()).toEqual([]);
    expect(h.submitted()).toEqual([]);
  });

  it('reads the latest reply, submits all eight exact prompts once in order, verifies Drive independently, sends exactly "Next", then runs the second wave', async () => {
    const h = await exactLoop({ waves: 2 });
    await h.engine.start(h.id);
    // Wave 1 dispatch: P01…P04 then G01…G04, each the exact prompt, each once.
    await h.until(() => h.submitted().length >= 8);
    const wave1 = h.submitted().slice(0, 8);
    expect(wave1.map((s) => s.url)).toEqual(order(h));
    expect(wave1.map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    // Nothing was typed into the coordinator to start: the latest reply was read.
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).']);

    // Wave 2 after exactly "Next".
    await h.until(() => h.submitted().length >= 17);
    const all = h.submitted();
    expect(all[8]).toEqual({ url: h.world.conv(h.coord).url, text: 'Next' });
    expect(all.slice(9, 17).map((s) => s.url)).toEqual(order(h));
    expect(all.slice(9, 17).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));

    // "Next" only after every wave-1 document was verified in Drive (and found in the register).
    const v1 = await h.engine.view(h.id);
    const firstWave = v1.assignments.filter((a) => a.round === 1);
    expect(firstWave).toHaveLength(8);
    for (const a of firstWave) {
      expect(a.status).toBe('completed');
      expect(a.artifact?.method).toBe('drive_api');
      expect(a.exact?.attribution).toBe('researcher_folder');
      expect(a.exact?.submitVerified?.via).toBe('page');
      expect(a.completedAt!).toBeLessThanOrEqual(h.nextAt[0]!);
      expect(a.expectedFile).toBe('');
      expect(a.exact?.expectedFile).toBeUndefined();
    }

    // Wave 3: "Next" again, then a reply without prompts pauses for the owner; nothing is corrected.
    const p = await h.until((x) => x.status === 'awaiting_user' && /no research prompt/i.test(x.blockedReason ?? ''));
    expect(p.blockedReason).toMatch(/Nothing was dispatched and nothing was typed/);
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).', 'Next', 'Next']);

    // Every text typed anywhere is a coordinator prompt or "Next": no briefing, nonce, wrapper, marker or correction.
    const allowed = new Set(['Next', ...[1, 2].flatMap((w) => LABELS.map((_, i) => promptOf(w, i)))]);
    for (const t of h.typed()) expect(allowed.has(t.text)).toBe(true);
    for (const t of h.typed()) expect(t.text).not.toMatch(/bia-|nonce|Browser Agent|research_delegation|bia\.assignments|delivery_receipt/);
    // Each prompt was submitted exactly once.
    const counts = new Map<string, number>();
    for (const s of h.submitted()) counts.set(`${s.url}|${s.text}`, (counts.get(`${s.url}|${s.text}`) ?? 0) + 1);
    for (const [k, n] of counts) if (!k.endsWith('|Next')) expect(n).toBe(1);
  });

  it('holds all sends on Drive denial, checks recovery without sending, then resumes all eight prompts once', async () => {
    const h = await exactLoop({ waves: 1 });
    const check = vi.spyOn(h.deps.verifier, 'checkFolder');
    // Keep the synthetic denial until the owner has explicitly fixed access.
    check.mockResolvedValue({ ok: false, reason: 'denied', message: 'Synthetic Drive denied.' });
    expect((await h.engine.view(h.id)).drive.folderId).toBe(h.rp.drive.folderId);
    await h.engine.start(h.id);
    await h.until((p) => p.status === 'awaiting_user' && /Synthetic Drive denied/.test(p.blockedReason ?? ''));
    expect(check).toHaveBeenCalledWith(h.rp.drive.folderId, true);
    expect(h.typed()).toEqual([]);
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow(/Synthetic Drive denied/);
    expect(h.typed()).toEqual([]);
    check.mockRestore();
    await h.engine.verifyNow(h.id);
    expect((await h.engine.view(h.id)).project.status).toBe('awaiting_user');
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 8, 300);
    const wave = h.submitted().filter((x) => x.url !== h.coord);
    expect(wave.map((x) => x.url)).toEqual(order(h));
    expect(wave.map((x) => x.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    expect((await h.engine.view(h.id)).assignments.filter((a) => a.artifact?.method === 'drive_api')).toHaveLength(8);
  });

  it('does not mistake folder metadata for listing access, then recovers all eight deliveries', async () => {
    const h = await exactLoop({ waves: 1 });
    const original = h.drive.listFolder.bind(h.drive);
    const list = vi.spyOn(h.drive, 'listFolder').mockImplementation(async (id, after) => {
      if (id === h.rp.drive.folderId) throw new AgentError('DATA_SOURCE_ERROR', 'Synthetic private provider details', false, { status: 403, reason: 'insufficientPermissions' });
      return original(id, after);
    });
    await h.engine.start(h.id);
    await h.until((p) => p.status === 'awaiting_user' && /did not grant the required Drive read permissions/.test(p.blockedReason ?? ''));
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow(/required Drive read permissions/);
    expect(h.typed()).toEqual([]);
    expect((await h.engine.view(h.id)).project.blockedReason).not.toContain('Synthetic private');
    list.mockRestore();
    await h.engine.verifyNow(h.id);
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 8, 300);
    expect(h.submitted().slice(0, 8)).toEqual(order(h).map((url, i) => ({ url, text: promptOf(1, i) })));
  });

  it('refuses a destination whose researcher folders cannot be listed, as the dispatch would', async () => {
    const h = await exactLoop({ waves: 1 });
    const original = h.drive.listFolder.bind(h.drive);
    const list = vi.spyOn(h.drive, 'listFolder').mockImplementation(async (id, after) => {
      if (id !== h.rp.drive.folderId) throw new AgentError('DATA_SOURCE_ERROR', 'Synthetic private provider details', false, { status: 403, reason: 'insufficientFilePermissions' });
      return original(id, after);
    });
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow(/cannot be read \(permission denied\)/);
    list.mockRestore();
    // A separately configured submission folder outside the root cannot be listed.
    const elsewhere = h.drive.folder('fixtureElsewhere');
    const outside = h.drive.folder('fixtureOutside', elsewhere);
    h.deps.exactScope = async () => ({ ...h.folders, [h.rp.researchers[0]!.id]: outside });
    h.restart();
    const asked = vi.spyOn(h.drive, 'listFolder');
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow(/outside the authorized project folder/);
    expect(asked.mock.calls.map(([id]) => id)).not.toContain(outside);
    expect(h.typed()).toEqual([]);
  });

  it('keeps a held rollover, its cancellation and the Drive hold across worker restarts, then sends each prompt once', async () => {
    const h = await exactLoop({ waves: 1, masterPrompt: 'Owner master prompt (synthetic).' });
    const check = vi.spyOn(h.deps.verifier, 'checkFolder').mockResolvedValue({ ok: false, reason: 'denied', message: 'Synthetic Drive denied.' });
    await h.engine.start(h.id);
    await h.until((p) => p.status === 'awaiting_user');
    await h.engine.rolloverBegin(h.id);
    h.restart();
    await expect(h.engine.resume(h.id)).rejects.toThrow(/Finish or cancel the coordinator rollover/);
    h.restart();
    await h.engine.rolloverRollback(h.id);
    h.restart();
    expect((await h.engine.view(h.id)).project.blockedReason).toContain('Synthetic Drive denied');
    expect(h.typed()).toEqual([]);
    check.mockRestore();
    await h.engine.verifyNow(h.id);
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    h.restart();
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 8, 300);
    expect(h.submitted().filter((x) => x.url !== h.coord)).toEqual(order(h).map((url, i) => ({ url, text: promptOf(1, i) })));
  });

  it('keeps the old coordinator and Drive hold when a pre-wave rollover is cancelled', async () => {
    const h = await exactLoop({ waves: 1, masterPrompt: 'Owner master prompt (synthetic).' });
    const reconcile = vi.fn(async () => undefined);
    h.deps.sessionTabs = { afterSave: async () => undefined, reconcile };
    const check = vi.spyOn(h.deps.verifier, 'checkFolder').mockResolvedValue({ ok: false, reason: 'denied', message: 'Synthetic Drive denied.' });
    await h.engine.start(h.id);
    await h.until(p => p.status === 'awaiting_user' && /Synthetic Drive denied/.test(p.blockedReason ?? ''));
    await h.engine.rolloverBegin(h.id);
    await expect(h.engine.resume(h.id)).rejects.toThrow(/Finish or cancel the coordinator rollover/);
    expect(h.typed()).toEqual([]);
    await h.engine.rolloverRollback(h.id);
    expect(reconcile).toHaveBeenCalled();
    expect((await h.engine.view(h.id)).project.config.coordinatorUrl).toBe(h.coord);
    expect((await h.engine.view(h.id)).project.blockedReason).toContain('Synthetic Drive denied');
    expect(h.typed()).toEqual([]);
    check.mockRestore();
    await h.engine.verifyNow(h.id);
    await h.engine.resume(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter(a => a.status === 'completed').length === 8, 300);
    expect(h.submitted().slice(0, 8)).toEqual(order(h).map((url, i) => ({ url, text: promptOf(1, i) })));
  });

  it('recovers a transient pre-click refusal and delivers all eight verbatim without duplicate sends', async () => {
    const h = await exactLoop({ waves: 1 });
    const original = h.world.submit.bind(h.world);
    const firstPrompt = promptOf(1, 0);
    let refused = 0;
    vi.spyOn(h.world, 'submit').mockImplementation(async (tab, platform, text) => {
      if (text === firstPrompt && refused++ === 0) throw new AgentError('TARGET_NOT_INTERACTABLE', 'The Send button is disabled.');
      return original(tab, platform, text);
    });
    await h.engine.start(h.id);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    expect(refused).toBe(2);
    expect(h.submitted().slice(0, 8)).toEqual(order(h).map((url, i) => ({ url, text: promptOf(1, i) })));
    expect(h.world.userTexts(h.coord)).toEqual(['Owner master prompt (synthetic).', 'Next']);
    const v = await h.engine.view(h.id);
    expect(v.assignments.filter((a) => a.round === 1 && a.status === 'completed' && a.artifact?.method === 'drive_api')).toHaveLength(8);
  });

  it('never sends "Next" while a document is missing (premature Next prevented)', async () => {
    const h = await exactLoop({ waves: 2 });
    // Gemini 04 finishes but never publishes.
    const last = h.rp.researchers.at(-1)!;
    h.convs.get(last.id)!.respond = () => ({ text: 'Done, but nothing published.', polls: 2 });
    await h.engine.start(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 7, 300);
    for (let i = 0; i < 40; i++) await h.step();
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    const v = await h.engine.view(h.id);
    expect(v.assignments.find((a) => a.exact?.researcherId === last.id)?.status).toMatch(/waiting_for_publication|timed_out/);
    // No follow-up was typed into the researcher.
    expect(h.world.userTexts(last.conversationUrl!)).toEqual([promptOf(1, 7)]);
  });

  it('holds only the prompt that cannot be mapped; the others proceed; the owner assigns it, then "Next"', async () => {
    const labels = [...LABELS];
    labels[6] = 'Unnamed researcher';
    const h = await exactLoop({ waves: 1, reply: (w) => waveReply(w, labels) });
    await h.engine.start(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.status === 'completed').length === 7, 300);
    for (let i = 0; i < 10; i++) await h.step();
    let v = await h.engine.view(h.id);
    const held = v.assignments.find((a) => a.exact?.hold)!;
    expect(held.exact!.hold!.kind).toBe('mapping');
    expect(held.prompt).toBe(promptOf(1, 6));
    expect(h.submitted()).toHaveLength(7);
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    const g3 = h.rp.researchers.filter((r) => r.provider === 'gemini')[2]!;
    await h.engine.exactResolve(held.id, { kind: 'assign', researcherId: g3.id });
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    expect(h.world.userTexts(g3.conversationUrl!)).toEqual([promptOf(1, 6)]);
    v = await h.engine.view(h.id);
    expect(v.assignments.filter((a) => a.round === 1).every((a) => a.status === 'completed')).toBe(true);
  });

  it('holds ambiguous root-folder attribution for the owner, who picks the document (checked in Drive)', async () => {
    const h = await exactLoop({ waves: 1, ownFolders: false });
    await h.engine.start(h.id);
    await h.until(async () => (await h.engine.view(h.id)).assignments.some((a) => a.exact?.hold?.kind === 'attribution'), 300);
    let v = await h.engine.view(h.id);
    const a = v.assignments.find((x) => x.exact?.hold?.kind === 'attribution')!;
    expect(a.exact!.hold!.candidates!.length).toBeGreaterThan(1);
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    // The owner picks a candidate that was created after this prompt was submitted.
    const pick = a.exact!.hold!.candidates!.find((c) => c.name.startsWith(`Report ${a.exact!.researcherLabel!.replace(/(\D+)(\d)$/, '$1 0$2').replace('  ', ' ')}`)) ?? a.exact!.hold!.candidates![0]!;
    await h.engine.exactResolve(a.id, { kind: 'pick', fileId: pick.id });
    v = await h.engine.view(h.id);
    const done = v.assignments.find((x) => x.id === a.id)!;
    expect(done.status).toBe('completed');
    expect(done.exact!.attribution).toBe('owner_pick');
    expect(done.artifact!.method).toBe('drive_api');
    // A file already counted cannot be picked twice.
    const other = v.assignments.find((x) => x.exact?.hold?.kind === 'attribution' && x.id !== a.id);
    if (other) await expect(h.engine.exactResolve(other.id, { kind: 'pick', fileId: pick.id })).rejects.toThrow(/already counts/);
  });

  it('re-checks the other held documents after each pick: the last one needs no pick, then "Next"', async () => {
    const h = await exactLoop({ waves: 1, ownFolders: false });
    await h.engine.start(h.id);
    await h.until(async () => {
      const open = (await h.engine.view(h.id)).assignments.filter((a) => a.exact && a.status !== 'completed');
      return open.length > 0 && open.every((a) => a.exact!.hold?.kind === 'attribution');
    }, 300);
    let picks = 0;
    for (;;) {
      const v = await h.engine.view(h.id);
      const held = v.assignments.find((x) => x.exact?.hold?.kind === 'attribution');
      if (!held) break;
      const own = held.exact!.hold!.candidates!.find((c) => c.name.includes(held.exact!.researcherLabel!.split(' ').pop()!.padStart(2, '0')) && c.name.toLowerCase().includes(held.exact!.researcherLabel!.split(' ')[0]!.toLowerCase()));
      await h.engine.exactResolve(held.id, { kind: 'pick', fileId: (own ?? held.exact!.hold!.candidates![0]!).id });
      picks += 1;
    }
    const wave = (await h.repo.detail(h.id))!.assignments.filter((a) => a.exact);
    expect(wave.length).toBe(8);
    expect(wave.every((a) => a.status === 'completed')).toBe(true);
    expect(picks).toBeLessThan(wave.length);
    expect(wave.filter((a) => a.exact!.attribution === 'root_time_window').length).toBeGreaterThan(0);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
  });

  it('resumes after a worker restart mid-dispatch without submitting any prompt twice', async () => {
    const h = await exactLoop({ waves: 1 });
    await h.engine.start(h.id);
    await h.until(() => h.submitted().length >= 3);
    // Crash right after Send of the third prompt, before its outcome was saved: the turn is back in `submitting`.
    const v = await h.engine.view(h.id);
    const third = v.turns.find((t) => t.kind === 'research' && t.text === promptOf(1, 2))!;
    await h.repo.putTurn({ ...third, state: 'submitting' });
    h.restart();
    await h.engine.recover();
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const counts = new Map<string, number>();
    for (const s of h.submitted().filter((x) => x.text !== 'Next')) counts.set(s.text, (counts.get(s.text) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    expect(counts.size).toBe(8);
  });

  it('pauses (never types a correction) when the reply cannot be read, then re-reads the latest reply on request', async () => {
    const h = await exactLoop({ waves: 1, reply: (w) => (w === 1 ? 'Thinking about it… no prompts yet.' : waveReply(w)) });
    await h.engine.start(h.id);
    const p = await h.until((x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/no research prompt/i);
    expect(h.typed()).toEqual([]);
    // The owner gets the coordinator to write the prompts (here: the reply is replaced) and asks to read again.
    h.world.conv(h.coord).messages.push({ role: 'user', text: 'Owner follow-up (synthetic).' }, { role: 'assistant', text: waveReply(1) });
    await h.engine.retryCoordinator(h.id);
    await h.until(() => h.submitted().length >= 8, 300);
    expect(h.typed().map((t) => t.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
  });

  it('holds (never resends) when the conversation does not show the exact prompt after Send', async () => {
    const h = await exactLoop({ waves: 1 });
    const p2 = h.rp.researchers[1]!;
    const conv = h.convs.get(p2.id)!;
    const original = conv.respond;
    conv.respond = (text, c) => {
      c.messages.at(-1)!.text = 'A different message';
      return original(text, c);
    };
    await h.engine.start(h.id);
    const p = await h.until((x) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/does not match the prompt/);
    // P01 and P02 went out; P03 waits behind the hold (sequential), and P02 is never typed again.
    expect(h.submitted().map((s) => s.url)).toEqual([h.rp.researchers[0]!.conversationUrl!, p2.conversationUrl!].map((u) => h.world.conv(u).url));
    const held = (await h.engine.view(h.id)).assignments.find((a) => a.exact?.hold?.kind === 'submitted_mismatch')!;
    await h.engine.exactResolve(held.id, { kind: 'accept_submitted' });
    await h.until(() => h.submitted().length >= 8, 300);
    expect(h.world.userTexts(p2.conversationUrl!)).toHaveLength(1);
  });

  it('refuses BrowserAgent-authored text in exact mode (publication follow-up, rollover handoff)', async () => {
    const h = await exactLoop({ waves: 1 });
    await h.engine.start(h.id);
    await h.until(() => h.submitted().length >= 1);
    const a = (await h.engine.view(h.id)).assignments[0]!;
    await expect(h.engine.requestPublication(a.id)).rejects.toThrow(/Exact mode/);
    await h.engine.pause(h.id);
    await expect(h.engine.rolloverBegin(h.id)).rejects.toThrow(/Exact mode/);
  });
});

describe('Researcher Send recovery', () => {
  it.each([false, true])('reconciles an interrupted researcher Send using exact adjacent messages (previous edited: %s)', async (edited) => {
    const h = await exactLoop({ waves: 1 });
    const first = order(h)[0]!;
    const thread = h.world.conv(first);
    const original = 'Earlier owner query. '.repeat(30);
    thread.messages.push({ role: 'user', text: original }, { role: 'assistant', text: 'Earlier answer.' });
    const submit = h.world.submit.bind(h.world);
    vi.spyOn(h.world, 'submit').mockImplementation(async (tab, platform, prompt) => {
      const result = await submit(tab, platform, prompt);
      if (h.world.tabs.get(tab) !== first) return result;
      if (edited) thread.messages[0]!.text = original + 'Edited after typing.';
      throw new AgentError('TIMEOUT', 'Synthetic chatSubmit timeout.');
    });
    await h.engine.start(h.id);
    if (edited) {
      await h.until((p) => p.status === 'awaiting_user' && /PROVIDER_SEND_TIMEOUT/.test(p.blockedReason ?? ''));
      h.restart();
      expect((await h.engine.view(h.id)).turns.find((t) => t.session === 'perplexity')).toMatchObject({ state: 'uncertain' });
    } else {
      await h.until(() => h.submitted().length === 8);
      expect((await h.engine.view(h.id)).turns.find((t) => t.session === 'perplexity')?.ack?.via).toBe('page_confirmed');
    }
    expect(h.submitted().filter((s) => s.url === first)).toEqual([{ url: first, text: promptOf(1, 0) }]);
  });
});

describe('Exact coordinator adoption: read QA and identity', () => {
  async function fixture() {
    const h = await exactLoop({ waves: 1 });
    const p = (await h.repo.getProject(h.id))!;
    const tab = await h.world.open(h.coord);
    const base = await h.world.inspect(tab);
    const round: LoopRound = {
      id: 'fixture-qa-round', projectId: p.id, seq: 1, state: 'requesting', turnIds: [],
      warnings: [], startedAt: h.clock.t, exact: { source: 'latest' },
    };
    const block = vi.fn(async (_project: LoopProject, _reason: string) => undefined);
    const wait = vi.fn(async (_ms: number) => undefined);
    const inspect = vi.fn(async () => base);
    const newTurn = vi.fn(async (project: LoopProject): Promise<ChatTurn> => ({
      id: 'fixture-qa-turn', projectId: project.id, roundId: round.id, session: 'coordinator',
      kind: 'adopt', text: '', url: h.coord, state: 'pending', attempts: 0, createdAt: h.clock.t, updatedAt: h.clock.t,
    }));
    // Only the public re-read operation's limited capabilities are provided;
    // there is no insert/submit capability in this harness.
    const host = {
      repo: h.repo, chat: { open: async () => tab, inspect }, wait, block, newTurn, now: h.clock.now,
    } as unknown as ExactHost;
    return { h, p, base, round, block, wait, inspect, newTurn, loop: new ExactLoop(host) };
  }

  const counts: NonNullable<ChatInspection['readDiagnostic']> = {
    ready: 'complete', visibility: 'visible', buildCommit: 'a'.repeat(40),
    main: 0, roleMain: 1, articles: 3, conversationTurns: 0,
    legacyUser: 0, legacyAssistant: 0, alternateUser: 0, alternateAssistant: 0, markdown: 1, pre: 8, frames: 0,
    semanticState: 'ambiguous', semanticUserAnchors: 1, semanticAssistantAnchors: 2,
  };

  it('waits briefly for an unreadable turn and reports only validated local facts, without creating a turn or sending', async () => {
    const f = await fixture();
    f.inspect.mockResolvedValue({
      ...f.base, assistantCount: 0, lastAssistantText: '', lastUserText: 'Synthetic private reply',
      title: 'Synthetic private title', readDiagnostic: counts,
    });
    await f.loop.rereadLatest(f.p, f.round);
    expect(f.inspect).toHaveBeenCalledTimes(EXACT_PAGE_SETTLE.attempts + 1);
    expect(f.wait).toHaveBeenCalledTimes(EXACT_PAGE_SETTLE.attempts);
    expect(f.newTurn).not.toHaveBeenCalled();
    expect(f.h.typed()).toEqual([]);
    const reason = f.block.mock.calls[0]![1];
    expect(reason).toContain('Nothing was typed. Read QA: identity=match');
    expect(reason).toContain('content=aaaaaaa');
    expect(reason).toContain('pre=8; extracted-blocks=0');
    expect(reason).toContain('semantic=ambiguous; semantic-anchors(user/assistant)=1/2');
    expect(reason).not.toContain(f.h.coord);
    expect(reason).not.toContain('Synthetic private');
  });

  it('directs an ambiguous three-edit, two-block page to manual recovery without claiming the reply is absent', async () => {
    const f = await fixture();
    f.inspect.mockResolvedValue({
      ...f.base, userCount: 0, assistantCount: 0, lastAssistantText: '',
      readDiagnostic: { ...counts, main: 1, roleMain: 0, articles: 0, markdown: 0, pre: 2, frames: 1,
        semanticUserAnchors: 3, semanticAssistantAnchors: 0 },
    });
    await f.loop.rereadLatest(f.p, f.round);
    const reason = f.block.mock.calls[0]![1];
    expect(reason).toContain('could not identify the latest assistant reply');
    expect(reason).toContain('Import coordinator reply');
    expect(reason).toContain('semantic-anchors(user/assistant)=3/0');
    expect(f.newTurn).not.toHaveBeenCalled();
    expect(f.h.typed()).toEqual([]);
  });

  it('holds immediately when the inspected conversation has drifted, even if it contains a finished eight-prompt reply', async () => {
    const f = await fixture();
    const wrong = chatgptUrl('fixture-qa-other');
    f.inspect.mockResolvedValue({ ...f.base, url: wrong });
    await f.loop.rereadLatest(f.p, f.round);
    expect(f.inspect).toHaveBeenCalledTimes(1);
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.newTurn).not.toHaveBeenCalled();
    const reason = f.block.mock.calls[0]![1];
    expect(reason).toContain('identity=mismatch');
    expect(reason).not.toContain(wrong);
    expect(reason).not.toContain(f.h.coord);
    expect(f.h.typed()).toEqual([]);
  });

  it('holds immediately for a provider blocker and never copies its untrusted text into Read QA', async () => {
    const f = await fixture();
    f.inspect.mockResolvedValue({ ...f.base, blocker: { kind: 'login', message: 'Synthetic private account detail' } });
    await f.loop.rereadLatest(f.p, f.round);
    expect(f.wait).not.toHaveBeenCalled();
    expect(f.newTurn).not.toHaveBeenCalled();
    const reason = f.block.mock.calls[0]![1];
    expect(reason).toContain('blocker=login');
    expect(reason).not.toContain('Synthetic private account detail');
  });

  it('retries a known turn whose body has not hydrated, then adopts the existing reply without typing', async () => {
    const f = await fixture();
    f.inspect.mockResolvedValueOnce({ ...f.base, lastAssistantText: '', readDiagnostic: counts });
    await f.loop.rereadLatest(f.p, f.round);
    expect(f.wait).toHaveBeenCalledTimes(1);
    expect(f.inspect).toHaveBeenCalledTimes(2);
    expect(f.newTurn).toHaveBeenCalledTimes(1);
    expect(f.block).not.toHaveBeenCalled();
    const saved = await f.h.repo.getTurn(f.round.turnIds[0]!);
    expect(saved).toMatchObject({ state: 'submitted', kind: 'adopt', text: '', baseline: { userCount: 1, assistantCount: 0 } });
    expect(f.h.typed()).toEqual([]);
  });

  it('blocks an ambiguous recognized response body after the bounded read-only retry', async () => {
    const f = await fixture();
    f.inspect.mockResolvedValue({ ...f.base, lastAssistantText: '', readDiagnostic: counts });
    await f.loop.rereadLatest(f.p, f.round);
    expect(f.wait).toHaveBeenCalledTimes(EXACT_PAGE_SETTLE.attempts);
    expect(f.newTurn).not.toHaveBeenCalled();
    expect(f.block.mock.calls[0]![1]).toContain('turn was detected but its body is not readable');
    expect(f.h.typed()).toEqual([]);
  });
});
