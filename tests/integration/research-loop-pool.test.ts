/**
 * The research loop engine driving a researcher pool (opt-in link to a
 * registry project): roster snapshot and nonce in "Next", v2 envelopes,
 * scheduler and leases with the fencing token checked before every send,
 * rollover freeze, Drive delivery receipts and the master register gate.
 * Synthetic only: fake chat pages, fake Drive, fake register.
 */
import { describe, expect, it } from 'vitest';
import { updateResearcher } from '../../src/research/orchestration/registry';
import { SHEET_ID } from '../orchestrationFixtures';
import { pool } from './poolHarness';

describe('research loop with a researcher pool (opt-in)', () => {
  it('runs a full wave: nonce "Next", pool dispatch under leases, receipts, register gate', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'ready');
    expect(p.blockedReason).toMatch(/Round complete/);

    // "Next" carried the briefing (roster IDs, never URLs) and a nonce.
    expect(s.nexts).toHaveLength(1);
    expect(s.nexts[0]).toMatch(/bia\.assignments\/v2/);
    expect(s.nexts[0]).toMatch(/\[bia nonce n-[a-z0-9]{16}\]$/);
    for (const r of s.rp.researchers) {
      expect(s.nexts[0]).toContain(r.id);
      expect(s.nexts[0]).not.toContain(r.conversationUrl!);
    }
    // Each researcher's own conversation got exactly its assignment; the legacy agents got nothing.
    for (const [i, r] of s.rp.researchers.entries()) expect(s.prompts(r.id)).toEqual([expect.stringContaining(`[Assignment W-001-A${i + 1} `)]);
    expect(s.world.calls.some((c) => c.url.includes('legacy'))).toBe(false);

    const v = await s.engine.view(s.id);
    expect(v.assignments).toHaveLength(4);
    for (const a of v.assignments) {
      expect(a.status).toBe('completed');
      expect(a.v2?.receipt).toMatchObject({ method: 'drive_api', content: 'checked', waveId: 'W-001' });
      expect(a.v2?.finished).toBe(true);
      expect(a.v2?.lease).toBeUndefined();
      expect(await s.leases.current(a.v2!.conversationKey, s.clock.t)).toBeUndefined();
    }
    // Receipts went to the coordinator (IDs only), and the register now has one row per evidence ID.
    const coordTexts = s.world.userTexts(s.coord);
    expect(coordTexts.at(-1)).toMatch(/verified_receipts/);
    expect(coordTexts.at(-1)).not.toMatch(/docs\.google\.com/);
    expect(s.sheet.values).toHaveLength(5);
    expect(s.sheet.calls.every((c) => c.startsWith('getValues:'))).toBe(true);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(p.orchestration?.briefedGeneration).toBe(1);
    expect(p.orchestration?.registerSnapshot).toHaveLength(4);

    // The next wave: no second briefing, a new nonce, then completion.
    await s.engine.requestNext(s.id);
    const done = await s.until((x) => x.status === 'completed');
    expect(done.phase).toBe('completed');
    expect(s.nexts).toHaveLength(2);
    expect(s.nexts[1]).toMatch(/^Next\n\[bia nonce /);
  });

  it('keeps "Next" blocked until the master register records the wave', async () => {
    const s = await pool({ integrate: false });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    expect(p.blockedReason).toMatch(/master register does not record wave W-001/);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/master register/);
    expect(s.nexts).toHaveLength(1);

    // The owner fixes the register, then resumes: the gate is checked again (read-only) and opens.
    for (const a of (await s.engine.view(s.id)).assignments) s.sheet.values.push([a.v2!.evidenceIds[0]!, a.v2!.assignmentId, 'W-001', a.v2!.receipt!.fileId, 'integrated', new Date(s.clock.t).toISOString()]);
    const after = await s.engine.resume(s.id);
    expect(after.phase).toBe('ready');
    const rounds = (await s.repo.detail(s.id))!.rounds;
    expect(rounds.at(-1)!.state).toBe('completed');
    expect(rounds.at(-1)!.wave?.gate?.open).toBe(true);
  });

  it('never types into a conversation whose lease was taken over; sends once it is free again', async () => {
    const s = await pool();
    const first = s.rp.researchers[0]!;
    const conv = s.convs.get(first.id)!;
    // The page is busy, so nothing is typed in the step that leases it.
    conv.pending = { text: 'earlier answer', polls: 3, left: 3 };
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching', 10);
    await s.step(1);
    const a = (await s.engine.view(s.id)).assignments.find((x) => x.v2?.agentId === first.id)!;
    expect(a.v2?.lease).toBeDefined();
    expect(s.prompts(first.id)).toEqual([]);

    // Another worker takes the conversation over (our lease released, a new token issued).
    await s.leases.release(a.v2!.conversationKey, a.v2!.lease!.fencingToken, s.clock.t);
    const other = await s.leases.acquire({ conversationKey: a.v2!.conversationKey, projectId: s.rp.id, agentId: first.id, holder: 'other-worker', now: s.clock.t, ttlMs: 60_000 });
    expect(other.ok).toBe(true);
    delete conv.pending;
    await s.step(3);
    expect(s.prompts(first.id)).toEqual([]);
    const turn = (await s.repo.detail(s.id))!.turns.find((t) => t.assignmentId === a.id)!;
    expect(turn.state).toBe('pending');
    expect(turn.error).toMatch(/in use elsewhere/);

    // The other worker is done: the assignment is sent with a fresh token.
    if (other.ok) await s.leases.release(other.lease.conversationKey, other.lease.fencingToken, s.clock.t);
    await s.until((x) => x.phase === 'ready');
    expect(s.prompts(first.id)).toHaveLength(1);
  });

  it('holds "Next" while a coordinator rollover is in progress', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    const intent = await s.rollover.begin(s.rp.id, 'owner_request', { pending: [], waves: { lastWave: 0, usedWaveIds: [] } });
    const p = await s.engine.start(s.id);
    expect(p.status).toBe('awaiting_user');
    expect(p.blockedReason).toMatch(/rollover is in progress/);
    expect(s.world.userTexts(s.coord)).toEqual([]);

    await s.rollover.rollback(intent.id, 'owner cancelled');
    await s.engine.resume(s.id);
    await s.until((x) => x.phase === 'ready');
    expect(s.nexts).toHaveLength(1);
  });

  it('rejects a reply that does not echo the nonce, and dispatches nothing', async () => {
    const s = await pool({ staleNonce: true });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    const coord = s.world.userTexts(s.coord);
    expect(coord[1]).toMatch(/nonce mismatch/);
    expect(coord[1]).toMatch(/Copy the nonce n-/);
    const v = await s.engine.view(s.id);
    expect(v.rounds.at(-1)!.researchId).toBe('W-001');
    expect(v.assignments).toHaveLength(4);
  });

  it('lets an optional researcher fail without blocking the wave; required ones still gate it', async () => {
    const s = await pool();
    const optional = s.rp.researchers[3]!;
    const rp = await s.registry.save(updateResearcher(s.rp, optional.id, { required: false }, s.clock.t), s.rp.revision);
    s.rp.researchers.splice(0, 4, ...rp.researchers);
    // The optional researcher reports that it could not publish.
    s.convs.get(optional.id)!.respond = (text) => ({ text: '```json\n' + JSON.stringify({ type: 'delivery_receipt', assignment_id: text.match(/\[Assignment (\S+)/)![1], agent_id: optional.id, status: 'failed' }) + '\n```', polls: 1 });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    const p = await s.until((x) => x.phase === 'ready');
    expect(p.status).toBe('awaiting_user');
    const v = await s.engine.view(s.id);
    expect(v.assignments.find((a) => a.v2?.agentId === optional.id)!.status).toBe('failed');
    expect(s.world.userTexts(s.coord).at(-1)).toMatch(/Not delivered \(optional researchers, do not record\): W-001-A4/);
    expect(s.sheet.values).toHaveLength(4);
  });

  it('refuses links that could not pass the gates, and links only between waves', async () => {
    const s = await pool();
    await expect(s.engine.linkRegistry(s.id, 'prj-missing')).rejects.toThrow(/No such researcher-pool project/);
    const noRegister = await s.registry.save({ ...s.rp, drive: { ...s.rp.drive, registerSpreadsheetId: undefined as unknown as string } }, s.rp.revision);
    await expect(s.engine.linkRegistry(s.id, noRegister.id)).rejects.toThrow(/no master register/);
    await s.registry.save({ ...noRegister, drive: { ...noRegister.drive, registerSpreadsheetId: SHEET_ID } }, noRegister.revision);
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.engine.pause(s.id);
    await expect(s.engine.linkRegistry(s.id, null)).rejects.toThrow(/never changes protocol halfway/);
  });

  it('gives conversations and scheduler slots back when the loop is stopped', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.step(1);
    await s.engine.stop(s.id);
    const state = (await s.schedulerStore.load())!;
    expect(state.running).toEqual([]);
    expect(state.queue).toEqual([]);
    expect(await s.leases.live(s.clock.t)).toEqual([]);
  });
});
