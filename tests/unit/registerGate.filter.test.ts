/**
 * Register gate library-ancestry filter (proposed by Session 03).
 *
 * `runRegisterGate` walks Drive ancestry only for library rows whose ancestry
 * `evaluateRegisterGate` reads. `referenceRun` below is origin/main's
 * `runRegisterGate` before the filter (rechecks + a walk for EVERY library-status
 * row); every case asserts the patched gate returns a deep-equal GateResult.
 * Synthetic, in-memory fakes only; every ID is fictional.
 */
import { describe, expect, it } from 'vitest';
import type { DriveFileMeta } from '../../src/integrations/google-drive/DriveClient';
import { baselineFolder, recheckReceipt, verifyDelivery, walkAncestry, RECEIPT_LIMITS, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { evaluateRegisterGate, parseRegister, runRegisterGate, LIBRARY_STATUSES, type GateResult, type RegisterGateInput, type RegisterRow, type RunRegisterGateInput } from '../../src/research/orchestration/registerGate';
import { SHEET_ID, T0 } from '../orchestrationFixtures';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';

const ROOT = 'fixtureFltRoot00001';
const LVL1 = 'fixtureFltLvl100001';
const LVL2 = 'fixtureFltLvl200001';
const LIBRARY = 'fixtureFltLibrary001';
const OUTSIDE = 'fixtureFltOutside001';
const DISPATCH = T0 + 60 * 60_000;
const DELIVERED = DISPATCH + 10 * 60_000;
const LATER = new Date(DELIVERED + 30 * 60_000).toISOString();
const OLD = new Date(T0 - 1e8).toISOString();
const HEADER = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at', 'project_id'];
const PROJECT = 'prj-flt';
const WAVE = 'W-007';

/** origin/main's runRegisterGate (pre-filter), kept verbatim in behaviour, except that another project's receipt is no longer re-read (#38). */
async function referenceRun(input: RunRegisterGateInput): Promise<GateResult> {
  const { drive, sheets, drivePort, ...rest } = input;
  if (!drive.registerSpreadsheetId || !drive.registerRange) return runRegisterGate(input);
  let register: RegisterGateInput['register'];
  try {
    register = { values: await sheets.getValues(drive.registerSpreadsheetId, drive.registerRange) };
  } catch {
    return runRegisterGate(input); // read failures are outside the filter
  }
  const recheckProblems: Record<string, string> = {};
  let library: RegisterGateInput['library'];
  if (drivePort) {
    for (const r of input.receipts) {
      if (r.projectId !== input.projectId) continue;
      const c = await recheckReceipt(r, drivePort, { libraryFolderIds: drive.libraryFolderIds });
      if (c.status !== 'valid') recheckProblems[r.fileId] = `The verified file for ${r.assignmentId} ${c.status === 'inaccessible' ? 'can no longer be read' : `was ${c.status}`}: ${c.message}`;
    }
    if (drive.libraryFolderIds.length) {
      const parsed = parseRegister(register.values);
      const libs = new Set(drive.libraryFolderIds);
      const ancestry: Record<string, string[] | undefined> = {};
      const libraryStatuses = new Set<string>(LIBRARY_STATUSES);
      if (parsed.ok) {
        for (const row of parsed.rows) {
          if (!libraryStatuses.has(row.status.trim().toLowerCase()) || row.fileId in ancestry) continue;
          let meta: DriveFileMeta | undefined;
          try {
            meta = await drivePort.fileMeta(row.fileId);
          } catch {
            meta = undefined;
          }
          const walk = meta && !meta.trashed ? await walkAncestry(drivePort, meta, libs, RECEIPT_LIMITS.maxDepth) : undefined;
          ancestry[row.fileId] = walk?.ok ? walk.chain : undefined;
        }
      }
      library = { folderIds: drive.libraryFolderIds, ancestry };
    }
  }
  return evaluateRegisterGate({ ...rest, register, ...(Object.keys(recheckProblems).length && { recheckProblems }), ...(library && { library }) });
}

const docText = (assignmentId: string, evidence: string[]) => `${assignmentId}\n## Summary\n${'Synthetic fictional research text. '.repeat(10)}\nEvidence: ${evidence.join(', ')}`;

/** ROOT → LVL1 → LVL2 (n verified docs, 2 evidence IDs each), plus LIBRARY and OUTSIDE under ROOT's parent. */
async function world(n: number, waveId = WAVE) {
  const drive = new FakeDrive(T0);
  drive.folder('fixtureFltTop000001');
  drive.folder(ROOT, 'fixtureFltTop000001');
  drive.folder(LVL1, ROOT);
  drive.folder(LVL2, LVL1);
  drive.folder(LIBRARY, 'fixtureFltTop000001');
  drive.folder(OUTSIDE, 'fixtureFltTop000001');
  const b = await baselineFolder(drive, [ROOT], T0);
  if (!b.ok) throw new Error('baseline');
  drive.now = DELIVERED;
  const receipts: DeliveryReceipt[] = [];
  for (let i = 0; i < n; i++) {
    const assignmentId = `${waveId}-A${String(i).padStart(3, '0')}`;
    const evidenceIds = [`EV-${waveId}-${i}-a`, `EV-${waveId}-${i}-b`];
    const fileId = drive.doc(`${assignmentId}-Report`, LVL2, docText(assignmentId, evidenceIds), { id: `fixtureFltDoc${waveId}${String(i).padStart(4, '0')}` });
    const c = await verifyDelivery(drive, {
      projectId: PROJECT,
      waveId,
      assignment: { assignmentId, agentId: 'px-fixture01', evidenceIds, expectedFile: `${assignmentId}-Report`, driveFolderId: ROOT },
      report: { assignmentId, status: 'published', fileId, evidenceIds },
      dispatchedAt: DISPATCH,
      baseline: b.baseline,
      authorizedFolderIds: [ROOT],
      receipts,
      now: () => DELIVERED + 1000,
    });
    if (c.status !== 'verified') throw new Error(`setup: ${c.status}`);
    receipts.push(c.receipt);
  }
  return { drive, receipts };
}

const waveRows = (receipts: DeliveryReceipt[], status = 'integrated', project = PROJECT) => receipts.flatMap((r) => r.evidenceIds.map((id) => [id, r.assignmentId, r.waveId, r.fileId, status, LATER, project]));

/** An older-wave row; `lib` puts a real file in LIBRARY with status "library". */
function oldRow(drive: FakeDrive, k: number, lib: boolean, project = PROJECT): string[] {
  const fileId = `fixtureFltHist${String(k).padStart(5, '0')}`;
  if (lib && !drive.nodes.has(fileId)) drive.doc(`h${k}`, LIBRARY, 'synthetic history', { id: fileId, modified: T0 - 1e8 });
  return [`EV-old-${k}`, `W-000-A${k}`, 'W-000', fileId, lib ? 'library' : 'integrated', OLD, project];
}

const mapping = { registerSpreadsheetId: SHEET_ID, registerRange: 'Register!A1:G', libraryFolderIds: [LIBRARY] };

/** Runs the reference and the patched gate on the same input; returns both results and request counts (Sheets + Drive calls). */
async function both(drive: FakeDrive, values: string[][], over: Partial<RunRegisterGateInput> & { receipts: DeliveryReceipt[] }) {
  const sheet = new FakeSheet();
  sheet.values = values;
  const input: RunRegisterGateInput = { projectId: PROJECT, waveId: WAVE, requireContentVerification: true, drive: mapping, sheets: sheet, drivePort: drive, ...over };
  const d0 = drive.calls.length;
  const s0 = sheet.calls.length;
  const before = await referenceRun(input);
  const d1 = drive.calls.length;
  const s1 = sheet.calls.length;
  const after = await runRegisterGate(input);
  const d2 = drive.calls.length;
  const s2 = sheet.calls.length;
  return { before, after, beforeRequests: d1 - d0 + (s1 - s0), afterRequests: d2 - d1 + (s2 - s1), afterCalls: drive.calls.slice(d1, d2) };
}

describe('register gate: library ancestry walked only where the verdict reads it', () => {
  it('500-row register, 20 receipts, 100 older library rows: same GateResult, 161 → 61 requests', async () => {
    const { drive, receipts } = await world(20);
    const values = [HEADER, ...waveRows(receipts)];
    for (let k = 0; values.length < 501; k++) values.push(oldRow(drive, k, k < 100));
    expect(values).toHaveLength(501);
    const r = await both(drive, values, { receipts });
    expect(r.before.open).toBe(true);
    expect(r.after).toEqual(r.before);
    // 1 values read + 20 rechecks × (file + 2 ancestry folders) + 100 library walks (file; parent is the library).
    expect(r.beforeRequests).toBe(161);
    expect(r.afterRequests).toBe(61);
    expect(r.afterCalls.some((c) => c.startsWith('fileMeta:fixtureFltHist'))).toBe(false);
  });

  it("still walks a library row backed by this wave's receipts, and still reports library_missing", async () => {
    const { drive, receipts } = await world(3);
    for (const r of receipts.slice(0, 2)) drive.move(r.fileId, LIBRARY);
    drive.move(receipts[2]!.fileId, OUTSIDE); // status says library, file is not there
    const values = [HEADER, ...waveRows(receipts, 'library'), oldRow(drive, 1, true)];
    const r = await both(drive, values, { receipts });
    expect(r.after).toEqual(r.before);
    expect(r.after.problems.map((p) => p.kind)).toContain('library_missing');
    expect(r.after.problems.filter((p) => p.kind === 'library_missing').map((p) => p.fileId)).toEqual([receipts[2]!.fileId, receipts[2]!.fileId]);
    // Each receipt file: one fileMeta for the recheck, one for the library walk.
    for (const rc of receipts) expect(r.afterCalls.filter((c) => c === `fileMeta:${rc.fileId}`)).toHaveLength(2);
    expect(r.afterCalls).not.toContain('fileMeta:fixtureFltHist00001');
    expect(r.beforeRequests - r.afterRequests).toBe(1);
  });

  it('history_removed and stale detection are unaffected', async () => {
    const { drive, receipts } = await world(2);
    const full = [HEADER, ...waveRows(receipts), ...[0, 1, 2].map((k) => oldRow(drive, k, true))];
    const first = await both(drive, full, { receipts });
    expect(first.after).toEqual(first.before);
    expect(first.after.open).toBe(true);
    const previousSnapshot: RegisterRow[] = first.after.snapshot;
    const historyReceipts = [{ ...receipts[0]!, waveId: 'W-000', assignmentId: 'W-000-A2', fileId: 'fixtureFltHist00002', evidenceIds: ['EV-old-2'] }];
    // Remove an older library row, and make one this-wave row stale.
    const edited = full.filter((row) => row[0] !== 'EV-old-2').map((row) => (row[0] === receipts[1]!.evidenceIds[0] ? [...row.slice(0, 5), OLD, row[6]!] : row));
    const r = await both(drive, edited, { receipts, previousSnapshot, historyReceipts });
    expect(r.after).toEqual(r.before);
    const kinds = r.after.problems.map((p) => p.kind);
    expect(kinds.filter((k) => k === 'history_removed')).toHaveLength(2); // snapshot + history receipt
    expect(kinds).toContain('stale');
    expect(r.afterRequests).toBeLessThan(r.beforeRequests);
  });

  it("mixed projects: other projects' library rows are not walked, even with an expected evidence ID; verdict unchanged", async () => {
    const { drive, receipts } = await world(2);
    const values = [
      HEADER,
      ...waveRows(receipts),
      oldRow(drive, 1, true, 'prj-other'),
      // Another project's row that reuses this wave's evidence ID and file, status library, file not in the library.
      [receipts[0]!.evidenceIds[0]!, 'X-A1', WAVE, 'fixtureFltForeign001', 'library', LATER, 'prj-other'],
      oldRow(drive, 2, true, ''),
    ];
    const r = await both(drive, values, { receipts });
    expect(r.after).toEqual(r.before);
    expect(r.after.open).toBe(true);
    expect(r.afterCalls.filter((c) => c.includes('fixtureFltHist') || c.includes('Foreign'))).toEqual([]);
    expect(r.beforeRequests - r.afterRequests).toBe(3);
  });

  it("walks rows for evidence of an invalid receipt (another wave), because the verdict's expected set includes it", async () => {
    const { drive, receipts } = await world(2);
    const foreign = { ...receipts[1]!, waveId: 'W-999' };
    drive.move(receipts[1]!.fileId, OUTSIDE);
    const values = [HEADER, ...waveRows([receipts[0]!]), ...waveRows([foreign], 'archived')];
    const r = await both(drive, values, { receipts: [receipts[0]!, foreign] });
    expect(r.after).toEqual(r.before);
    expect(r.after.problems.map((p) => p.kind)).toEqual(expect.arrayContaining(['unverified_receipt', 'library_missing']));
  });

  it('a file shared by an unread earlier row and a read later row is still walked once', async () => {
    const { drive, receipts } = await world(1);
    drive.move(receipts[0]!.fileId, LIBRARY);
    const values = [HEADER, ['EV-old-x', 'W-000-A9', 'W-000', receipts[0]!.fileId, 'library', OLD, PROJECT], ...waveRows(receipts, 'library')];
    const r = await both(drive, values, { receipts });
    expect(r.after).toEqual(r.before);
    expect(r.afterCalls.filter((c) => c === `fileMeta:${receipts[0]!.fileId}`)).toHaveLength(2);
  });

  it('randomized registers (seeded): GateResult always deep-equal to the reference', async () => {
    let seed = 0x5eed;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const statuses = ['library', 'archived', 'Library ', 'integrated', 'pending', ''];
    const projects = [PROJECT, '', 'prj-other'];
    const waves = [WAVE, 'W-000', 'w-007 '];
    for (let trial = 0; trial < 60; trial++) {
      const { drive, receipts } = await world(1 + rnd(3));
      for (const rc of receipts) if (rnd(2)) drive.move(rc.fileId, [LIBRARY, OUTSIDE, LVL2][rnd(3)]!);
      if (rnd(4) === 0) drive.trash(receipts[0]!.fileId);
      const ids = [...receipts.flatMap((r) => r.evidenceIds), 'EV-old-1', 'EV-old-2', 'EV-x-1'];
      const files = [...receipts.map((r) => r.fileId), 'fixtureFltHist00001', 'fixtureFltHist00002', 'fixtureFltMissing01'];
      oldRow(drive, 1, true);
      oldRow(drive, 2, true);
      drive.move('fixtureFltHist00002', OUTSIDE);
      const values = [HEADER];
      const n = 2 + rnd(10);
      for (let i = 0; i < n; i++) {
        const rc = receipts[rnd(receipts.length)]!;
        values.push([ids[rnd(ids.length)]!, rnd(3) ? rc.assignmentId : 'W-000-A1', waves[rnd(3)]!, files[rnd(files.length)]!, statuses[rnd(statuses.length)]!, rnd(5) ? LATER : OLD, projects[rnd(3)]!]);
      }
      const used = rnd(3) === 0 ? receipts.map((r, i) => (i === 0 ? { ...r, projectId: 'prj-other' } : r)) : receipts;
      const r = await both(drive, values, { receipts: used, requiredAssignmentIds: receipts.map((x) => x.assignmentId) });
      expect(r.after, `trial ${trial}`).toEqual(r.before);
      expect(r.afterRequests).toBeLessThanOrEqual(r.beforeRequests);
    }
  });
});
