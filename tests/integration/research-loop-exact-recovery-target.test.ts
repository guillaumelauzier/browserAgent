import { describe, expect, it } from 'vitest';
import { exactLoop, LABELS, promptOf, waveReply } from './exactHarness';

describe('Exact multi-researcher recovery', () => {
  it('retries the selected timed-out researcher after restart without retyping either sibling', async () => {
    const h = await exactLoop({ waves: 1, withhold: new Set([0, 1]) });
    for (const r of h.rp.researchers.slice(0, 2)) {
      const c = h.convs.get(r.id)!;
      c.respond = () => ({ text: 'Still researching (synthetic).', polls: 10_000 });
    }
    await h.engine.start(h.id);
    await h.until(() => h.submitted().length >= 8, 300);
    const v = await h.engine.view(h.id);
    const [first, second] = v.assignments.filter(a => a.agent === 'perplexity').sort((a, b) => a.order - b.order);
    const turns = await Promise.all([first!, second!].map(a => h.repo.getTurn(a.turnIds.at(-1)!)));
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      const a = [first!, second!][i]!;
      await h.repo.putTurn({ ...t, state: 'timed_out', deadline: h.clock.t - 1 });
      await h.repo.putAssignment({ ...a, status: 'timed_out' });
    }
    h.restart();
    const before = h.submitted();
    await expect(h.engine.retryAgent(h.id, 'perplexity')).rejects.toThrow(/Several assignments/);
    await expect(h.engine.retryAgent(h.id, 'gemini', { assignmentId: second!.id })).rejects.toThrow(/nothing to retry/);
    await expect(h.engine.retryAgent(h.id, 'perplexity', { assignmentId: second!.id, turnId: 'stale-turn' })).rejects.toThrow(/message changed/);
    expect(h.submitted()).toEqual(before);
    await h.engine.retryAgent(h.id, 'perplexity', { assignmentId: second!.id, turnId: turns[1]!.id });
    expect((await h.repo.getTurn(turns[0]!.id))?.state).toBe('timed_out');
    expect((await h.repo.getTurn(turns[1]!.id))?.state).toBe('submitted');
    expect((await h.repo.getTurn(turns[1]!.id))!.deadline).toBeGreaterThan(h.clock.t);
    expect(h.submitted()).toEqual(before);
  });

  it('holds a long changed tail, rejects generic retry, and adopts the complete late-rendered message once', async () => {
    const prompt = promptOf(1, 0) + '\n' + 'Synthetic long scope. '.repeat(320) + 'Exact tail.';
    const h = await exactLoop({ waves: 1, reply: wave => waveReply(wave).replace(promptOf(wave, 0), prompt) });
    const first = h.rp.researchers[0]!;
    const c = h.convs.get(first.id)!;
    const original = c.respond;
    c.respond = (text, conversation) => {
      conversation.messages.at(-1)!.text = text.replace('Exact tail.', 'Wrong tail.');
      return original(text, conversation);
    };
    await h.engine.start(h.id);
    await h.until(p => p.status === 'awaiting_user');
    const a = (await h.engine.view(h.id)).assignments.find(a => a.exact?.hold?.kind === 'submitted_mismatch')!;
    expect(a).toBeTruthy();
    const before = h.submitted();
    await expect(h.engine.retryAgent(h.id, 'perplexity', { assignmentId: a.id, turnId: a.turnIds.at(-1), confirmDuplicate: true })).rejects.toThrow(/Exact wave card/);
    await expect(h.engine.exactResolve(a.id, { kind: 'recheck_submission' })).rejects.toThrow(/complete prompt could not be confirmed/);
    expect(h.submitted()).toEqual(before);
    c.messages.find(m => m.role === 'user')!.text = prompt;
    h.restart();
    await h.engine.exactResolve(a.id, { kind: 'recheck_submission' });
    await h.until(() => h.submitted().length >= 8, 300);
    expect(h.submitted().map(s => s.text)).toEqual([prompt, ...LABELS.slice(1).map((_, i) => promptOf(1, i + 1))]);
    expect((await h.repo.getAssignment(a.id))?.exact?.submitVerified?.via).toBe('page');
  });

  it('reconciles an unconfirmed click on Resume when its message appears later, without a second send', async () => {
    const h = await exactLoop({ waves: 1 });
    const r = h.rp.researchers[0]!;
    const c = h.convs.get(r.id)!;
    c.unclearSubmit = true;
    await h.engine.start(h.id);
    await h.until(p => p.status === 'awaiting_user');
    const a = (await h.engine.view(h.id)).assignments.find(a => a.exact?.hold?.kind === 'send_unconfirmed')!;
    expect(a).toBeTruthy();
    const before = h.submitted();
    expect(before).toHaveLength(1);
    c.messages.push({ role: 'user', text: promptOf(1, 0) });
    h.restart();
    await h.engine.resume(h.id);
    await h.until(() => h.submitted().length >= 8, 300);
    expect(h.submitted().map(s => s.text)).toEqual(LABELS.map((_, i) => promptOf(1, i)));
    expect((await h.repo.getAssignment(a.id))?.exact?.submitVerified?.via).toBe('page');
  });
});
