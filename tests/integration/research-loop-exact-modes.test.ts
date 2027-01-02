/**
 * Exact mode dispatch modes, duplicate-submission safety and coordinator
 * rollover (owner decisions 2026-12-19), on fakes: 1 ChatGPT coordinator +
 * 4 Perplexity + 4 Gemini researchers. Synthetic only; fixture-certified,
 * live NOT executed.
 */
import { describe, expect, it } from 'vitest';
import type { ChatTurn, ExactDispatchMode, LoopProject } from '../../src/research/loop/types';
import { promptFingerprint } from '../../src/research/loop/dispatch';
import { chatgptUrl } from '../orchestrationFixtures';
import type { Scripted } from './loopFakes';
import { LABELS, exactLoop, promptOf, waveReply } from './exactHarness';

type H = Awaited<ReturnType<typeof exactLoop>>;
const MODES: ExactDispatchMode[] = ['sequential', 'prefetch', 'rolling'];
const MASTER = 'Synthetic master prompt for Project A.\n\n  Keep this indented line and the trailing spaces.  \n\n**Roles:** coordinator only (fixture).';
const OWNER_LINE = 'Owner master prompt (synthetic).';

const urlOf = (h: H, i: number) => h.world.conv(h.rp.researchers[i]!.conversationUrl!).url;
const researcherSends = (h: H) => h.sends.filter((s) => s.text !== 'Next' && s.text !== MASTER);
/** "Next" sends before the k-th prompt sent to a researcher (send order, not clock time: the fakes answer within one step). */
const nextsBefore = (h: H, k: number) => {
  const target = researcherSends(h)[k]!;
  return h.sends.slice(0, h.sends.indexOf(target)).filter((s) => s.text === 'Next').length;
};
const countBy = (xs: { url: string; text: string }[]) => {
  const m = new Map<string, number>();
  for (const s of xs) m.set(`${s.url}|${s.text}`, (m.get(`${s.url}|${s.text}`) ?? 0) + 1);
  return m;
};
async function wave(h: H, n: number) {
  return (await h.engine.view(h.id)).assignments.filter((a) => a.round === n && a.exact);
}
async function setEnabled(h: H, index: number, enabled: boolean) {
  const cur = (await h.registry.get(h.rp.id))!;
  const r = cur.researchers[index]!;
  // A required researcher cannot be disabled in the pool: pausing it makes it optional first (it still holds its wave).
  r.enabled = enabled;
  r.required = enabled;
  await h.registry.save(cur, cur.revision);
}
/** A crash: the step's own error handling never ran, so the stored loop is still running. */
async function crashed(h: H) {
  const p = (await h.repo.getProject(h.id))!;
  p.status = 'running';
  delete p.blockedReason;
  await h.repo.putProject(p);
  h.restart();
  await h.engine.recover();
}
async function registerAll(h: H) {
  for (const a of (await h.engine.view(h.id)).assignments) if (a.artifact && !h.sheet.values.flat().includes(a.artifact.fileId)) h.sheet.values.push([a.artifact.fileId, 'integrated']);
}

