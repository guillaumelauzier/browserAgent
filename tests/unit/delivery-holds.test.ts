/** M03: package completeness, duplicates and misplaced files, read-only. Synthetic fakes only. */
import { describe, expect, it } from 'vitest';
import { parseRequiredDeliverables, parseWaveEnvelope, ASSIGNMENT_PROTOCOL } from '../../src/research/orchestration/assignmentProtocol';
import { SHEET_MIME, checkPackage, findDuplicateDocuments, misplacedFile, misplacedHold } from '../../src/research/orchestration/deliveryHolds';
import { extractDeliveryReferences } from '../../src/research/orchestration/deliveryReferences';
import { snapshotRoster } from '../../src/research/orchestration/registry';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';
import { FOLDER_ID, T0, fixtureProject } from '../orchestrationFixtures';

const A = { assignmentId: 'W-001-A1', expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER_ID };
const SENT = T0 + 1_000;
const OTHER = 'fixtureOtherFolder01';

function world() {
  const drive = new FakeDrive(T0);
  drive.folder(FOLDER_ID, undefined, 'Research');
  drive.folder(OTHER, undefined, 'Scratch');
  drive.now = SENT + 60_000;
  const sheet = new FakeSheet();
  const main = drive.doc('W-001-A1-Report', FOLDER_ID, 'Report for W-001-A1.');
  return { drive, sheet, main };
}

const LOG = [{ kind: 'sheet' as const, nameContains: 'Evidence Log', minRows: 2, role: 'evidence_log' as const }];
const base = (main: string, sheet?: FakeSheet) => ({ assignment: A, parts: LOG, main: { fileId: main, name: 'W-001-A1-Report' }, dispatchedAt: SENT, claimed: [] as string[], ...(sheet && { sheets: sheet }), now: SENT });

describe('checkPackage', () => {
  it('passes with a fresh evidence log carrying enough rows', async () => {
    const { drive, sheet, main } = world();
    const log = drive.doc('W-001-A1 Evidence Log', FOLDER_ID, '', { mimeType: SHEET_MIME });
    sheet.sheets.set(log, [['id', 'assignment'], ['EV-1', 'W-001-A1'], ['EV-2', 'W-001-A1'], ['', '']]);
    const r = await checkPackage(drive, base(main, sheet));
    expect(r).toEqual({ status: 'complete', parts: [{ kind: 'sheet', role: 'evidence_log', nameContains: 'Evidence Log', fileId: log, name: 'W-001-A1 Evidence Log', rows: 2 }] });
    expect(sheet.calls).toEqual([`getValues:${log}:A1:Z`]);
  });

  it('reports a missing evidence log, too few rows, and a part not tied to the assignment', async () => {
    const { drive, sheet, main } = world();
    const input = base(main, sheet);
    expect(await checkPackage(drive, input)).toMatchObject({ status: 'incomplete', message: expect.stringMatching(/the evidence log is missing/) });
    const log = drive.doc('W-001-A1 Evidence Log', FOLDER_ID, '', { mimeType: SHEET_MIME });
    sheet.sheets.set(log, [['id'], ['EV-1']]);
    expect(await checkPackage(drive, input)).toMatchObject({ status: 'incomplete', message: expect.stringMatching(/has 1 data row\(s\); at least 2 expected/) });
    drive.trash(log);
    // A linked sheet whose name and cells never name the assignment.
    const other = drive.doc('Evidence Log', FOLDER_ID, '', { mimeType: SHEET_MIME });
    sheet.sheets.set(other, [['id'], ['EV-1'], ['EV-2']]);
    const refs = extractDeliveryReferences(`log https://docs.google.com/spreadsheets/d/${other}/edit`);
    expect(await checkPackage(drive, { ...input, references: refs })).toMatchObject({ status: 'incomplete', message: expect.stringMatching(/does not name W-001-A1/) });
  });

  it('ignores stale, baseline and claimed files; flags two qualifying parts and misplaced linked parts', async () => {
    const { drive, sheet, main } = world();
    const input = base(main, sheet);
    drive.doc('W-001-A1 Evidence Log (old)', FOLDER_ID, '', { mimeType: SHEET_MIME, modified: T0 - 3_600_000 });
    expect((await checkPackage(drive, input)).status).toBe('incomplete');
    const a = drive.doc('W-001-A1 Evidence Log', FOLDER_ID, '', { mimeType: SHEET_MIME });
    const b = drive.doc('W-001-A1 Evidence Log copy', FOLDER_ID, '', { mimeType: SHEET_MIME });
    expect(await checkPackage(drive, input)).toMatchObject({ status: 'duplicate' });
    drive.trash(b);
    sheet.sheets.set(a, [['h'], ['W-001-A1'], ['x']]);
    expect(await checkPackage(drive, { ...input, baseline: { folderIds: [FOLDER_ID], takenAt: T0, files: { [a]: 'v:1' }, truncated: false } })).toMatchObject({ status: 'incomplete' });
    expect(await checkPackage(drive, { ...input, claimed: [a] })).toMatchObject({ status: 'incomplete' });
    drive.trash(a);
    const away = drive.doc('W-001-A1 Evidence Log', OTHER, '', { mimeType: SHEET_MIME });
    const refs = extractDeliveryReferences(`https://docs.google.com/spreadsheets/d/${away}/edit`);
    expect(await checkPackage(drive, { ...input, references: refs })).toMatchObject({ status: 'misplaced', misplaced: { fileName: 'W-001-A1 Evidence Log', currentParentName: 'Scratch', expectedFolderName: 'Research' } });
    expect(await checkPackage(drive, { ...input, references: refs, claimed: [away] })).toMatchObject({ status: 'duplicate', message: expect.stringMatching(/already counts for another assignment/) });
  });

  it('a doc part named like the main document is satisfied by it; no Sheets access fails closed', async () => {
    const { drive, main } = world();
    const ok = await checkPackage(drive, { ...base(main), parts: [{ kind: 'doc', nameContains: 'Report' }] });
    expect(ok).toMatchObject({ status: 'complete', parts: [{ fileId: main }] });
    drive.doc('W-001-A1 Evidence Log', FOLDER_ID, '', { mimeType: SHEET_MIME });
    expect(await checkPackage(drive, base(main))).toMatchObject({ status: 'inaccessible' });
  });

  it('never writes', async () => {
    const { drive, sheet, main } = world();
    await checkPackage(drive, base(main, sheet));
    expect(drive.calls.every((c) => /^(fileMeta|listFolder|readText):/.test(c))).toBe(true);
    expect(sheet.calls.every((c) => c.startsWith('getValues:'))).toBe(true);
  });
});

