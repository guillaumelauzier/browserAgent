/**
 * A checkpoint that fails once (storage or registry) leaves a loop the owner can
 * resume: nothing stored points at a round or message that was never saved, and
 * every message still goes out exactly once (#42). Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import type { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { pool } from './poolHarness';

type S = Awaited<ReturnType<typeof pool>>;
const WAVES = 2;

async function drive(s: S, engine: ResearchLoopEngine) {
  for (let i = 0; i < 400; i++) {
    const p = (await s.repo.getProject(s.id))!;
    if (p.status !== 'running') return p;
    s.clock.tick(1_000);
    await engine.advance(s.id);
  }
  throw new Error('the loop did not settle');
}

/** The checkpoint that stores a message of this kind fails once, storing nothing. */
function failCheckpoint(s: S, kind: 'next' | 'receipts', seq: number) {
  const real = s.repo.putCoordinatorCheckpoint.bind(s.repo);
  let failed = 0;
  s.repo.putCoordinatorCheckpoint = async (p, r, t) => {
    if (!failed && t.kind === kind && r.seq === seq) {
      failed += 1;
      throw new Error('synthetic storage failure');
    }
    return real(p, r, t);
  };
  return () => failed;
}

/** The pool record cannot be read once, when every document of wave 1 is verified and its receipts are next. */
function failPoolRead(s: S) {
  const registry = s.deps.orchestration!.registry;
  const get = registry.get.bind(registry);
  const addEvent = s.repo.addEvent.bind(s.repo);
  let failed = 0;
  let completed = 0;
  s.repo.addEvent = async (e) => {
    await addEvent(e);
    if (/verified in Google Drive \(/.test(e.message)) completed += 1;
  };
  registry.get = async (id) => {
    if (!failed && completed === s.rp.researchers.length) {
      const d = (await s.repo.detail(s.id))!;
      if (d.assignments.every((a) => a.status === 'completed') && !d.rounds[0]!.wave?.receiptsTurnId) {
        failed += 1;
        throw new Error('synthetic registry failure');
      }
    }
    return get(id);
  };
  return () => failed;
}

describe('a coordinator checkpoint that fails once', () => {
  it.each([
    ['the next-wave checkpoint', (s: S) => failCheckpoint(s, 'next', 2)],
    ['the receipts checkpoint', (s: S) => failCheckpoint(s, 'receipts', 1)],
    ['the pool read before the receipts', failPoolRead],
  ])('%s: Resume after a restart continues and sends everything once', async (_, arm) => {
    const s = await pool({ waves: WAVES, tag: 'failed-checkpoint' });
    const failures = arm(s);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.command({ projectId: s.id, action: 'continuous', limit: WAVES });
    await s.engine.start(s.id);
    const held = await drive(s, s.engine);
    expect(failures()).toBe(1);
    expect(held.status).toBe('awaiting_user');
    // The stored loop only points at records that exist, and no automatic round was used up.
    const stored = (await s.repo.detail(s.id))!;
    const current = stored.rounds.find((r) => r.id === held.currentRoundId);
    expect(current).toBeDefined();
    expect(current!.turnIds.every((id) => stored.turns.some((t) => t.id === id))).toBe(true);
    if (held.phase === 'reconciling') expect(stored.turns.some((t) => t.id === current!.wave?.receiptsTurnId)).toBe(true);
    expect(held.autoRoundsStarted ?? 0).toBe(0);

    const engine = s.restart();
    await engine.resume(s.id);
    expect((await drive(s, engine)).status).toBe('completed');
    for (const r of s.rp.researchers) {
      expect(s.prompts(r.id)).toHaveLength(WAVES);
      expect(new Set(s.prompts(r.id)).size).toBe(WAVES);
    }
    expect(s.nexts).toHaveLength(WAVES + 1);
    expect(s.world.userTexts(s.coord).filter((t) => t.includes('verified_receipts'))).toHaveLength(WAVES);
  }, 30_000);
});
