import { describe, expect, it } from 'vitest';
import {
  baselineFolder,
  containsId,
  findSections,
  fingerprint,
  normalizedTextFingerprint,
  recheckReceipt,
  verifyDelivery,
  type DeliveryCheck,
  type DeliveryReceipt,
  type FolderBaseline,
  type VerifyDeliveryInput,
} from '../../src/research/orchestration/deliveryReceipt';
import { parseDeliveryReport } from '../../src/research/orchestration/assignmentProtocol';
import { FOLDER_ID, T0 } from '../orchestrationFixtures';
import { FakeDrive } from '../orchestrationDriveFakes';

const ROOT = 'fixtureRootFolder01';
const OTHER = 'fixtureOtherFolder1';
const SUB = 'fixtureSubFolder001';
const DISPATCH = T0 + 60 * 60_000;
const ASSIGNMENT = { assignmentId: 'W-001-A1', agentId: 'px-fixture01', expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER_ID, evidenceIds: ['EV-1', 'EV-2'] };

const body = (over: { marker?: string; evidence?: readonly string[]; sections?: readonly string[] } = {}) =>
  [
    `Assignment ${over.marker ?? 'W-001-A1'}`,
    ...(over.sections ?? ['## Summary', '## Findings', '## Sources']).flatMap((s) => [s, 'Synthetic paragraph about fictional research. '.repeat(4)]),
    `Evidence: ${(over.evidence ?? ['EV-1', 'EV-2']).join(', ')}.`,
  ].join('\n');

function setup() {
  const drive = new FakeDrive(T0);
  drive.folder(ROOT);
  drive.folder(FOLDER_ID, ROOT);
  drive.folder(SUB, FOLDER_ID);
  drive.folder(OTHER, ROOT);
  return drive;
}

async function baseline(drive: FakeDrive): Promise<FolderBaseline> {
  const b = await baselineFolder(drive, [FOLDER_ID], T0);
  if (!b.ok) throw new Error(b.message);
  return b.baseline;
}

function input(b: FolderBaseline, over: Partial<VerifyDeliveryInput> = {}): VerifyDeliveryInput {
  return {
    projectId: 'prj-p',
    waveId: 'W-001',
    assignment: ASSIGNMENT,
    dispatchedAt: DISPATCH,
    baseline: b,
    authorizedFolderIds: [FOLDER_ID],
    expectedSections: ['Summary', 'Findings', 'Sources'],
    receipts: [],
    now: () => DISPATCH + 120 * 60_000,
    ...over,
  };
}

const report = (fileId: string, status = 'published') =>
  parseDeliveryReport(`Done.\n\`\`\`json\n${JSON.stringify({ type: 'delivery_receipt', assignment_id: 'W-001-A1', agent_id: 'px-fixture01', wave_id: 'W-001', file_id: fileId, status, evidence_ids: ['EV-1', 'EV-2'] })}\n\`\`\``, 'W-001-A1');

function verified(c: DeliveryCheck): DeliveryReceipt {
  if (c.status !== 'verified') throw new Error(`expected verified, got ${c.status}: ${'message' in c ? c.message : ''}`);
  return c.receipt;
}

