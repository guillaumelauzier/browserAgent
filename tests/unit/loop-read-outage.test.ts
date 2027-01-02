import { describe, expect, it } from 'vitest';
import { nextReadOutage, READ_OUTAGE_LIMIT_MS, READ_OUTAGE_MAX_WAIT_MS, temporaryReadFailure, type ReadOutage } from '../../src/research/loop/readOutage';
import { verifyDelivery, baselineFolder, recheckReceipt, walkAncestry } from '../../src/research/orchestration/deliveryReceipt';
import { misplacedFile } from '../../src/research/orchestration/deliveryHolds';
import { runRegisterGate } from '../../src/research/orchestration/registerGate';
import { normalizeDriveError } from '../../src/research/verification/drivePorts';
import { AgentError } from '../../src/shared/types/results';
import { FakeDrive, FakeSheet } from '../orchestrationDriveFakes';

const err = (code: ConstructorParameters<typeof AgentError>[0], retryable: boolean, details?: Record<string, unknown>) => new AgentError(code, 'synthetic', retryable, details);

describe('which Google read failures are temporary', () => {
  it.each([
    ['HTTP 503, as the Drive client reports it', err('DATA_SOURCE_ERROR', false, { status: 503 })],
    ['HTTP 500', err('DATA_SOURCE_ERROR', false, { status: 500 })],
    ['HTTP 429', err('DATA_SOURCE_ERROR', true, { status: 429, kind: 'rate_limit' })],
    ['a 403 rate limit', err('DATA_SOURCE_ERROR', true, { httpStatus: 403, kind: 'rate_limit' })],
    ['no connection (Drive)', err('DATA_SOURCE_ERROR', true)],
    ['no connection (Sheets)', err('DATA_SOURCE_ERROR', true, { kind: 'unavailable' })],
    ['no answer in time', err('TIMEOUT', true)],
  ])('%s', (_name, e) => {
    expect(temporaryReadFailure(e)).toBe(true);
    expect(temporaryReadFailure(normalizeDriveError(e))).toBe(true);
  });

  it.each([
    ['signed out', err('AUTH_REQUIRED', true, { status: 401, kind: 'auth_revoked' })],
    ['sign-in not set up', err('AUTH_REQUIRED', true)],
    ['another account', err('AUTH_REQUIRED', true, { kind: 'account_mismatch' })],
    ['access denied', err('DATA_SOURCE_ERROR', false, { status: 403, kind: 'permission_denied' })],
    ['not found', err('NOT_FOUND', false, { status: 404 })],
    ['quota used up', err('DATA_SOURCE_ERROR', true, { status: 429, kind: 'quota' })],
    ['daily limit', err('DATA_SOURCE_ERROR', true, { httpStatus: 403, kind: 'rate_limit', reason: 'dailyLimitExceeded' })],
    ['a refused redirect', err('DATA_SOURCE_ERROR', false)],
    ['metadata of another file', err('DATA_SOURCE_ERROR', true, { kind: 'drive_file_identity' })],
    ['a page instead of the document', err('DATA_SOURCE_ERROR', true, { kind: 'drive_export_html' })],
    ['a bug', err('INTERNAL', true)],
  ])('never: %s', (_name, e) => {
    expect(temporaryReadFailure(e)).toBe(false);
    expect(temporaryReadFailure(normalizeDriveError(e))).toBe(false);
  });
});

describe('the bounded wait', () => {
  it('waits longer each time and ends after the limit', () => {
    let o: ReadOutage | undefined;
    let now = 1_000_000;
    const waits: number[] = [];
    for (let i = 0; i < 100; i++) {
      const next = nextReadOutage(o, now);
      if (!next) break;
      waits.push(next.nextAt - now);
      o = next;
      now = next.nextAt;
    }
    expect(waits.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, READ_OUTAGE_MAX_WAIT_MS]);
    expect(now - 1_000_000).toBeGreaterThanOrEqual(READ_OUTAGE_LIMIT_MS);
    expect(now - 1_000_000).toBeLessThan(READ_OUTAGE_LIMIT_MS + READ_OUTAGE_MAX_WAIT_MS);
  });

  it('counts a failure after a long sleep as a new interruption', () => {
    const before = nextReadOutage(undefined, 1_000_000)!;
    const afterSleep = 1_000_000 + 8 * 60 * 60_000;
    expect(nextReadOutage(before, afterSleep)).toMatchObject({ since: afterSleep, attempts: 1 });
  });
});