describe.each(MODES)('exact dispatch mode "%s"', (mode) => {
  it('types every prompt exactly once, in dispatch order; nothing of the next wave before the whole wave is verified and registered', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: mode });
    await h.engine.start(h.id);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const first = researcherSends(h).slice(0, 8);
    expect(first.map((s) => s.url)).toEqual(LABELS.map((_, i) => urlOf(h, i)));
    expect(first.map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    const next = h.sends.find((s) => s.text === 'Next')!;
    await h.until(() => researcherSends(h).length >= 16, 300);
    const gate = next.at;
    for (const a of await wave(h, 1)) {
      expect(a.status).toBe('completed');
      expect(a.completedAt!).toBeLessThanOrEqual(gate);
      expect(a.exact!.send?.state).toBe('sent');
      expect(a.exact!.send?.count).toBe(1);
    }
    const r1 = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!;
    expect(r1.exact!.register!.ok).toBe(true);
    expect(r1.exact!.register!.at).toBeLessThanOrEqual(gate);
    expect(nextsBefore(h, 8)).toBe(1);
    // Wave 2 follows "Next"; nothing typed is anything but a prompt or "Next".
    const allowed = new Set(['Next', ...[1, 2].flatMap((w) => LABELS.map((_, i) => promptOf(w, i)))]);
    for (const t of h.typed()) expect(allowed.has(t.text)).toBe(true);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });

  it('a paused researcher makes its wave wait (its prompt is never skipped); the others follow the mode', async () => {
    const h = await exactLoop({ waves: 1, dispatchMode: mode });
    const g2 = 5;
    const insert = h.world.insert.bind(h.world);
    let paused = false;
    h.world.insert = async (tabId, platform, text) => {
      if (!paused) {
        paused = true;
        await setEnabled(h, g2, false);
      }
      return insert(tabId, platform, text);
    };
    await h.engine.start(h.id);
    for (let i = 0; i < 40; i++) await h.step();
    const sentTo = new Set(researcherSends(h).map((s) => s.url));
    expect(sentTo.has(urlOf(h, g2))).toBe(false);
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    // Rolling: the other lanes went on. Strict order (sequential, prefetch): nothing after the paused prompt.
    for (const i of [6, 7]) expect(sentTo.has(urlOf(h, i))).toBe(mode === 'rolling');
    const held = (await wave(h, 1)).find((a) => a.exact!.researcherId === h.rp.researchers[g2]!.id)!;
    expect(held.error).toMatch(/is paused.*wave 1 waits for it/);
    expect(held.exact!.skipped).toBeUndefined();
    await setEnabled(h, g2, true);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    expect(h.world.userTexts(h.rp.researchers[g2]!.conversationUrl!)).toEqual([promptOf(1, g2)]);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });

  it('restart after a crash right after Send, with the message record lost: the page shows the prompt, it is not typed again', async () => {
    const h = await exactLoop({ waves: 1, dispatchMode: mode });
    const target = promptOf(1, 2);
    const putTurn = h.repo.putTurn.bind(h.repo);
    let crash = true;
    h.repo.putTurn = async (t) => {
      if (crash && t.text === target && t.state === 'submitted') {
        crash = false;
        throw new Error('synthetic crash after Send');
      }
      return putTurn(t);
    };
    await h.engine.start(h.id);
    await h.until(() => !crash);
    // The stored message record is lost too: back to `pending`, as if never handed to the page.
    const t = (await h.engine.view(h.id)).turns.find((x) => x.text === target)!;
    await putTurn({ ...t, state: 'pending', attempts: 0, attemptLog: [], baseline: undefined, submittedAt: undefined, ack: undefined } as typeof t);
    const a = (await wave(h, 1)).find((x) => x.prompt === target)!;
    expect(a.exact!.send?.state).toBe('intent');
    await crashed(h);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    expect(h.world.userTexts(urlOf(h, 2))).toEqual([target]);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
    expect(researcherSends(h)).toHaveLength(8);
    const done = (await wave(h, 1)).find((x) => x.prompt === target)!;
    expect(done.exact!.send?.state).toBe('sent');
    expect(done.exact!.submitVerified?.via).toBe('page');
  });

  it('restart after a crash before typing: the write-ahead record holds the prompt for the owner, who confirms; typed once', async () => {
    const h = await exactLoop({ waves: 1, dispatchMode: mode });
    const target = promptOf(1, 2);
    const putTurn = h.repo.putTurn.bind(h.repo);
    let crash = true;
    h.repo.putTurn = async (t) => {
      if (crash && t.text === target && t.state === 'submitting') {
        crash = false;
        throw new Error('synthetic crash before typing');
      }
      return putTurn(t);
    };
    await h.engine.start(h.id);
    await h.until(() => !crash);
    await crashed(h);
    const p = await h.until((x: LoopProject) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/may already have been sent/);
    expect(h.world.userTexts(urlOf(h, 2))).toEqual([]);
    const held = (await wave(h, 1)).find((x) => x.prompt === target)!;
    expect(held.exact!.hold?.kind).toBe('send_unconfirmed');
    expect(held.exact!.send?.state).toBe('unknown');
    // Nothing is typed into that conversation, whatever the owner's other actions, until they decide.
    await h.engine.resume(h.id).catch(() => undefined);
    for (let i = 0; i < 5; i++) await h.step();
    expect(h.world.userTexts(urlOf(h, 2))).toEqual([]);
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    await h.engine.exactResolve(held.id, { kind: 'confirm_not_sent' });
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    expect(h.world.userTexts(urlOf(h, 2))).toEqual([target]);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
    const done = (await wave(h, 1)).find((x) => x.prompt === target)!;
    expect(done.exact!.send).toMatchObject({ state: 'sent', count: 2, owner: { sent: false } });
  });
});

