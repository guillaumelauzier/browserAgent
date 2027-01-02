/**
 * #174 Google perf PR-1 (#5 items 14, 15, 22, 25): integration call metrics,
 * the GoogleAuth grant memo with a single-flight renewal, and in-flight GET
 * deduplication in DriveClient and SheetsClient. Synthetic ids, tokens and
 * accounts only; every request is answered by an in-memory fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth, SCOPES, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { InFlightReads, isContentRead } from '../../src/integrations/google-sheets/inFlightReads';
import {
  IntegrationCallLog,
  integrationCalls,
  integrationStatusClass,
  recentIntegrationCalls,
  sanitizeIntegrationCall,
  summarizeIntegrationCalls,
} from '../../src/integrations/integrationCallMetrics';
import type { IntegrationCallRecord } from '../../src/agent/types';
import type { GoogleAccount } from '../../src/integrations/google-sheets/googleAccount';
import { AgentError } from '../../src/shared/types/results';
import { verifyDelivery } from '../../src/research/orchestration/deliveryReceipt';
import { createDriveReadPort } from '../../src/research/verification/drivePorts';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

class CountingArea {
  data: Record<string, unknown> = {};
  reads = 0;
  async get(k: string) {
    this.reads++;
    return k in this.data ? { [k]: structuredClone(this.data[k]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
  async remove(k: string) {
    delete this.data[k];
  }
}

const identity = { getRedirectURL: () => 'https://example.test/' } as unknown as IdentityApi;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A strategy whose acquisitions are counted and, when `gate` is set, held until released. */
class HeldStrategy implements TokenStrategy {
  readonly method = 'test' as const;
  calls: { scopes: string[]; interactive: boolean }[] = [];
  invalidated: string[] = [];
  gate?: Promise<void>;
  lifetimeMs = 3_600_000;
  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    this.calls.push({ scopes, interactive });
    const n = this.calls.length;
    if (this.gate) await this.gate;
    return { token: `SyntheticToken000${n}`, expiresAt: Date.now() + this.lifetimeMs, scopes };
  }
  async invalidate(t: string) {
    this.invalidated.push(t);
  }
}

function newAuth(over: { strategy?: HeldStrategy; session?: CountingArea; accounts?: GoogleAccount[]; metrics?: (r: IntegrationCallRecord) => void } = {}) {
  const strategy = over.strategy ?? new HeldStrategy();
  const session = over.session ?? new CountingArea();
  const accounts = over.accounts;
  let lookups = 0;
  const auth = new GoogleAuth({
    identity,
    session,
    local: new CountingArea(),
    strategy,
    revoke: async () => undefined,
    ...(accounts && { identityLookup: async () => accounts[Math.min(lookups++, accounts.length - 1)] }),
    ...(over.metrics && { metrics: over.metrics }),
  });
  return { auth, strategy, session };
}

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } });
const googleError = (status: number, reason: string) => ({ error: { code: status, message: 'synthetic', errors: [{ reason }] } });

/** A fake Google: answers through `answer`, counts requests, and can hold them until released. */
class FakeGoogle {
  requests: { method: string; url: string; auth: string }[] = [];
  gate?: Promise<void>;
  answer: (url: URL, method: string) => Response = () => json({});
  readonly fetch = async (input: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    this.requests.push({ method, url: input, auth: String((init.headers as Record<string, string>).authorization) });
    if (this.gate) await this.gate;
    return this.answer(new URL(input), method);
  };
  count(re: RegExp, method = 'GET') {
    return this.requests.filter((r) => r.method === method && re.test(r.url)).length;
  }
}

const DRIVE = { drive: 'https://drive.example.test/drive/v3', upload: 'https://drive.example.test/upload/drive/v3' };
const SHEETS = { sheets: 'https://sheets.example.test/v4', drive: 'https://drive.example.test/drive/v3' };

function staticToken(token = 'SyntheticToken0000') {
  let gets = 0;
  return {
    source: {
      getToken: async () => {
        gets++;
        return token;
      },
      invalidate: async () => undefined,
    },
    gets: () => gets,
  };
}

beforeEach(() => integrationCalls.clear());
afterEach(() => vi.useRealTimers());

