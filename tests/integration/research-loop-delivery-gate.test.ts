/**
 * Delivery gate for "Next" (#8): frozen roster per wave, independently
 * verified receipts and master register reconciliation. Synthetic only: the
 * register is an in-memory reader, Drive and chats are the loop fakes.
 */
import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import type { DeliveryGateSettings, DeliveryReceipt, LoopProject } from '../../src/research/loop/types';
import { COORD, FOLDER } from './loopFakes';
import { setup, until, type Options } from './loopHarness';

const SHEET = '1SyntheticRegisterAbCdEf';
const HEADER = ['research_id', 'agent', 'file_id', 'assignment_id', 'evidence_id'];

class FakeRegister {
  rows: string[][] = [HEADER];
  reads = 0;
  fail = false;
  read = async () => {
    this.reads += 1;
    if (this.fail) throw new Error('The caller does not have permission (403).');
    return this.rows.map((r) => [...r]);
  };
  record(receipts: DeliveryReceipt[]) {
    for (const r of receipts) this.rows.push([r.researchId, r.agent, r.fileId, r.assignmentId, `EV-${r.researchId}-${r.agent}`]);
  }
}

async function withGate(o: Options & { gate?: DeliveryGateSettings; register?: FakeRegister }) {
  const s = setup({ userUrls: true, ...o, ...(o.register && { deps: { register: o.register } }) });
  const p0 = await s.create();
  if (o.gate) {
    const p = (await s.repo.getProject(p0.id))!;
    p.config = buildConfig(p.config, { projectName: p.config.projectName, coordinatorUrl: COORD, deliveryGate: o.gate });
    await s.repo.putProject(p);
  }
  await s.engine.initialize(p0.id);
  return { s, id: p0.id };
}

const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts(COORD).filter((t) => t === 'Next').length;
/** With automatic continuation off: start, then wait until the first wave is verified and the loop waits for "Request Next". */
async function firstWaveDone(s: ReturnType<typeof setup>, id: string) {
  await until(s, id, (x) => x.phase === 'ready');
  await s.engine.start(id);
  return until(s, id, async (x) => x.phase === 'ready' && (await s.engine.view(id)).rounds.some((r) => r.state === 'completed' && r.roster));
}
const receipts = async (s: ReturnType<typeof setup>, id: string) => (await s.engine.view(id)).assignments.flatMap((a) => (a.receipt ? [a.receipt] : []));

describe('delivery gate for Next (#8)', () => {
  it('freezes the roster at dispatch and issues a receipt per verified document; Next follows', async () => {
    const { s, id } = await withGate({});
    await until(s, id, () => nexts(s) === 2);
    const v = await s.engine.view(id);
    const wave = v.rounds.find((r) => r.round === 1)!;
    const mine = v.assignments.filter((a) => a.roundId === wave.id);
    expect(wave.roster).toMatchObject({ version: 1, agents: ['perplexity', 'gemini'], assignmentIds: mine.map((a) => a.id) });
    for (const a of mine) {
      expect(a.receipt).toMatchObject({ projectId: id, roundId: wave.id, assignmentId: a.id, agent: a.agent, fileId: a.artifact!.fileId, folderId: FOLDER, inFolder: true, method: 'drive_api', revision: a.artifact!.modifiedTime });
    }
  });

  it('a config change after dispatch does not alter the frozen roster', async () => {
    const { s, id } = await withGate({ slow: { gemini: 20 } });
    await until(s, id, async () => (await s.engine.view(id)).rounds.some((r) => r.roster));
    const before = (await s.engine.view(id)).rounds.find((r) => r.roster)!.roster!;
    const p = (await s.repo.getProject(id))!;
    p.config.agents.gemini.enabled = false;
    await s.repo.putProject(p);
    await s.run(id, 3);
    expect((await s.engine.view(id)).rounds.find((r) => r.roster)!.roster).toEqual(before);
  });

  it('a document moved out of the folder after verification blocks Next; nothing is resent', async () => {
    const { s, id } = await withGate({ autoContinue: false });
    await firstWaveDone(s, id);
    const gem = (await receipts(s, id)).find((r) => r.agent === 'gemini')!;
    s.drive.files.find((f) => f.id === gem.fileId)!.parents = ['1ElsewhereFolderXyZ'];
    await expect(s.engine.requestNext(id)).rejects.toThrow(/"Next" was not sent: Gemini .*no longer in the authorised Drive folder/);
    s.drive.files.find((f) => f.id === gem.fileId)!.trashed = true;
    await expect(s.engine.requestNext(id)).rejects.toThrow(/now in the trash/);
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
    a.receipt = { ...a.receipt!, revision: new Date(a.receipt!.notBefore - 3_600_000).toISOString() };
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
    expect((await s.engine.view(id)).assignments.find((a) => a.id === gem.id)!.receipt).toMatchObject({ method: 'user_attested', content: 'not_checked' });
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

  describe('master register reconciliation (#38)', () => {
    const gate = { register: { spreadsheetId: SHEET, range: 'Register!A1:E' } };

    it('Next waits until the register records every receipt exactly once, then goes out once', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      const p = await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      expect(p.blockedReason).toMatch(/master register does not reconcile.*is not recorded in the register/);
      expect(nexts(s)).toBe(1);
      const wave = (await s.engine.view(id)).rounds.find((r) => r.roster)!;
      expect(wave.reconciliation).toMatchObject({ ok: false, rows: 0, checked: 2 });

      // Recorded twice: still blocked.
      const rs = await receipts(s, id);
      register.record(rs);
      register.record(rs.slice(0, 1));
      await expect(s.engine.requestNext(id)).rejects.toThrow(/recorded 2 times/);
      expect(nexts(s)).toBe(1);

      register.rows = [HEADER];
      register.record(rs);
      await s.engine.requestNext(id);
      await until(s, id, () => nexts(s) === 2);
      expect((await s.engine.view(id)).rounds.find((r) => r.id === wave.id)!.reconciliation).toMatchObject({ ok: true, rows: 2, checked: 2, problems: [] });
    });

    it('a later wave also requires the earlier rows to remain (history preserved)', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      const first = await receipts(s, id);
      register.record(first);
      await s.engine.requestNext(id);
      await until(s, id, async (x: LoopProject) => x.status === 'awaiting_user' && (await receipts(s, id)).length === 4);
      // The coordinator rewrote the register with only the new wave.
      register.rows = [HEADER];
      register.record((await receipts(s, id)).filter((r) => !first.some((f) => f.assignmentId === r.assignmentId)));
      await expect(s.engine.requestNext(id)).rejects.toThrow(/is no longer in the register/);
      expect(nexts(s)).toBe(2);
    });

    it('conflicting rows and an unreadable register block', async () => {
      const register = new FakeRegister();
      const { s, id } = await withGate({ gate, register });
      await until(s, id, (x: LoopProject) => x.status === 'awaiting_user');
      const rs = await receipts(s, id);
      register.rows = [HEADER, ...rs.map((r) => [r.researchId, r.agent === 'gemini' ? 'perplexity' : 'gemini', r.fileId, r.assignmentId, `EV-${r.agent}`])];
      await expect(s.engine.requestNext(id)).rejects.toThrow(/disagrees on agent/);
      register.fail = true;
      await expect(s.engine.requestNext(id)).rejects.toThrow(/could not be read: The caller does not have permission/);
      expect(nexts(s)).toBe(1);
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
