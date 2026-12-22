/**
 * Master register gate (#38): a receipt of another project is refused without
 * re-reading its file, and a register row whose project_id differs from
 * this project's only by letter case is never silently ignored. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { baselineFolder, verifyDelivery, type DeliveryReceipt, type DriveReadPort } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate, REGISTER_COLUMNS, runRegisterGate } from '../../src/research/orchestration/registerGate';
import { FOLDER_ID, SHEET_ID, T0 } from '../orchestrationFixtures';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';

const DISPATCH = T0 + 60 * 60_000;
const DELIVERED = DISPATCH + 10 * 60_000;
const LATER = new Date(DELIVERED + 30 * 60_000).toISOString();
const HEADER = [...REGISTER_COLUMNS, 'project_id'];

async function world() {
  const drive = new FakeDrive(T0);
  drive.folder(FOLDER_ID);
  const b = await baselineFolder(drive, [FOLDER_ID], T0);
  if (!b.ok) throw new Error('baseline');
  drive.now = DELIVERED;
  const receipts: DeliveryReceipt[] = [];
  for (const [n, ev] of [[1, 'EV-1'], [2, 'EV-2']] as const) {
    const assignmentId = `W-001-A${n}`;
    drive.doc(`${assignmentId}-Report`, FOLDER_ID, `${assignmentId}\nEvidence: ${ev}\n${'Synthetic fictional research text. '.repeat(10)}`);
    const c = await verifyDelivery(drive, {
      projectId: 'prj-p',
      waveId: 'W-001',
      assignment: { assignmentId, agentId: `px-fixture0${n}`, evidenceIds: [ev], expectedFile: `${assignmentId}-Report`, driveFolderId: FOLDER_ID },
      dispatchedAt: DISPATCH,
      baseline: b.baseline,
      authorizedFolderIds: [FOLDER_ID],
      receipts,
      now: () => DELIVERED + 1000,
    });
    if (c.status !== 'verified') throw new Error(`setup: ${c.status}`);
    receipts.push(c.receipt);
  }
  const read: string[] = [];
  const port: DriveReadPort = {
    fileMeta: (id) => (read.push(id), drive.fileMeta(id)),
    listFolder: (id, after) => drive.listFolder(id, after),
    readText: (f) => (read.push(f.id), drive.readText(f)),
  };
  return { receipts, port, read };
}

const row = (r: DeliveryReceipt, projectId: string, fileId = r.fileId) => [r.evidenceIds[0]!, r.assignmentId, r.waveId, fileId, 'integrated', LATER, projectId];
const sheetOf = (values: string[][]) => {
  const s = new FakeSheet();
  s.values = values;
  return s;
};
const run = (receipts: DeliveryReceipt[], values: string[][], drivePort: DriveReadPort) =>
  runRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, requireContentVerification: true, drive: { registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:H', libraryFolderIds: [] }, sheets: sheetOf(values), drivePort });

describe('receipts of another project (#38)', () => {
  it('closes the gate and its file is never read', async () => {
    const { receipts, port, read } = await world();
    const foreign: DeliveryReceipt = { ...receipts[1]!, projectId: 'prj-other' };
    const g = await run([receipts[0]!, foreign], [HEADER, row(receipts[0]!, 'prj-p'), row(receipts[1]!, 'prj-p')], port);
    expect(g.open).toBe(false);
    expect(g.problems).toContainEqual(expect.objectContaining({ kind: 'unverified_receipt', assignmentId: foreign.assignmentId, message: expect.stringContaining('another project or wave') }));
    expect(read).toContain(receipts[0]!.fileId);
    expect(read).not.toContain(foreign.fileId);
  });

  it('control: both receipts of this wave are re-read and the gate opens', async () => {
    const { receipts, port, read } = await world();
    const g = await run(receipts, [HEADER, ...receipts.map((r) => row(r, 'prj-p'))], port);
    expect(g).toMatchObject({ open: true, problems: [] });
    for (const r of receipts) expect(read).toContain(r.fileId);
  });
});

describe('project_id variants (#38)', () => {
  const gate = (receipts: DeliveryReceipt[], values: string[][]) => evaluateRegisterGate({ projectId: 'prj-p', waveId: 'W-001', receipts, register: { values }, requireContentVerification: true });

  it('a conflicting duplicate hidden behind another letter case holds the gate', async () => {
    const { receipts } = await world();
    const g = gate(receipts, [HEADER, ...receipts.map((r) => row(r, 'prj-p')), row(receipts[0]!, 'PRJ-P', 'fixtureOtherDoc0001')]);
    expect(g.open).toBe(false);
    expect(g.problems).toEqual([expect.objectContaining({ kind: 'schema', row: 4 })]);
  });

  it('a variant never satisfies this project either, and really different projects are still ignored', async () => {
    const { receipts } = await world();
    expect(gate(receipts, [HEADER, row(receipts[0]!, 'prj-p'), row(receipts[1]!, 'Prj-P')]).open).toBe(false);
    expect(gate(receipts, [HEADER, ...receipts.map((r) => row(r, 'prj-p')), row(receipts[0]!, 'prj-q', 'fixtureOtherDoc0001')]).open).toBe(true);
  });
});
