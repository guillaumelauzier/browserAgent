/**
 * #44 G10: provider requests carry only their own project's data. Two
 * projects share one browser (one chat world, one registry, one scheduler and
 * lease store) and each runs a full wave. Every text typed into any
 * conversation is checked: it never contains another conversation's URL,
 * and nothing typed for one project names the other project. Synthetic
 * fixtures only; this is not live certification.
 */
import { describe, expect, it } from 'vitest';
import { pool } from './poolHarness';

describe('provider requests contain only their own project data (#44 G10)', () => {
  it('two projects, one wave each: no conversation receives another conversation URL or the other project', async () => {
    const a = await pool({ tag: 'canary-a', perplexity: 1, gemini: 1 });
    const b = await pool({ tag: 'canary-b', perplexity: 1, gemini: 1, shared: a.shared });
    for (const p of [a, b]) {
      await p.engine.linkRegistry(p.id, p.rp.id);
      await p.engine.start(p.id);
    }
    await a.until((x) => x.phase === 'ready');
    // Both share one fixture register, so B's register check sees A's rows too and waits: the wave's
    // prompts and receipts have been typed by then, which is what this test reads.
    await b.until((x) => x.phase === 'ready' || x.phase === 'reconciling');

    const urlsOf = (p: typeof a) => [p.coord, ...p.rp.researchers.map((r) => r.conversationUrl!)];
    const all = [...urlsOf(a), ...urlsOf(b)];
    const typedTo = (url: string) => a.world.userTexts(url).join('\n');
    let checked = 0;
    for (const [own, other] of [
      [a, b],
      [b, a],
    ] as const) {
      for (const url of urlsOf(own)) {
        const text = typedTo(url);
        expect(text.length, `something was typed into ${own.rp.id}`).toBeGreaterThan(0);
        // No conversation URL at all: not its own, not a sibling's, not the other project's.
        for (const u of all) expect(text.includes(u), `${own.rp.id} conversation received a conversation URL`).toBe(false);
        // Nothing from the other project: its registry ID or its loop.
        expect(text).not.toContain(other.rp.id);
        expect(text).not.toContain(other.id);
        checked++;
      }
    }
    expect(checked).toBe(6);
    // The researchers of each project did their wave (the check above is not vacuous).
    for (const p of [a, b]) for (const r of p.rp.researchers) expect(p.prompts(r.id).length).toBeGreaterThan(0);
  });
});