/** Restore a prior version's durable prefetch record and synthetic page history. */
async function seedLegacyPrefetch(h: H, cached: boolean) {
  const round = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!;
  const at = h.clock.t;
  const tab = await h.world.open(h.coord);
  await h.world.insert(tab, 'chatgpt', 'Next');
  await h.world.submit(tab, 'chatgpt', 'Next');
  const turn: ChatTurn = {
    id: 'fixture-legacy-next', projectId: h.id, roundId: round.id, session: 'coordinator', kind: 'next',
    text: 'Next', url: h.coord, state: cached ? 'replied' : 'submitting', attempts: 1, baseline: { userCount: 1, assistantCount: 1 },
    ...(cached && { reply: waveReply(2), repliedAt: at }),
    createdAt: at, updatedAt: at,
  };
  await h.repo.putTurn(turn);
  round.exact!.prefetchNext = { turnId: turn.id, at };
  if (cached) {
    const reply = waveReply(2);
    round.exact!.prefetch = { reply, fingerprint: promptFingerprint(reply), prompts: 8, url: h.coord, counts: { userCount: 2, assistantCount: 2 }, at, turnId: turn.id };
  }
  await h.repo.putRound(round);
  return turn.id;
}

describe('saved prefetch settings and records', () => {
  const nexts = (h: H) => h.sends.filter((s) => s.url === h.coord && s.text === 'Next');

  it('waits for the missing delivery and partial register before sending exactly one Next', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: 'prefetch', register: false, withhold: new Set([7]) });
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).filter((a) => a.researchDoneAt).length === 8, 300);
    expect(nexts(h)).toEqual([]);
    h.publishWithheld(7);
    await h.until((p) => p.status === 'awaiting_user', 300);
    expect(nexts(h)).toEqual([]);
    await registerAll(h);
    await h.engine.resume(h.id);
    await h.until(() => researcherSends(h).length === 16, 300);
    expect(nexts(h)).toHaveLength(1);
    expect(nextsBefore(h, 8)).toBe(1);
  });

  it.each([false, true])('reuses a recorded legacy Next after verification on restart (cached reply %s)', async (cached) => {
    const h = await exactLoop({ waves: 2, dispatchMode: 'prefetch', withhold: new Set([7]) });
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).filter((a) => a.researchDoneAt).length === 8, 300);
    const oldTurn = await seedLegacyPrefetch(h, cached);
    await crashed(h);
    for (let i = 0; i < 15; i++) await h.step();
    expect(nexts(h)).toHaveLength(1);
    expect(researcherSends(h)).toHaveLength(8);
    h.publishWithheld(7);
    await h.until(() => researcherSends(h).length === 16, 300);
    expect(nextsBefore(h, 8)).toBe(1);
    const second = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 2)!;
    if (cached) expect(second.exact?.source).toBe('prefetch');
    else expect(second.turnIds).toEqual([oldTurn]);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });

  it('holds a missing early Next record without adopting the unrelated latest reply or sending Next again', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: 'prefetch', withhold: new Set([7]) });
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).filter((a) => a.researchDoneAt).length === 8, 300);
    await seedLegacyPrefetch(h, false);
    const first = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!;
    first.exact!.prefetchNext!.turnId = 'fixture-missing-next';
    await h.repo.putRound(first);
    await crashed(h);
    h.publishWithheld(7);
    await h.until((p) => p.status === 'awaiting_user' && /COORDINATOR_PREFETCH_UNBOUND/.test(p.blockedReason ?? ''), 300);
    expect(nexts(h)).toHaveLength(1);
    expect(researcherSends(h)).toHaveLength(8);
    expect(await wave(h, 2)).toEqual([]);
  });

  it('reconciles a crash after the gated Next without sending it twice', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: 'prefetch' });
    const putTurn = h.repo.putTurn.bind(h.repo);
    let crash = true;
    h.repo.putTurn = async (t) => {
      if (crash && t.session === 'coordinator' && t.text === 'Next' && t.state === 'submitted') {
        crash = false;
        throw new Error('synthetic crash after Send of "Next"');
      }
      return putTurn(t);
    };
    await h.engine.start(h.id);
    await h.until(() => !crash, 300);
    const view = await h.engine.view(h.id);
    const first = view.rounds.find((r) => r.seq === 1)!;
    const second = view.rounds.find((r) => r.seq === 2)!;
    expect(first.exact!.register!.ok).toBe(true);
    expect(first.exact!.prefetchNext).toBeUndefined();
    expect((await h.repo.getTurn(second.turnIds[0]!))!.state).toBe('submitting');
    await crashed(h);
    await h.until(() => researcherSends(h).length === 16, 300);
    expect(nextsBefore(h, 8)).toBe(1);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });
});


