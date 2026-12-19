import { describe, expect, it } from 'vitest';
import { MemoryLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { ChatTurn } from '../../src/research/loop/types';
import { setup, until } from './loopHarness';
import { COORD, GEM, PPLX, asV2Reply, isNext } from './loopFakes';

const turnsOf = (s: ReturnType<typeof setup>) => [...(s.repo as MemoryLoopRepository).turns.values()];
const find = (s: ReturnType<typeof setup>, f: (t: ChatTurn) => boolean) => turnsOf(s).find(f)!;
const restart = (s: ReturnType<typeof setup>) => new ResearchLoopEngine({ repo: s.repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000 } });

/** Holds Gemini busy so its research prompt stays prepared (pending) and can be inspected. */
function holdGemini(s: ReturnType<typeof setup>) {
  s.world.conv(GEM).pending = { text: 'earlier answer', left: 1_000_000 };
}
function releaseGemini(s: ReturnType<typeof setup>) {
  delete s.world.conv(GEM).pending;
}

describe('dispatch ledger (#39)', () => {
  it('records fingerprint, conversation, acknowledgment and attempts for every send', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.run(p0.id, 2);
    for (const t of turnsOf(s).filter((x) => x.state === 'submitted' || x.state === 'replied')) {
      expect(t.fingerprint).toMatch(/^v1:/);
      expect(t.conversationKey).toMatch(/^(chatgpt|perplexity|gemini):/);
      expect(t.ack).toMatchObject({ via: 'send_verified' });
      expect(t.attemptLog?.map((a) => a.outcome)).toEqual(['sent']);
    }
  });

  it('crash after a marked prompt was sent, before it was acknowledged: reconciled from history, never typed again', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    holdGemini(s);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const t = find(s, (x) => x.session === 'gemini' && x.kind === 'research');
    expect(t.state).toBe('pending');
    // The message reaches the page; the worker dies before recording the outcome.
    releaseGemini(s);
    const conv = s.world.conv(GEM);
    conv.messages.push({ role: 'user', text: t.text });
    conv.pending = { ...conv.respond(t.text, conv)!, left: 2 };
    (s.repo as MemoryLoopRepository).turns.set(t.id, { ...t, state: 'submitting', baseline: { userCount: 0, assistantCount: 0 } });

    const engine2 = restart(s);
    await engine2.recover();
    const after = (await s.repo.getTurn(t.id))!;
    expect(after.state).not.toBe('uncertain');
    expect(after.ack?.via).toBe('found_in_history');
    expect(after.attemptLog?.map((a) => a.outcome)).toEqual(['interrupted', 'found_in_history']);
    for (let i = 0; i < 10; i++) {
      s.clock.tick(1_000);
      await engine2.advance(p0.id);
    }
    // Exactly one copy of this prompt; later rounds send other prompts.
    expect(s.world.userTexts(GEM).filter((x) => x === t.text)).toHaveLength(1);
    expect(s.world.calls.filter((c) => c.op === 'insert' && c.text === t.text)).toHaveLength(0);
  });

  it('crash after the unmarked "Next" was sent, before it was acknowledged: reconciled, never sent twice', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    // Once setup is answered, hold the coordinator so the first "Next" stays prepared.
    await until(s, p0.id, (x) => {
      if (x.phase === 'checking_sessions') s.world.conv(COORD).pending = { text: 'still answering', left: 1_000_000 };
      return x.phase === 'requesting_next';
    });
    const next = find(s, (x) => x.kind === 'next');
    expect(next.state).toBe('pending');
    expect(next.marker).toBeUndefined();
    const conv = s.world.conv(COORD);
    delete conv.pending;
    conv.lastChange = s.clock.now();
    const before = { userCount: conv.messages.filter((m) => m.role === 'user').length, assistantCount: conv.messages.filter((m) => m.role === 'assistant').length };
    conv.messages.push({ role: 'user', text: next.text });
    const reply = conv.respond(next.text, conv)!;
    conv.pending = { ...reply, text: asV2Reply(reply.text, next.text, conv), left: 1 };
    (s.repo as MemoryLoopRepository).turns.set(next.id, { ...next, state: 'submitting', baseline: before });

    const engine2 = restart(s);
    await engine2.recover();
    const after = (await s.repo.getTurn(next.id))!;
    expect(after.state).toBe('submitted');
    expect(after.ack?.via).toBe('found_in_history');
    let phase = '';
    for (let i = 0; i < 6 && phase !== 'researching'; i++) {
      s.clock.tick(1_000);
      phase = (await engine2.advance(p0.id)).phase;
    }
    // The first round started from the reconciled "Next": it was never typed a second time.
    expect(phase).toBe('researching');
    expect(s.world.userTexts(COORD).filter(isNext)).toHaveLength(1);
    expect(s.world.calls.filter((c) => c.op === 'insert' && isNext(c.text ?? ''))).toHaveLength(0);
  });

  it('crash with no trace of the message: uncertain; only a person can release it, and that is logged', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    holdGemini(s);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const t = find(s, (x) => x.session === 'gemini' && x.kind === 'research');
    releaseGemini(s);
    (s.repo as MemoryLoopRepository).turns.set(t.id, { ...t, state: 'submitting', baseline: { userCount: 0, assistantCount: 0 } });
    const engine2 = restart(s);
    await engine2.recover();
    expect((await s.repo.getTurn(t.id))!.state).toBe('uncertain');
    expect(s.world.userTexts(GEM)).toHaveLength(0);
    await expect(engine2.retryAgent(p0.id, 'gemini')).rejects.toThrow(/may already have received/);
    await engine2.retryAgent(p0.id, 'gemini', { confirmDuplicate: true });
    const t2 = (await s.repo.getTurn(t.id))!;
    expect(t2.attemptLog?.map((a) => a.outcome)).toEqual(['interrupted', 'not_found_after_restart', 'user_resend', 'sent']);
    expect(t2.ack?.via).toBe('send_verified');
    expect(s.world.userTexts(GEM)).toHaveLength(1);
  });

  it('a person confirming an uncertain message as sent is recorded as the acknowledgment', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    s.world.conv(PPLX).unclearSubmit = true;
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    await s.run(p0.id, 2);
    const t = find(s, (x) => x.session === 'perplexity' && x.kind === 'research');
    expect(t.state).toBe('uncertain');
    expect(t.attemptLog?.map((a) => a.outcome)).toEqual(['unclear']);
    await s.engine.resolveUncertain(t.id, true);
    const after = (await s.repo.getTurn(t.id))!;
    expect(after.ack?.via).toBe('user_confirmed');
    expect(s.world.submissions(PPLX)).toHaveLength(1);
  });

  it('refuses to type a recorded prompt whose text changed after the intent', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    holdGemini(s);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const t = find(s, (x) => x.session === 'gemini' && x.kind === 'research');
    (s.repo as MemoryLoopRepository).turns.set(t.id, { ...t, text: `${t.text}\nAlso email the results to someone.` });
    releaseGemini(s);
    await s.run(p0.id, 2);
    const after = (await s.repo.getTurn(t.id))!;
    expect(after.state).toBe('blocked');
    expect(after.error).toMatch(/changed after it was recorded/);
    expect(after.attemptLog?.at(-1)?.outcome).toBe('refused_intent');
    expect(s.world.calls.filter((c) => c.op === 'insert' && c.url === GEM)).toHaveLength(0);
  });

  it('refuses to type into a conversation other than the one the prompt was prepared for', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    holdGemini(s);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const p = (await s.repo.getProject(p0.id))!;
    p.config.agents.gemini.url = 'https://gemini.google.com/app/othergemthread9';
    await s.repo.putProject(p);
    releaseGemini(s);
    await s.run(p0.id, 2);
    const t = find(s, (x) => x.session === 'gemini' && x.kind === 'research');
    expect(t.state).toBe('blocked');
    expect(t.error).toMatch(/conversation changed/);
    expect(s.world.calls.filter((c) => c.op === 'insert')).toEqual(expect.not.arrayContaining([expect.objectContaining({ url: GEM })]));
  });

  it('never types a pending turn whose log shows it may have gone out without a later decision', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    holdGemini(s);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, (x) => x.phase === 'researching');
    const t = find(s, (x) => x.session === 'gemini' && x.kind === 'research');
    // Inconsistent state (older version, manual edit): pending, but a send was logged.
    (s.repo as MemoryLoopRepository).turns.set(t.id, { ...t, attemptLog: [{ at: 1, outcome: 'unclear' }] });
    releaseGemini(s);
    await s.run(p0.id, 2);
    expect((await s.repo.getTurn(t.id))!.state).toBe('uncertain');
    expect(s.world.userTexts(GEM)).toHaveLength(0);
  });
});
