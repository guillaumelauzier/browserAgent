/**
 * Items 21, 33: Drive 403 rate limits and the production read ports
 * (src/research/verification/drivePorts.ts) for Session 02's delivery and
 * register gates. A fake Google HTTP endpoint (Drive v3 + Sheets v4) serves
 * synthetic files; every ID is fictional ("Synthetic…0000") and nothing talks
 * to Google. These are mock results, not live certification.
 */
import { describe, expect, it } from 'vitest';
import { DOC_MIME, DriveClient, FOLDER_MIME } from '../../src/integrations/google-drive/DriveClient';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { baselineFolder, verifyDelivery, type DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { runRegisterGate } from '../../src/research/orchestration/registerGate';
import { createDriveReadPort, createSheetsReadPort, normalizeDriveError, toInaccessibleReason } from '../../src/research/verification/drivePorts';
import { AgentError } from '../../src/shared/types/results';

const DRIVE = 'https://drive.fixture.test/drive/v3';
const SHEETS = 'https://sheets.fixture.test/v4';
const ROOT = 'SyntheticRoot0000';
const FOLDER = 'SyntheticFolder0000';
const SHEET = 'SyntheticSheet0000';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const DISPATCH = T0 + 60 * 60_000;
const DELIVERED = DISPATCH + 10 * 60_000;
const HEADER = ['Evidence ID', 'Assignment ID', 'Wave ID', 'File ID', 'Status', 'Updated At'];

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  modifiedTime: number;
  version: number;
  text: string;
}

interface Scripted {
  match: RegExp;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const googleError = (status: number, reason?: string, statusText?: string) => ({ error: { code: status, message: 'Synthetic error text', ...(statusText && { status: statusText }), ...(reason && { errors: [{ domain: 'usageLimits', reason, message: 'Synthetic' }] }) } });

/** Fake Drive v3 + Sheets v4. `script` answers matching requests first (once each), in order. */
class FakeGoogle {
  readonly files = new Map<string, FakeFile>();
  readonly requests: { method: string; url: string }[] = [];
  readonly script: Scripted[] = [];
  sheetValues: string[][] = [];
  now = T0;
  private seq = 0;

  folder(id: string, parent?: string): void {
    this.files.set(id, { id, name: `Folder ${id}`, mimeType: FOLDER_MIME, parents: parent ? [parent] : [], modifiedTime: this.now, version: 1, text: '' });
  }

  doc(name: string, parent: string, text: string, id = `SyntheticDoc${String(++this.seq).padStart(4, '0')}`): string {
    this.files.set(id, { id, name, mimeType: DOC_MIME, parents: [parent], modifiedTime: this.now, version: 1, text });
    return id;
  }

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? 'GET';
    this.requests.push({ method, url: input });
    const i = this.script.findIndex((s) => s.match.test(input));
    if (i >= 0) {
      const [s] = this.script.splice(i, 1);
      return json(s!.status, s!.body ?? {}, s!.headers);
    }
    const url = new URL(input);
    if (url.origin + '/v4' === SHEETS) {
      const values = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+)$/.exec(url.pathname);
      if (values) return json(200, { values: this.sheetValues });
      if (/^\/v4\/spreadsheets\/[^/]+$/.test(url.pathname)) {
        return json(200, { spreadsheetId: SHEET, properties: { title: 'Synthetic register' }, sheets: [
          { properties: { sheetId: 0, title: 'Register', index: 0, gridProperties: { rowCount: 1000, columnCount: 8 } } },
          { properties: { sheetId: 7, title: 'Archive', index: 1, gridProperties: { rowCount: 50, columnCount: 6 } } },
        ] });
      }
      return json(404, googleError(404));
    }
    const path = url.pathname.replace('/drive/v3', '');
    if (method !== 'GET') return json(201, { id: 'SyntheticCreated0000', name: 'x' });
    if (path === '/files') {
      const q = url.searchParams.get('q') ?? '';
      const parent = /^'([^']+)' in parents/.exec(q)?.[1];
      const after = /modifiedTime > '([^']+)'/.exec(q)?.[1];
      const size = Number(url.searchParams.get('pageSize'));
      const offset = Number(url.searchParams.get('pageToken') ?? '0');
      const all = [...this.files.values()].filter((f) => f.parents.includes(parent ?? '') && (!after || f.modifiedTime > Date.parse(after))).sort((a, b) => b.modifiedTime - a.modifiedTime);
      const more = offset + size < all.length;
      return json(200, { files: all.slice(offset, offset + size).map(meta), ...(more && { nextPageToken: String(offset + size) }) });
    }
    const m = /^\/files\/([^/]+)(\/export)?$/.exec(path);
    const f = m ? this.files.get(decodeURIComponent(m[1]!)) : undefined;
    if (!f) return json(404, googleError(404, 'notFound'));
    if (m![2]) return new Response(f.text, { status: 200 });
    return json(200, meta(f));
  };

  /** Requests to Drive (not Sheets). */
  driveRequests(): { method: string; url: string }[] {
    return this.requests.filter((r) => r.url.startsWith(DRIVE));
  }
}

