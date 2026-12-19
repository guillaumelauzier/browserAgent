/**
 * The unified delivery and register gate for "Next" (#8), end to end. The
 * owner chose one model (#97's receipts and register gate); legacy two-agent
 * loops run through it as an implicit pool of two. This file holds:
 *
 *  - the legacy-loop oracles of the retired #100 gate, ported to the unified
 *    path (receipts, re-check, register in the #97 format);
 *  - migration safety: a loop persisted mid-wave under the #100 gate resumes
 *    under the unified one without advancing early and without resending;
 *  - the same behavioural oracles on a legacy loop and on a linked pool.
 *
 * Synthetic only: fake chat pages, fake Drive, in-memory register.
 */
import { describe, expect, it } from 'vitest';
import { ResearchLoopEngine, buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import { receiptOf } from '../../src/research/loop/legacyPool';
import type { DeliveryReceipt as PoolReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { REGISTER_COLUMNS } from '../../src/research/orchestration/registerGate';
import type { DeliveryGateSettings, LoopAgent, LoopProject } from '../../src/research/loop/types';
import { COORD, FOLDER, GEM, PPLX } from './loopFakes';
import { setup, until, type Options } from './loopHarness';
import { pool } from './poolHarness';
import { chatgptUrl } from '../orchestrationFixtures';

const SHEET = '1SyntheticRegisterAbCdEf';
const HEADER = [...REGISTER_COLUMNS];

class FakeRegister {
  rows: string[][] = [HEADER];
  reads = 0;
  fail = false;
  getValues = async () => {
    this.reads += 1;
    if (this.fail) throw new Error('The caller does not have permission (403).');
    return this.rows.map((r) => [...r]);
  };
  /** What a coordinator does with the relayed receipts: one row per receipt (legacy receipts carry no evidence IDs). */
  record(receipts: PoolReceipt[], at: number, over: { wave?: string } = {}) {
    for (const r of receipts) this.rows.push([`EV-${r.assignmentId.slice(0, 8)}-${r.agentId}`, r.assignmentId, over.wave ?? r.waveId, r.fileId, 'integrated', new Date(at).toISOString()]);
  }
}

type Legacy = ReturnType<typeof setup>;

async function withGate(o: Options & { gate?: DeliveryGateSettings; register?: FakeRegister }) {
  const s = setup({ userUrls: true, ...o, ...(o.register && { deps: { sheets: o.register } }) });
  const p0 = await s.create();
  if (o.gate) {
    const p = (await s.repo.getProject(p0.id))!;
    p.config = buildConfig(p.config, { projectName: p.config.projectName, coordinatorUrl: COORD, deliveryGate: o.gate });
    await s.repo.putProject(p);
  }
  await s.engine.initialize(p0.id);
  return { s, id: p0.id };
}

const nexts = (s: Legacy) => s.world.userTexts(COORD).filter((t) => t === 'Next').length;
/** With automatic continuation off: start, then wait until the first wave is verified and the loop waits for "Request Next". */
async function firstWaveDone(s: Legacy, id: string) {
  await until(s, id, (x) => x.phase === 'ready');
  await s.engine.start(id);
  return until(s, id, async (x) => x.phase === 'ready' && (await s.engine.view(id)).rounds.some((r) => r.state === 'completed' && r.poolWave));
}
const receipts = async (s: Legacy, id: string) => (await s.engine.view(id)).assignments.flatMap((a) => receiptOf(a) ?? []);
const restartLegacy = (s: Legacy, deps: Partial<ConstructorParameters<typeof ResearchLoopEngine>[0]> = {}) =>
  new ResearchLoopEngine({ repo: s.repo, chat: s.world, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 }, ...deps });
async function runUntil(s: Legacy, e: ResearchLoopEngine, id: string, cond: (p: LoopProject) => boolean | Promise<boolean>, max = 60): Promise<LoopProject> {
  for (let i = 0; i < max; i++) {
    s.clock.tick(1_000);
    const p = await e.advance(id);
    if (await cond(p)) return p;
  }
  throw new Error('condition not reached');
}

/**
 * Rewrites the stored project as the #100 gate persisted it: the wave's
 * frozen `roster` instead of `poolWave`, and #100 `receipt`s instead of
 * unified receipts. Synthetic stand-in for a database written before the
 * unification.
 */
async function asStoredBy100(s: Legacy, id: string) {
  const d = (await s.repo.detail(id))!;
  for (const r of d.rounds) {
    if (!r.poolWave) continue;
    r.roster = { version: 1, frozenAt: r.poolWave.roster.takenAt, agents: r.poolWave.roster.agents.filter((x) => x.required).map((x) => x.agentId as LoopAgent), assignmentIds: r.poolWave.assignmentIds };
    delete r.poolWave;
    await s.repo.putRound(r);
  }
  for (const a of d.assignments) {
    if (!a.poolReceipt || !a.artifact) continue;
    a.receipt = { version: 1, projectId: a.projectId, roundId: a.roundId, assignmentId: a.id, agent: a.agent, researchId: a.researchId, round: a.round, fileId: a.artifact.fileId, folderId: a.driveFolderId, inFolder: true, revision: a.artifact.modifiedTime, notBefore: a.submittedAt ?? a.createdAt, method: a.artifact.method, content: a.artifact.content, issuedAt: a.artifact.verifiedAt };
    delete a.poolReceipt;
    await s.repo.putAssignment(a);
  }
}

describe('legacy loop on the unified gate (ported from #100)', () => {
  it('freezes the wave in the pool model at dispatch and issues a unified receipt per verified document; Next follows', async () => {
    const { s, id } = await withGate({});
    await until(s, id, () => nexts(s) === 2);
    const v = await s.engine.view(id);
    const wave = v.rounds.find((r) => r.round === 1)!;
    const mine = v.assignments.filter((a) => a.roundId === wave.id);
    expect(wave.roster).toBeUndefined();
    expect(wave.poolWave).toMatchObject({ roster: { projectId: id.match(/^[a-z]/) ? id : expect.stringMatching(/^legacy-/), waveId: 'DFS-001' }, assignmentIds: mine.map((a) => a.id) });
    expect(wave.poolWave!.roster.agents.map((x) => [x.agentId, x.required])).toEqual([
      ['perplexity', true],
      ['gemini', true],
    ]);
    for (const a of mine) {
      expect(a.receipt).toBeUndefined();
      expect(a.poolReceipt).toMatchObject({ projectId: wave.poolWave!.roster.projectId, waveId: 'DFS-001', assignmentId: a.id, agentId: a.agent, fileId: a.artifact!.fileId, authorizedFolderId: FOLDER, ancestry: [FOLDER], method: 'drive_api', revision: { modifiedTime: a.artifact!.modifiedTime } });
    }
  });

  it('a config change after dispatch does not alter the frozen wave', async () => {
    const { s, id } = await withGate({ slow: { gemini: 20 } });
    await until(s, id, async () => (await s.engine.view(id)).rounds.some((r) => r.poolWave));
    const before = (await s.engine.view(id)).rounds.find((r) => r.poolWave)!.poolWave!;
    const p = (await s.repo.getProject(id))!;
    p.config.agents.gemini.enabled = false;
    await s.repo.putProject(p);
    await s.run(id, 3);
    expect((await s.engine.view(id)).rounds.find((r) => r.poolWave)!.poolWave).toEqual(before);
  });

  it('a document moved out of the folder or trashed after verification blocks Next; nothing is resent', async () => {
    const { s, id } = await withGate({ autoContinue: false });
    await firstWaveDone(s, id);
    const gem = (await receipts(s, id)).find((r) => r.agentId === 'gemini')!;
    s.drive.folders.set('1ElsewhereFolderXyZ', 'Elsewhere');
    s.drive.files.find((f) => f.id === gem.fileId)!.parents = ['1ElsewhereFolderXyZ'];
    await expect(s.engine.requestNext(id)).rejects.toThrow(/"Next" was not sent: Gemini .*no longer in its authorized Drive folder/);
    s.drive.files.find((f) => f.id === gem.fileId)!.trashed = true;
    await expect(s.engine.requestNext(id)).rejects.toThrow(/is in the trash/);
    expect(nexts(s)).toBe(1);
    // Restored: Next goes out once.
    Object.assign(s.drive.files.find((f) => f.id === gem.fileId)!, { parents: [FOLDER], trashed: false });
    await s.engine.requestNext(id);
    await until(s, id, () => nexts(s) === 2);
  });

  it('a tampered (stale) receipt blocks Next', async () => {
    const { s, id } = await withGate({ autoContinue: false });
    await firstWaveDone(s, id);
    const a = (await s.engine.view(id)).assignments.find((x) => x.agent === 'perplexity')!;
    a.poolReceipt = { ...a.poolReceipt!, revision: { modifiedTime: new Date(a.poolReceipt!.dispatchedAt! - 3_600_000).toISOString() } };
    await s.repo.putAssignment(a);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/last changed before the assignment was sent/);
    expect(nexts(s)).toBe(1);
  });

  it('pinRevision: a document changed after its receipt blocks; without it the change is allowed', async () => {
    const pinned = await withGate({ autoContinue: false, gate: { pinRevision: true } });
    await firstWaveDone(pinned.s, pinned.id);
    const r = (await receipts(pinned.s, pinned.id))[0]!;
    pinned.s.drive.files.find((f) => f.id === r.fileId)!.modifiedTime = new Date(pinned.s.clock.now() + 60_000).toISOString();
    await expect(pinned.s.engine.requestNext(pinned.id)).rejects.toThrow(/changed after it was verified/);

    const loose = await withGate({ autoContinue: false });
    await firstWaveDone(loose.s, loose.id);
    const r2 = (await receipts(loose.s, loose.id))[0]!;
    loose.s.drive.files.find((f) => f.id === r2.fileId)!.modifiedTime = new Date(loose.s.clock.now() + 60_000).toISOString();
    await loose.s.engine.requestNext(loose.id);
    await until(loose.s, loose.id, () => nexts(loose.s) === 2);
  });

  it('requireIndependent: an owner-attested document holds Next (auto-continue blocks instead of sending)', async () => {
    const { s, id } = await withGate({ behaviour: { gemini: 'claim-only' }, gate: { requireIndependent: true } });
    await until(s, id, async () => (await s.engine.view(id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'waiting_for_publication'));
    const gem = (await s.engine.view(id)).assignments.find((a) => a.agent === 'gemini')!;
    await s.engine.attestPublication(gem.id, 'https://docs.google.com/document/d/1SyntheticAttestedDoc0000/edit');
    const p = await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
    expect(p.blockedReason).toMatch(/confirmed by you, not checked by the extension/);
    expect((await s.engine.view(id)).assignments.find((a) => a.id === gem.id)!.poolReceipt).toMatchObject({ method: 'user_attested', content: 'metadata_only' });
    expect(nexts(s)).toBe(1);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/independent verification/);
    expect(nexts(s)).toBe(1);
  });

  it('without the policy an owner-attested document still lets the loop continue (legacy behaviour)', async () => {
    const { s, id } = await withGate({ behaviour: { gemini: 'claim-only' } });
    await until(s, id, async () => (await s.engine.view(id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'waiting_for_publication'));
    const gem = (await s.engine.view(id)).assignments.find((a) => a.agent === 'gemini')!;
    await s.engine.attestPublication(gem.id, 'https://docs.google.com/document/d/1SyntheticAttestedDoc0000/edit');
    await until(s, id, () => nexts(s) === 2);
  });

  describe('master register (#38) in the unified format', () => {
    const gate = { register: { spreadsheetId: SHEET, range: 'Register!A1:F' } };

    it('Next waits until the register records every receipt exactly once, then goes out once', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      const p = await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      expect(p.blockedReason).toMatch(/master register does not reconcile.*has no row for assignment/);
      expect(nexts(s)).toBe(1);
      const wave = (await s.engine.view(id)).rounds.find((r) => r.poolWave)!;
      expect(wave.reconciliation).toMatchObject({ ok: false, rows: 0, checked: 2 });
      // The manual relay text (IDs only) is in the timeline once.
      const relay = (await s.engine.view(id)).events.filter((e) => e.message.includes('verified_receipts'));
      expect(relay).toHaveLength(1);
      expect(relay[0]!.message).not.toMatch(/docs\.google\.com/);

      // Recorded twice: still blocked.
      const rs = await receipts(s, id);
      register.record(rs, s.clock.now());
      register.record(rs.slice(0, 1), s.clock.now());
      await expect(s.engine.requestNext(id)).rejects.toThrow(/recorded 2 times/);
      expect(nexts(s)).toBe(1);

      register.rows = [HEADER];
      register.record(rs, s.clock.now());
      await s.engine.requestNext(id);
      await until(s, id, () => nexts(s) === 2);
      expect((await s.engine.view(id)).rounds.find((r) => r.id === wave.id)!.reconciliation).toMatchObject({ ok: true, rows: 2, checked: 2, problems: [] });
      expect((await s.repo.getProject(id))!.registerSnapshot).toHaveLength(2);
    });

    it('a later wave also requires the earlier rows to remain (history preserved)', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      const first = await receipts(s, id);
      register.record(first, s.clock.now());
      await s.engine.requestNext(id);
      await until(s, id, async (x: LoopProject) => x.status === 'awaiting_user' && (await receipts(s, id)).length === 4);
      // The coordinator rewrote the register with only the new wave.
      register.rows = [HEADER];
      register.record((await receipts(s, id)).filter((r) => !first.some((f) => f.assignmentId === r.assignmentId)), s.clock.now());
      await expect(s.engine.requestNext(id)).rejects.toThrow(/no longer in the register|was removed/);
      expect(nexts(s)).toBe(2);
    });

    it('conflicting rows and an unreadable register block', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      const rs = await receipts(s, id);
      register.record(rs, s.clock.now(), { wave: 'DFS-999' });
      await expect(s.engine.requestNext(id)).rejects.toThrow(/for wave DFS-999, not DFS-001/);
      register.fail = true;
      await expect(s.engine.requestNext(id)).rejects.toThrow(/could not be read: The caller does not have permission/);
      expect(nexts(s)).toBe(1);
    });

    it('the legacy register header (research_id, agent, file_id) is accepted: missing, duplicate and conflicting rows still block, then Next goes out once', async () => {
      const register = new FakeRegister();
      const OLD = ['research_id', 'agent', 'file_id', 'project_id'];
      register.rows = [OLD];
      const { s, id } = await withGate({ gate, register });
      const p = await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      expect(p.blockedReason).toMatch(/master register does not reconcile.*has no row for assignment/);
      const v = await s.engine.view(id);
      const rows = v.assignments.map((a) => [a.researchId, a.agent, a.artifact!.fileId, id]);
      // Missing: only one delivery recorded.
      register.rows = [OLD, rows[0]!];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/has no row for assignment/);
      // Duplicate.
      register.rows = [OLD, rows[0]!, rows[0]!, rows[1]!];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/recorded 2 times/);
      // Conflicting: the agent column disagrees; another file for the research id.
      register.rows = [OLD, [rows[0]![0]!, rows[0]![1] === 'gemini' ? 'perplexity' : 'gemini', rows[0]![2]!, id], rows[1]!];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/master register does not reconcile/);
      register.rows = [OLD, [rows[0]![0]!, rows[0]![1]!, '1SomeOtherFileAbCdEf', id], rows[1]!];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/has no row for assignment/);
      // Another project's rows do not count.
      register.rows = [OLD, [...rows[0]!.slice(0, 3), 'another-project'], rows[1]!];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/has no row for assignment/);
      expect(nexts(s)).toBe(1);
      register.rows = [OLD, ...rows, ['LIB-9', 'gemini', '1LibraryFileAbCdEf', id]];
      await s.engine.requestNext(id);
      await until(s, id, () => nexts(s) === 2);
      expect(nexts(s)).toBe(2);
    });

    it('a configured register without Sheets access blocks rather than passing', async () => {
      const { s, id } = await withGate({ gate });
      const p = await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      expect(p.blockedReason).toMatch(/Google Sheets read access is not set up/);
      expect(nexts(s)).toBe(1);
    });
  });

  it('gate settings are validated and kept across config edits', () => {
    const base = buildConfig(undefined, { projectName: 'Synthetic', coordinatorUrl: COORD, deliveryGate: { requireIndependent: true, register: { spreadsheetId: ` ${SHEET} `, range: ' Register!A1:E ' } } });
    expect(base.deliveryGate).toEqual({ requireIndependent: true, register: { spreadsheetId: SHEET, range: 'Register!A1:E' } });
    expect(buildConfig(base, { projectName: 'Renamed', coordinatorUrl: COORD }).deliveryGate).toEqual(base.deliveryGate);
    expect(() => buildConfig(undefined, { projectName: 'x', coordinatorUrl: COORD, deliveryGate: { register: { spreadsheetId: 'no', range: 'A1' } } })).toThrow(/spreadsheet id/);
    expect(() => buildConfig(undefined, { projectName: 'x', coordinatorUrl: COORD, deliveryGate: { requireContent: true } })).toThrow(/content/);
    expect(buildConfig(undefined, { projectName: 'x', coordinatorUrl: COORD, verification: { mode: 'content' }, deliveryGate: { requireContent: true } }).deliveryGate).toEqual({ requireContent: true });
  });
});

