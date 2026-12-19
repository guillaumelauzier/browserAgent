/**
 * Unlinked (pool-of-two) loops on assignment protocol v2 (#35): new waves
 * get a nonce "Next" (briefed once, like linked loops), v2 envelopes and v2
 * delivery reports. Waves stored under v1 stay readable and finish under v1
 * after a restart, without anything being sent again. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { IndexedDbLoopRepository } from '../../src/research/loop/LoopRepository';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import { legacyRegistryProjectId } from '../../src/research/orchestration/registry';
import { openDatabase } from '../../src/storage/indexeddb/db';
import { COORD, GEM, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';

const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter(isNext);

describe('unlinked loops on protocol v2 (#35)', () => {
  it('briefs the coordinator once, writes a fresh nonce into every "Next" and dispatches v2 envelopes', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, () => nexts(s).length === 2);
    const [first, second] = nexts(s);
    // First "Next": the same briefing linked loops get, with the derived pool of two by ID and never a conversation URL.
    expect(first).toContain('This project now uses the bia.assignments/v2 assignment protocol');
    expect(first).toContain(`"project_id": "${legacyRegistryProjectId(p0.id)}"`);
    expect(first).toMatch(/- perplexity \(perplexity, optional\)\n- gemini \(gemini, optional\)/);
    for (const url of [PPLX, GEM, COORD]) expect(first).not.toContain(url);
    // Later "Next": no briefing, a new nonce.
    expect(second).toMatch(/^Next\n\[bia nonce n-[a-z0-9]{16}\]$/);
    const nonceOf = (t: string) => t.match(/\[bia nonce (n-[a-z0-9]+)\]/)![1];
    expect(nonceOf(first!)).not.toBe(nonceOf(second!));

    const v = await s.engine.view(p0.id);
    expect(v.project.protocolV2BriefedAt).toBeDefined();
    const r1 = v.rounds.find((r) => r.researchId === 'DFS-001')!;
    expect(r1.protocolV2?.nonce).toBe(nonceOf(first!));
    const mine = v.assignments.filter((a) => a.roundId === r1.id);
    expect(mine.map((a) => a.envelope?.assignmentId).sort()).toEqual(['DFS-001-A1', 'DFS-001-A2']);
    // The researchers were asked for a v2 delivery report, and their report was read.
    expect(s.world.userTexts(PPLX)[0]).toContain('"type":"delivery_receipt","assignment_id":"DFS-001-A1"');
    expect(mine.every((a) => a.envelope?.report?.status === 'published' && a.status === 'completed')).toBe(true);
    // The unified delivery gate binds the wave as before.
    expect(r1.poolWave?.roster.waveId).toBe('DFS-001');
  });

  it('a v1 answer to a v2 "Next" is not dispatched: the coordinator is asked again in v2, with the same nonce', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    s.world.conv(COORD).noV2 = true;
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).turns.some((t) => t.kind === 'correction'));
    expect(s.world.userTexts(PPLX)).toEqual([]);
    let v = await s.engine.view(p0.id);
    expect(v.assignments).toEqual([]);
    const correction = v.turns.find((t) => t.kind === 'correction')!;
    expect(correction.text).toContain(`Copy the nonce ${v.rounds[0]!.protocolV2!.nonce}`);
    expect(v.project.protocolV2BriefedAt).toBeUndefined();
    // Briefed now: the corrected reply is accepted.
    s.world.conv(COORD).noV2 = false;
    await until(s, p0.id, (x) => x.phase === 'researching');
    v = await s.engine.view(p0.id);
    expect(v.assignments.every((a) => a.envelope)).toBe(true);
  });

  it('migration safety: a wave persisted mid-way under v1 resumes after a restart under v1, nothing resent; the next wave is v2', async () => {
    const handle = openDatabase(`loop-v1-${Math.random()}`);
    const repo = new IndexedDbLoopRepository(() => handle);
    const s = setup({ userUrls: true, repo });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    // Hold the coordinator once the setup is answered, so the first "Next" stays unsent.
    await until(s, p0.id, (x) => {
      if (x.phase === 'checking_sessions') s.world.conv(COORD).pending = { text: 'still answering', left: 1_000_000 };
      return x.phase === 'requesting_next';
    });

    // What an engine from before #35 stored: a v1 round whose bare "Next" was sent and is awaiting its reply.
    const conv = s.world.conv(COORD);
    delete conv.pending;
    let d = (await repo.detail(p0.id))!;
    const round = d.rounds[0]!;
    const turn = d.turns.find((t) => t.kind === 'next')!;
    const { protocolV2: _v2, ...v1Round } = round;
    const users = conv.messages.filter((m) => m.role === 'user').length;
    const assistants = conv.messages.filter((m) => m.role === 'assistant').length;
    await repo.putRound(v1Round);
    await repo.putTurn({ ...turn, text: 'Next', state: 'submitted', submittedAt: s.clock.now(), deadline: s.clock.now() + 600_000, baseline: { userCount: users, assistantCount: assistants } });
    conv.messages.push({ role: 'user', text: 'Next' });
    conv.lastChange = s.clock.now();
    // The coordinator answers the v1 "Next" in v1 (no nonce to answer).
    conv.pending = { ...conv.respond('Next', conv)!, left: 1 };

    // Worker restart: a new engine over the persisted IndexedDB records.
    const engine2 = new ResearchLoopEngine({ repo: new IndexedDbLoopRepository(() => handle), chat: s.world, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 } });
    await engine2.recover();
    const step = async (cond: () => Promise<boolean> | boolean, max = 80) => {
      for (let i = 0; i < max && !(await cond()); i++) {
        s.clock.tick(1_000);
        await engine2.advance(p0.id);
      }
      expect(await cond()).toBe(true);
    };
    await step(async () => (await repo.detail(p0.id))!.project.phase === 'researching');
    d = (await repo.detail(p0.id))!;
    // The v1 round stays v1: v1 assignments and v1 prompts, the "Next" never typed again.
    expect(d.rounds[0]!.protocolV2).toBeUndefined();
    expect(d.assignments.every((a) => !a.envelope)).toBe(true);
    expect(s.world.userTexts(PPLX)[0]).toMatch(/^\[Research task DFS-001 · round 1 · Perplexity/);
    expect(s.world.calls.filter((c) => c.op === 'insert' && c.url === COORD && c.text === 'Next')).toHaveLength(0);

    // A second restart in the middle of the v1 research: the v1 reports are read; nothing is resent.
    const engine3 = new ResearchLoopEngine({ repo: new IndexedDbLoopRepository(() => handle), chat: s.world, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 } });
    await engine3.recover();
    for (let i = 0; i < 80 && nexts(s).length < 2; i++) {
      s.clock.tick(1_000);
      await engine3.advance(p0.id);
    }
    d = (await repo.detail(p0.id))!;
    const v1 = d.assignments.filter((a) => a.roundId === round.id);
    expect(v1.map((a) => a.status)).toEqual(['completed', 'completed']);
    expect(v1.every((a) => a.report?.status === 'published' && a.poolReceipt)).toBe(true);
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);

    // The next wave is v2, with the one-time briefing.
    const all = nexts(s);
    expect(all).toHaveLength(2);
    expect(all[0]).toBe('Next');
    expect(all[1]).toContain('bia.assignments/v2');
    expect(all[1]).toMatch(/\nNext\n\[bia nonce n-[a-z0-9]{16}\]$/);
    for (let i = 0; i < 40 && (await repo.detail(p0.id))!.project.phase !== 'researching'; i++) {
      s.clock.tick(1_000);
      await engine3.advance(p0.id);
    }
    d = (await repo.detail(p0.id))!;
    expect(d.assignments.filter((a) => a.roundId !== round.id).map((a) => a.envelope?.assignmentId).sort()).toEqual(['DFS-002-A1', 'DFS-002-A2']);
  });
});