function meta(f: FakeFile) {
  return { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, trashed: false, modifiedTime: new Date(f.modifiedTime).toISOString(), version: String(f.version) };
}

const auth = { getToken: async () => 'synthetic-token', invalidate: async () => undefined };

function driveClient(g: FakeGoogle, sleeps: number[] = []): DriveClient {
  return new DriveClient(auth, g.fetch, { drive: DRIVE, upload: DRIVE }, { sleep: async (ms) => void sleeps.push(ms) });
}

function sheetsClient(g: FakeGoogle): SheetsClient {
  return new SheetsClient(auth, g.fetch, { sheets: SHEETS, drive: DRIVE }, { sleep: async () => undefined });
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

describe('DriveClient Drive rate limits (item 21)', () => {
  it('holds mismatched metadata and dismisses a successful HTTP response containing a Google sign-in page', async () => {
    const g = new FakeGoogle();
    const id = g.doc('Synthetic note', FOLDER, 'text');
    g.script.push({ match: /\/files\/SyntheticDoc0001\?/, status: 200, body: { id: 'OtherDocument0123', name: 'Other document' } });
    await expect(driveClient(g).fileMeta(id)).rejects.toMatchObject({ details: { kind: 'drive_file_identity' } });
    const html = new DriveClient(auth, async () => new Response('<html><title>Sign in</title></html>', {
      status: 200, headers: { 'content-type': 'text/html; charset=UTF-8' },
    }), { drive: DRIVE, upload: DRIVE });
    await expect(html.readText({ id, mimeType: 'application/vnd.google-apps.document' })).rejects.toMatchObject({ details: { kind: 'drive_export_html' } });
  });

  it('retries a read after a 403 rateLimitExceeded, honouring Retry-After, then succeeds', async () => {
    const g = new FakeGoogle();
    const id = g.doc('Synthetic note', FOLDER, 'text');
    g.script.push({ match: /\/files\/SyntheticDoc0001\?/, status: 403, body: googleError(403, 'rateLimitExceeded'), headers: { 'retry-after': '2' } });
    const sleeps: number[] = [];
    const m = await driveClient(g, sleeps).fileMeta(id);
    expect(m.id).toBe(id);
    expect(g.driveRequests()).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it('retries a 403 userRateLimitExceeded with full-jitter backoff (#174 Google perf PR-2) and caps a long Retry-After at 30 s', async () => {
    const g = new FakeGoogle();
    const id = g.doc('Synthetic note', FOLDER, 'text');
    g.script.push({ match: /SyntheticDoc0001/, status: 403, body: googleError(403, 'userRateLimitExceeded') });
    g.script.push({ match: /SyntheticDoc0001/, status: 403, body: googleError(403, 'userRateLimitExceeded'), headers: { 'retry-after': '600' } });
    const sleeps: number[] = [];
    await driveClient(g, sleeps).fileMeta(id);
    // No Retry-After: full jitter, a wait in [0, 1 s) on the first rate limit (exact values: google-request-scheduler.test.ts).
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(0);
    expect(sleeps[0]).toBeLessThan(1_000);
    expect(sleeps[1]).toBe(30_000);
  });

  it('an exhausted 403 rate limit is a typed, retryable rate_limit error and maps to "error", not "denied"', async () => {
    const g = new FakeGoogle();
    for (let i = 0; i < 3; i++) g.script.push({ match: /SyntheticDoc0001/, status: 403, body: googleError(403, 'rateLimitExceeded') });
    const id = g.doc('Synthetic note', FOLDER, 'text');
    const e = await caught(driveClient(g).fileMeta(id));
    expect(g.driveRequests()).toHaveLength(3); // the first try and the 2 bounded retries
    expect(e).toBeInstanceOf(AgentError);
    expect(e).toMatchObject({ code: 'DATA_SOURCE_ERROR', retryable: true, details: { httpStatus: 403, kind: 'rate_limit', reason: 'rateLimitExceeded' } });
    expect((e as AgentError).details).not.toHaveProperty('status');
    expect((e as AgentError).message).not.toContain('Synthetic error text');
    expect(toInaccessibleReason(e)).toBe('error');
  });

  it('a 403 with the RATE_LIMIT_EXCEEDED status (no errors[]) is a rate limit too', async () => {
    const g = new FakeGoogle();
    const id = g.doc('Synthetic note', FOLDER, 'text');
    g.script.push({ match: /SyntheticDoc0001/, status: 403, body: googleError(403, undefined, 'RATE_LIMIT_EXCEEDED') });
    await driveClient(g).fileMeta(id);
    expect(g.driveRequests()).toHaveLength(2);
  });

  it('a 429 still retries and, when exhausted, maps to "error"', async () => {
    const g = new FakeGoogle();
    for (let i = 0; i < 3; i++) g.script.push({ match: /SyntheticDoc0001/, status: 429, body: googleError(429, undefined, 'RESOURCE_EXHAUSTED') });
    const id = g.doc('Synthetic note', FOLDER, 'text');
    const e = await caught(driveClient(g).fileMeta(id));
    expect(g.driveRequests()).toHaveLength(3);
    expect(e).toMatchObject({ retryable: true, details: { status: 429, kind: 'rate_limit' } });
    expect(toInaccessibleReason(e)).toBe('error');
  });

  it('a plain 403 is not retried and maps to "denied"', async () => {
    const g = new FakeGoogle();
    g.script.push({ match: /SyntheticDoc0001/, status: 403, body: googleError(403, 'forbidden') });
    const id = g.doc('Synthetic note', FOLDER, 'text');
    const e = await caught(driveClient(g).fileMeta(id));
    expect(g.driveRequests()).toHaveLength(1);
    expect(e).toMatchObject({ code: 'DATA_SOURCE_ERROR', retryable: false, details: { status: 403, kind: 'permission_denied', reason: 'forbidden' } });
    expect(toInaccessibleReason(e)).toBe('denied');
  });

  it('a 401 (after the one token refresh) maps to "auth"', async () => {
    const g = new FakeGoogle();
    g.script.push({ match: /SyntheticDoc0001/, status: 401, body: googleError(401, 'authError') });
    g.script.push({ match: /SyntheticDoc0001/, status: 401, body: googleError(401, 'authError') });
    const id = g.doc('Synthetic note', FOLDER, 'text');
    const e = await caught(driveClient(g).fileMeta(id));
    expect(e).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(toInaccessibleReason(e)).toBe('auth');
  });

  it('a 404 maps to "not_found"', async () => {
    const g = new FakeGoogle();
    const e = await caught(driveClient(g).fileMeta('SyntheticMissing0000'));
    expect(e).toMatchObject({ code: 'NOT_FOUND', details: { status: 404 } });
    expect(toInaccessibleReason(e)).toBe('not_found');
  });

  it('writes are never retried, not even on a 403 rate limit or a 429', async () => {
    for (const s of [{ status: 403, body: googleError(403, 'rateLimitExceeded') }, { status: 429, body: googleError(429) }]) {
      const g = new FakeGoogle();
      g.script.push({ match: /\/files\?/, ...s });
      const out = await driveClient(g).createFolder('Synthetic folder', { bia: 'synthetic' });
      expect(out.status).toBe('failed');
      expect(g.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    }
  });
});

describe('toInaccessibleReason (pure)', () => {
  it.each([
    [new AgentError('AUTH_REQUIRED', 'x'), 'auth'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', false, { status: 400, reason: 'invalid_grant' }), 'auth'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', false, { reason: 'ACCESS_TOKEN_EXPIRED' }), 'auth'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', false, { status: 401 }), 'auth'],
    // #253: a project bound to another Google account gets no token; retrying cannot help, the owner reconnects.
    [new AgentError('INVALID_STATE', 'x', false, { kind: 'account_mismatch' }), 'auth'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', false, { status: 403 }), 'denied'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 403, reason: 'userRateLimitExceeded' }), 'error'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 403, kind: 'quota' }), 'error'],
    [new AgentError('NOT_FOUND', 'x'), 'not_found'],
    [new AgentError('DATA_SOURCE_ERROR', 'x', false, { trashed: true }), 'not_found'],
    [new AgentError('TIMEOUT', 'x', true), 'error'],
    [new Error('boom'), 'error'],
    ['not an error', 'error'],
  ] as const)('%#: maps to %s', (err, want) => {
    expect(toInaccessibleReason(err)).toBe(want);
  });

  it('an account mismatch is reported as a sign-in problem, keeping its message (never a silent "not in the folder")', () => {
    const n = normalizeDriveError(new AgentError('INVALID_STATE', 'The connected Google account is not the one this work is bound to.', false, { kind: 'account_mismatch' }));
    expect(n.code).toBe('AUTH_REQUIRED');
    expect(n.message).toMatch(/not the one this work is bound to/);
    expect(n.details).toMatchObject({ kind: 'account_mismatch', inaccessibleReason: 'auth' });
  });

  it('normalizeDriveError never leaves status 403 on a rate limit', () => {
    const n = normalizeDriveError(new AgentError('DATA_SOURCE_ERROR', 'x', true, { status: 403, reason: 'rateLimitExceeded' }));
    expect(n.details).toMatchObject({ httpStatus: 403, inaccessibleReason: 'error' });
    expect(n.details).not.toHaveProperty('status');
  });
});

describe('createDriveReadPort / createSheetsReadPort (item 33)', () => {
  it('pages listFolderPaged over 3 pages', async () => {
    const g = new FakeGoogle();
    for (let i = 0; i < 5; i++) g.doc(`Synthetic note ${i}`, FOLDER, 'text');
    const port = createDriveReadPort(driveClient(g), { listLimits: { pageSize: 2 } });
    const r = await port.listFolderPaged(FOLDER);
    expect(r).toMatchObject({ truncated: false });
    expect(r.files).toHaveLength(5);
    expect(g.driveRequests()).toHaveLength(3);
    expect(await port.listFolder(FOLDER)).toHaveLength(5);
  });

  it('reports an exhausted rate limit so the delivery check says "error", not "denied"', async () => {
    const g = new FakeGoogle();
    g.folder(FOLDER);
    for (let i = 0; i < 3; i++) g.script.push({ match: /\/files\?/, status: 403, body: googleError(403, 'rateLimitExceeded') });
    const port = createDriveReadPort(driveClient(g));
    const b = await baselineFolder(port, [FOLDER], T0);
    expect(b).toMatchObject({ ok: false, reason: 'error' });
  });

  it('a read refused for the bound account (#253) reaches the delivery check as auth, not as a generic error', async () => {
    const mismatch = () => Promise.reject(new AgentError('INVALID_STATE', 'The connected Google account is not the one this work is bound to. Nothing was sent to Google.', false, { kind: 'account_mismatch' }));
    const source = { fileMeta: mismatch, listFolderPaged: mismatch, readText: mismatch } as never;
    const b = await baselineFolder(createDriveReadPort(source), [FOLDER], T0);
    expect(b).toMatchObject({ ok: false, reason: 'auth' });
  });

  it.each([
    [403, 'forbidden', 'denied'],
    [401, 'authError', 'auth'],
    [404, 'notFound', 'not_found'],
  ] as const)('maps a %i through the port to %s', async (status, reason, want) => {
    const g = new FakeGoogle();
    for (let i = 0; i < 3; i++) g.script.push({ match: /\/files\?/, status, body: googleError(status, reason) });
    const b = await baselineFolder(createDriveReadPort(driveClient(g)), [FOLDER], T0);
    expect(b).toMatchObject({ ok: false, reason: want });
  });

  it('getSheetMetadata returns titles and row counts only', async () => {
    const g = new FakeGoogle();
    const port = createSheetsReadPort(sheetsClient(g));
    expect(await port.getSheetMetadata(SHEET)).toEqual({ sheets: [{ title: 'Register', rowCount: 1000 }, { title: 'Archive', rowCount: 50 }] });
    expect(g.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('runs verifyDelivery and runRegisterGate through the adapters with a fake fetch (read-only)', async () => {
    const g = new FakeGoogle();
    g.folder(ROOT);
    g.folder(FOLDER, ROOT);
    const drive = createDriveReadPort(driveClient(g));
    const sheets = createSheetsReadPort(sheetsClient(g));
    const b = await baselineFolder(drive, [FOLDER], T0);
    if (!b.ok) throw new Error('baseline');
    g.now = DELIVERED;
    const text = `W-001-A1\n## Summary\n${'Synthetic fictional research text. '.repeat(10)}\nEvidence: EV-1`;
    const fileId = g.doc('W-001-A1-Report', FOLDER, text);
    // One rate limit on the way: retried by DriveClient, invisible to the gate.
    g.script.push({ match: new RegExp(`/files/${fileId}/export`), status: 403, body: googleError(403, 'userRateLimitExceeded') });
    const c = await verifyDelivery(drive, {
      projectId: 'prj-ports',
      waveId: 'W-001',
      assignment: { assignmentId: 'W-001-A1', agentId: 'px-synthetic', evidenceIds: ['EV-1'], expectedFile: 'W-001-A1-Report', driveFolderId: FOLDER },
      dispatchedAt: DISPATCH,
      baseline: b.baseline,
      authorizedFolderIds: [FOLDER],
      receipts: [],
      now: () => DELIVERED + 1000,
    });
    expect(c.status).toBe('verified');
    expect(g.script).toHaveLength(0); // the scripted rate limit was answered and retried
    const receipts: DeliveryReceipt[] = c.status === 'verified' ? [c.receipt] : [];
    g.sheetValues = [HEADER, ['EV-1', 'W-001-A1', 'W-001', fileId, 'integrated', new Date(DELIVERED + 60_000).toISOString()]];
    const r = await runRegisterGate({ projectId: 'prj-ports', waveId: 'W-001', receipts, requireContentVerification: true, drive: { registerSpreadsheetId: SHEET, registerRange: 'Register!A1:F', libraryFolderIds: [] }, sheets, drivePort: drive });
    expect(r).toMatchObject({ open: true, problems: [] });
    // Read-only: no request other than GET reached Google.
    expect(g.requests.every((x) => x.method === 'GET')).toBe(true);
  });
});
