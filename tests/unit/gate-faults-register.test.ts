/**
 * Adversarial master register gate tests (#38), through Session 02's base
 * module (`runRegisterGate`) and the Session 03 project-scoped hub. Fake
 * read-only Drive and Sheets, synthetic IDs: fixture results, NOT live
 * certification. Each `it` is a row of the "Gate fault matrix" in
 * docs/RESEARCH-VERIFICATION.md. On every hold "Next" is not allowed
 * (`nextAllowed`, the loop's decision: wave deliveries pass AND gate open).
 */
import { describe, expect, it } from 'vitest';
import { runRegisterGate, type GateProblemKind, type GateResult, type RegisterRow } from '../../src/research/orchestration/registerGate';
import type { DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { FakeSheet } from '../orchestrationDriveFakes';
import { FRESH, gateWorld, GID, HEADER, iso, nextAllowed, rowsOf, verifiedReceipt, WAVE, DELIVERED, type GateWorld, type WorldOptions } from '../gateFaultFixtures';
import { T0 } from '../orchestrationFixtures';

const kinds = (g: { problems: { kind: GateProblemKind }[] }) => [...new Set(g.problems.map((p) => p.kind))].sort();

interface Case {
  w: GateWorld;
  receipts: DeliveryReceipt[];
}

/** Two verified receipts of project A: A1 → EV-a1, EV-a2; A2 → EV-a3. */
async function wave(opts: WorldOptions = {}): Promise<Case> {
  const w = await gateWorld(opts);
  const receipts = [await verifiedReceipt(w, 'a', 1, ['EV-a1', 'EV-a2']), await verifiedReceipt(w, 'a', 2, ['EV-a3'])];
  return { w, receipts };
}

/** The same gate run directly (base) and through the hub, on the same register values. */
async function both(c: Case, values: string[][] | null, over: { previousSnapshot?: RegisterRow[]; receipts?: DeliveryReceipt[]; failure?: FakeSheet['failure'] } = {}) {
  const { w } = c;
  const receipts = over.receipts ?? c.receipts;
  for (const s of [w.sheets.a]) {
    s.values = values ?? [];
    s.failure = over.failure;
  }
  const common = { waveId: WAVE, receipts, requiredAssignmentIds: c.receipts.map((r) => r.assignmentId), requireContentVerification: true, ...(over.previousSnapshot && { previousSnapshot: over.previousSnapshot }) };
  const base = await runRegisterGate({ ...common, projectId: 'prj-a', drive: w.projects.a.drive, sheets: w.sheets.a, drivePort: w.ports.a });
  const hub = await (await w.hub.verifier('prj-a')).runRegisterGate(common);
  return { base, hub };
}

const expectHold = (g: { base: GateResult; hub: GateResult }, kind: GateProblemKind) => {
  for (const r of [g.base, g.hub]) {
    expect(r.open).toBe(false);
    expect(kinds(r)).toContain(kind);
    expect(nextAllowed(r)).toBe(false);
  }
};

describe('register faults: rows (#38)', () => {
  it('opens on exact rows (control), base and hub agree', async () => {
    const c = await wave();
    const g = await both(c, [HEADER, ...rowsOf(c.receipts)]);
    expect(g.base.problems).toEqual([]);
    expect(g.hub.problems).toEqual([]);
    expect(nextAllowed(g.base) && nextAllowed(g.hub)).toBe(true);
  });

  it('missing row → missing', async () => {
    const c = await wave();
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts).slice(1)]), 'missing');
  });

  it('duplicate rows → duplicate (also with different case or a second wave)', async () => {
    const c = await wave();
    const rows = rowsOf(c.receipts);
    expectHold(await both(c, [HEADER, ...rows, rows[0]!]), 'duplicate');
    expectHold(await both(c, [HEADER, ...rows, [rows[0]![0]!.toLowerCase(), ...rows[0]!.slice(1)]]), 'duplicate');
    expectHold(await both(c, [HEADER, ...rows, [rows[0]![0]!, 'W-000-A1', 'W-000', 'SyntheticGateOld0000', 'archived', iso(T0)]]), 'duplicate');
  });

  it('conflicting evidence IDs: a row for this wave that no receipt backs → conflict', async () => {
    const c = await wave();
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts), ['EV-a9', c.receipts[0]!.assignmentId, WAVE, c.receipts[0]!.fileId, 'integrated', FRESH]]), 'conflict');
  });

  it('row pointing to the wrong assignment or the wrong file → conflict', async () => {
    const c = await wave();
    const rows = rowsOf(c.receipts);
    const wrongAssignment = rows.map((r, i) => (i === 0 ? [r[0]!, c.receipts[1]!.assignmentId, ...r.slice(2)] : r));
    expectHold(await both(c, [HEADER, ...wrongAssignment]), 'conflict');
    const wrongFile = rows.map((r, i) => (i === 0 ? [...r.slice(0, 3), c.receipts[1]!.fileId, ...r.slice(4)] : r));
    expectHold(await both(c, [HEADER, ...wrongFile]), 'conflict');
  });

  it('stale row: updated before the delivered revision, not integrated, another wave or no timestamp → stale', async () => {
    const c = await wave();
    const rows = rowsOf(c.receipts);
    const edit = (col: number, v: string) => rows.map((r, i) => (i === 0 ? r.map((x, j) => (j === col ? v : x)) : r));
    expectHold(await both(c, [HEADER, ...edit(5, iso(DELIVERED - 60 * 60_000))]), 'stale');
    expectHold(await both(c, [HEADER, ...edit(4, 'pending')]), 'stale');
    expectHold(await both(c, [HEADER, ...edit(2, 'W-000')]), 'stale');
    expectHold(await both(c, [HEADER, ...edit(5, 'not a date')]), 'stale');
  });

  it('a receipt whose file was edited after verification (older register revision) closes the gate on recheck', async () => {
    const c = await wave();
    c.w.drive.edit(c.receipts[0]!.fileId, 'Rewritten synthetic text without the evidence.', DELIVERED + 5_000);
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts)]), 'unverified_receipt');
  });
});