describe('rolling mode', () => {
  it("gives a researcher its next prompt only once its own previous document is verified; \"Next\" waits for the whole wave", async () => {
    const labels = [...LABELS];
    labels[6] = 'Unnamed researcher';
    const h = await exactLoop({ waves: 1, dispatchMode: 'rolling', reply: (w) => waveReply(w, labels) });
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).some((a) => a.exact!.hold?.kind === 'mapping'));
    const held = (await wave(h, 1)).find((a) => a.exact!.hold?.kind === 'mapping')!;
    // The owner gives the unmapped prompt to Gemini 01, which already has one in this wave.
    const g1 = h.rp.researchers[4]!;
    await h.engine.exactResolve(held.id, { kind: 'assign', researcherId: g1.id });
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const toG1 = h.sends.filter((s) => s.url === h.world.conv(g1.conversationUrl!).url);
    expect(toG1.map((s) => s.text)).toEqual([promptOf(1, 4), promptOf(1, 6)]);
    const firstG1 = (await wave(h, 1)).find((a) => a.prompt === promptOf(1, 4))!;
    expect(firstG1.completedAt!).toBeLessThanOrEqual(toG1[1]!.at);
    const next = h.sends.find((s) => s.text === 'Next')!;
    for (const a of await wave(h, 1)) expect(a.completedAt!).toBeLessThanOrEqual(next.at);
  });
});