/* ------------------------------------------------------------------ */
/* GoogleAuth: memo and single-flight acquire                          */
/* ------------------------------------------------------------------ */

describe('GoogleAuth grant memo and single-flight renewal (#174 Google perf PR-1)', () => {
  it('serves a live token from memory: one session-storage read for many requests', async () => {
    const { auth, strategy, session } = newAuth();
    for (let i = 0; i < 50; i++) expect(await auth.getToken([SCOPES.sheets])).toBe('SyntheticToken0001');
    expect(strategy.calls).toHaveLength(1);
    expect(session.reads).toBe(1);
  });

  it('N concurrent getToken calls with no token make one acquisition, and all get its token', async () => {
    const strategy = new HeldStrategy();
    const release = deferred<void>();
    strategy.gate = release.promise;
    const { auth, session } = newAuth({ strategy });
    const all = Promise.all(Array.from({ length: 12 }, () => auth.getToken([SCOPES.driveReadonly])));
    await new Promise((r) => setTimeout(r, 0));
    release.resolve();
    expect(new Set(await all)).toEqual(new Set(['SyntheticToken0001']));
    expect(strategy.calls).toHaveLength(1);
    // Concurrent first reads of session storage are shared too.
    expect(session.reads).toBe(1);
  });

  it('at expiry, N concurrent calls make one renewal; a token is never served within 60 s of expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T00:00:00Z'));
    const strategy = new HeldStrategy();
    strategy.lifetimeMs = 10 * 60_000;
    const { auth } = newAuth({ strategy });
    expect(await auth.getToken([SCOPES.sheets])).toBe('SyntheticToken0001');
    // 59 s before expiry: inside the margin, so it must be renewed.
    vi.setSystemTime(Date.now() + 10 * 60_000 - 59_000);
    const release = deferred<void>();
    strategy.gate = release.promise;
    const all = Promise.all(Array.from({ length: 8 }, () => auth.getToken([SCOPES.sheets])));
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    release.resolve();
    expect(new Set(await all)).toEqual(new Set(['SyntheticToken0002']));
    expect(strategy.calls).toHaveLength(2);
    // Just outside the margin the memoised token is still served.
    vi.setSystemTime(Date.now() + 10 * 60_000 - 61_000);
    expect(await auth.getToken([SCOPES.sheets])).toBe('SyntheticToken0002');
    expect(strategy.calls).toHaveLength(2);
  });

  it('a failed renewal reaches every caller that shared it, and the next call tries again', async () => {
    const strategy = new HeldStrategy();
    let fail = true;
    const orig = strategy.acquire.bind(strategy);
    strategy.acquire = async (s, i) => {
      if (fail) {
        strategy.calls.push({ scopes: s, interactive: i });
        await new Promise((r) => setTimeout(r, 1));
        throw new AgentError('AUTH_REQUIRED', 'synthetic: signed out', true);
      }
      return orig(s, i);
    };
    const { auth } = newAuth({ strategy });
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => auth.getToken([SCOPES.sheets])));
    expect(outcomes.every((o) => o.status === 'rejected' && (o.reason as AgentError).code === 'AUTH_REQUIRED')).toBe(true);
    expect(strategy.calls).toHaveLength(1);
    fail = false;
    expect(await auth.getToken([SCOPES.sheets])).toMatch(/^SyntheticToken/);
  });

  it('a 401 invalidates the memo: concurrent requests that all got 401 cause one renewal, then succeed', async () => {
    const { auth, strategy } = newAuth({ strategy: Object.assign(new HeldStrategy(), {}) });
    await auth.getToken([SCOPES.driveFile]);
    const g = new FakeGoogle();
    g.answer = (u) => (g.requests.at(-1)!.auth === 'Bearer SyntheticToken0001' ? json({ error: { code: 401 } }, 401) : json({ id: u.pathname.split('/').pop(), name: 'n' }));
    const drive = new DriveClient(auth, g.fetch, DRIVE, { sleep: async () => undefined });
    const metas = await Promise.all(['SyntheticDoc0001', 'SyntheticDoc0002', 'SyntheticDoc0003'].map((id) => drive.fileMeta(id)));
    expect(metas.map((m) => m.id)).toEqual(['SyntheticDoc0001', 'SyntheticDoc0002', 'SyntheticDoc0003']);
    expect(strategy.calls).toHaveLength(2);
    expect(await auth.getToken([SCOPES.driveFile])).toBe('SyntheticToken0002');
  });

  it('disconnect clears the memo; nothing signs in again until Connect (owner decision 2026-12-20); an acquisition in flight during disconnect is not kept', async () => {
    const { auth, strategy, session } = newAuth();
    await auth.getToken([SCOPES.sheets]);
    expect(await auth.disconnect()).toBe('revoked');
    expect((await auth.status()).connected).toBe(false);
    expect(session.data).toEqual({});
    // Owner decision 2026-12-20: after Disconnect a background request does not sign in again
    // (it used to, silently); it fails fast without calling the strategy.
    await expect(auth.getToken([SCOPES.sheets])).rejects.toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'disconnected' } });
    expect(strategy.calls).toHaveLength(1);
    // Connect signs in again: a new acquisition, never the old token.
    expect(await auth.connect([SCOPES.sheets])).toBe('SyntheticToken0002');

    const release = deferred<void>();
    strategy.gate = release.promise;
    await auth.disconnect();
    const pending = auth.connect([SCOPES.sheets]);
    await new Promise((r) => setTimeout(r, 0));
    await auth.disconnect();
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(session.data).toEqual({});
    expect(strategy.invalidated).toContain('SyntheticToken0003');
    expect((await auth.status()).connected).toBe(false);
  });

  it('session storage stays the source of truth across a service-worker restart', async () => {
    const session = new CountingArea();
    const first = newAuth({ session });
    await first.auth.getToken([SCOPES.sheets]);
    // A new worker: a new GoogleAuth over the same session storage, no new sign-in.
    const second = newAuth({ session });
    expect(await second.auth.getToken([SCOPES.sheets])).toBe('SyntheticToken0001');
    expect(second.strategy.calls).toHaveLength(0);
  });

  it('a sign-in as another account replaces the memo whole (account included)', async () => {
    const a: GoogleAccount = { accountId: 'SyntheticAccountA0000', accountEmail: 'owner-a@example.test' } as GoogleAccount;
    const b: GoogleAccount = { accountId: 'SyntheticAccountB0000', accountEmail: 'owner-b@example.test' } as GoogleAccount;
    const { auth } = newAuth({ accounts: [a, b] });
    await auth.getToken([SCOPES.sheets], true, true);
    expect((await auth.account())?.accountId).toBe('SyntheticAccountA0000');
    expect(await auth.getToken([SCOPES.sheets], true, true)).toBe('SyntheticToken0002');
    expect((await auth.account())?.accountId).toBe('SyntheticAccountB0000');
    expect(await auth.getToken([SCOPES.sheets])).toBe('SyntheticToken0002');
  });

  it('records each token acquisition as an oauth/token call with no token in it', async () => {
    const records: IntegrationCallRecord[] = [];
    const { auth } = newAuth({ metrics: (r) => records.push(r) });
    await Promise.all([auth.getToken([SCOPES.sheets]), auth.getToken([SCOPES.sheets])]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ api: 'oauth', op: 'token', status: 'ok', retries: 0 });
    expect(JSON.stringify(records)).not.toContain('SyntheticToken');
  });
});

