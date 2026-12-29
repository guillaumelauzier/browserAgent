/**
 * Exact mode: independent, read-only Drive attribution. Synthetic IDs only.
 */
import { describe, expect, it } from 'vitest';
import { attributeDeliveries, checkOwnerPick } from '../../src/research/loop/exactDelivery';
import { baselineFolder } from '../../src/research/orchestration/deliveryReceipt';
import { FakeDrive } from '../orchestrationDriveFakes';

const T = Date.UTC(2026, 11, 1, 12);
const MIN = 60_000;

function setup() {
  const drive = new FakeDrive(T - 60 * MIN);
  drive.folder('root');
  drive.folder('subA', 'root');
  drive.folder('subB', 'root');
  return drive;
}

describe('attributeDeliveries', () => {
  it('verifies the single new file in a researcher folder and calls two ambiguous', async () => {
    const drive = setup();
    const old = drive.doc('old', 'subA', 'x'.repeat(300));
    const baseline = await baselineFolder(drive, ['root', 'subA', 'subB'], T);
    expect(baseline.ok).toBe(true);
    drive.now = T + 10 * MIN;
    const a = drive.doc('A report', 'subA', 'y'.repeat(300));
    drive.doc('B one', 'subB', 'z'.repeat(300));
    drive.doc('B two', 'subB', 'z'.repeat(300));
    const out = await attributeDeliveries(drive, {
      scope: { rootFolderId: 'root', submissionFolders: { ra: 'subA', rb: 'subB' } },
      outstanding: [
        { assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 11 * MIN },
        { assignmentId: 'b', researcherId: 'rb', dispatchedAt: T, doneAt: T + 11 * MIN },
      ],
      ...(baseline.ok && { baseline: baseline.baseline }),
      claimed: new Set([old]),
      now: T + 12 * MIN,
      content: { minChars: 200 },
    });
    expect(out.get('a')).toMatchObject({ status: 'verified', via: 'researcher_folder', contentChars: 300 });
    expect((out.get('a') as { file: { id: string } }).file.id).toBe(a);
    expect(out.get('b')).toMatchObject({ status: 'ambiguous' });
  });

  it.each(['shared', 'nested'])('holds an unmarked document in %s submission scopes even before the other researcher finishes', async (kind) => {
    const drive = setup();
    if (kind === 'nested') drive.folder('nested', 'subA');
    const folder = kind === 'nested' ? 'nested' : 'subA';
    drive.now = T + MIN;
    const file = drive.doc('report', folder, 'x'.repeat(300));
    const input = {
      scope: { rootFolderId: 'root', submissionFolders: { ra: 'subA', rb: folder } },
      outstanding: [
        { assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 2 * MIN },
        { assignmentId: 'b', researcherId: 'rb', dispatchedAt: T },
      ],
      claimed: new Set<string>(), now: T + 3 * MIN, content: { minChars: 200 },
    };
    const pending = await attributeDeliveries(drive, input);
    expect(pending.get('a')).toMatchObject({ status: 'ambiguous', candidates: [{ id: file }] });
    expect(pending.has('b')).toBe(false);
    const both = await attributeDeliveries(drive, {
      ...input, outstanding: input.outstanding.map((o) => ({ ...o, doneAt: T + 2 * MIN })),
    });
    for (const id of ['a', 'b']) expect(both.get(id)).toMatchObject({ status: 'ambiguous', candidates: [{ id: file }] });
  });

  it('attributes a root file by an exclusive time window, and holds overlapping windows', async () => {
    const drive = setup();
    drive.now = T + 5 * MIN;
    const solo = drive.doc('solo', 'root', 'q'.repeat(300));
    const one = await attributeDeliveries(drive, { scope: { rootFolderId: 'root' }, outstanding: [{ assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 4 * MIN }], claimed: new Set(), now: T + 6 * MIN });
    expect(one.get('a')).toMatchObject({ status: 'verified', via: 'root_time_window' });
    expect((one.get('a') as { file: { id: string } }).file.id).toBe(solo);
    const both = await attributeDeliveries(drive, {
      scope: { rootFolderId: 'root' },
      outstanding: [
        { assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 4 * MIN },
        { assignmentId: 'b', researcherId: 'rb', dispatchedAt: T + MIN },
      ],
      claimed: new Set(),
      now: T + 6 * MIN,
    });
    expect(both.get('a')).toMatchObject({ status: 'ambiguous' });
    expect(both.has('b')).toBe(false);
  });

  it('reports missing files, too-short content and Drive errors without guessing', async () => {
    const drive = setup();
    drive.now = T + MIN;
    drive.doc('short', 'subA', 'tiny');
    const res = await attributeDeliveries(drive, { scope: { rootFolderId: 'root', submissionFolders: { ra: 'subA', rb: 'subB' } }, outstanding: [{ assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 2 * MIN }, { assignmentId: 'b', researcherId: 'rb', dispatchedAt: T, doneAt: T + 2 * MIN }], claimed: new Set(), now: T + 3 * MIN, content: { minChars: 200 } });
    expect(res.get('a')).toMatchObject({ status: 'missing' });
    expect(res.get('b')).toMatchObject({ status: 'missing' });
    drive.failures.set('subA', 'auth');
    const err = await attributeDeliveries(drive, { scope: { rootFolderId: 'root', submissionFolders: { ra: 'subA' } }, outstanding: [{ assignmentId: 'a', researcherId: 'ra', dispatchedAt: T, doneAt: T + 2 * MIN }], claimed: new Set(), now: T + 3 * MIN });
    expect(err.get('a')).toMatchObject({ status: 'inaccessible', auth: true });
    // Read-only: only list/meta/read calls.
    expect(drive.calls.every((c) => /^(listFolder|fileMeta|readText):/.test(c))).toBe(true);
  });

  it('checks an owner pick in Drive: inside the root, created after dispatch, not claimed', async () => {
    const drive = setup();
    const before = drive.doc('before', 'root', 'x');
    drive.folder('elsewhere');
    drive.now = T + MIN;
    const outside = drive.doc('outside', 'elsewhere', 'x');
    const good = drive.doc('good', 'subB', 'x');
    const scope = { rootFolderId: 'root' };
    expect(await checkOwnerPick(drive, before, { scope, researcherId: 'r', dispatchedAt: T, claimed: new Set() })).toMatchObject({ ok: false, message: expect.stringMatching(/before the prompt/) });
    expect(await checkOwnerPick(drive, outside, { scope, researcherId: 'r', dispatchedAt: T, claimed: new Set() })).toMatchObject({ ok: false, message: expect.stringMatching(/not inside/) });
    expect(await checkOwnerPick(drive, good, { scope, researcherId: 'r', dispatchedAt: T, claimed: new Set([good]) })).toMatchObject({ ok: false });
    expect(await checkOwnerPick(drive, good, { scope, researcherId: 'r', dispatchedAt: T, claimed: new Set() })).toMatchObject({ ok: true, folderId: 'root' });
  });
});
