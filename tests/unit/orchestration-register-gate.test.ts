import { describe, expect, it } from 'vitest';
import { baselineFolder, verifyDelivery, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate, parseRegister, receiptsMessage, runRegisterGate, type GateProblemKind, type RegisterGateInput, type RegisterRow } from '../../src/research/orchestration/registerGate';
import { FOLDER_ID, SHEET_ID, T0 } from '../orchestrationFixtures';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';

const ROOT = 'fixtureRootFolder01';
const LIBRARY = 'fixtureLibrary00001';
const DISPATCH = T0 + 60 * 60_000;
const DELIVERED = DISPATCH + 10 * 60_000;
const LATER = new Date(DELIVERED + 30 * 60_000).toISOString();
const HEADER = ['Evidence ID', 'Assignment ID', 'Wave ID', 'File ID', 'Status', 'Updated At', 'Notes'];

const text = (assignmentId: string, evidence: string[]) => `${assignmentId}\n## Summary\n${'Synthetic fictional research text. '.repeat(10)}\nEvidence: ${evidence.join(', ')}`;

/** Two verified receipts from the fake Drive: A1 → EV-1, EV-2; A2 → EV-3. */
async function wave() {
  const drive = new FakeDrive(T0);
  drive.folder(ROOT);
  drive.folder(FOLDER_ID, ROOT);
  drive.folder(LIBRARY, ROOT);
  const b = await baselineFolder(drive, [FOLDER_ID], T0);
  if (!b.ok) throw new Error('baseline');
  drive.now = DELIVERED;
  const spec = [
    { assignmentId: 'W-001-A1', agentId: 'px-fixture01', evidenceIds: ['EV-1', 'EV-2'] },
    { assignmentId: 'W-001-A2', agentId: 'gm-fixture01', evidenceIds: ['EV-3'] },
  ];
  const receipts: DeliveryReceipt[] = [];
  for (const s of spec) {
    drive.doc(`${s.assignmentId}-Report`, FOLDER_ID, text(s.assignmentId, s.evidenceIds));
    const c = await verifyDelivery(drive, {
      projectId: 'prj-p',
      waveId: 'W-001',
      assignment: { ...s, expectedFile: `${s.assignmentId}-Report`, driveFolderId: FOLDER_ID },
      dispatchedAt: DISPATCH,
      baseline: b.baseline,
      authorizedFolderIds: [FOLDER_ID],
      receipts,
      now: () => DELIVERED + 1000,
    });
    if (c.status !== 'verified') throw new Error(`setup: ${c.status}`);
    receipts.push(c.receipt);
  }
  return { drive, receipts };
}

function rowsFor(receipts: DeliveryReceipt[], status = 'integrated'): string[][] {
  return receipts.flatMap((r) => r.evidenceIds.map((id) => [id, r.assignmentId, r.waveId, r.fileId, status, LATER, 'synthetic note']));
}

const HISTORY: string[][] = [['EV-0', 'W-000-A1', 'W-000', 'fixtureDocOld00001', 'archived', new Date(T0).toISOString(), '']];

function gate(receipts: DeliveryReceipt[], values: string[][], over: Partial<RegisterGateInput> = {}) {
  return evaluateRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, register: { values }, requireContentVerification: true, requiredAssignmentIds: ['W-001-A1', 'W-001-A2'], ...over });
}

it('requires a fresh register timestamp even when the verified receipt declares no evidence IDs', async () => {
  const { receipts } = await wave();
  const [first, second] = receipts;
  const noEvidence = { ...first!, evidenceIds: [], evidenceIdsFound: [] };
  const values = [HEADER, ['EV-fixture', noEvidence.assignmentId, noEvidence.waveId, noEvidence.fileId, 'integrated', new Date(T0).toISOString()], ...rowsFor([second!])];
  expect(gate([noEvidence, second!], values).problems).toEqual([
    expect.objectContaining({ kind: 'stale', assignmentId: noEvidence.assignmentId }),
  ]);
  values[1]![5] = LATER;
  expect(gate([noEvidence, second!], values).open).toBe(true);
});

const kinds = (r: { problems: { kind: GateProblemKind }[] }) => [...new Set(r.problems.map((p) => p.kind))];

