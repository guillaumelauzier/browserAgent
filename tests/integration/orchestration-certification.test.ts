/**
 * Research orchestration end-to-end certification on deterministic fixtures
 * (#42). These are synthetic runs, not live certification: no real provider,
 * Drive or account is touched. Live certification remains NOT EXECUTED until
 * the owner authorizes it (docs/M7-CERTIFICATION.md).
 */
import { describe, expect, it } from 'vitest';
import { addResearcher, removeResearcher, validateProject } from '../../src/research/orchestration/registry';
import { DEFAULT_SCHEDULER_CONFIG } from '../../src/research/orchestration/scheduler';
import { FOLDER_ID, geminiUrl, perplexityUrl, fixtureProject, seqRandom } from '../orchestrationFixtures';
import { World } from './orchestrationHarness';
import { baselineFolder, verifyDelivery, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate, receiptsMessage } from '../../src/research/orchestration/registerGate';
import { FakeDrive } from '../orchestrationDriveFakes';

const waves = (w: World, projectId: string) => w.oracle.dispatches.filter((d) => d.projectId === projectId);

describe('orchestration certification fixtures (#42)', () => {
  it('4 Perplexity + 4 Gemini researchers, three waves: every researcher dispatched exactly once per wave', async () => {
    const w = new World();
    await w.setupPrompt();
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    await w.addProject(p);
    for (let wave = 1; wave <= 3; wave++) {
      const r = await w.requestNext(p.id);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      // Next is blocked until the wave is fully delivered (barrier).
      expect(await w.requestNext(p.id)).toEqual({ ok: false, reason: 'barrier' });
      await w.drain(p.id);
      w.oracle.checkWave(r.roster);
    }
    expect(waves(w, p.id)).toHaveLength(24);
    for (const wid of ['W-001', 'W-002', 'W-003']) expect(new Set(waves(w, p.id).filter((d) => d.waveId === wid).map((d) => d.agentId)).size).toBe(8);
    expect(w.oracle.nexts).toHaveLength(3);
    expect(w.oracle.violations).toEqual([]);
  });

  it('expansion beyond four between waves never mutates the running wave roster', async () => {
    const w = new World({ ...DEFAULT_SCHEDULER_CONFIG, budgets: { perplexity: { maxConcurrent: 10, maxPerWindow: 100, windowMs: 3_600_000 }, gemini: { maxConcurrent: 10, maxPerWindow: 100, windowMs: 3_600_000 } }, maxParallelPerProject: 20, maxStartsPerTick: 20 });
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    await w.addProject(p);
    const first = await w.requestNext(p.id);
    if (!first.ok) throw new Error(first.reason);
    // Grow to 10 + 10 while wave 1 runs.
    let cur = (await w.registry.get(p.id))!;
    const rand = seqRandom('grow');
    for (let i = 4; i < 10; i++) {
      cur = addResearcher(cur, { provider: 'perplexity', conversationUrl: perplexityUrl(`grow-px-${i}`) }, w.clock, rand);
      cur = addResearcher(cur, { provider: 'gemini', conversationUrl: geminiUrl(`grow-gm-${i}`) }, w.clock, rand);
    }
    cur = removeResearcher(cur, cur.researchers[0]!.id, w.clock);
    await w.registry.save(cur, cur.revision - 13);
    expect(first.roster.agents).toHaveLength(8);
    await w.drain(p.id);
    w.oracle.checkWave(first.roster);
    expect(waves(w, p.id).filter((d) => d.waveId === 'W-001')).toHaveLength(8);
    // The removed researcher still completed wave 1 with its original ID.
    expect(waves(w, p.id).some((d) => d.agentId === p.researchers[0]!.id)).toBe(true);

    const second = await w.requestNext(p.id);
    if (!second.ok) throw new Error(second.reason);
    expect(second.roster.agents).toHaveLength(19);
    expect(second.roster.agents.some((a) => a.agentId === p.researchers[0]!.id)).toBe(false);
    await w.drain(p.id);
    w.oracle.checkWave(second.roster);
    expect(waves(w, p.id).filter((d) => d.waveId === 'W-002')).toHaveLength(19);
    expect(w.oracle.violations).toEqual([]);
  });

  it('coordinator rollover mid-cycle preserves pending work, blocks Next, and resumes with the same IDs', async () => {
    const w = new World();
    await w.setupPrompt();
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    await w.addProject(p);
    const w1 = await w.requestNext(p.id);
    if (!w1.ok) throw new Error(w1.reason);
    w.tick();
    await w.dispatchTick();
    // Half delivered, then the coordinator runs out of context.
    let k = 0;
    await w.deliverAll(p.id, () => k++ % 2 === 0);
    const { manager, intent, pending } = await w.rolloverCoordinator(p.id, 'p-coord-2');
    expect(pending.length).toBeGreaterThan(0);
    expect(intent.handoff!.text).toContain(pending[0]!.assignmentId);
    expect(await w.requestNext(p.id)).toEqual({ ok: false, reason: 'frozen' });
    // Researcher work continues during the rollover (only Next is frozen).
    await w.drain(p.id);
    expect(await w.requestNext(p.id)).toEqual({ ok: false, reason: 'frozen' });
    expect((await w.finishRollover(manager, intent.id)).state).toBe('activated');

    const after = (await w.registry.get(p.id))!;
    expect(validateProject(after)).toEqual([]);
    expect(after.coordinator.active.generation).toBe(2);
    expect(after.coordinator.archived[0]!.conversationUrl).toBe(p.coordinator.active.conversationUrl);
    expect(after.researchers).toEqual(p.researchers);

    const w2 = await w.requestNext(p.id);
    if (!w2.ok) throw new Error(w2.reason);
    expect(w2.envelope.waveId).toBe('W-002');
    await w.drain(p.id);
    w.oracle.checkWave(w1.roster);
    w.oracle.checkWave(w2.roster);
    expect(w.oracle.nexts.map((n) => [n.waveId, n.generation])).toEqual([
      ['W-001', 1],
      ['W-002', 2],
    ]);
    expect(waves(w, p.id)).toHaveLength(16);
    expect(w.oracle.violations).toEqual([]);
  });

  it('restart mid-wave: durable queue and leases prevent duplicate dispatch', async () => {
    const w = new World({ ...DEFAULT_SCHEDULER_CONFIG, maxParallelPerProject: 4, maxStartsPerTick: 3 });
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    await w.addProject(p);
    const r = await w.requestNext(p.id);
    if (!r.ok) throw new Error(r.reason);
    w.tick();
    await w.dispatchTick();
    const sentBefore = waves(w, p.id).length;
    expect(sentBefore).toBe(3);
    // Crash: drop in-memory scheduler state and rebuild from the store; leases are durable too.
    w.scheduler = undefined as never;
    await w.restart();
    expect(w.scheduler.running).toHaveLength(3);
    w.tick();
    await w.dispatchTick();
    // Running items survived the restart: only one more fits the per-project parallelism of 4.
    expect(waves(w, p.id).length).toBe(4);
    await w.drain(p.id);
    w.oracle.checkWave(r.roster);
    expect(waves(w, p.id)).toHaveLength(8);
    expect(w.oracle.violations).toEqual([]);
  });

  it('a second worker with a stale view cannot submit to a leased conversation', async () => {
    const w = new World();
    const p = fixtureProject({ perplexity: 1, gemini: 1 });
    await w.addProject(p);
    await w.requestNext(p.id);
    w.tick();
    await w.dispatchTick();
    const first = w.oracle.dispatches[0]!;
    const rival = await w.leases.acquire({ conversationKey: first.conversationKey, projectId: p.id, agentId: first.agentId, holder: 'worker-2', now: w.clock, ttlMs: 60_000 });
    expect(rival.ok).toBe(false);
    // After the lease expires, a takeover gets a higher token and the old worker is fenced out.
    const later = w.clock + 2 * 60 * 60_000;
    const takeover = await w.leases.acquire({ conversationKey: first.conversationKey, projectId: p.id, agentId: first.agentId, holder: 'worker-2', now: later, ttlMs: 60_000 });
    expect(takeover.ok).toBe(true);
    expect((await w.leases.validateFence(first.conversationKey, first.fencingToken, later)).ok).toBe(false);
  });

  it('two concurrent projects progress independently; a blocked project does not stall the other', async () => {
    const w = new World();
    const a = fixtureProject({ tag: 'a', perplexity: 4, gemini: 4 });
    const b = fixtureProject({ tag: 'b', perplexity: 4, gemini: 4 });
    await w.addProject(a);
    await w.addProject(b);
    const ra = await w.requestNext(a.id);
    const rb = await w.requestNext(b.id);
    if (!ra.ok || !rb.ok) throw new Error('next refused');
    // Project A's researchers never deliver (e.g. quota); B keeps going for three waves.
    for (let wave = 1; wave <= 3; wave++) {
      if (wave > 1) expect((await w.requestNext(b.id)).ok).toBe(true);
      for (let i = 0; i < 40; i++) {
        w.tick();
        await w.dispatchTick();
        await w.deliverAll(b.id);
      }
    }
    expect(waves(w, b.id)).toHaveLength(24);
    expect(new Set(waves(w, a.id).map((d) => d.waveId))).toEqual(new Set(['W-001']));
    expect(await w.requestNext(a.id)).toEqual({ ok: false, reason: 'barrier' });
    // No conversation ever crossed projects.
    const keysA = new Set(waves(w, a.id).map((d) => d.conversationKey));
    expect(waves(w, b.id).some((d) => keysA.has(d.conversationKey))).toBe(false);
    await w.drain(a.id);
    w.oracle.checkWave(ra.roster);
    expect(w.oracle.violations).toEqual([]);
  });

  it('the oracle itself catches duplicate and concurrent dispatches (negative control)', () => {
    const w = new World();
    const rec = { at: 0, projectId: 'p', waveId: 'W', assignmentId: 'A', agentId: 'x', conversationKey: 'k', fencingToken: 1, coordinatorGeneration: 1 };
    w.oracle.dispatch(rec);
    w.oracle.dispatch({ ...rec, assignmentId: 'B' });
    w.oracle.dispatch(rec);
    expect(w.oracle.violations).toHaveLength(3);
  });
});

