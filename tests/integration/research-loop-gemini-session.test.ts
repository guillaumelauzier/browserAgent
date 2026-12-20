/**
 * Gemini researcher session in the loop (#34, Milestone 03), with the fake
 * chat world: model/mode labels are recorded with each reply as evidence, a
 * drift from the first-seen label warns once and never blocks, suggestion
 * chips never hold or get clicked, and a stopped Gemini reply holds for the
 * owner. Synthetic conversations and Drive only.
 */
import { describe, expect, it } from 'vitest';
import { COORD, GEM, isNext } from './loopFakes';
import { setup, until } from './loopHarness';

const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter(isNext).length;
const inserts = (s: ReturnType<typeof setup>, url: string) => s.world.calls.filter((c) => c.op === 'insert' && c.url === url).length;
const otherOps = (s: ReturnType<typeof setup>) => s.world.calls.filter((c) => !['open', 'inspect', 'insert', 'submit'].includes(c.op)).length;

async function started(slowGemini = 2) {
  const s = setup({ userUrls: true, slow: { gemini: slowGemini } });
  const p0 = await s.create();
  return { s, id: p0.id };
}

describe('Gemini researcher session in the loop (Milestone 03)', () => {
  it('records model and mode labels per reply; a drift warns once and the loop keeps going', async () => {
    const { s, id } = await started();
    s.world.conv(GEM).signals = { modelLabel: '2.5 Pro keyboard_arrow_down', modeLabel: 'Deep Research', conversationTitle: 'Synthetic title' };
    await s.engine.initialize(id);
    await until(s, id, () => nexts(s) === 2);
    let v = await s.engine.view(id);
    const first = v.turns.filter((t) => t.session === 'gemini' && t.state === 'replied');
    expect(first).toHaveLength(1);
    expect(first[0]!.pageLabels).toEqual({ model: '2.5 Pro', mode: 'Deep Research' });
    expect(v.events.some((e) => /model shown|mode shown/.test(e.message))).toBe(false);

    // The owner (or Gemini) switched the model between rounds: evidence and a warning, never a hold.
    s.world.conv(GEM).signals = { modelLabel: '2.5 Flash', modeLabel: 'Deep Research' };
    const done = await until(s, id, (p) => p.status === 'completed');
    expect(done.attentionHold).toBeUndefined();
    v = await s.engine.view(id);
    const replies = v.turns.filter((t) => t.session === 'gemini' && t.state === 'replied');
    expect(replies.map((t) => t.pageLabels?.model)).toEqual(['2.5 Pro', '2.5 Flash']);
    const warnings = v.events.filter((e) => e.level === 'warning' && /the model shown is "2\.5 Flash", not "2\.5 Pro" \(first seen in this session\)/.test(e.message));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/never changes the model picker/);
    expect(warnings[0]!.session).toBe('gemini');
    expect(v.project.labelBaselines?.gemini).toMatchObject({ model: '2.5 Pro', mode: 'Deep Research' });
    // The title is never stored as label evidence.
    expect(JSON.stringify(v.project.labelBaselines)).not.toContain('Synthetic title');
    // One prompt per round; nothing else typed into Gemini.
    expect(inserts(s, GEM)).toBe(2);
  });

  it('suggestion chips under a Gemini reply never hold and are never clicked', async () => {
    const { s, id } = await started();
    s.world.conv(GEM).signals = { suggestions: ['Compare with the synthetic baseline', 'Make it shorter'] };
    await s.engine.initialize(id);
    await until(s, id, () => nexts(s) === 2);
    expect((await s.engine.view(id)).project.attentionHold).toBeUndefined();
    expect(inserts(s, GEM)).toBe(1);
    // The driver only ever opened, read, typed and sent: no other operation (a chip click) exists or happened.
    expect(otherOps(s)).toBe(0);
  });

  it('a stopped Gemini reply holds for the owner and is never read as final', async () => {
    const { s, id } = await started(3);
    await s.engine.initialize(id);
    await until(s, id, () => s.world.submissions(GEM).length === 1);
    s.world.conv(GEM).signals = { interrupted: 'You stopped this response' };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.attentionHold?.sessions).toEqual([{ session: 'gemini', kind: 'interrupted' }]);
    const turn = (await s.engine.view(id)).turns.find((t) => t.session === 'gemini')!;
    expect(turn.state).toBe('blocked');
    expect(turn.reply).toBeUndefined();
    await s.run(id, 5);
    expect(inserts(s, GEM)).toBe(1);
    expect(nexts(s)).toBe(1);
  });
});