describe('migration safety: a loop persisted under the #100 gate', () => {
  it('resumes mid-wave under the unified gate without advancing early and without resending', async () => {
    const { s, id } = await withGate({ autoContinue: false, slow: { gemini: 30 } });
    await until(s, id, (x) => x.phase === 'ready');
    await s.engine.start(id);
    await until(s, id, async () => {
      const as = (await s.engine.view(id)).assignments;
      return as.some((a) => a.agent === 'perplexity' && a.status === 'completed') && as.some((a) => a.agent === 'gemini' && a.status !== 'completed');
    });
    await asStoredBy100(s, id);
    const before = await s.repo.detail(id);
    const wave = before!.rounds.find((r) => r.roster)!;
    expect(wave.poolWave).toBeUndefined();

    // Worker restart: a new engine over the same store.
    const e2 = restartLegacy(s);
    await e2.recover();
    await expect(e2.requestNext(id)).rejects.toThrow(/Not yet: Gemini/);
    expect(nexts(s)).toBe(1);
    await runUntil(s, e2, id, async (x) => x.phase === 'ready');
    expect(nexts(s)).toBe(1);
    // Nothing was resent: one research prompt per agent.
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);

    const v = await e2.view(id);
    const round = v.rounds.find((r) => r.id === wave.id)!;
    // Stored history stays as it was (readable by the dashboard, ops view and exports).
    expect(round.roster).toEqual(wave.roster);
    expect(round.poolWave).toBeUndefined();
    const px = v.assignments.find((a) => a.agent === 'perplexity')!;
    const gm = v.assignments.find((a) => a.agent === 'gemini')!;
    expect(px.receipt).toMatchObject({ version: 1, roundId: wave.id });
    expect(px.poolReceipt).toBeUndefined();
    // The receipt issued after the upgrade takes the wave's stored binding, not a new one.
    expect(gm.poolReceipt).toMatchObject({ projectId: id, waveId: wave.id, agentId: 'gemini' });
    expect(v.ops).toBeDefined();

    // The gate judges the converted wave once, then Next goes out exactly once.
    await e2.requestNext(id);
    await runUntil(s, e2, id, () => nexts(s) === 2);
    expect(nexts(s)).toBe(2);
  });

  it('a stored wave with a missing receipt stays blocked after restart; a stored register failure stays blocked until fixed', async () => {
    const register = new FakeRegister();
    const { s, id } = await withGate({ autoContinue: false, gate: { register: { spreadsheetId: SHEET, range: 'Register!A1:F' } }, register });
    await firstWaveDone(s, id);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/master register/);
    await asStoredBy100(s, id);
    const stored = (await s.repo.detail(id))!.rounds.find((r) => r.roster)!;
    expect(stored.reconciliation).toMatchObject({ ok: false });

    const e2 = restartLegacy(s, { sheets: register });
    await e2.recover();
    await expect(e2.requestNext(id)).rejects.toThrow(/master register does not reconcile/);
    expect(nexts(s)).toBe(1);

    // A stored receipt lost: missing blocks before the register is even read.
    const px = (await s.repo.detail(id))!.assignments.find((a) => a.agent === 'perplexity')!;
    const kept = px.receipt!;
    delete px.receipt;
    await s.repo.putAssignment(px);
    const reads = register.reads;
    await expect(e2.requestNext(id)).rejects.toThrow(/Perplexity \(DFS-001\): no verified delivery receipt/);
    expect(register.reads).toBe(reads);
    px.receipt = kept;
    await s.repo.putAssignment(px);

    // The owner records the stored receipts (bound as they were issued): Next goes out once.
    register.record(await receipts(s, id), s.clock.now());
    await e2.requestNext(id);
    await runUntil(s, e2, id, () => nexts(s) === 2);
    // Wave 2 is dispatched once; wave 1's prompts are never typed again.
    await runUntil(s, e2, id, () => s.world.userTexts(PPLX).length >= 2 && s.world.userTexts(GEM).length >= 2);
    await runUntil(s, e2, id, () => false, 5).catch(() => undefined);
    expect(s.world.userTexts(PPLX)).toHaveLength(2);
    expect(s.world.userTexts(GEM)).toHaveLength(2);
  });
});