/* ------------------------------------------------------------------ */
/* In-flight GET deduplication                                        */
/* ------------------------------------------------------------------ */

describe('in-flight GET deduplication (#174 Google perf PR-1)', () => {
  it('concurrent identical Drive metadata reads share one request; each caller gets its own copy', async () => {
    const g = new FakeGoogle();
    const release = deferred<void>();
    g.gate = release.promise;
    g.answer = (u) => json({ id: decodeURIComponent(u.pathname.split('/').pop()!), name: 'Synthetic', parents: ['SyntheticFolder0000'] });
    const drive = new DriveClient(staticToken().source, g.fetch, DRIVE);
    const p = Promise.all([drive.fileMeta('SyntheticDoc0001'), drive.fileMeta('SyntheticDoc0001'), drive.fileMeta('SyntheticDoc0001'), drive.fileMeta('SyntheticDoc0002')]);
    await new Promise((r) => setTimeout(r, 0));
    release.resolve();
    const [a, b, c, other] = await p;
    expect(g.count(/SyntheticDoc0001/)).toBe(1);
    expect(g.count(/SyntheticDoc0002/)).toBe(1);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
    a.parents!.push('mutated');
    expect(b.parents).toEqual(['SyntheticFolder0000']);
    expect(other.id).toBe('SyntheticDoc0002');
  });

  it('concurrent identical folder listings share; nothing is kept after the request settles', async () => {
    const g = new FakeGoogle();
    const file = { id: 'SyntheticDoc0001', name: 'a' };
    g.answer = (url) => json(url.pathname.endsWith('/files') ? { files: [file] } : file);
    const drive = new DriveClient(staticToken().source, g.fetch, DRIVE);
    await Promise.all([drive.listFolder('SyntheticFolder0000'), drive.listFolder('SyntheticFolder0000')]);
    expect(g.requests).toHaveLength(1);
    await drive.listFolder('SyntheticFolder0000');
    await drive.fileMeta('SyntheticDoc0001');
    await drive.fileMeta('SyntheticDoc0001');
    expect(g.requests).toHaveLength(4);
  });

  it('never shares file content (export, alt=media), id reservations or writes', async () => {
    const g = new FakeGoogle();
    const release = deferred<void>();
    g.gate = release.promise;
    g.answer = (u, method) => {
      if (method === 'POST') return json({ id: 'SyntheticNew0000', name: 'n' });
      if (u.pathname.endsWith('/generateIds')) return json({ ids: ['SyntheticId00000001', 'SyntheticId00000002'] });
      return new Response('synthetic content', { status: 200 });
    };
    const drive = new DriveClient(staticToken().source, g.fetch, DRIVE);
    const doc = { id: 'SyntheticDoc0001', mimeType: 'application/vnd.google-apps.document' };
    const bin = { id: 'SyntheticDoc0002', mimeType: 'text/markdown' };
    const p = Promise.all([
      drive.readText(doc),
      drive.readText(doc),
      drive.readText(bin),
      drive.readText(bin),
      drive.generateIds(2),
      drive.generateIds(2),
      drive.createFolder('Synthetic', { k: 'v' }),
      drive.createFolder('Synthetic', { k: 'v' }),
    ]);
    await new Promise((r) => setTimeout(r, 0));
    release.resolve();
    await p;
    expect(g.count(/\/export\?/)).toBe(2);
    expect(g.count(/alt=media/)).toBe(2);
    expect(g.count(/generateIds/)).toBe(2);
    expect(g.count(/\/files\?/, 'POST')).toBe(2);
    expect(isContentRead('https://drive.example.test/drive/v3/files/SyntheticDoc0001/export?mimeType=text%2Fplain')).toBe(true);
    expect(isContentRead('https://drive.example.test/drive/v3/files/SyntheticDoc0001?alt=media')).toBe(true);
    expect(isContentRead('https://drive.example.test/drive/v3/files/SyntheticDoc0001?fields=id')).toBe(false);
  });

  it('an error reaches every caller that shared the request (404 stays not_found, a rate limit stays a rate limit)', async () => {
    const g = new FakeGoogle();
    const release = deferred<void>();
    g.gate = release.promise;
    g.answer = (u) => (u.pathname.endsWith('SyntheticDoc0404') ? json(googleError(404, 'notFound'), 404) : json(googleError(403, 'rateLimitExceeded'), 403));
    const drive = new DriveClient(staticToken().source, g.fetch, DRIVE, { retries: 0, sleep: async () => undefined });
    const p = Promise.allSettled([drive.fileMeta('SyntheticDoc0404'), drive.fileMeta('SyntheticDoc0404'), drive.fileMeta('SyntheticDoc0429'), drive.fileMeta('SyntheticDoc0429')]);
    await new Promise((r) => setTimeout(r, 0));
    release.resolve();
    const out = await p;
    expect(g.requests).toHaveLength(2);
    const reasons = out.map((o) => (o.status === 'rejected' ? (o.reason as AgentError).details : undefined));
    expect(reasons[0]).toMatchObject({ status: 404, kind: 'not_found' });
    expect(reasons[1]).toMatchObject({ status: 404, kind: 'not_found' });
    // A quota wait is never reported as denied: no `status: 403`, kind rate_limit.
    expect(reasons[2]).toMatchObject({ kind: 'rate_limit', httpStatus: 403 });
    expect(reasons[3]).toMatchObject({ kind: 'rate_limit', httpStatus: 403 });
    expect(reasons[3]).not.toHaveProperty('status');
    const statuses = recentIntegrationCalls().map((r) => `${r.status}${r.shared ? '+shared' : ''}`);
    expect(statuses.sort()).toEqual(['not_found', 'not_found+shared', 'rate_limited', 'rate_limited+shared']);
  });

  it('reads with different tokens (accounts) never share', async () => {
    const g = new FakeGoogle();
    const release = deferred<void>();
    g.gate = release.promise;
    g.answer = () => json({ id: 'SyntheticDoc0001', name: 'n' });
    const tokens = ['SyntheticTokenA000', 'SyntheticTokenB000'];
    let i = 0;
    const drive = new DriveClient({ getToken: async () => tokens[i++ % 2]!, invalidate: async () => undefined }, g.fetch, DRIVE);
    const p = Promise.all([drive.fileMeta('SyntheticDoc0001'), drive.fileMeta('SyntheticDoc0001')]);
    await new Promise((r) => setTimeout(r, 0));
    release.resolve();
    await p;
    expect(g.requests).toHaveLength(2);
  });

  it('Sheets: concurrent identical reads share; writes never do; a read begun after a write does not join an older read', async () => {
    const g = new FakeGoogle();
    let gate: Promise<void> | undefined;
    g.answer = (_u, method) => (method === 'POST' ? json({ totalUpdatedCells: 1 }) : json({ values: [['a', 'b']] }));
    const fetchFn = async (input: string, init: RequestInit) => {
      const r = g.fetch(input, init);
      if (gate) await gate;
      return r;
    };
    const sheets = new SheetsClient(staticToken().source, fetchFn, SHEETS, { sleep: async () => undefined });
    const hold = deferred<void>();
    gate = hold.promise;
    const reads = Promise.all([sheets.getValues('SyntheticSheet0000', 'Contacts!A1:B2'), sheets.getValues('SyntheticSheet0000', 'Contacts!A1:B2')]);
    const writes = Promise.all([sheets.batchUpdate('SyntheticSheet0000', [{ range: 'Contacts!A1', values: [['x']] }]), sheets.batchUpdate('SyntheticSheet0000', [{ range: 'Contacts!A1', values: [['x']] }])]);
    // Starts after the writes began, while the first read is still in flight: its own request.
    const readBack = sheets.getValues('SyntheticSheet0000', 'Contacts!A1:B2');
    await new Promise((r) => setTimeout(r, 0));
    hold.resolve();
    const [[r1, r2]] = await Promise.all([reads, writes, readBack]);
    expect(r1).toEqual(r2);
    expect(r1).not.toBe(r2);
    expect(g.count(/\/values\//)).toBe(2);
    expect(g.count(/values:batchUpdate/, 'POST')).toBe(2);
  });

  it('InFlightReads refuses non-GET and content reads, and drops entries when they settle', async () => {
    const f = new InFlightReads();
    let n = 0;
    const fn = async () => ({ n: ++n });
    await Promise.all([f.run('POST', 'https://x.example.test/a', 'k', fn), f.run('POST', 'https://x.example.test/a', 'k', fn)]);
    expect(n).toBe(2);
    await Promise.all([f.run('GET', 'https://x.example.test/files/1/export', 'k', fn), f.run('GET', 'https://x.example.test/files/1/export', 'k', fn)]);
    expect(n).toBe(4);
    await Promise.all([f.run('GET', 'https://x.example.test/a', 'k', fn), f.run('GET', 'https://x.example.test/a', 'k', fn)]);
    expect(n).toBe(5);
    expect(f.size).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Integration call records                                            */
/* ------------------------------------------------------------------ */

describe('integration call records (#174 Google perf PR-1)', () => {
  const CANARIES = {
    token: 'SyntheticCanaryToken0000',
    fileId: 'SyntheticCanaryFile0000',
    folderId: 'SyntheticCanaryFolder0000',
    spreadsheetId: 'SyntheticCanarySheet0000',
    range: 'CanaryTab!A1:Z9',
    email: 'canary@example.test',
    query: 'CanaryQuery',
  };

  it('one record for every request, retries and waits counted, and no identifier in any of them', async () => {
    const records: IntegrationCallRecord[] = [];
    const sink = (r: IntegrationCallRecord) => records.push(r);
    const g = new FakeGoogle();
    let limitedOnce = false;
    g.answer = (u, method) => {
      const path = u.pathname;
      if (method === 'POST' && path.endsWith(':batchUpdate')) return json({});
      if (method === 'POST') return json({ totalUpdatedCells: 1 });
      if (path.includes('/values/')) {
        if (!limitedOnce) {
          limitedOnce = true;
          return json(googleError(429, 'rateLimitExceeded'), 429, { 'retry-after': '1' });
        }
        return json({ values: [['x']] });
      }
      if (u.searchParams.get('includeGridData') === 'true') return json({ sheets: [{ data: [{ rowData: [] }] }] });
      if (path.includes('/spreadsheets/')) return json({ spreadsheetId: CANARIES.spreadsheetId, sheets: [] });
      if (path.endsWith('/about')) return json({ user: { emailAddress: CANARIES.email, displayName: 'Canary' }, importFormats: {} });
      if (path.endsWith('/export')) return new Response('text', { status: 200 });
      if (path.endsWith(CANARIES.fileId)) return json(googleError(403, 'forbidden'), 403);
      return json({ files: [] });
    };
    const { source } = staticToken(CANARIES.token);
    const drive = new DriveClient(source, g.fetch, DRIVE, { sleep: async () => undefined, metrics: sink });
    const sheets = new SheetsClient(source, g.fetch, SHEETS, { sleep: async () => undefined, metrics: sink });

    await drive.account();
    await drive.listFolder(CANARIES.folderId);
    await drive.readText({ id: CANARIES.fileId, mimeType: 'application/vnd.google-apps.document' }).catch(() => undefined);
    await drive.fileMeta(CANARIES.fileId).catch(() => undefined);
    await drive.findByAppProperty('k', CANARIES.query);
    await drive.createFolder(CANARIES.query, { k: CANARIES.query });
    await sheets.getSpreadsheet(CANARIES.spreadsheetId);
    await sheets.getValues(CANARIES.spreadsheetId, CANARIES.range);
    await sheets.getGridData(CANARIES.spreadsheetId, CANARIES.range);
    await sheets.batchUpdate(CANARIES.spreadsheetId, [{ range: CANARIES.range, values: [['x']] }]);
    await sheets.batchUpdateSpreadsheet(CANARIES.spreadsheetId, [{ repeatCell: {} }]);
    await sheets.listSpreadsheets(CANARIES.query);

    // 12 logical calls: 12 records, one per call (the 429 retry is inside its call).
    expect(records).toHaveLength(12);
    expect(g.requests).toHaveLength(13);
    expect(records.map((r) => `${r.api}.${r.op}`)).toEqual([
      'drive.meta',
      'drive.list',
      'drive.export',
      'drive.meta',
      'drive.list',
      'drive.write',
      'sheets.meta',
      'sheets.values',
      'sheets.grid',
      'sheets.write',
      'sheets.format',
      'drive.list',
    ]);
    const values = records[7]!;
    expect(values).toMatchObject({ status: 'ok', retries: 1, waitedMs: 1000, rateLimited: true, lane: 'default' });
    expect(records[3]).toMatchObject({ status: 'denied', rateLimited: false });
    for (const r of records) expect(Object.keys(r).sort()).toEqual(expect.arrayContaining(['api', 'at', 'lane', 'ms', 'op', 'rateLimited', 'retries', 'status', 'waitedMs']));
    // Privacy canary: no URL, id, range, query, e-mail or token, in any record or summary.
    const text = JSON.stringify({ records, summary: summarizeIntegrationCalls(records) });
    for (const c of Object.values(CANARIES)) expect(text).not.toContain(c);
    expect(text).not.toMatch(/https?:|example\.test|Bearer/);
    const summary = summarizeIntegrationCalls(records);
    expect(summary['sheets.values']).toMatchObject({ calls: 1, retries: 1, rateLimited: 1 });
  });

  it('a 403 rate limit is classed rate_limited, never denied; 404 is not_found', () => {
    expect(integrationStatusClass(403, true)).toBe('rate_limited');
    expect(integrationStatusClass(429)).toBe('rate_limited');
    expect(integrationStatusClass(403)).toBe('denied');
    expect(integrationStatusClass(404)).toBe('not_found');
    expect(integrationStatusClass(401)).toBe('auth');
    expect(integrationStatusClass(503)).toBe('server_error');
  });

  it('records go to the bounded in-memory ring by default, rebuilt from allow-listed fields only', async () => {
    const g = new FakeGoogle();
    g.answer = () => json({ id: 'SyntheticDoc0001' });
    const drive = new DriveClient(staticToken().source, g.fetch, DRIVE);
    await drive.fileMeta('SyntheticDoc0001');
    expect(recentIntegrationCalls()).toEqual([expect.objectContaining({ api: 'drive', op: 'meta', status: 'ok' })]);

    const ring = new IntegrationCallLog(3);
    for (let i = 0; i < 5; i++) ring.record({ at: i, api: 'drive', op: 'meta', lane: 'default', status: 'ok', ms: i, retries: 0, waitedMs: 0, rateLimited: false });
    expect(ring.recent().map((r) => r.at)).toEqual([2, 3, 4]);
    const dirty = { at: 1, api: 'drive', op: 'meta', lane: 'default', status: 'ok', ms: 1, retries: 0, waitedMs: 0, rateLimited: false, url: 'https://drive.example.test/x', fileId: 'SyntheticDoc0001', token: 'SyntheticToken0000' };
    expect(JSON.stringify(sanitizeIntegrationCall(dirty))).not.toMatch(/Synthetic|https/);
    expect(sanitizeIntegrationCall({ ...dirty, status: 'https://drive.example.test/leak' })?.status).toBe('error');
    expect(sanitizeIntegrationCall({ ...dirty, op: 'SyntheticDoc0001' })).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* Integrity: metadata after a content read is never older            */
/* ------------------------------------------------------------------ */

describe('dedup never weakens the "changed during the read" check (#216 integrity fix)', () => {
  const FILE = 'SyntheticFile0001';
  const FOLDER = 'SyntheticFolder0001';
  const T0 = Date.parse('2026-06-01T00:00:00Z');
  const tick = () => new Promise((r) => setTimeout(r, 0));
  async function until(cond: () => boolean) {
    for (let i = 0; i < 200 && !cond(); i++) await tick();
    expect(cond()).toBe(true);
  }

  /** A fake Drive with one file whose metadata is answered as of request time; requests can be held one by one. */
  function fakeDrive() {
    const state = { version: '5', metaFileRequests: 0, exportRequests: 0, folderRequests: 0, modifyAfterExport: false };
    const holds: { match: (u: URL) => boolean; gate: Promise<void> }[] = [];
    const fetchFn = async (input: string): Promise<Response> => {
      const u = new URL(input);
      const path = decodeURIComponent(u.pathname);
      let res: () => Response;
      if (path.endsWith(`${FILE}/export`)) {
        state.exportRequests++;
        res = () => new Response(`# Report ASG-1\n\n${'Synthetic findings text. '.repeat(20)}\nEV-1-a EV-1-b\n`, { status: 200 });
      } else if (path.endsWith(`/files/${FILE}`)) {
        state.metaFileRequests++;
        // Snapshot at request time: what Google would answer when the request reaches it.
        const snap = { id: FILE, name: 'ASG-1.md', mimeType: 'application/vnd.google-apps.document', parents: [FOLDER], modifiedTime: new Date(T0 + 60_000).toISOString(), version: state.version, trashed: false };
        res = () => json(snap);
      } else if (path.endsWith(`/files/${FOLDER}`)) {
        state.folderRequests++;
        res = () => json({ id: FOLDER, name: 'f', mimeType: 'application/vnd.google-apps.folder', parents: ['SyntheticTop0000'], version: '1' });
      } else res = () => json({ files: [] });
      const i = holds.findIndex((h) => h.match(u));
      if (i >= 0) await holds.splice(i, 1)[0]!.gate;
      const out = res();
      // The owner edits the file right after its content was sent.
      if (path.endsWith('/export') && state.modifyAfterExport) state.version = '6';
      return out;
    };
    return { state, holds, drive: new DriveClient(staticToken().source, fetchFn, DRIVE, { sleep: async () => undefined }) };
  }

  it('a file modified right after verification B read it is detected, even while another read of its metadata is in flight', async () => {
    const { state, holds, drive } = fakeDrive();
    const port = createDriveReadPort(drive);
    const exportGate = deferred<void>();
    holds.push({ match: (u) => u.pathname.endsWith('/export'), gate: exportGate.promise });
    const b = verifyDelivery(port, {
      projectId: 'P-1',
      waveId: 'W1',
      assignment: { assignmentId: 'ASG-1', agentId: 'R1', expectedFile: 'ASG-1.md', driveFolderId: FOLDER, evidenceIds: ['EV-1-a', 'EV-1-b'] },
      report: { assignmentId: 'ASG-1', status: 'published', fileId: FILE, evidenceIds: ['EV-1-a', 'EV-1-b'] },
      dispatchedAt: T0,
      baseline: { folderIds: [FOLDER], takenAt: T0, files: {}, truncated: false },
      authorizedFolderIds: [FOLDER],
      receipts: [],
      now: () => T0 + 120_000,
    });
    // B is reading the file's content. A concurrent verification or recheck (A) now asks for the file's metadata,
    // and Google answers it with the version as it is now (5); its answer is held back.
    await until(() => state.exportRequests === 1);
    const aGate = deferred<void>();
    holds.push({ match: (u) => u.pathname.endsWith(`/files/${FILE}`), gate: aGate.promise });
    const a = drive.fileMeta(FILE);
    await until(() => state.metaFileRequests === 2);
    // B's content read ends, and the file is modified right after it.
    state.modifyAfterExport = true;
    exportGate.resolve();
    // Without the fix B's "after" metadata read would join A's older read (version 5) and wait for it.
    setTimeout(() => aGate.resolve(), 20);
    const result = await b;
    expect(result.status).toBe('missing');
    expect(result).toMatchObject({ reason: 'changing' });
    expect((await a).version).toBe('5');
    expect(state.metaFileRequests).toBe(3);
  });

  it('a read of a file issued after its content read ended never joins one begun before; folder reads still share', async () => {
    const { state, holds, drive } = fakeDrive();
    const metaGate = deferred<void>();
    const folderGate = deferred<void>();
    holds.push({ match: (u) => u.pathname.endsWith(`/files/${FILE}`), gate: metaGate.promise });
    holds.push({ match: (u) => u.pathname.endsWith(`/files/${FOLDER}`), gate: folderGate.promise });
    const before = drive.fileMeta(FILE);
    const folder1 = drive.fileMeta(FOLDER);
    await until(() => state.metaFileRequests === 1 && state.folderRequests === 1);
    // Joined before any content read: shared.
    const joinedBefore = drive.fileMeta(FILE);
    await drive.readText({ id: FILE, mimeType: 'application/vnd.google-apps.document' });
    state.version = '6';
    const after = drive.fileMeta(FILE);
    // Ancestry: the folder's metadata is not the file read, so it still shares.
    const folder2 = drive.fileMeta(FOLDER);
    metaGate.resolve();
    folderGate.resolve();
    expect((await before).version).toBe('5');
    expect((await joinedBefore).version).toBe('5');
    expect((await after).version).toBe('6');
    expect(state.metaFileRequests).toBe(2);
    await Promise.all([folder1, folder2]);
    expect(state.folderRequests).toBe(1);
  });
});
