/**
 * Exact mode dispatch modes, duplicate-submission safety and coordinator
 * rollover (owner decisions 2026-12-19), on fakes: 1 ChatGPT coordinator +
 * 4 Perplexity + 4 Gemini researchers. Synthetic only; fixture-certified,
 * live NOT executed.
 */
import { describe, expect, it } from 'vitest';
import type { ExactDispatchMode, LoopProject } from '../../src/research/loop/types';
import { chatgptUrl } from '../orchestrationFixtures';
import type { Scripted } from './loopFakes';
import { LABELS, exactLoop, promptOf, waveReply } from './exactHarness';

type H = Awaited<ReturnType<typeof exactLoop>>;
const MODES: ExactDispatchMode[] = ['sequential', 'prefetch', 'rolling'];
const MASTER = 'Synthetic master prompt for Project A.\n\n  Keep this indented line and the trailing spaces.  \n\n**Roles:** coordinator only (fixture).';
const OWNER_LINE = 'Owner master prompt (synthetic).';

const urlOf = (h: H, i: number) => h.world.conv(h.rp.researchers[i]!.conversationUrl!).url;
const researcherSends = (h: H) => h.sends.filter((s) => s.text !== 'Next' && s.text !== MASTER);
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
  it('types every prompt exactly once, in dispatch order, and "Next" only after the whole wave is verified and registered', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: mode });
    await h.engine.start(h.id);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const first = researcherSends(h).slice(0, 8);
    expect(first.map((s) => s.url)).toEqual(LABELS.map((_, i) => urlOf(h, i)));
    expect(first.map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    const next = h.sends.find((s) => s.text === 'Next')!;
    for (const a of await wave(h, 1)) {
      expect(a.status).toBe('completed');
      expect(a.completedAt!).toBeLessThanOrEqual(next.at);
      expect(a.exact!.send?.state).toBe('sent');
      expect(a.exact!.send?.count).toBe(1);
    }
    const r1 = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!;
    expect(r1.exact!.register!.ok).toBe(true);
    expect(r1.exact!.register!.at).toBeLessThanOrEqual(next.at);
    // Wave 2 follows "Next"; nothing typed is anything but a prompt or "Next".
    await h.until(() => researcherSends(h).length >= 16, 300);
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

describe('prefetch mode', () => {
  it('reads a reply the coordinator wrote on its own, holds it behind the wave and register gates, then dispatches it without typing "Next"', async () => {
    let offset = 0;
    const h = await exactLoop({ waves: 3, dispatchMode: 'prefetch', register: false, reply: (w) => waveReply(w + offset) });
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length >= 8);
    // The coordinator writes wave 2 on its own (here: after an owner note in ChatGPT), while the researchers work.
    const c = h.world.conv(h.coord);
    c.messages.push({ role: 'user', text: 'Owner note in ChatGPT (synthetic).' }, { role: 'assistant', text: waveReply(2) });
    c.lastChange = h.clock.t;
    offset = 1;
    await h.until(async () => !!(await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)?.exact?.prefetch);
    expect(researcherSends(h)).toHaveLength(8);
    // Wave 1 is verified, but the register does not list it: nothing of wave 2 is typed, and no "Next".
    const p = await h.until((x: LoopProject) => x.status === 'awaiting_user', 300);
    expect(p.blockedReason).toMatch(/Master Register/);
    expect(researcherSends(h)).toHaveLength(8);
    expect(h.world.userTexts(h.coord)).toEqual([OWNER_LINE, 'Owner note in ChatGPT (synthetic).']);
    await registerAll(h);
    const gate = h.clock.t;
    await h.engine.resume(h.id);
    await h.until(() => researcherSends(h).length >= 16, 300);
    const second = researcherSends(h).slice(8, 16);
    expect(second.map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(2, i)));
    for (const s of second) expect(s.at).toBeGreaterThanOrEqual(gate);
    for (const a of await wave(h, 1)) for (const s of second) expect(a.completedAt!).toBeLessThanOrEqual(s.at);
    // "Next" was never typed: the coordinator had already written this wave.
    expect(h.world.userTexts(h.coord)).not.toContain('Next');
    const r2 = (await h.engine.view(h.id)).rounds.find((r) => r.seq === 2)!;
    expect(r2.exact!.source).toBe('prefetch');
    // After wave 2 is verified and registered, "Next" asks for wave 3, as usual.
    await h.until((x: LoopProject) => x.status === 'awaiting_user', 300);
    await registerAll(h);
    await h.engine.resume(h.id);
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const nextAt = h.sends.find((s) => s.text === 'Next')!.at;
    for (const a of await wave(h, 2)) expect(a.completedAt!).toBeLessThanOrEqual(nextAt);
    await h.until(() => researcherSends(h).length >= 24, 300);
    expect(researcherSends(h).slice(16).map((s) => s.text)).toEqual(LABELS.map((_, i) => promptOf(3, i)));
  });

  it('ignores a coordinator message without prompts and types "Next" as usual after the wave', async () => {
    const h = await exactLoop({ waves: 2, dispatchMode: 'prefetch' });
    await h.engine.start(h.id);
    await h.until(() => researcherSends(h).length >= 8);
    const c = h.world.conv(h.coord);
    c.messages.push({ role: 'user', text: 'Owner question (synthetic).' }, { role: 'assistant', text: 'A short answer with no research prompt.' });
    c.lastChange = h.clock.t;
    await h.until(() => h.world.userTexts(h.coord).includes('Next'), 300);
    const next = h.sends.find((s) => s.text === 'Next')!;
    for (const a of await wave(h, 1)) expect(a.completedAt!).toBeLessThanOrEqual(next.at);
    expect((await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)!.exact!.prefetch).toBeUndefined();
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