describe('findDuplicateDocuments', () => {
  const receipt = (main: string) => ({ fileId: main, mimeType: 'application/vnd.google-apps.document', name: 'W-001-A1-Report' });

  it('flags a second document with the expected name, not other assignments or package parts', async () => {
    const { drive, main } = world();
    const input = { assignment: A, receipt: receipt(main), dispatchedAt: SENT, claimed: [] as string[], parts: [{ kind: 'doc' as const, nameContains: 'Sources' }] };
    drive.doc('W-001-A10-Report', FOLDER_ID, 'x');
    drive.doc('W-001-A1 Sources', FOLDER_ID, 'x');
    drive.doc('W-001-A1-Report-otherproject', FOLDER_ID, 'x');
    expect(await findDuplicateDocuments(drive, input)).toEqual({ duplicate: false });
    drive.doc('W-001-A1 Report', FOLDER_ID, 'second');
    expect(await findDuplicateDocuments(drive, input)).toMatchObject({ duplicate: true, names: ['W-001-A1 Report'] });
  });

  it('flags a linked document that already proves another assignment', async () => {
    const { drive, main } = world();
    const other = drive.doc('W-001-A2-Report', FOLDER_ID, 'x');
    const refs = extractDeliveryReferences(`https://docs.google.com/document/d/${main}/edit https://docs.google.com/document/d/${other}/edit`);
    const r = await findDuplicateDocuments(drive, { assignment: A, receipt: receipt(main), dispatchedAt: SENT, claimed: [other], references: refs });
    expect(r).toMatchObject({ duplicate: true, message: expect.stringMatching(/already count for another assignment/) });
  });
});