describe('delivery receipts (#37)', () => {
  it('verifies a new document by its report and binds project, wave, assignment, file, parent, revision and fingerprint', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 30 * 60_000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    const r = verified(await verifyDelivery(drive, input(b, { report: report(id) })));
    expect(r).toMatchObject({
      schema: 1,
      projectId: 'prj-p',
      waveId: 'W-001',
      assignmentId: 'W-001-A1',
      agentId: 'px-fixture01',
      fileId: id,
      parentId: FOLDER_ID,
      ancestry: [FOLDER_ID],
      authorizedFolderId: FOLDER_ID,
      revisionKey: 'v:1',
      marker: 'W-001-A1',
      sectionsFound: ['Summary', 'Findings', 'Sources'],
      evidenceIdsFound: ['EV-1', 'EV-2'],
      method: 'drive_api',
      content: 'checked',
    });
    expect(r.contentFingerprint).toBe(await fingerprint(body()));
    expect(r.contentFingerprint).toMatch(/^[0-9a-f]{64}$/);
    // Additive (#8): normalised-text fingerprint for duplicate detection, dispatch time and marker for the unified wave gate.
    expect(r.textFingerprint).toBe(normalizedTextFingerprint(body()));
    expect(r.dispatchedAt).toBe(DISPATCH);
    expect(r.markerFound).toBe(true);
    // Read-only: only metadata, listings and text reads.
    expect(drive.calls.every((c) => /^(fileMeta|listFolder|readText):/.test(c))).toBe(true);
  });

  it('finds the document by name when there is no report', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1 report.docx', FOLDER_ID, body());
    expect(verified(await verifyDelivery(drive, input(b))).fileId).toBe(id);
  });

  it('accepts a document in a nested subfolder of the authorized folder', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('Anything', SUB, body());
    const r = verified(await verifyDelivery(drive, input(b, { report: report(id) })));
    expect(r.ancestry).toEqual([SUB, FOLDER_ID]);
    expect(r.parentId).toBe(SUB);
  });

  it('rejects a document in the wrong folder', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', OTHER, body());
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'wrong_folder' });
  });

  it('rejects an assignment folder that is not authorized for the project', async () => {
    const drive = setup();
    const b = await baseline(drive);
    expect(await verifyDelivery(drive, input(b, { authorizedFolderIds: [OTHER] }))).toMatchObject({ status: 'rejected', reason: 'unauthorized_folder' });
  });

  it('rejects a stale pre-existing document whose revision did not change after dispatch', async () => {
    const drive = setup();
    // Created before dispatch with matching name and content.
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body(), { modified: T0 });
    const b = await baseline(drive);
    expect(b.files[id]).toBe('v:1');
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'stale' });
    // Without a report the folder search finds nothing changed after dispatch.
    expect(await verifyDelivery(drive, input(b))).toMatchObject({ status: 'missing', reason: 'no_file' });
  });

  it('rejects a baseline file whose modifiedTime moved but revision did not', async () => {
    const drive = setup();
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body(), { modified: T0 });
    const b = await baseline(drive);
    drive.nodes.get(id)!.modifiedTime = DISPATCH + 1000; // e.g. clock oddity; version unchanged
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'stale' });
  });

  it('accepts a pre-existing document only after it was edited after dispatch and carries the marker', async () => {
    const drive = setup();
    const id = drive.doc('Shared notes', FOLDER_ID, body({ marker: 'W-000-A9' }), { modified: T0 });
    const b = await baseline(drive);
    drive.edit(id, body({ marker: 'W-000-A9', evidence: ['EV-1', 'EV-2'] }) + '\nmore', DISPATCH + 1000);
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'marker_missing' });
    drive.edit(id, body(), DISPATCH + 2000);
    expect(verified(await verifyDelivery(drive, input(b, { report: report(id) }))).revisionKey).toBe('v:3');
  });

  it('rejects an empty document', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, '   W-001-A1   ');
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'empty' });
  });

  it.each([
    ['marker', { marker: 'W-001-A10' }, 'marker_missing'],
    ['sections', { sections: ['## Summary', '## Sources'] }, 'sections_missing'],
    ['evidence IDs', { evidence: ['EV-1', 'EV-20'] }, 'evidence_missing'],
  ] as const)('rejects a document missing its %s', async (_n, over, reason) => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body(over));
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason });
  });

  it('rejects a trashed document and one in a trashed subfolder', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    drive.trash(id);
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'rejected', reason: 'trashed' });
    const id2 = drive.doc('W-001-A1-Report', SUB, body());
    drive.trash(SUB);
    expect(await verifyDelivery(drive, input(b, { report: report(id2) }))).toMatchObject({ status: 'rejected', reason: 'trashed' });
  });

  it.each([
    ['auth', 'auth'],
    ['403', 'denied'],
  ] as const)('reports %s on the reported file as inaccessible, never verified', async (kind, reason) => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    drive.failures.set(id, kind);
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'inaccessible', reason });
  });

  it('reports a denied text read as inaccessible', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    drive.failures.set(`text:${id}`, '403');
    expect(await verifyDelivery(drive, input(b, { report: report(id) }))).toMatchObject({ status: 'inaccessible', reason: 'denied' });
  });

  it('reports an inaccessible (404) assignment folder as inaccessible', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.failures.set(FOLDER_ID, '404');
    expect(await verifyDelivery(drive, input(b))).toMatchObject({ status: 'inaccessible', reason: 'not_found' });
  });

  it('treats a "published" claim without a file as missing', async () => {
    const drive = setup();
    const b = await baseline(drive);
    expect(await verifyDelivery(drive, input(b, { report: report('fixtureNoSuchFile01') }))).toMatchObject({ status: 'missing', reason: 'reported_file_not_found' });
    const claim = report('fixtureNoSuchFile01')!;
    delete claim.fileId;
    const c = await verifyDelivery(drive, input(b, { report: claim }));
    expect(c).toMatchObject({ status: 'missing', reason: 'no_file' });
    expect(c.status === 'missing' && c.message).toMatch(/reported it as published/);
  });

  it('rejects a report for another researcher or wave', async () => {
    const drive = setup();
    const b = await baseline(drive);
    expect(await verifyDelivery(drive, input(b, { report: { ...report('fixtureNoSuchFile01')!, agentId: 'gm-fixture09' } }))).toMatchObject({ status: 'rejected', reason: 'report_mismatch' });
    expect(await verifyDelivery(drive, input(b, { report: { ...report('fixtureNoSuchFile01')!, waveId: 'W-002' } }))).toMatchObject({ status: 'rejected', reason: 'report_mismatch' });
  });

  it('rejects a file already claimed by another assignment', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    expect(await verifyDelivery(drive, input(b, { report: report(id), receipts: [{ fileId: id, assignmentId: 'W-001-A2' }] }))).toMatchObject({ status: 'rejected', reason: 'duplicate' });
    // Its own earlier receipt does not block re-verification.
    expect((await verifyDelivery(drive, input(b, { report: report(id), receipts: [{ fileId: id, assignmentId: 'W-001-A1' }] }))).status).toBe('verified');
  });

  it('is ambiguous when two documents qualify for one assignment', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const a = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    const c = drive.doc('W-001-A1-Report (copy)', FOLDER_ID, body());
    const res = await verifyDelivery(drive, input(b));
    expect(res.status).toBe('ambiguous');
    expect(res.status === 'ambiguous' && res.candidates.map((x) => x.id).sort()).toEqual([a, c].sort());
  });

  it('picks the one qualifying document among name-matched duplicates', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    drive.doc('W-001-A1-Report draft', FOLDER_ID, 'W-001-A1 too short');
    const good = drive.doc('W-001-A1-Report', FOLDER_ID, body());
    expect(verified(await verifyDelivery(drive, input(b))).fileId).toBe(good);
  });

  it('produces a metadata-only receipt when content checks are off', async () => {
    const drive = setup();
    const b = await baseline(drive);
    drive.now = DISPATCH + 1000;
    const id = drive.doc('W-001-A1-Report', FOLDER_ID, 'x');
    const r = verified(await verifyDelivery(drive, input(b, { report: report(id), checkContent: false })));
    expect(r.content).toBe('metadata_only');
    expect(r.contentFingerprint).toBeUndefined();
    expect(drive.calls.some((c) => c.startsWith('readText:'))).toBe(false);
  });

  it('baselines subfolders and reports an inaccessible folder', async () => {
    const drive = setup();
    const id = drive.doc('Old', SUB, 'old', { modified: T0 });
    const b = await baseline(drive);
    expect(b.files[id]).toBe('v:1');
    expect(b.truncated).toBe(false);
    drive.failures.set(FOLDER_ID, '403');
    expect(await baselineFolder(drive, [FOLDER_ID], T0)).toMatchObject({ ok: false, reason: 'denied' });
  });

  describe('recheckReceipt', () => {
    async function receipt() {
      const drive = setup();
      const b = await baseline(drive);
      drive.now = DISPATCH + 1000;
      const id = drive.doc('W-001-A1-Report', FOLDER_ID, body());
      const r = verified(await verifyDelivery(drive, input(b, { report: report(id) })));
      return { drive, r, id };
    }

    it('is valid when nothing changed', async () => {
      const { drive, r } = await receipt();
      expect(await recheckReceipt(r, drive)).toEqual({ status: 'valid', notes: [] });
    });

    it('detects a move out of the authorized folder and within it', async () => {
      const { drive, r, id } = await receipt();
      drive.move(id, SUB);
      expect((await recheckReceipt(r, drive)).status).toBe('moved');
      drive.move(id, OTHER);
      expect((await recheckReceipt(r, drive)).status).toBe('moved');
    });

    it('detects changed content and accepts a new revision with identical text', async () => {
      const { drive, r, id } = await receipt();
      drive.edit(id, body());
      expect(await recheckReceipt(r, drive)).toMatchObject({ status: 'valid' });
      drive.edit(id, body() + '\nedited');
      expect((await recheckReceipt(r, drive)).status).toBe('changed');
    });

    it('detects trashed and inaccessible files', async () => {
      const { drive, r, id } = await receipt();
      drive.failures.set(id, '404');
      expect(await recheckReceipt(r, drive)).toMatchObject({ status: 'inaccessible', reason: 'not_found' });
      drive.failures.set(id, '403');
      expect(await recheckReceipt(r, drive)).toMatchObject({ status: 'inaccessible', reason: 'denied' });
      drive.failures.delete(id);
      drive.trash(id);
      expect((await recheckReceipt(r, drive)).status).toBe('trashed');
    });
  });

  it('matches IDs as whole tokens and headings loosely', () => {
    expect(containsId('see EV-10 and XEV-1', 'EV-1')).toBe(false);
    expect(containsId('(EV-1).', 'EV-1')).toBe(true);
    expect(findSections('# 1. Summary\nFindings:\nSOURCES', ['Summary', 'Findings', 'Sources', 'Appendix'])).toEqual(['Summary', 'Findings', 'Sources']);
  });
});