describe('behavioural oracles on a legacy two-agent loop', () => {
  async function done() {
    const { s, id } = await withGate({ autoContinue: false });
    await firstWaveDone(s, id);
    const v = await s.engine.view(id);
    return { s, id, px: v.assignments.find((a) => a.agent === 'perplexity')!, gm: v.assignments.find((a) => a.agent === 'gemini')! };
  }

  it('missing: a required document without a receipt blocks Next', async () => {
    const { s, id, gm } = await done();
    delete gm.poolReceipt;
    await s.repo.putAssignment(gm);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/Gemini \(DFS-001\): no verified delivery receipt/);
    expect(nexts(s)).toBe(1);
  });

  it('uncertain: an assignment whose prompt may or may not have been sent blocks Next and is not resent', async () => {
    const { s, id } = await withGate({ autoContinue: false, slow: { gemini: 30 } });
    await until(s, id, (x) => x.phase === 'ready');
    await s.engine.start(id);
    await until(s, id, async () => (await s.engine.view(id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'research_in_progress'));
    const d = (await s.repo.detail(id))!;
    const gm = d.assignments.find((a) => a.agent === 'gemini')!;
    const t = d.turns.find((x) => x.id === gm.turnIds.at(-1))!;
    t.state = 'uncertain';
    await s.repo.putTurn(t);
    await s.run(id, 40);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/Not yet/);
    expect(nexts(s)).toBe(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);
  });

  it('wrong folder: a receipt outside the authorized folder blocks Next', async () => {
    const { s, id, gm } = await done();
    gm.poolReceipt = { ...gm.poolReceipt!, parentId: '1ElsewhereFolderXyZ', ancestry: ['1ElsewhereFolderXyZ'] };
    await s.repo.putAssignment(gm);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/not in the authorized Drive folder/);
    expect(nexts(s)).toBe(1);
  });

  it('duplicate: one document proving two assignments blocks Next', async () => {
    const { s, id, px, gm } = await done();
    gm.artifact = { ...gm.artifact!, fileId: px.artifact!.fileId };
    gm.poolReceipt = { ...gm.poolReceipt!, fileId: px.artifact!.fileId };
    await s.repo.putAssignment(gm);
    await expect(s.engine.requestNext(id)).rejects.toThrow(/same document already proves/);
    expect(nexts(s)).toBe(1);
  });

  it('cross-project isolation: a document proving another project\'s assignment blocks Next', async () => {
    const { s, id, px } = await done();
    const other = await s.engine.create({ projectName: 'Other synthetic', coordinatorUrl: chatgptUrl('legacy-other-coord') });
    await s.repo.putAssignment({ ...px, id: 'other-a1', projectId: other.id, roundId: 'other-r1', poolReceipt: undefined });
    await expect(s.engine.requestNext(id)).rejects.toThrow(/an assignment in another project/);
    expect(nexts(s)).toBe(1);
  });

  it('no blind resend after restart: a restarted worker sends nothing twice', async () => {
    const { s, id } = await withGate({ slow: { gemini: 10 } });
    await until(s, id, async () => (await s.engine.view(id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'research_in_progress'));
    const e2 = restartLegacy(s);
    await e2.recover();
    await runUntil(s, e2, id, () => nexts(s) === 2);
    expect(s.world.userTexts(PPLX)).toHaveLength(1);
    expect(s.world.userTexts(GEM)).toHaveLength(1);
  });
});