describe('misplacedFile', () => {
  it('describes a file outside the folder by names; owner instructions carry no IDs', async () => {
    const { drive } = world();
    const id = drive.doc('W-001-A1-Report', OTHER, 'x');
    const m = await misplacedFile(drive, id, FOLDER_ID, 42);
    expect(m).toEqual({ fileId: id, fileName: 'W-001-A1-Report', currentParentId: OTHER, currentParentName: 'Scratch', expectedFolderId: FOLDER_ID, expectedFolderName: 'Research', part: 'main document', foundAt: 42 });
    const h = misplacedHold(m!, 'gm-1 (W-001-A1)');
    expect(h.instructions).toBe(`Move file 'W-001-A1-Report' into folder 'Research' in Google Drive, then click "Recheck Drive" (Verify Drive). The extension has read-only Drive access and never moves files itself.`);
    for (const s of [h.message, h.instructions]) for (const x of [id, FOLDER_ID, OTHER]) expect(s).not.toContain(x);
  });

  it('is undefined for files in place (or in a subfolder), missing or trashed', async () => {
    const { drive, main } = world();
    expect(await misplacedFile(drive, main, FOLDER_ID, 1)).toBeUndefined();
    drive.folder('fixtureSubFolder0001', FOLDER_ID, 'Sub');
    expect(await misplacedFile(drive, drive.doc('x', 'fixtureSubFolder0001', 'x'), FOLDER_ID, 1)).toBeUndefined();
    expect(await misplacedFile(drive, 'fixtureNoSuchFile01', FOLDER_ID, 1)).toBeUndefined();
    const t = drive.doc('y', OTHER, 'x');
    drive.trash(t);
    expect(await misplacedFile(drive, t, FOLDER_ID, 1)).toBeUndefined();
  });
});

describe('required_deliverables in the v2 envelope (backward compatible)', () => {
  it('parses parts and the evidence_log shorthand; absent means none', () => {
    expect(parseRequiredDeliverables({})).toBeUndefined();
    expect(parseRequiredDeliverables({ evidence_log: true })).toEqual([{ kind: 'sheet', nameContains: 'Evidence Log', role: 'evidence_log' }]);
    expect(parseRequiredDeliverables({ evidence_log: { name_contains: 'Sources Log', min_rows: 10 }, required_deliverables: [{ kind: 'doc', name_contains: 'Annex' }] })).toEqual([
      { kind: 'doc', nameContains: 'Annex' },
      { kind: 'sheet', nameContains: 'Sources Log', minRows: 10, role: 'evidence_log' },
    ]);
  });

  it.each([
    [{ required_deliverables: 'x' }, /must be a list/],
    [{ required_deliverables: [{ kind: 'pdf', name_contains: 'x' }] }, /"doc" or "sheet"/],
    [{ required_deliverables: [{ kind: 'doc' }] }, /name_contains/],
    [{ required_deliverables: [{ kind: 'doc', name_contains: 'a/b' }] }, /without slashes/],
    [{ required_deliverables: [{ kind: 'doc', name_contains: 'x', min_rows: 2 }] }, /only on a sheet/],
    [{ required_deliverables: [{ kind: 'sheet', name_contains: 'x', min_rows: -1 }] }, /whole number/],
    [{ required_deliverables: Array.from({ length: 6 }, () => ({ kind: 'doc', name_contains: 'x' })) }, /At most 5/],
    [{ evidence_log: 'yes' }, /true or an object/],
  ])('rejects %j', (a, re) => {
    expect(parseRequiredDeliverables(a as Record<string, unknown>)).toMatch(re);
  });

  it('flows through parseWaveEnvelope and stays absent on envelopes without it', () => {
    const p = fixtureProject({ perplexity: 1, gemini: 1 });
    const ctx = { roster: snapshotRoster(p, 'W-001', T0), expectedNonce: 'n-fixture0000001', authorizedFolderIds: [FOLDER_ID], usedWaveIds: [], usedAssignmentIds: [], lastWave: 0 };
    const env = (extra: Record<string, unknown>) =>
      '```json\n' +
      JSON.stringify({ type: 'research_assignments', protocol: ASSIGNMENT_PROTOCOL, project_id: p.id, wave_id: 'W-001', wave: 1, nonce: 'n-fixture0000001', assignments: ctx.roster.agents.map((a, i) => ({ assignment_id: `W-001-A${i + 1}`, agent_id: a.agentId, prompt: 'Task', ...(i === 0 && extra) })) }) +
      '\n```';
    const plain = parseWaveEnvelope(env({}), ctx);
    expect(plain.kind === 'wave' && plain.envelope.assignments.every((a) => !('requiredDeliverables' in a))).toBe(true);
    const withLog = parseWaveEnvelope(env({ evidence_log: { min_rows: 3 } }), ctx);
    expect(withLog.kind === 'wave' && withLog.envelope.assignments[0]!.requiredDeliverables).toEqual([{ kind: 'sheet', nameContains: 'Evidence Log', minRows: 3, role: 'evidence_log' }]);
    expect(parseWaveEnvelope(env({ evidence_log: 'yes' }), ctx)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/Assignment 1: "evidence_log"/) });
  });
});
