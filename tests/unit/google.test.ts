import { describe, expect, it } from 'vitest';
import { GoogleAuth, SCOPES, WebAuthFlowStrategy, parseRedirect, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { GoogleSheetTable, SheetsClient, type FetchFn } from '../../src/integrations/google-sheets/SheetsClient';

class Area {
  data: Record<string, unknown> = {};
  async get(k: string) {
    return k in this.data ? { [k]: structuredClone(this.data[k]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
  async remove(k: string) {
    delete this.data[k];
  }
}

const identity = (over: Partial<IdentityApi> = {}): IdentityApi => ({
  getAuthToken: async () => ({ token: 'chrome-token', grantedScopes: [SCOPES.sheets] }),
  removeCachedAuthToken: async () => undefined,
  launchWebAuthFlow: async () => undefined,
  getRedirectURL: () => 'https://extid.chromiumapp.org/',
  ...over,
});

class CountingStrategy implements TokenStrategy {
  readonly method = 'test' as const;
  calls: { scopes: string[]; interactive: boolean }[] = [];
  invalidated: string[] = [];
  constructor(public grantOnly?: string[]) {}
  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    this.calls.push({ scopes, interactive });
    return { token: `t${this.calls.length}`, expiresAt: Date.now() + 3_600_000, scopes: this.grantOnly ?? scopes };
  }
  async invalidate(t: string) {
    this.invalidated.push(t);
  }
}

describe('parseRedirect (implicit flow)', () => {
  it('accepts a matching state and reads token, expiry and scopes', () => {
    const g = parseRedirect(`https://x.chromiumapp.org/#access_token=abc&expires_in=100&scope=${encodeURIComponent(SCOPES.sheets)}&state=s1`, 's1', []);
    expect(g.token).toBe('abc');
    expect(g.scopes).toEqual([SCOPES.sheets]);
    expect(g.expiresAt).toBeGreaterThan(Date.now() + 90_000);
  });
  it('rejects a state mismatch (CSRF), errors and cancellation', () => {
    expect(() => parseRedirect('https://x.chromiumapp.org/#access_token=abc&state=evil', 's1', [])).toThrow(/did not match/);
    expect(() => parseRedirect('https://x.chromiumapp.org/#error=access_denied&state=s1', 's1', [])).toThrow(/access_denied/);
    expect(() => parseRedirect(undefined, 's1', [])).toThrow(/cancelled/);
  });
  it('builds the auth URL, silent when non-interactive', async () => {
    let url = '';
    const s = new WebAuthFlowStrategy(identity({ launchWebAuthFlow: async (d) => ((url = d.url), `https://extid.chromiumapp.org/#access_token=z&state=fixed&expires_in=3600`) }), 'cid.apps.googleusercontent.com', () => 'fixed');
    const g = await s.acquire([SCOPES.sheets], false);
    const q = new URL(url).searchParams;
    expect(q.get('response_type')).toBe('token');
    expect(q.get('redirect_uri')).toBe('https://extid.chromiumapp.org/');
    expect(q.get('prompt')).toBe('none');
    expect(q.get('include_granted_scopes')).toBe('true');
    expect(g.token).toBe('z');
  });
});

describe('GoogleAuth', () => {
  it('requires setup, validates the client ID and reports the redirect URI', async () => {
    const auth = new GoogleAuth({ identity: identity(), session: new Area(), local: new Area() });
    expect(await auth.status()).toMatchObject({ configured: false, connected: false, redirectUrl: 'https://extid.chromiumapp.org/' });
    await expect(auth.getToken([SCOPES.sheets])).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(auth.setClientId('not-a-client')).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    expect(await auth.setClientId('123-abc.apps.googleusercontent.com')).toMatchObject({ configured: true, method: 'webAuthFlow' });
  });

  it('uses chrome.identity when the manifest has a client', async () => {
    const auth = new GoogleAuth({ identity: identity(), session: new Area(), local: new Area(), manifestClientId: 'x.apps.googleusercontent.com' });
    expect(await auth.getToken([SCOPES.sheets], true)).toBe('chrome-token');
    expect(await auth.status()).toMatchObject({ method: 'chrome', connected: true });
  });

  it('caches tokens in session storage, adds scopes incrementally, invalidates and revokes', async () => {
    const strategy = new CountingStrategy();
    const session = new Area();
    const revoked: string[] = [];
    const auth = new GoogleAuth({ identity: identity(), session, local: new Area(), strategy, revoke: async (t) => void revoked.push(t) });
    expect(await auth.getToken([SCOPES.sheets])).toBe('t1');
    expect(await auth.getToken([SCOPES.sheets])).toBe('t1');
    expect(strategy.calls).toHaveLength(1);
    expect(await auth.getToken([SCOPES.driveMetadata], true)).toBe('t2');
    expect(strategy.calls[1]).toEqual({ scopes: [SCOPES.sheets, SCOPES.driveMetadata], interactive: true });
    await auth.invalidate('t2');
    expect(await auth.getToken([SCOPES.sheets])).toBe('t3');
    await auth.disconnect();
    expect(revoked).toEqual(['t3']);
    expect(session.data).toEqual({});
  });

  it('fails clearly when the user did not grant a scope', async () => {
    const auth = new GoogleAuth({ identity: identity(), session: new Area(), local: new Area(), strategy: new CountingStrategy([]) });
    await expect(auth.getToken([SCOPES.sheets], true)).rejects.toMatchObject({ code: 'AUTH_REQUIRED', message: expect.stringContaining('without') });
  });
});

function fakeGoogle(responses: (Response | ((url: string, init: RequestInit) => Response))[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('unexpected request ' + url);
    return typeof r === 'function' ? r(url, init) : r;
  };
  return { fetchFn, calls };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

describe('SheetsClient', () => {
  const tokens = () => {
    let n = 0;
    const invalidated: string[] = [];
    return { invalidated, getToken: async () => `tok${++n}`, invalidate: async (t: string) => void invalidated.push(t) };
  };
  const opts = { sleep: async () => undefined };

  it('reads values with an encoded A1 range and a bearer token', async () => {
    const { fetchFn, calls } = fakeGoogle([json({ values: [['a', 1], [null, 'b']] })]);
    const c = new SheetsClient(tokens(), fetchFn, undefined, opts);
    expect(await c.getValues('sid', "'My sheet'!A1:B2")).toEqual([['a', '1'], ['', 'b']]);
    expect(calls[0]!.url).toContain(`/spreadsheets/sid/values/${encodeURIComponent("'My sheet'!A1:B2")}?`);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok1');
  });

  it('writes RAW values (no formula evaluation)', async () => {
    const { fetchFn, calls } = fakeGoogle([json({ totalUpdatedCells: 1 })]);
    const c = new SheetsClient(tokens(), fetchFn, undefined, opts);
    await c.batchUpdate('sid', [{ range: "'S'!C2", values: [['=IMPORTXML("x")']] }]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ valueInputOption: 'RAW', data: [{ range: "'S'!C2", values: [['=IMPORTXML("x")']] }] });
    expect(calls[0]!.url).toMatch(/values:batchUpdate$/);
  });

  it('refreshes the token once on 401 and retries 429/5xx', async () => {
    const t = tokens();
    const { fetchFn, calls } = fakeGoogle([json({}, 401), json({ error: { message: 'slow down' } }, 429), json({ values: [] })]);
    const c = new SheetsClient(t, fetchFn, undefined, opts);
    expect(await c.getValues('sid', 'A1')).toEqual([]);
    expect(t.invalidated).toEqual(['tok1']);
    expect(calls).toHaveLength(3);
  });

  it('maps 403/404 to clear errors without retrying', async () => {
    const c = new SheetsClient(tokens(), fakeGoogle([json({ error: { message: 'The caller does not have permission' } }, 403)]).fetchFn, undefined, opts);
    await expect(c.getValues('sid', 'A1')).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR', message: expect.stringContaining('does not have permission') });
    const c2 = new SheetsClient(tokens(), fakeGoogle([json({}, 404)]).fetchFn, undefined, opts);
    await expect(c2.getSpreadsheet('sid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('escapes Drive search queries', async () => {
    const { fetchFn, calls } = fakeGoogle([json({ files: [{ id: '1', name: 'Leads' }] })]);
    const c = new SheetsClient(tokens(), fetchFn, undefined, opts);
    expect(await c.listSpreadsheets("Bob's")).toEqual([{ id: '1', name: 'Leads' }]);
    expect(new URL(calls[0]!.url).searchParams.get('q')).toContain("name contains 'Bob\\'s'");
  });

  it('GoogleSheetTable follows a renamed worksheet by its id', async () => {
    const { fetchFn, calls } = fakeGoogle([
      json({ error: { message: 'Unable to parse range' } }, 400),
      json({ spreadsheetId: 'sid', properties: { title: 'Book' }, sheets: [{ properties: { sheetId: 7, title: 'Renamed', index: 0 } }] }),
      json({ values: [['a', 'b']] }),
    ]);
    const table = new GoogleSheetTable(new SheetsClient(tokens(), fetchFn, undefined, opts), { kind: 'sheets', spreadsheetId: 'sid', spreadsheetTitle: 'Book', sheetId: 7, sheetTitle: 'Old' });
    expect(await table.readRow(1, 3)).toEqual(['a', 'b', '']);
    expect(decodeURIComponent(calls[2]!.url)).toContain("'Renamed'!A1:C1");
    expect(table.ref.sheetTitle).toBe('Renamed');
  });
});
