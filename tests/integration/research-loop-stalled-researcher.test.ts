import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { deriveResearchers } from '../../src/research/loop/overview';
import { watchReply } from '../../src/research/loop/stall';
import type { ChatTurn } from '../../src/research/loop/types';
import { ResearcherChip } from '../../src/ui/components/loop/ControlCentre';
import { pool } from './poolHarness';

const MIN = 60_000;

describe('a researcher whose page stops (4 Perplexity + 4 Gemini)', () => {
  it('warns once, lets the others finish, sends nothing again, and finishes when the page goes on', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'stall' });
    const stuck = s.rp.researchers[0]!;
    const conv = s.convs.get(stuck.id)!;
    const respond = conv.respond;
    conv.respond = (text, c) => ({ ...respond(text, c)!, polls: 1_000_000 });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const finished = async () => (await s.engine.view(s.id)).assignments.filter((a) => a.status === 'completed').length;
    for (let i = 0; i < 200 && (await finished()) < 7; i++) await s.step(1);
    expect(await finished()).toBe(7);

    const warnings = async () => (await s.engine.view(s.id)).events.filter((e) => e.message.includes('no new text'));
    expect(await warnings()).toEqual([]);
    for (let i = 0; i < 40; i++) {
      s.clock.tick(MIN);
      await s.engine.advance(s.id);
    }
    expect(await warnings()).toHaveLength(1);
    const v = await s.engine.view(s.id);
    // Only a warning: the loop is not stopped and the prompt went out once.
    expect(v.project.status).toBe('running');
    expect(s.prompts(stuck.id)).toHaveLength(1);
    expect(s.nexts).toHaveLength(1);
    const row = deriveResearchers(v, s.clock.t, s.rp).find((r) => r.id === stuck.id)!;
    expect(row).toMatchObject({ status: 'writing', quietSince: expect.any(Number) });
    expect(renderToStaticMarkup(createElement(ResearcherChip, { r: row }))).toContain('no new text since');

    conv.pending!.left = 1;
    await s.until((x) => x.phase === 'ready', 200);
    expect(s.prompts(stuck.id)).toHaveLength(1);
    expect((await s.engine.view(s.id)).turns.every((t) => t.watch === undefined || t.session === 'coordinator')).toBe(true);
  });
});

describe('watchReply', () => {
  const page = (research?: 'running') => ({ assistantCount: 1, generating: true, ...(research && { research: { state: research } }) }) as Parameters<typeof watchReply>[1];
  const turn = () => ({}) as ChatTurn;

  it('a streaming answer is never stalled and is not written on every step', () => {
    const t = turn();
    let writes = 0;
    for (let s = 0; s < 3_600; s += 3) {
      const c = watchReply(t, page(), `text ${s}`, s * 1_000);
      expect(c).not.toBe('stalled');
      if (c) writes++;
    }
    expect(writes).toBeLessThanOrEqual(61);
  });

  it('allows a deep research step twice as long', () => {
    const a = turn();
    const b = turn();
    watchReply(a, page(), 'x', 0);
    watchReply(b, page('running'), 'x', 0);
    expect(watchReply(a, page(), 'x', 15 * MIN)).toBe('stalled');
    expect(watchReply(b, page('running'), 'x', 15 * MIN)).toBeUndefined();
    expect(watchReply(b, page('running'), 'x', 30 * MIN)).toBe('stalled');
  });

  it('tells again only after new text and another stop', () => {
    const t = turn();
    watchReply(t, page(), 'x', 0);
    expect(watchReply(t, page(), 'x', 16 * MIN)).toBe('stalled');
    expect(watchReply(t, page(), 'x', 60 * MIN)).toBeUndefined();
    expect(watchReply(t, page(), 'y', 61 * MIN)).toBe('resumed');
    expect(watchReply(t, page(), 'y', 77 * MIN)).toBe('stalled');
  });
});