describe('register faults: unreadable register (#38)', () => {
  it.each(['auth', '403', '404', 'network'] as const)('register read failure %s → access_denied hold', async (failure) => {
    const c = await wave();
    const g = await both(c, [HEADER, ...rowsOf(c.receipts)], { failure });
    expectHold(g, 'access_denied');
    expect(g.base.snapshot).toEqual([]);
  });

  it('no register configured → schema hold, nothing read', async () => {
    const c = await wave({ drive: { a: { registerSpreadsheetId: undefined as never, registerRange: undefined as never } } });
    const g = await both(c, [HEADER, ...rowsOf(c.receipts)]);
    expectHold(g, 'schema');
    expect(c.w.sheets.a.calls).toEqual([]);
  });
});

describe('register faults: schema drift (#38)', () => {
  it.each([
    ['renamed column', (h: string[]) => h.map((x) => (x === 'evidence_id' ? 'evidence' : x))],
    ['missing column', (h: string[]) => h.filter((x) => x !== 'file_id')],
    ['duplicated column', (h: string[]) => [...h, 'status']],
    ['empty sheet', () => []],
  ])('%s → schema hold', async (_name, drift) => {
    const c = await wave();
    const header = drift([...HEADER]);
    const rows = header.length ? rowsOf(c.receipts) : [];
    expectHold(await both(c, header.length ? [header, ...rows] : []), 'schema');
  });

  it('a row with an invalid evidence ID → schema hold', async () => {
    const c = await wave();
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts), ['', 'W-001-A1', WAVE, c.receipts[0]!.fileId, 'integrated', FRESH]]), 'schema');
  });

  it('a register worksheet that does not match the registry range → refused as an invalid profile, nothing read (hub)', async () => {
    const c = await wave({ profiles: { a: { registerWorksheet: 'Another tab' } } });
    c.w.sheets.a.values = [HEADER, ...rowsOf(c.receipts)];
    await expect(c.w.hub.verifier('prj-a')).rejects.toMatchObject({ code: 'invalid_profile' });
    expect(c.w.sheets.a.calls).toEqual([]);
  });

  it('extra columns, renamed header case/spacing, blank rows and a leading blank row are tolerated', async () => {
    const c = await wave();
    const header = ['Notes', 'Evidence ID', 'Assignment-ID', ' wave id ', 'FILE_ID', 'Status', 'Updated At', 'Reviewer'];
    const rows = rowsOf(c.receipts).map((r) => ['synthetic note', ...r, 'synthetic reviewer']);
    const g = await both(c, [[], header, ...rows.slice(0, 1), ['', '', ''], ...rows.slice(1)]);
    expect(g.base.problems).toEqual([]);
    expect(g.hub.open).toBe(true);
  });
});