describe('a read Google did not answer is neither a pass nor a fact about the document', () => {
  const NOW = 1_800_000_000_000;
  const unavailable = () => Promise.reject(err('DATA_SOURCE_ERROR', false, { status: 503 }));
  const nested = () => {
    const d = new FakeDrive(NOW);
    d.folder('root');
    d.folder('sub', 'root');
    const file = d.doc('W-001-A1-Report', 'sub', `W-001-A1 ${'Synthetic finding. '.repeat(30)}`);
    return { d, file };
  };
  const input = (file: string) => ({
    projectId: 'p', waveId: 'W-001', dispatchedAt: NOW - 1_000, baseline: { folderIds: ['root'], takenAt: NOW - 2_000, files: {}, truncated: false }, authorizedFolderIds: ['root'], receipts: [],
    assignment: { assignmentId: 'W-001-A1', agentId: 'a1', expectedFile: 'W-001-A1-Report', driveFolderId: 'root', evidenceIds: [] },
    report: { assignmentId: 'W-001-A1', fileId: file, status: 'published' as const },
  });

  it('does not report a correctly placed document as misplaced when its parent folder cannot be read for a moment', async () => {
    const { d, file } = nested();
    const real = d.fileMeta.bind(d);
    let down = true;
    d.fileMeta = (id) => (down && id === 'sub' ? unavailable() : real(id));
    expect(await walkAncestry(d, { parents: ['sub'] }, new Set(['root']), 5)).toMatchObject({ ok: false, inaccessible: { temporary: true } });
    expect(await misplacedFile(d, file, 'root', NOW)).toBeUndefined();
    expect(await verifyDelivery(d, input(file) as never)).toMatchObject({ status: 'inaccessible', temporary: true });
    down = false;
    expect(await verifyDelivery(d, input(file) as never)).toMatchObject({ status: 'verified' });
  });

  it('still rejects a document in another folder, and one whose parent is denied', async () => {
    const { d, file } = nested();
    d.folder('elsewhere');
    d.move(file, 'elsewhere');
    expect(await misplacedFile(d, file, 'root', NOW)).toMatchObject({ fileId: file });
    d.move(file, 'sub');
    d.failures.set('sub', '403');
    const r = await verifyDelivery(d, input(file) as never);
    expect(r.status).not.toBe('verified');
    expect(r).not.toHaveProperty('temporary');
  });

  it('keeps the register gate closed, and marks only the unanswered problem temporary', async () => {
    const { d, file } = nested();
    const verified = await verifyDelivery(d, input(file) as never);
    if (verified.status !== 'verified') throw new Error(verified.message);
    const sheet = new FakeSheet();
    sheet.values = [['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at']];
    const gate = () => runRegisterGate({ projectId: 'p', waveId: 'W-001', receipts: [verified.receipt], requiredAssignmentIds: ['W-001-A1'], drive: { registerSpreadsheetId: 's', registerRange: 'R!A:F', libraryFolderIds: [] }, sheets: sheet, drivePort: d } as never);
    sheet.failure = 'network';
    const unread = await gate();
    expect(unread).toMatchObject({ open: false, problems: [{ kind: 'access_denied', temporary: true }] });
    sheet.failure = '403';
    const denied = await gate();
    expect(denied.open).toBe(false);
    expect(denied.problems.some((x) => x.temporary)).toBe(false);
    delete sheet.failure;
    d.fileMeta = unavailable;
    const both = await gate();
    expect(both.open).toBe(false);
    expect(both.problems.filter((x) => x.temporary)).toHaveLength(1);
    expect(await recheckReceipt(verified.receipt, d)).toMatchObject({ status: 'inaccessible', temporary: true });
    d.listFolder = unavailable;
    expect(await baselineFolder(d, ['root'], NOW)).toMatchObject({ ok: false, temporary: true });
  });
});