/* ------------------------------------------------------------------ */
/* Delivery evidence and register gate on the same wave (#37/#38)      */
/* ------------------------------------------------------------------ */


describe('advancement requires independent delivery and register evidence (#42)', () => {
  async function wave(behaviour: (assignmentId: string, i: number) => 'publish' | 'claim_only' | 'wrong_folder' | 'stale') {
    const w = new World();
    const p = fixtureProject({ perplexity: 4, gemini: 4 });
    await w.addProject(p);
    const drive = new FakeDrive(w.clock);
    drive.folder(FOLDER_ID);
    drive.folder('fixtureOtherFolder01');
    const r = await w.requestNext(p.id);
    if (!r.ok) throw new Error(r.reason);
    const assignments = r.envelope.assignments;
    // A pre-existing document for the "stale" case, created before dispatch.
    for (const a of assignments) drive.doc(`${a.expectedFile}`, FOLDER_ID, `old ${a.assignmentId}`, { id: `fixtureStale${a.assignmentId.replace(/[^A-Za-z0-9]/g, '')}`, modified: w.clock - 10_000 });
    const baseline = await baselineFolder(drive, [FOLDER_ID], w.clock);
    if (!baseline.ok) throw new Error(baseline.message);
    const dispatchedAt = w.clock;
    await w.drain(p.id);
    w.tick(60_000);
    drive.now = w.clock;
    const receipts: DeliveryReceipt[] = [];
    const failures: string[] = [];
    for (const [i, a] of assignments.entries()) {
      const b = behaviour(a.assignmentId, i);
      const text = `# Report ${a.assignmentId}\n${a.evidenceIds.join(' ')}\n${'Findings. '.repeat(30)}`;
      let fileId: string | undefined;
      if (b === 'publish') fileId = drive.doc(a.expectedFile, FOLDER_ID, text);
      if (b === 'wrong_folder') fileId = drive.doc(a.expectedFile, 'fixtureOtherFolder01', text);
      const report = { assignmentId: a.assignmentId, status: 'published' as const, evidenceIds: a.evidenceIds, ...(fileId && { fileId }) };
      const check = await verifyDelivery(drive, { projectId: p.id, waveId: r.envelope.waveId, assignment: a, report, dispatchedAt, baseline: baseline.baseline, authorizedFolderIds: [FOLDER_ID], receipts, minChars: 50, now: () => w.clock });
      if (check.status === 'verified') receipts.push(check.receipt);
      else failures.push(`${a.assignmentId}:${check.status}`);
    }
    return { w, p, r, receipts, failures, assignments };
  }

  const registerFor = (receipts: DeliveryReceipt[], waveId: string, at: string) => [
    ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'],
    ...receipts.flatMap((rc) => rc.evidenceIds.map((ev) => [ev, rc.assignmentId, waveId, rc.fileId, 'integrated', at])),
  ];

  it('all researchers publish and the register lists exact IDs: the gate opens', async () => {
    const { w, p, r, receipts, failures, assignments } = await wave(() => 'publish');
    expect(failures).toEqual([]);
    expect(receipts).toHaveLength(8);
    const msg = receiptsMessage(p.id, r.envelope.waveId, receipts);
    for (const rc of receipts) expect(msg).toContain(rc.fileId);
    expect(msg).not.toMatch(/https?:\/\//);
    const gate = evaluateRegisterGate({ projectId: p.id, waveId: r.envelope.waveId, receipts, requiredAssignmentIds: assignments.map((a) => a.assignmentId), register: { values: registerFor(receipts, r.envelope.waveId, new Date(w.clock + 1_000).toISOString()) }, requireContentVerification: true });
    expect(gate).toMatchObject({ open: true, problems: [] });
  });

  it('false Drive claims, wrong-folder and stale files produce no receipt and keep the gate closed', async () => {
    const kinds = ['publish', 'claim_only', 'wrong_folder', 'stale'] as const;
    const { w, p, r, receipts, failures, assignments } = await wave((_a, i) => kinds[i % 4]!);
    expect(receipts).toHaveLength(2);
    expect(failures).toHaveLength(6);
    const gate = evaluateRegisterGate({ projectId: p.id, waveId: r.envelope.waveId, receipts, requiredAssignmentIds: assignments.map((a) => a.assignmentId), register: { values: registerFor(receipts, r.envelope.waveId, new Date(w.clock + 1_000).toISOString()) }, requireContentVerification: true });
    expect(gate.open).toBe(false);
    expect(gate.problems.filter((x) => x.kind === 'unverified_receipt')).toHaveLength(6);
  });

  it('missing, duplicated or conflicting register IDs keep the gate closed', async () => {
    const { w, p, r, receipts } = await wave(() => 'publish');
    const at = new Date(w.clock + 1_000).toISOString();
    const full = registerFor(receipts, r.envelope.waveId, at);
    const missing = full.slice(0, -1);
    const dup = [...full, full[1]!];
    const conflict = full.map((row, i) => (i === 1 ? [row[0]!, row[1]!, row[2]!, 'fixtureWrongFile01', row[4]!, row[5]!] : row));
    for (const values of [missing, dup, conflict]) {
      expect(evaluateRegisterGate({ projectId: p.id, waveId: r.envelope.waveId, receipts, register: { values }, requireContentVerification: true }).open).toBe(false);
    }
    expect(evaluateRegisterGate({ projectId: p.id, waveId: r.envelope.waveId, receipts, register: { error: { kind: 'access_denied', message: 'denied' } }, requireContentVerification: true }).open).toBe(false);
  });
});