describe('register: history preservation (#38)', () => {
  const OLD = [['EV-old1', 'W-000-A1', 'W-000', 'SyntheticGateOld0000', 'integrated', iso(T0)]];
  const prevSnapshot = (): RegisterRow[] => [{ row: 2, evidenceId: 'EV-old1', assignmentId: 'W-000-A1', waveId: 'W-000', fileId: 'SyntheticGateOld0000', status: 'integrated', updatedAt: iso(T0) }];

  it('earlier rows are never required to be rewritten: old timestamps and statuses of earlier waves stay valid', async () => {
    const c = await wave();
    const g = await both(c, [HEADER, ...OLD, ...rowsOf(c.receipts)], { previousSnapshot: prevSnapshot() });
    expect(g.base.problems).toEqual([]);
    expect(g.hub.open).toBe(true);
    // Status progression of a history row is allowed.
    const archived = [[...OLD[0]!.slice(0, 4), 'archived', iso(T0)]];
    expect((await both(c, [HEADER, ...archived, ...rowsOf(c.receipts)], { previousSnapshot: prevSnapshot() })).base.open).toBe(true);
  });

  it('removed or rewritten history → history_removed', async () => {
    const c = await wave();
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts)], { previousSnapshot: prevSnapshot() }), 'history_removed');
    const rewritten = [[OLD[0]![0]!, OLD[0]![1]!, OLD[0]![2]!, 'SyntheticGateNew0000', 'integrated', iso(T0)]];
    expectHold(await both(c, [HEADER, ...rewritten, ...rowsOf(c.receipts)], { previousSnapshot: prevSnapshot() }), 'history_removed');
  });

  it('the gate only reads: Sheets sees one getValues, Drive sees no write-shaped call', async () => {
    const c = await wave();
    c.w.ports.a.calls.length = 0;
    await both(c, [HEADER, ...OLD, ...rowsOf(c.receipts)], { previousSnapshot: prevSnapshot() });
    expect(c.w.sheets.a.calls).toEqual([`getValues:${GID.sheetA}:Register!A1:H`, `getValues:${GID.sheetA}:Register!A1:H`]);
    expect(c.w.ports.a.calls.every((x) => /^(fileMeta|listFolder|readText):/.test(x))).toBe(true);
    // The values given to the gate are not mutated.
    const values = [HEADER, ...rowsOf(c.receipts)];
    const copy = structuredClone(values);
    c.w.sheets.a.values = values;
    await runRegisterGate({ projectId: 'prj-a', waveId: WAVE, receipts: c.receipts, requireContentVerification: true, drive: c.w.projects.a.drive, sheets: c.w.sheets.a });
    expect(values).toEqual(copy);
  });
});