describe('master register gate (#38)', () => {
  it('parses headers case/space-insensitively and allows extra columns', () => {
    const p = parseRegister([[], HEADER, ['EV-9', 'A', 'W', 'F', 'integrated', LATER, 'x'], ['', '', '', '', '', '', '']]);
    expect(p.ok && p.rows).toEqual([{ row: 3, evidenceId: 'EV-9', assignmentId: 'A', waveId: 'W', fileId: 'F', status: 'integrated', updatedAt: LATER }]);
    expect(p.ok && p.extraColumns).toEqual(['notes']);
    expect(parseRegister([['evidence_id', 'assignment_id']])).toMatchObject({ ok: false });
    expect(parseRegister([])).toMatchObject({ ok: false });
  });

  it('builds a receipts message with IDs only', async () => {
    const { receipts } = await wave();
    const m = receiptsMessage('prj-p', 'W-001', receipts);
    expect(m).toContain('"evidence_ids"');
    expect(m).toContain(receipts[0]!.fileId);
    expect(m).not.toMatch(/https?:\/\//);
    expect(m).not.toContain('Synthetic fictional research');
    expect(m).not.toContain(receipts[0]!.contentFingerprint!);
  });

  it('opens on exact rows, appended after preserved history', async () => {
    const { receipts } = await wave();
    const r = gate(receipts, [HEADER, ...HISTORY, ...rowsFor(receipts)], { previousSnapshot: (parseRegister([HEADER, ...HISTORY]) as { rows: RegisterRow[] }).rows });
    expect(r.problems).toEqual([]);
    expect(r.open).toBe(true);
    expect(r.snapshot).toHaveLength(4);
  });

  it('closes when an evidence ID is missing', async () => {
    const { receipts } = await wave();
    const r = gate(receipts, [HEADER, ...rowsFor(receipts).slice(1)]);
    expect(r.open).toBe(false);
    expect(r.problems).toEqual([expect.objectContaining({ kind: 'missing', evidenceId: 'EV-1' })]);
  });

  it('closes on duplicate rows', async () => {
    const { receipts } = await wave();
    const rows = rowsFor(receipts);
    const r = gate(receipts, [HEADER, ...rows, rows[0]!]);
    expect(kinds(r)).toEqual(['duplicate']);
  });

  it('closes on a conflicting file or assignment', async () => {
    const { receipts } = await wave();
    const rows = rowsFor(receipts);
    rows[0]![3] = 'fixtureDocOther001';
    expect(kinds(gate(receipts, [HEADER, ...rows]))).toEqual(['conflict']);
    const rows2 = rowsFor(receipts);
    rows2[2]![1] = 'W-001-A1';
    expect(kinds(gate(receipts, [HEADER, ...rows2]))).toEqual(['conflict']);
  });

  it('closes on rows for this wave that no receipt backs', async () => {
    const { receipts } = await wave();
    const r = gate(receipts, [HEADER, ...rowsFor(receipts), ['EV-99', 'W-001-A1', 'W-001', receipts[0]!.fileId, 'integrated', LATER, '']]);
    expect(r.problems).toEqual([expect.objectContaining({ kind: 'conflict', evidenceId: 'EV-99' })]);
  });

  it.each([
    ['an earlier wave', 2, 'W-000'],
    ['a pending status', 4, 'pending'],
    ['an update before the delivery', 5, new Date(T0).toISOString()],
    ['no timestamp', 5, ''],
  ] as const)('closes on stale rows: %s', async (_n, col, value) => {
    const { receipts } = await wave();
    const rows = rowsFor(receipts);
    rows[0]![col] = value;
    expect(kinds(gate(receipts, [HEADER, ...rows]))).toEqual(['stale']);
  });

  it('closes when history was removed or rewritten', async () => {
    const { receipts } = await wave();
    const prev = (parseRegister([HEADER, ...HISTORY]) as { rows: RegisterRow[] }).rows;
    expect(kinds(gate(receipts, [HEADER, ...rowsFor(receipts)], { previousSnapshot: prev }))).toEqual(['history_removed']);
    const rewritten = HISTORY.map((r) => [...r]);
    rewritten[0]![3] = 'fixtureDocNew00001';
    expect(kinds(gate(receipts, [HEADER, ...rewritten, ...rowsFor(receipts)], { previousSnapshot: prev }))).toEqual(['history_removed']);
    // Status progressing on a kept row is not a rewrite.
    const progressed = HISTORY.map((r) => [...r]);
    progressed[0]![4] = 'library';
    expect(gate(receipts, [HEADER, ...progressed, ...rowsFor(receipts)], { previousSnapshot: prev }).open).toBe(true);
  });

  it('closes on schema errors and invalid evidence IDs', async () => {
    const { receipts } = await wave();
    expect(kinds(gate(receipts, [['Evidence', 'Assignment'], ...rowsFor(receipts)]))).toEqual(['schema']);
    expect(kinds(gate(receipts, [HEADER, ...rowsFor(receipts), ['', 'W-001-A1', 'W-001', 'x', 'integrated', LATER, '']]))).toEqual(['schema']);
  });

  it('closes on metadata-only or user-attested receipts when content verification is mandatory', async () => {
    const { receipts } = await wave();
    const meta = receipts.map((r, i) => (i === 0 ? { ...r, content: 'metadata_only' as const, contentFingerprint: undefined, evidenceIdsFound: [] } : r)) as DeliveryReceipt[];
    expect(kinds(gate(meta, [HEADER, ...rowsFor(meta)]))).toEqual(['unverified_receipt']);
    expect(gate(meta, [HEADER, ...rowsFor(meta)], { requireContentVerification: false }).open).toBe(true);
    const attested = receipts.map((r, i) => (i === 1 ? { ...r, method: 'user_attested' as const } : r));
    expect(kinds(gate(attested, [HEADER, ...rowsFor(attested)]))).toEqual(['unverified_receipt']);
  });

  it('closes when a required assignment has no receipt or a receipt is for another wave', async () => {
    const { receipts } = await wave();
    expect(kinds(gate([receipts[0]!], [HEADER, ...rowsFor([receipts[0]!])]))).toEqual(['unverified_receipt']);
    const other = receipts.map((r) => ({ ...r, waveId: 'W-002' }));
    expect(kinds(gate(other, [HEADER, ...rowsFor(receipts)]))).toContain('unverified_receipt');
  });

  describe('runRegisterGate (read-only Sheets and Drive ports)', () => {
    const mapping = { registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H', libraryFolderIds: [LIBRARY] };

    it('reads the configured range and opens on exact rows', async () => {
      const { drive, receipts } = await wave();
      const sheet = new FakeSheet();
      sheet.values = [HEADER, ...rowsFor(receipts)];
      const r = await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive });
      expect(r).toMatchObject({ open: true, problems: [] });
      expect(sheet.calls).toEqual([`getValues:${SHEET_ID}:Register!A1:H`]);
    });

    it.each(['auth', '403', '404', 'network'] as const)('closes with access_denied when the register read fails (%s)', async (f) => {
      const { receipts } = await wave();
      const sheet = new FakeSheet();
      sheet.failure = f;
      const r = await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet });
      expect(r.open).toBe(false);
      expect(kinds(r)).toEqual(['access_denied']);
    });

    it('closes when no register is configured', async () => {
      const { receipts } = await wave();
      const r = await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: { libraryFolderIds: [] }, sheets: new FakeSheet() });
      expect(kinds(r)).toEqual(['schema']);
    });

    it('closes when a receipt file changed or vanished before Next', async () => {
      const { drive, receipts } = await wave();
      const sheet = new FakeSheet();
      sheet.values = [HEADER, ...rowsFor(receipts)];
      drive.edit(receipts[0]!.fileId, 'rewritten');
      const r = await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive });
      expect(r.problems).toEqual([expect.objectContaining({ kind: 'unverified_receipt', fileId: receipts[0]!.fileId })]);
      drive.failures.set(receipts[1]!.fileId, '403');
      expect((await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive })).problems).toHaveLength(2);
    });

    it('checks library rows against library folder ancestry and accepts files moved there unchanged', async () => {
      const { drive, receipts } = await wave();
      const sheet = new FakeSheet();
      sheet.values = [HEADER, ...rowsFor(receipts, 'library')];
      const run = () => runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive });
      // Status says library, but the files are still in the assignment folder.
      expect(kinds(await run())).toEqual(['library_missing']);
      for (const r of receipts) drive.move(r.fileId, LIBRARY);
      expect(await run()).toMatchObject({ open: true, problems: [] });
      // Moved somewhere else entirely: blocked.
      drive.move(receipts[0]!.fileId, ROOT);
      expect(kinds(await run()).sort()).toEqual(['library_missing', 'unverified_receipt']);
    });

    it('walks ancestry only for library rows the verdict reads (this project, this wave\'s evidence); verdict unchanged', async () => {
      const { drive, receipts } = await wave();
      for (const r of receipts) drive.move(r.fileId, LIBRARY);
      const sheet = new FakeSheet();
      const old = Array.from({ length: 30 }, (_, i) => [`EV-OLD-${i}`, `W-000-A${i}`, 'W-000', `fixtureDocOld${String(i).padStart(5, '0')}`, 'archived', new Date(T0).toISOString(), '']);
      const foreign = ['EV-1', 'W-001-A1', 'W-001', 'fixtureDocForeign01', 'library', LATER, '', 'prj-other'];
      const header = [...HEADER, 'Project ID'];
      const pad = (row: string[]) => (row.length < header.length ? [...row, ''] : row);
      sheet.values = [header, ...rowsFor(receipts, 'library').map(pad), ...old.map(pad), foreign, pad(['EV-X', 'W-000-AX', 'W-000', 'constructor', 'library', LATER, ''])];
      drive.calls.length = 0;
      const r = await runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive });
      expect(r).toMatchObject({ open: true, problems: [] });
      const walked = new Set(drive.calls.filter((c) => c.startsWith('fileMeta:')).map((c) => c.slice('fileMeta:'.length)));
      // Only this wave's receipt files: no old-wave, other-project or prototype-named rows.
      expect([...walked].sort()).toEqual([...new Set(receipts.map((x) => x.fileId))].sort());
    });
  });
});