describe('exact coordinator rollover', () => {
  async function newCoordinator(h: H) {
    const url = chatgptUrl('ex-coord-2');
    h.world.add(url, 'chatgpt', (text): Scripted => (text === MASTER ? { text: waveReply(2), polls: 2 } : { text: 'Unexpected message.', polls: 1 }));
    return url;
  }

  it('reconciles an interrupted master-prompt send after a restart and closed tab without sending twice', async () => {
    const h = await exactLoop({ waves: 1, masterPrompt: MASTER });
    const url = await newCoordinator(h);
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length === 8);
    await h.engine.rolloverBegin(h.id);
    await h.engine.rolloverCapture(h.id, url);

    const manager = h.deps.orchestration!.rollover!;
    const record = manager.recordSubmit.bind(manager);
    manager.recordSubmit = async (id, outcome) => {
      if (outcome === 'sent') throw new Error('Synthetic worker interrupted before recording the send outcome');
      return record(id, outcome);
    };
    await expect(h.engine.rolloverSend(h.id)).rejects.toThrow(/interrupted/);
    manager.recordSubmit = record;
    expect(h.world.userTexts(url)).toEqual([MASTER]);
    const closed = [...h.world.tabs].find(([, address]) => address === url)![0];
    h.world.tabs.delete(closed);
    h.restart();
    const inspect = h.world.inspect.bind(h.world);
    h.world.inspect = async (id) => {
      const page = await inspect(id);
      return page.url === url ? { ...page, userCount: 0, lastUserText: '', assistantCount: 0, lastAssistantText: '' } : page;
    };
    await h.engine.recover();
    expect((await h.engine.rolloverCheck(h.id))?.state).toBe('submit_uncertain');
    await expect(h.engine.rolloverSend(h.id)).rejects.toThrow(/Not now/);
    expect((await h.registry.get(h.rp.id))?.coordinator.active.generation).toBe(1);

    h.world.inspect = inspect;
    for (let i = 0; i < 10 && (await h.engine.rolloverStatus(h.id))?.state !== 'activated'; i++) {
      h.clock.tick(1_000);
      await h.engine.rolloverCheck(h.id);
    }
    const saved = (await h.registry.get(h.rp.id))!;
    expect(saved.coordinator.active).toMatchObject({ generation: 2, conversationUrl: url });
    expect(saved.coordinator.archived.map((g) => g.conversationUrl)).toEqual([h.coord]);
    expect(saved.researchers).toEqual(h.rp.researchers);
    expect([...h.world.tabs].find(([, address]) => address === url)?.[0]).not.toBe(closed);
    expect(h.world.submissions(url).map((call) => call.text)).toEqual([MASTER]);
  });

  it('after the owner approves, pastes the saved master prompt verbatim into the new conversation; the next wave reads its reply', async () => {
    const h = await exactLoop({ waves: 1, masterPrompt: MASTER, dispatchMode: 'sequential' });
    const url = await newCoordinator(h);
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length >= 8);
    await h.engine.rolloverBegin(h.id);
    const cap = await h.engine.rolloverCapture(h.id, url);
    expect(cap.state).toBe('handoff_prepared');
    await h.engine.rolloverSend(h.id);
    // Exactly the master prompt: no recovery summary, marker, nonce or briefing.
    expect(h.world.userTexts(url)).toEqual([MASTER]);
    for (let i = 0; i < 20 && (await h.engine.rolloverStatus(h.id))?.state !== 'activated'; i++) {
      h.clock.tick(1_000);
      await h.engine.rolloverCheck(h.id);
    }
    expect((await h.engine.rolloverStatus(h.id))?.state).toBe('activated');
    const p = (await h.engine.view(h.id)).project;
    if (p.status === 'awaiting_user') await h.engine.resume(h.id);
    await h.until(() => researcherSends(h).length >= 16, 300);
    expect(researcherSends(h).slice(8, 16).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));
    // The old coordinator never got "Next" or anything else; the new one got only the master prompt.
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE]);
    expect(h.world.userTexts(url)).toEqual([MASTER]);
    const v = await h.engine.view(h.id);
    expect(v.rounds.find((r) => r.seq === v.rounds.length)!.exact!.source).toBe('rollover');
    const firstWaveDone = Math.max(...(await wave(h, 1)).map((a) => a.completedAt!));
    for (const s of researcherSends(h).slice(8, 16)) expect(s.at).toBeGreaterThanOrEqual(firstWaveDone);
    const allowed = new Set([MASTER, ...[1, 2].flatMap((w) => LABELS.map((_, i) => promptOf(w, i)))]);
    for (const t of h.typed()) expect(allowed.has(t.text)).toBe(true);
  });

  it('holds a replacement whose latest exchange changed after activation while the previous wave still had open work', async () => {
    const h = await exactLoop({ waves: 2, masterPrompt: MASTER, withhold: new Set([7]) });
    const url = await newCoordinator(h);
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).filter((a) => a.researchDoneAt).length === 8, 300);
    await h.engine.rolloverBegin(h.id);
    await h.engine.rolloverCapture(h.id, url);
    await h.engine.rolloverSend(h.id);
    for (let i = 0; i < 20 && (await h.engine.rolloverStatus(h.id))?.state !== 'activated'; i++) {
      h.clock.tick(1_000);
      await h.engine.rolloverCheck(h.id);
    }
    expect((await h.engine.rolloverStatus(h.id))?.state).toBe('activated');
    const replacement = h.world.conv(url);
    replacement.messages.push({ role: 'user', text: 'Owner tested an unrelated request.' }, { role: 'assistant', text: waveReply(2) });
    replacement.lastChange = h.clock.now();
    h.restart();
    h.publishWithheld(7);
    if ((await h.engine.view(h.id)).project.status === 'awaiting_user') await h.engine.resume(h.id);
    await h.until((p) => p.status === 'awaiting_user' && /COORDINATOR_ROLLOVER_REPLY_UNBOUND/.test(p.blockedReason ?? ''), 300);
    expect(researcherSends(h)).toHaveLength(8);
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE]);
    expect((await h.registry.get(h.rp.id))?.coordinator.active.generation).toBe(2);
  });

  it('reads the reply the owner corrected in the replacement conversation when asked again', async () => {
    const h = await exactLoop({ waves: 1, masterPrompt: MASTER, dispatchMode: 'sequential' });
    const url = chatgptUrl('ex-coord-2');
    h.world.add(url, 'chatgpt', (text): Scripted => ({ text: text === MASTER ? 'Understood. I will write the prompts when you are ready.' : 'Unexpected message.', polls: 2 }));
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length >= 8);
    await h.engine.rolloverBegin(h.id);
    await h.engine.rolloverCapture(h.id, url);
    await h.engine.rolloverSend(h.id);
    for (let i = 0; i < 20 && (await h.engine.rolloverStatus(h.id))?.state !== 'activated'; i++) {
      h.clock.tick(1_000);
      await h.engine.rolloverCheck(h.id);
    }
    if ((await h.engine.view(h.id)).project.status === 'awaiting_user') await h.engine.resume(h.id);
    await h.until((p) => p.status === 'awaiting_user' && /Ask coordinator again/.test(p.blockedReason ?? ''), 300);
    // The owner follows that instruction: fixes the reply in ChatGPT, then asks again.
    const conv = h.world.conv(url);
    conv.messages.push({ role: 'user', text: 'Please write the eight prompts now.' }, { role: 'assistant', text: waveReply(2) });
    conv.lastChange = h.clock.now();
    await h.engine.retryCoordinator(h.id);
    await h.until((p) => researcherSends(h).length >= 16 || p.status === 'awaiting_user', 300);
    expect((await h.engine.view(h.id)).project.blockedReason ?? '').not.toMatch(/COORDINATOR_ROLLOVER_REPLY_UNBOUND/);
    expect(researcherSends(h).slice(8, 16).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE]);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });

  it('reads the latest reply when asked again after the owner wrote in the coordinator conversation while it was answering', async () => {
    const h = await exactLoop({ waves: 2 });
    await h.engine.start(h.id);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const conv = h.world.conv(h.coord);
    delete conv.pending;
    conv.messages.push({ role: 'assistant', text: 'Stopped.' }, { role: 'user', text: 'Please continue (owner).' }, { role: 'assistant', text: waveReply(2) });
    conv.lastChange = h.clock.now();
    await h.until((p) => p.status === 'awaiting_user', 300);
    const held = (await h.engine.view(h.id)).project.blockedReason ?? '';
    expect(held).toMatch(/COORDINATOR_REPLY_UNBOUND/);
    expect(held).toMatch(/Ask coordinator again/);
    expect(researcherSends(h)).toHaveLength(8);
    // Resume alone never adopts an exchange the loop did not ask for; the owner's explicit request does.
    await h.engine.resume(h.id);
    await h.until((p) => p.status === 'awaiting_user', 300);
    expect(researcherSends(h)).toHaveLength(8);
    h.restart();
    await h.engine.retryCoordinator(h.id);
    await h.until(() => researcherSends(h).length >= 16, 300);
    expect(researcherSends(h).slice(8, 16).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));
  });

  it('prefetch: a reply held from the old coordinator is discarded on rollover, with the reason; wave IDs are kept and the next wave reads the new coordinator', async () => {
    const withhold = new Set([7]);
    const h = await exactLoop({ waves: 2, masterPrompt: MASTER, dispatchMode: 'prefetch', withhold });
    const url = await newCoordinator(h);
    await h.engine.start(h.id);
    await h.until(async () => (await wave(h, 1)).filter((a) => a.researchDoneAt).length === 8, 300);
    await seedLegacyPrefetch(h, true);
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE, 'Next']);
    await h.engine.rolloverBegin(h.id);
    await h.engine.rolloverCapture(h.id, url);
    await h.engine.rolloverSend(h.id);
    for (let i = 0; i < 20 && (await h.engine.rolloverStatus(h.id))?.state !== 'activated'; i++) {
      h.clock.tick(1_000);
      await h.engine.rolloverCheck(h.id);
    }
    expect((await h.engine.rolloverStatus(h.id))?.state).toBe('activated');
    const r1 = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!;
    expect(r1.exact!.prefetch).toBeUndefined();
    expect(r1.exact!.prefetchDiscarded?.reason).toMatch(/rollover/);
    expect(r1.researchId).toBe('W1');
    expect(researcherSends(h)).toHaveLength(8);
    withhold.clear();
    h.publishWithheld(7);
    if ((await h.engine.view(h.id)).project.status === 'awaiting_user') await h.engine.resume(h.id);
    await h.until(() => researcherSends(h).length >= 16, 300);
    expect(researcherSends(h).slice(8, 16).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));
    const v = await h.engine.view(h.id);
    const r2 = v.rounds.find((r) => r.seq === 2)!;
    expect(r2.exact!.source).toBe('rollover');
    expect(r2.researchId).toBe('W2');
    for (const a of await wave(h, 1)) expect(a.researchId).toBe('W1');
    // Exactly one "Next" ever went to the old coordinator; the new one got only the master prompt (then its own early "Next" for wave 2).
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE, 'Next']);
    expect(h.world.userTexts(url)[0]).toBe(MASTER);
    expect(h.world.userTexts(url).slice(1).every((t) => t === 'Next')).toBe(true);
    for (const n of countBy(researcherSends(h)).values()) expect(n).toBe(1);
  });

  it('without a saved master prompt, pauses with an explanation and types nothing', async () => {
    const h = await exactLoop({ waves: 1 });
    const url = await newCoordinator(h);
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length >= 8);
    const typed = h.typed().length;
    await expect(h.engine.rolloverBegin(h.id)).rejects.toThrow(/No master prompt is saved/);
    const p = (await h.engine.view(h.id)).project;
    expect(p.status).toBe('awaiting_user');
    expect(p.blockedReason).toMatch(/saved master prompt/);
    expect(await h.engine.rolloverStatus(h.id)).toBeNull();
    expect(h.typed()).toHaveLength(typed);
    expect(h.world.userTexts(url)).toEqual([]);
  });
});