describe('register: project_id_column sharing (#38)', () => {
  const sharedOpts = (sharing: 'exclusive' | 'project_id_column'): WorldOptions => ({
    drive: { b: { registerSpreadsheetId: GID.sheetA } },
    profiles: { a: { registerSharing: sharing }, b: { registerSharing: sharing } },
  });

  it('a worksheet shared without project_id_column is refused before any read', async () => {
    const c = await wave(sharedOpts('exclusive'));
    const g = await (await c.w.hub.verifier('prj-a')).runRegisterGate({ waveId: WAVE, receipts: c.receipts, requireContentVerification: true });
    expect(g).toMatchObject({ open: false, scope: { status: 'cross_project', otherProjectIds: ['prj-b'] } });
    expect(c.w.sheets.a.calls).toEqual([]);
  });

  it('shared with project_id_column: rows of the other project are ignored, rows without project_id hold', async () => {
    const c = await wave(sharedOpts('project_id_column'));
    const header = [...HEADER, 'project_id'];
    const mine = rowsOf(c.receipts, { projectId: 'prj-a' });
    // B records the same evidence IDs in its own rows: not a duplicate for A.
    const theirs = rowsOf(c.receipts, { projectId: 'prj-b' }).map((r) => [r[0]!, 'W-001-B1', ...r.slice(2)]);
    const g = await both(c, [header, ...mine, ...theirs]);
    expect(g.base.problems).toEqual([]);
    expect(g.hub.problems).toEqual([]);
    const unlabeled = rowsOf(c.receipts, { projectId: '' });
    const h = await both(c, [header, ...unlabeled]);
    // Base: a row without project_id belongs to every project (allowed). Hub: shared register requires it.
    expect(h.base.open).toBe(true);
    expect(h.hub.open).toBe(false);
    expect(kinds(h.hub)).toEqual(['schema']);
  });

  it('a row carrying only another project_id does not satisfy this project', async () => {
    const c = await wave(sharedOpts('project_id_column'));
    expectHold(await both(c, [[...HEADER, 'project_id'], ...rowsOf(c.receipts, { projectId: 'prj-b' })]), 'missing');
  });
});

describe('register: library rows (#38)', () => {
  it('library rows are not checked when no library folder is configured (no ancestry reads)', async () => {
    const c = await wave({ drive: { a: { libraryFolderIds: [] } } });
    c.w.ports.a.calls.length = 0;
    const g = await both(c, [HEADER, ...rowsOf(c.receipts, { status: 'library' })]);
    expect(g.base.problems).toEqual([]);
    expect(g.hub.open).toBe(true);
    // Only the receipts' own rechecks: one fileMeta per receipt per run, no extra library walk.
    expect(c.w.ports.a.count('fileMeta')).toBe(2 * c.receipts.length);
  });

  it('a library row whose file is not in a configured library folder → library_missing', async () => {
    const c = await wave();
    expectHold(await both(c, [HEADER, ...rowsOf(c.receipts, { status: 'library' })]), 'library_missing');
  });

  it('a library row whose file was moved into the library opens (content unchanged)', async () => {
    const c = await wave();
    for (const r of c.receipts) c.w.drive.move(r.fileId, GID.libA);
    const g = await both(c, [HEADER, ...rowsOf(c.receipts, { status: 'library' })]);
    expect(g.base.problems).toEqual([]);
    expect(g.hub.open).toBe(true);
  });
});

describe('register: receipts from outside the project never reach Drive through the hub gate (#5, #38)', () => {
  it("another project's receipt, or one relabelled as this project's, closes the gate without a Drive read of its file", async () => {
    const w = await gateWorld();
    const rb = await verifiedReceipt(w, 'b', 1);
    const vb = await w.hub.verifier('prj-a');
    for (const forged of [rb, { ...rb, projectId: 'prj-a' }]) {
      w.ports.a.calls.length = 0;
      w.sheets.a.values = [HEADER, ...rowsOf([forged])];
      const g = await vb.runRegisterGate({ waveId: WAVE, receipts: [forged], requiredAssignmentIds: [forged.assignmentId], requireContentVerification: true });
      expect(g.open).toBe(false);
      expect(kinds(g)).toContain('unverified_receipt');
      expect(w.ports.a.calls.filter((x) => x.endsWith(`:${rb.fileId}`))).toEqual([]);
      expect(g.problems.every((p) => !p.message.includes(rb.fileId) && !p.message.includes(GID.rootB))).toBe(true);
    }
  });
});