describe('behavioural oracles on a linked researcher pool', () => {
  /** A linked pool whose first wave is verified and waits for the register (the coordinator did not write it). */
  async function reconciling() {
    const s = await pool({ integrate: false });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.status === 'awaiting_user' && x.phase === 'reconciling');
    const v = await s.engine.view(s.id);
    // The owner writes a correct register: only the tampering below can keep the gate closed.
    for (const a of v.assignments) for (const ev of a.v2!.evidenceIds) s.sheet.values.push([ev, a.v2!.assignmentId, 'W-001', a.v2!.receipt!.fileId, 'integrated', new Date(s.clock.t).toISOString()]);
    return { s, as: v.assignments };
  }
  const blocked = async (s: Awaited<ReturnType<typeof pool>>, re: RegExp) => {
    const p = await s.engine.resume(s.id);
    expect(p.phase).toBe('reconciling');
    expect(p.blockedReason).toMatch(re);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/master register/);
    expect(s.nexts).toHaveLength(1);
  };

  it('control: an untampered wave opens the gate', async () => {
    const { s } = await reconciling();
    expect((await s.engine.resume(s.id)).phase).toBe('ready');
  });

  it('missing: a required assignment without a receipt keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    const a = as[1]!;
    delete a.v2!.receipt;
    await s.repo.putAssignment(a);
    await blocked(s, /no verified delivery receipt/);
  });

  it('uncertain: a research prompt that may have been sent holds the wave; nothing is resent', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.step(2);
    const d = (await s.repo.detail(s.id))!;
    const a = d.assignments.find((x) => x.v2 && d.turns.find((t) => t.id === x.turnIds.at(-1))?.state === 'submitted')!;
    const t = d.turns.find((x) => x.id === a.turnIds.at(-1))!;
    t.state = 'uncertain';
    await s.repo.putTurn(t);
    await s.step(40);
    await expect(s.engine.requestNext(s.id)).rejects.toThrow(/Not yet/);
    expect(s.nexts).toHaveLength(1);
    expect(s.prompts(a.v2!.agentId)).toHaveLength(1);
  });

  it('stale: a receipt whose revision predates dispatch keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    const a = as[0]!;
    a.v2!.receipt = { ...a.v2!.receipt!, revision: { ...a.v2!.receipt!.revision, modifiedTime: new Date(a.v2!.receipt!.dispatchedAt! - 3_600_000).toISOString() } };
    await s.repo.putAssignment(a);
    await blocked(s, /last changed before the assignment was sent/);
  });

  it('wrong folder: a receipt bound to another folder keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    const a = as[0]!;
    a.driveFolderId = 'fixtureFolderOther1';
    await s.repo.putAssignment(a);
    await blocked(s, /not in the authorized Drive folder/);
  });

  it('duplicate: one document for two assignments, or the same text twice, keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    const [a, b] = as;
    b!.v2!.receipt = { ...b!.v2!.receipt!, textFingerprint: a!.v2!.receipt!.textFingerprint! };
    await s.repo.putAssignment(b!);
    await blocked(s, /text is identical/);
  });

  it('moved: a delivered document moved after verification keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    s.drive.folder('fixtureFolderOther1');
    s.drive.move(as[0]!.v2!.receipt!.fileId, 'fixtureFolderOther1');
    await blocked(s, /moved|no longer in its authorized/);
  });

  it('pools still require the six-column register: a legacy-header register keeps Next blocked', async () => {
    const { s } = await reconciling();
    s.sheet.values = [['research_id', 'agent', 'file_id'], ...s.sheet.values.slice(1).map((r) => ['W-001', 'x', r[3]!])];
    await blocked(s, /no "evidence_id" column/);
  });

  it('register mismatch: a row for the wrong wave keeps Next blocked', async () => {
    const { s } = await reconciling();
    s.sheet.values = s.sheet.values.map((r, i) => (i === 1 ? [r[0]!, r[1]!, 'W-999', r[3]!, r[4]!, r[5]!] : r));
    await blocked(s, /for wave W-999, not W-001/);
  });

  it('cross-project isolation: a document claimed by another loop keeps Next blocked', async () => {
    const { s, as } = await reconciling();
    const other = await s.engine.create({ projectName: 'Other synthetic', coordinatorUrl: chatgptUrl('other-coordinator') });
    await s.repo.putAssignment({ ...as[0]!, id: 'other-a1', projectId: other.id, roundId: 'other-r1', v2: undefined });
    await blocked(s, /an assignment in another project/);
  });

  it('no blind resend after restart: a restarted worker finishes the wave without sending anything twice', async () => {
    const s = await pool();
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'researching');
    await s.step(2);
    s.restart();
    await s.engine.recover();
    await s.until((x) => x.phase === 'ready');
    expect(s.nexts).toHaveLength(1);
    for (const r of s.rp.researchers) expect(s.prompts(r.id)).toHaveLength(1);
    expect(s.world.userTexts(s.coord).filter((t) => t.includes('verified_receipts'))).toHaveLength(1);
  });
});
