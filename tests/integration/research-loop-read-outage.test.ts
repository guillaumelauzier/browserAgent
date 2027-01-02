/**
 * Google reads that fail for a while (#36, #42): a short interruption at any stage of a wave
 * is waited out without the owner, a long one asks the owner once, and a problem only the
 * owner can fix stops at once. Nothing is sent, and no gate opens, while reads fail.
 * Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import { exactLoop } from './exactHarness';
import { pool } from './poolHarness';

type Kind = 'outage' | 'denied';

/** One switch for every Drive and register read. */
function google(h: { drive: unknown; sheet: unknown }) {
  const state: { down?: Kind } = {};
  for (const [target, ops] of [[h.drive, ['fileMeta', 'listFolder', 'readText']], [h.sheet, ['getValues']]] as const) {
    const t = target as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const op of ops) {
      const real = t[op]!.bind(target);
      t[op] = async (...args) => {
        if (state.down === 'outage') throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive error 503: backend error', false, { status: 503 });
        if (state.down === 'denied') throw new AgentError('DATA_SOURCE_ERROR', 'denied', false, { status: 403, kind: 'permission_denied' });
        return real(...args);
      };
    }
  }
  return state;
}

const STAGES = ['requesting_next', 'researching', 'reconciling'] as const;

describe('linked pool: Google does not answer', () => {
  for (const stage of STAGES) {
    it(`three minutes during "${stage}": waits, sends nothing more, and finishes both waves without the owner`, async () => {
      const h = await pool({ waves: 2 });
      await h.engine.linkRegistry(h.id, h.rp.id);
      const g = google(h);
      await h.engine.command({ projectId: h.id, action: 'continuous', limit: 1 });
      await h.engine.start(h.id);
      // Wave 2 for the "Next" re-check of wave 1's documents; otherwise wave 1.
      await h.until((p) => p.phase === stage && (stage !== 'requesting_next' || h.nexts.length === 1));
      g.down = 'outage';
      const nextsBefore = h.nexts.length;
      for (let i = 0; i < 180; i++) expect((await h.step()).status).toBe('running');
      expect(h.nexts.length).toBeLessThanOrEqual(Math.max(nextsBefore, 1));
      expect((await h.engine.view(h.id)).rounds.at(-1)?.wave?.gate?.open ?? false).toBe(false);
      delete g.down;
      const done = await h.until((p) => p.phase === 'ready', 200);
      expect(done.readOutage).toBeUndefined();
      expect(h.nexts).toHaveLength(2);
      for (const r of h.rp.researchers) expect(h.prompts(r.id)).toHaveLength(2);
    });

    it(`half an hour during "${stage}": asks the owner once, also across a restart, and Resume finishes`, async () => {
      const notices: string[] = [];
      const h = await pool({ waves: 2 });
      h.deps.notify = (_p, m) => void notices.push(m);
      await h.engine.linkRegistry(h.id, h.rp.id);
      const g = google(h);
      await h.engine.command({ projectId: h.id, action: 'continuous', limit: 1 });
      await h.engine.start(h.id);
      await h.until((p) => p.phase === stage && (stage !== 'requesting_next' || h.nexts.length === 1));
      g.down = 'outage';
      await h.step(120);
      h.restart();
      const held = await h.until((p) => p.status === 'awaiting_user', 1_200);
      expect(held.blockedReason).toMatch(/Google|register/);
      await h.step(600);
      expect(notices).toHaveLength(1);
      delete g.down;
      await h.engine.resume(h.id);
      await h.until((p) => p.phase === 'ready', 200);
      expect(h.nexts).toHaveLength(2);
      for (const r of h.rp.researchers) expect(h.prompts(r.id)).toHaveLength(2);
    });
  }

  it('access denied stops at once', async () => {
    const h = await pool();
    await h.engine.linkRegistry(h.id, h.rp.id);
    const g = google(h);
    await h.engine.start(h.id);
    await h.until((p) => p.phase === 'reconciling');
    g.down = 'denied';
    const held = await h.until((p) => p.status === 'awaiting_user', 20);
    expect(held.readOutage).toBeUndefined();
  });
});

describe('exact mode: Google does not answer', () => {
  for (const [name, at] of [
    ['before the prompts are sent', (h: Awaited<ReturnType<typeof exactLoop>>) => h.until((p) => p.phase === 'requesting_next')],
    ['while prompts are being sent', (h) => h.until(async () => h.typed().length >= 2)],
    ['while documents are checked', (h) => h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.researchDoneAt).length >= 1)],
  ] as [string, (h: Awaited<ReturnType<typeof exactLoop>>) => Promise<unknown>][]) {
    it(`three minutes ${name}: waits and every researcher still gets its prompt once`, async () => {
      const h = await exactLoop({ waves: 1 });
      const g = google(h);
      await h.engine.start(h.id);
      await at(h);
      g.down = 'outage';
      for (let i = 0; i < 180; i++) {
        await h.step();
        const p = (await h.engine.view(h.id)).project;
        expect(p.status, p.blockedReason).toBe('running');
      }
      delete g.down;
      await h.until(async () => (await h.engine.view(h.id)).assignments.filter((a) => a.artifact).length === 8);
      for (const r of h.rp.researchers) expect(h.submitted().filter((m) => m.url === r.conversationUrl)).toHaveLength(1);
    });
  }

  it('access denied stops at once', async () => {
    const h = await exactLoop({ waves: 1 });
    const g = google(h);
    await h.engine.start(h.id);
    await h.until((p) => p.phase === 'requesting_next');
    g.down = 'denied';
    await h.until((p) => p.status === 'awaiting_user');
    expect(h.typed()).toEqual([]);
  });
});
