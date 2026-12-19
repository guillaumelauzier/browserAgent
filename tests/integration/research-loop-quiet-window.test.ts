/**
 * Reply completion from the page's own quiet time (#174). A reply that finished
 * while the loop was not looking is read at the first step that sees the page
 * quiet for `replyQuietMs`, instead of after two steps. The rule is unchanged:
 * not generating, a new reply, the same text for the whole window and the page
 * quiet. Concurrent projects step independently. Synthetic pages and Drive only.
 */
import { describe, expect, it } from 'vitest';
import type { ChatTurn } from '../../src/research/loop/types';
import { completion, quietSince } from '../../src/research/orchestration/adapters/common';
import { inspection } from '../adapterFixtures';
import { COORD, GEM, PPLX } from './loopFakes';
import { setup, until } from './loopHarness';

/** Finishes the coordinator's pending reply now, as the page would, without the engine looking. */
function finishUnseen(s: ReturnType<typeof setup>, text?: string) {
  const c = s.world.conv(COORD);
  const done = c.pending!;
  delete c.pending;
  c.messages.push({ role: 'assistant', text: text ?? done.text });
  c.lastChange = s.clock.now();
}

async function setupTurn() {
  const s = setup({ userUrls: true });
  const p = await s.create();
  const init = await s.engine.initialize(p.id);
  const turn = (await s.repo.getTurn(init.pendingTurnId!))!;
  expect(turn.state).toBe('submitted');
  return { s, id: p.id, turnId: turn.id };
}

const turnOf = async (s: ReturnType<typeof setup>, id: string): Promise<ChatTurn> => (await s.repo.getTurn(id))!;

describe('reply completion from the page quiet time (#174)', () => {
  it('a reply that finished unseen is read at the first step that sees the page quiet long enough', async () => {
    const { s, id, turnId } = await setupTurn();
    finishUnseen(s);
    s.clock.tick(2_000);
    await s.engine.advance(id);
    const t = await turnOf(s, turnId);
    expect(t.state).toBe('replied');
    expect(t.repliedAt).toBe(s.clock.now());
    // The window started at the page's last change, not at this step.
    expect(s.world.calls.filter((c) => c.op === 'submit' && c.url === s.world.conv(COORD).url)).toHaveLength(1);
  });

  it('a page that changed a moment ago still needs the full window', async () => {
    const { s, id, turnId } = await setupTurn();
    finishUnseen(s);
    s.clock.tick(300);
    await s.engine.advance(id);
    expect((await turnOf(s, turnId)).state).toBe('submitted');
    s.clock.tick(300);
    await s.engine.advance(id);
    expect((await turnOf(s, turnId)).state).toBe('submitted');
    s.clock.tick(500);
    await s.engine.advance(id);
    expect((await turnOf(s, turnId)).state).toBe('replied');
  });

  it('a text that changed since the last step starts the window now, whatever the page reports', async () => {
    const { s, id, turnId } = await setupTurn();
    finishUnseen(s, 'Partial reply');
    s.clock.tick(300);
    await s.engine.advance(id);
    expect((await turnOf(s, turnId)).poll?.length).toBe('Partial reply'.length);
    // The text grew, but the page claims an old last change: the window still restarts at this step.
    const c = s.world.conv(COORD);
    c.messages.at(-1)!.text = 'Partial reply, longer now';
    c.lastChange = s.clock.now() - 60_000;
    s.clock.tick(300);
    await s.engine.advance(id);
    const t = await turnOf(s, turnId);
    expect(t.state).toBe('submitted');
    expect(t.poll?.since).toBe(s.clock.now());
  });

  it('never reads a reply as finished while the page is generating, however quiet', async () => {
    const { s, id, turnId } = await setupTurn();
    // Pending reply: the fake reports `generating` until it is finished.
    s.world.conv(COORD).lastChange = s.clock.now() - 10 * 60_000;
    s.world.conv(COORD).pending!.left = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 5; i++) {
      s.clock.tick(5_000);
      await s.engine.advance(id);
    }
    expect((await turnOf(s, turnId)).state).toBe('submitted');
  });

  it('a full loop still completes with the same sends', async () => {
    const s = setup({ userUrls: true });
    const p = await s.create();
    await s.engine.initialize(p.id);
    const done = await until(s, p.id, (x) => x.status === 'completed', 120);
    expect(done.status).toBe('completed');
    expect(s.world.submissions(PPLX)).toHaveLength(2);
    expect(s.world.submissions(GEM)).toHaveLength(2);
  });
});

describe('adapter completion with page quiet time (#174)', () => {
  const baseline = { userCount: 1, assistantCount: 1 };
  const reply = (over: Parameters<typeof inspection>[1] = {}) => inspection('https://chatgpt.com/c/synthetic-quiet', { assistantCount: 2, lastAssistantText: 'Final text', ...over });

  it('quietSince ignores missing, negative and non-finite values', () => {
    expect(quietSince(10_000, 4_000)).toBe(6_000);
    for (const q of [undefined, -5, Number.NaN, Number.POSITIVE_INFINITY, 0]) expect(quietSince(10_000, q as number)).toBe(10_000);
  });

  it('completes on the first sight of a reply the page shows quiet for the whole window', () => {
    expect(completion(reply({ quietMs: 5_000 }), { baseline, now: 10_000, quietMs: 4_000 })).toMatchObject({ state: 'complete', reply: 'Final text' });
    expect(completion(reply({ quietMs: 3_000 }), { baseline, now: 10_000, quietMs: 4_000 }).state).toBe('generating');
    expect(completion(reply({ quietMs: 60_000, generating: true }), { baseline, now: 10_000, quietMs: 4_000 }).state).toBe('generating');
  });

  it('does not backdate a text that changed since the last poll', () => {
    const first = completion(reply({ lastAssistantText: 'Final', quietMs: 0 }), { baseline, now: 1_000, quietMs: 4_000 });
    const second = completion(reply({ quietMs: 60_000 }), { baseline, poll: first.poll!, now: 2_000, quietMs: 4_000 });
    expect(second.state).toBe('generating');
    expect(second.poll!.since).toBe(2_000);
  });
});

describe('concurrent projects in one tick (#174)', () => {
  it('steps every running project, overlapping their page reads', async () => {
    const s = setup({ userUrls: true });
    const a = await s.create();
    await s.engine.initialize(a.id);
    // A second project on its own conversations.
    const other = { coord: 'https://chatgpt.com/c/synthetic-second-coord', pplx: 'https://www.perplexity.ai/search/synthetic-second-pplx', gem: 'https://gemini.google.com/app/syntheticsecondgem' };
    s.world.add(other.coord, 'chatgpt', () => ({ text: 'still thinking', polls: Number.POSITIVE_INFINITY }));
    const b = await s.engine.create({ projectName: 'Second', coordinatorUrl: other.coord });
    await s.engine.initialize(b.id);
    let inFlight = 0;
    let peak = 0;
    const inspect = s.world.inspect.bind(s.world);
    s.world.inspect = async (tabId: number) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return inspect(tabId);
    };
    s.clock.tick(1_000);
    await s.engine.tick();
    expect(peak).toBe(2);
  });
});
