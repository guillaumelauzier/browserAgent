/**
 * Provider confirmations and stopped replies in the loop (Milestone 03, #33,
 * #34): a new reply that asks the owner to confirm an operation, or that was
 * stopped, is never marked replied. The loop holds for the owner on the #66
 * attention path (awaiting_user), nothing is typed or answered, resume checks
 * the page again first, and the reply is read once the page no longer shows
 * the request. Synthetic pages, Drive and conversations only.
 */
import { describe, expect, it } from 'vitest';
import { COORD, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';

const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter(isNext).length;
const inserts = (s: ReturnType<typeof setup>, url: string) => s.world.calls.filter((c) => c.op === 'insert' && c.url === url).length;
const confirmation = { text: 'Shall I create the Google Doc "SYN-001-Report" in the folder "Synthetic"? (yes/no)', options: ['yes', 'no'] };

async function researching() {
  const s = setup({ userUrls: true, slow: { perplexity: 3 } });
  const p0 = await s.create();
  await s.engine.initialize(p0.id);
  await until(s, p0.id, () => s.world.submissions(PPLX).length === 1);
  return { s, id: p0.id };
}

describe('provider confirmation and stopped replies hold for the owner (Milestone 03)', () => {
  it('a confirmation request is held, never answered; resume re-checks; the reply is read once the owner answered', async () => {
    const { s, id } = await researching();
    s.world.conv(PPLX).signals = { confirmation };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Perplexity asks for confirmation: Perplexity asks for confirmation before it goes on \(answers offered: yes \/ no\)/);
    // #33: the held session also carries the parsed operation and its checks (default policy: ask).
    expect(held.attentionHold?.sessions).toEqual([expect.objectContaining({ session: 'perplexity', kind: 'provider_confirmation', review: expect.objectContaining({ mode: 'ask' }) })]);
    const turn = (await s.engine.view(id)).turns.find((t) => t.session === 'perplexity')!;
    expect(turn).toMatchObject({ state: 'blocked', blockKind: 'other' });
    expect(turn.reply).toBeUndefined();
    // Nothing typed: no "yes", no retyped prompt, while held.
    await s.run(id, 5);
    expect(inserts(s, PPLX)).toBe(1);
    expect(s.world.userTexts(PPLX)).toHaveLength(1);

    // Resume before answering: still held, still nothing typed.
    const again = await s.engine.resume(id);
    expect(again.status).toBe('awaiting_user');
    expect(again.blockedReason).toMatch(/^Still needs attention: Perplexity: Perplexity asks for confirmation/);
    expect(inserts(s, PPLX)).toBe(1);

    // The owner answered in the conversation; the page no longer asks: the reply is read and the wave goes on.
    delete s.world.conv(PPLX).signals;
    const resumed = await s.engine.resume(id);
    expect(resumed.attentionHold).toBeUndefined();
    await until(s, id, () => nexts(s) === 2);
    expect(inserts(s, PPLX)).toBe(1);
  });

  it('a stopped reply is held, never read as final, and nothing is retyped', async () => {
    const { s, id } = await researching();
    s.world.conv(PPLX).signals = { interrupted: 'You stopped this response' };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Perplexity stopped its reply: .*stopped before it finished/);
    expect(held.attentionHold?.sessions).toEqual([{ session: 'perplexity', kind: 'interrupted' }]);
    const turn = (await s.engine.view(id)).turns.find((t) => t.session === 'perplexity')!;
    expect(turn.state).toBe('blocked');
    expect(turn.reply).toBeUndefined();
    await s.run(id, 5);
    expect(inserts(s, PPLX)).toBe(1);
    expect(nexts(s)).toBe(1);
  });

  it('optional follow-up suggestions do not hold: the reply is read and nothing is clicked or typed', async () => {
    const { s, id } = await researching();
    s.world.conv(PPLX).signals = { suggestions: ['Related question one', 'Related question two'] };
    await until(s, id, () => nexts(s) === 2);
    expect(inserts(s, PPLX)).toBe(1);
    expect((await s.engine.view(id)).project.attentionHold).toBeUndefined();
  });

  it('a coordinator reply that asks for confirmation is held before it is read as a wave', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    s.world.conv(COORD).signals = { confirmation: { text: 'Shall I proceed with the next wave?', options: ['Yes', 'No'] } };
    await s.engine.initialize(p0.id);
    const held = await until(s, p0.id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/ChatGPT asks for confirmation/);
    expect(inserts(s, PPLX)).toBe(0);
    const coordinatorTypes = inserts(s, COORD);
    await s.run(p0.id, 5);
    expect(inserts(s, COORD)).toBe(coordinatorTypes);
  });
});
