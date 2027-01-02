/**
 * Google OAuth account isolation, end to end over the real GoogleAuth,
 * SheetsClient, DriveClient, CRM service and project verifier (#5 items 2, 9,
 * 14; #70; #76). Two synthetic accounts, a fake token strategy / fake
 * chrome.identity, a fake tokeninfo lookup and a fake fetch: nothing here
 * talks to Google. Fixture results only, NOT live certification.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { routeData, type DataDeps } from '../../src/background/dataRoutes';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import { sheetsClientTransport, sheetsClientWorkbook } from '../../src/crm/transport';
import { createDriveReadPort, createSheetsReadPort } from '../../src/research/verification/drivePorts';
import { DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { accountBoundTokens, DISCONNECTED_KEY, DISCONNECTED_MESSAGE, GoogleAuth, SCOPES, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { accountIdOf, isAccountId, parseIdentity, type GoogleAccount } from '../../src/integrations/google-sheets/googleAccount';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import type { IntegrationCallRecord } from '../../src/agent/types';
import type { DeliveryReceipt } from '../../src/research/orchestration/deliveryReceipt';
import { normalizeProfile, type ScopeEntry } from '../../src/research/verification/projectProfile';
import { createVerificationHub, type ProjectDeliveryInput, type ProjectPorts } from '../../src/research/verification/projectScope';
import { configureLogging, consoleSink, type LogRecord } from '../../src/shared/logging/logger';
import { FakeWorkbook, syntheticCrm } from '../integration/crmFakes';
import { fixtureProject, T0 } from '../orchestrationFixtures';

const A_EMAIL = 'synthetic-a@example.test';
const B_EMAIL = 'synthetic-b@example.test';
const SUB_A = '000000000000000000101';
const SUB_B = '000000000000000000202';
const EMAIL_RE = /synthetic-[ab]@example\.test|synthetic-[ab]\b/;
const ENDPOINTS = { sheets: 'https://sheets.example.test/v4', drive: 'https://drive.example.test/v3' };
const SHEET = 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000';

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

const identityApi = (over: Partial<IdentityApi> = {}): IdentityApi => ({
  getAuthToken: async () => undefined,
  removeCachedAuthToken: async () => undefined,
  launchWebAuthFlow: async () => undefined,
  getRedirectURL: () => 'https://synthetic-extension-0000.chromiumapp.org/',
  ...over,
});

/** The Google account "signed in to the browser" decides who the next token belongs to. */
class SwitchableStrategy implements TokenStrategy {
  readonly method = 'test' as const;
  account: 'a' | 'b' = 'a';
  ttlMs = 3_600_000;
  gate: Promise<void> | undefined;
  n = 0;
  calls: { interactive: boolean; account: 'a' | 'b' }[] = [];
  invalidated: string[] = [];
  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    const account = this.account;
    this.calls.push({ interactive, account });
    const token = `tok-${account}-${++this.n}`;
    if (this.gate) await this.gate;
    return { token, expiresAt: Date.now() + this.ttlMs, scopes };
  }
  async invalidate(token: string) {
    this.invalidated.push(token);
  }
}

/** Fake tokeninfo: the token says which account it belongs to. `fail`: the lookup fails (account unknown). */
function lookup(state: { fail?: boolean } = {}) {
  return async (token: string): Promise<GoogleAccount | undefined> => {
    if (state.fail) return undefined;
    return parseIdentity(token.startsWith('tok-a') ? { sub: SUB_A, email: A_EMAIL } : { sub: SUB_B, email: B_EMAIL });
  };
}

function world() {
  const strategy = new SwitchableStrategy();
  const session = new Area();
  const local = new Area();
  const records: IntegrationCallRecord[] = [];
  const lookupState: { fail?: boolean } = {};
  const auth = new GoogleAuth({ identity: identityApi(), session, local, strategy, revoke: async () => undefined, identityLookup: lookup(lookupState), metrics: (r) => records.push(r) });
  return { strategy, session, local, records, auth, lookupState };
}

/** Disconnect, the browser's account changes, Connect again (interactive, account chooser). */
async function switchTo(w: ReturnType<typeof world>, account: 'a' | 'b') {
  await w.auth.disconnect();
  w.strategy.account = account;
  // Connect (Data tab / wizard): the only sign-in allowed after Disconnect (owner decision 2026-12-20).
  await w.auth.connect([SCOPES.sheets], true);
}

type Handler = (url: string, auth: string) => Response | Promise<Response>;
function fakeFetch(handler: Handler) {
  const calls: { url: string; auth: string }[] = [];
  const fn = async (url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization ?? '';
    calls.push({ url, auth });
    return handler(url, auth);
  };
  return { fn, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const valuesOf = (auth: string) => json({ values: [[auth.includes('tok-a') ? 'row of account A' : 'row of account B']] });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const errorOf = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as { code?: string; message: string; details?: { kind?: string } });

afterEach(() => configureLogging({ sinks: [consoleSink], level: 'info' }));

describe('1. account chooser on every connect; the e-mail stays on this device', () => {
  it('Connect always opens the account chooser (also when already connected); silent renewals never do', async () => {
    const urls: URL[] = [];
    let n = 0;
    const identity = identityApi({
      launchWebAuthFlow: async ({ url }) => {
        const u = new URL(url);
        urls.push(u);
        const q = new URLSearchParams({ access_token: `tok-a-${++n}`, state: u.searchParams.get('state')!, expires_in: '3600', scope: u.searchParams.get('scope')! });
        return `https://synthetic-extension-0000.chromiumapp.org/#${q.toString()}`;
      },
    });
    const local = new Area();
    const auth = new GoogleAuth({ identity, session: new Area(), local, identityLookup: lookup() });
    await auth.setClientId('Synthetic0000.apps.googleusercontent.com');
    expect((await auth.status()).method).toBe('webAuthFlow');
    const deps = { google: auth } as unknown as DataDeps;
    await routeData({ type: 'googleConnect' }, deps);
    await routeData({ type: 'googleConnect' }, deps);
    expect(urls.map((u) => u.searchParams.get('prompt'))).toEqual(['select_account', 'select_account']);
    expect(urls.every((u) => u.searchParams.get('scope')!.split(' ').includes('openid') && u.searchParams.get('scope')!.split(' ').includes('email'))).toBe(true);
    // A renewal is silent: no chooser, no window.
    await auth.invalidate(await auth.getToken([SCOPES.sheets]));
    await auth.getToken([SCOPES.sheets]);
    expect(urls.at(-1)!.searchParams.get('prompt')).toBe('none');
    expect(JSON.stringify(local.data)).not.toMatch(EMAIL_RE);
  });

  it('the address is in status only: never in logs, integration call records, errors or local storage, across switch, 401 and hold', async () => {
    const logs: LogRecord[] = [];
    configureLogging({ sinks: [(r) => logs.push(r)], level: 'debug' });
    const w = world();
    const errors: string[] = [];
    await w.auth.getToken([SCOPES.sheets], true, true);
    expect((await w.auth.status()).account).toEqual({ known: true, email: A_EMAIL });
    const f = fakeFetch((_u, a) => (a.includes('tok-a') ? json({ error: { code: 401, message: `Token of ${A_EMAIL} expired`, status: 'UNAUTHENTICATED' } }, 401) : valuesOf(a)));
    const client = new SheetsClient(w.auth, f.fn, ENDPOINTS, { metrics: (r) => w.records.push(r), sleep: async () => undefined });
    w.strategy.account = 'b'; // the 401 refresh comes back as another account: held
    const e1 = await errorOf(client.getValues(SHEET, 'A1:B2'));
    errors.push(e1!.message);
    await switchTo(w, 'b');
    expect((await w.auth.status()).account).toEqual({ known: true, email: B_EMAIL });
    await w.auth.disconnect();
    for (const sink of [JSON.stringify(logs), JSON.stringify(w.records), JSON.stringify(errors), JSON.stringify(w.local.data), JSON.stringify(w.session.data)]) {
      expect(sink).not.toMatch(EMAIL_RE);
      expect(sink).not.toContain(SUB_A);
    }
    expect(w.records.length).toBeGreaterThan(0);
  });
});

describe('2. account switch: nothing of account A serves account B', () => {
  it('after disconnect and reconnect as B, no token of A is served, held in storage or reused', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    expect(await w.auth.getToken([SCOPES.sheets])).toBe('tok-a-1');
    await switchTo(w, 'b');
    expect(await w.auth.getToken([SCOPES.sheets])).toBe('tok-b-2');
    expect((await w.auth.account())!.accountId).toBe(await accountIdOf(SUB_B));
    expect(JSON.stringify(w.session.data)).not.toContain('tok-a');
    // A restarted worker reads session storage again: still B.
    const restarted = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy, identityLookup: lookup() });
    expect(await restarted.getToken([SCOPES.sheets])).toBe('tok-b-2');
  });

  it('a renewal started under A that completes after the switch is discarded; its waiters do not get a token, B is unaffected (switch by Connect only: owner decision 2026-12-20)', async () => {
    const w = world();
    w.strategy.ttlMs = 30_000; // inside the renewal margin: the next request renews
    await w.auth.getToken([SCOPES.sheets], true, true);
    w.strategy.ttlMs = 3_600_000;
    const gate = deferred<void>();
    w.strategy.gate = gate.promise;
    const renewalA = w.auth.getToken([SCOPES.sheets]); // single flight under A, in progress
    const joinerA = w.auth.getToken([SCOPES.sheets]); // shares it
    // The renewal has reached the strategy (in flight) before Disconnect is pressed.
    while (w.strategy.calls.length < 2) await new Promise((r) => setTimeout(r, 0));
    await w.auth.disconnect();
    w.strategy.account = 'b';
    // Owner decision 2026-12-20: after Disconnect only Connect signs in; a plain request is refused.
    expect((await errorOf(w.auth.getToken([SCOPES.sheets], true, true)))?.details?.kind).toBe('disconnected');
    const connectB = w.auth.connect([SCOPES.sheets], true);
    gate.resolve();
    for (const p of [renewalA, joinerA]) expect((await errorOf(p))?.details?.kind).toBe('not_signed_in');
    expect(await connectB).toMatch(/^tok-b-/);
    expect(w.strategy.invalidated).toContain('tok-a-2');
    expect(await w.auth.getToken([SCOPES.sheets])).toMatch(/^tok-b-/);
    expect(JSON.stringify(w.session.data)).not.toContain('tok-a');
  });

  it('identical reads in flight are never shared across accounts; a read of A completing after the switch reaches only its caller and caches nothing', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const pendingA = deferred<void>();
    const f = fakeFetch(async (_u, a) => {
      if (a.includes('tok-a')) await pendingA.promise;
      return valuesOf(a);
    });
    const client = new SheetsClient(w.auth, f.fn, ENDPOINTS, { sleep: async () => undefined });
    const readA = client.getValues(SHEET, 'A1:B2');
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls).toHaveLength(1);
    await switchTo(w, 'b');
    const readB = client.getValues(SHEET, 'A1:B2'); // same URL, same client: must not join A's request
    expect(await readB).toEqual([['row of account B']]);
    pendingA.resolve();
    expect(await readA).toEqual([['row of account A']]);
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1', 'Bearer tok-b-2']);
    // Nothing is cached: B's next read goes to Google again, with B's token.
    expect(await client.getValues(SHEET, 'A1:B2')).toEqual([['row of account B']]);
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1', 'Bearer tok-b-2', 'Bearer tok-b-2']);
  });

  it('a bound request started under A whose retry comes after the switch is refused, never retried as B', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const A = await accountIdOf(SUB_A);
    const f = fakeFetch((_u, a) => (a.includes('tok-a') ? new Response('{}', { status: 503 }) : valuesOf(a)));
    // The CRM's client (extension/background/index.ts): tokens pinned to the bound account.
    const client = new SheetsClient(accountBoundTokens(w.auth, () => A), f.fn, ENDPOINTS, { retries: 2, sleep: () => switchTo(w, 'b') });
    const err = await errorOf(client.getValues(SHEET, 'A1:B2'));
    expect(err?.details?.kind).toBe('account_mismatch');
    expect(err?.message).not.toMatch(/@|gacct-/);
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1']);
  });
});

describe('3. revoked or expired token: one refresh, then a fail-closed hold', () => {
  it('a 401 drops the token, renews once silently, and a second 401 is reported (no interactive window, no loop)', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const f = fakeFetch(() => json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, 401));
    const client = new SheetsClient(w.auth, f.fn, ENDPOINTS, { sleep: async () => undefined });
    const err = await errorOf(client.getValues(SHEET, 'A1:B2'));
    expect(err?.code).toBe('AUTH_REQUIRED');
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1', 'Bearer tok-a-2']);
    expect(w.strategy.calls).toEqual([{ interactive: true, account: 'a' }, { interactive: false, account: 'a' }]);
  });

  it('the refresh after a 401 coming back as another account is held: nothing is sent as B until the owner reconnects', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const f = fakeFetch((_u, a) => (a.includes('tok-a') ? json({ error: { code: 401 } }, 401) : valuesOf(a)));
    const client = new SheetsClient(w.auth, f.fn, ENDPOINTS, { sleep: async () => undefined });
    w.strategy.account = 'b';
    const err = await errorOf(client.getValues(SHEET, 'A1:B2'));
    expect(err?.code).toBe('AUTH_REQUIRED');
    expect(err?.message).toMatch(/different account/);
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1']);
    expect(w.strategy.invalidated).toContain('tok-b-2');
    // Still held on the next request (fail closed), and the status never shows B.
    expect((await errorOf(w.auth.getToken([SCOPES.sheets])))?.details?.kind).toBe('account_changed');
    expect((await w.auth.status()).account?.email).not.toBe(B_EMAIL);
    expect(await w.auth.currentAccountId()).toBeUndefined();
    // Only Connect (interactive, account chooser) changes the account.
    await w.auth.getToken([SCOPES.sheets], true, true);
    expect(await client.getValues(SHEET, 'A1:B2')).toEqual([['row of account B']]);
  });

  it('an expired token renewed silently as another (or an unknown) account is held the same way', async () => {
    const w = world();
    w.strategy.ttlMs = 30_000;
    await w.auth.getToken([SCOPES.sheets], true, true);
    w.strategy.account = 'b';
    expect((await errorOf(w.auth.getToken([SCOPES.sheets])))?.details?.kind).toBe('account_changed');
    w.strategy.account = 'a';
    w.lookupState.fail = true; // tokeninfo failed: the account of the new token is unknown
    expect((await errorOf(w.auth.getToken([SCOPES.sheets])))?.details?.kind).toBe('account_changed');
    w.lookupState.fail = false;
    expect(await w.auth.getToken([SCOPES.sheets])).toMatch(/^tok-a-/);
  });
});

describe('4. CRM: every request checks the bound opaque account first', () => {
  it('pinned tokens: another or an unknown connected account gets no token, so nothing is sent (reconnect after Disconnect by Connect only: owner decision 2026-12-20)', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const A = await accountIdOf(SUB_A);
    const f = fakeFetch((_u, a) => valuesOf(a));
    const client = new SheetsClient(accountBoundTokens(w.auth, () => A), f.fn, ENDPOINTS, { sleep: async () => undefined });
    expect(await client.getValues(SHEET, 'A1:B2')).toEqual([['row of account A']]);
    await switchTo(w, 'b');
    expect((await errorOf(client.getValues(SHEET, 'A1:B2')))?.details?.kind).toBe('account_mismatch');
    await w.auth.disconnect();
    w.lookupState.fail = true;
    // Owner decision 2026-12-20: after Disconnect nothing but Connect signs in.
    expect(await errorOf(client.getValues(SHEET, 'A1:B2'))).toMatchObject({ code: 'AUTH_REQUIRED', message: 'Disconnected: press Connect to use Google again.' });
    await w.auth.connect([SCOPES.sheets], true);
    expect((await errorOf(client.getValues(SHEET, 'A1:B2')))?.details?.kind).toBe('account_mismatch');
    expect(f.calls).toHaveLength(1);
    // Nothing bound yet (first configuration): the plain source is used.
    const unbound = new SheetsClient(accountBoundTokens(w.auth, () => undefined), f.fn, ENDPOINTS);
    await unbound.getValues(SHEET, 'A1:B2');
    expect(f.calls).toHaveLength(2);
  });

  it.each([
    ['bound to A', true],
    ['not bound yet', false],
  ])('creating a worksheet (%s): an account switch between its requests stops it before the next one', async (_label, bound) => {
    const A = await accountIdOf(SUB_A);
    const B = await accountIdOf(SUB_B);
    const current = { id: A };
    const wb = new FakeWorkbook([{ sheetId: 7, title: 'Contacts', sheet: syntheticCrm() }]);
    const list = wb.listSheets.bind(wb);
    wb.listSheets = async () => {
      const r = await list();
      current.id = B; // the token is renewed as another account after the first request
      return r;
    };
    let n = 0;
    const store = new CrmStore(memoryArea());
    if (bound) await store.update((s) => void (s.config.accountId = A));
    const svc = new CrmService({ store, transport: wb.transport, workbook: () => wb, newId: () => `id${++n}`, account: async () => current.id });
    const err = await errorOf(svc.createWorksheet({ title: 'Synthetic CRM 2027', spreadsheetId: SHEET }));
    expect(err?.details?.kind).toBe('account_mismatch');
    expect(wb.log).toEqual(['list']);
    expect((await store.load()).config.accountId).toBe(bound ? A : undefined);
  });
});

describe('5. verification: the account guard holds before any Drive or Sheets read', () => {
  it.each([
    ['another account', 'synthetic-account-b'],
    ['an unknown account', undefined],
  ])('%s: delivery, receipt recheck and register gate are refused with account_mismatch / auth and no port call', async (_label, current) => {
    const calls: string[] = [];
    const recorder = <T extends object>(name: string) =>
      new Proxy({} as T, {
        get: (_t, prop) => (...args: unknown[]) => {
          calls.push(`${name}.${String(prop)}`);
          void args;
          return Promise.reject(new Error('no read expected'));
        },
      });
    const ports: ProjectPorts = { drive: recorder('drive'), sheets: recorder('sheets') };
    const project = { ...fixtureProject({ id: 'prj-a', tag: 'a', perplexity: 1, gemini: 0 }), drive: { folderId: 'SyntheticRootA0000', registerSpreadsheetId: 'SyntheticSheetA0000', registerRange: 'Register!A1:H', libraryFolderIds: [] } };
    const entries: ScopeEntry[] = [{ project, profile: normalizeProfile({ projectId: 'prj-a', accountId: 'synthetic-account-a', submissionFolders: {} }, T0) }];
    const hub = createVerificationHub({ entries: () => entries, portsFor: () => ports, currentAccountId: () => current, now: () => T0 });
    const v = await hub.verifier('prj-a');
    const delivery = await v.verifyDelivery({ assignment: { assignmentId: 'A-0001', agentId: 'agent-0001', driveFolderId: 'SyntheticRootA0000' } } as unknown as ProjectDeliveryInput);
    expect(delivery.check).toMatchObject({ status: 'inaccessible', reason: 'auth' });
    expect(delivery.scope.status).toBe('account_mismatch');
    const receipt = { projectId: 'prj-a', fileId: 'SyntheticFile0000', parentId: 'SyntheticRootA0000', ancestry: ['SyntheticRootA0000'], authorizedFolderId: 'SyntheticRootA0000' } as unknown as DeliveryReceipt;
    const recheck = await v.recheckReceipt(receipt);
    expect(recheck).toMatchObject({ valid: false, check: { status: 'inaccessible', reason: 'auth' }, scope: { status: 'account_mismatch' } });
    const gate = await v.runRegisterGate({ waveId: 'W-001', receipts: [], requireContentVerification: true });
    expect(gate).toMatchObject({ open: false, scope: { status: 'account_mismatch' } });
    expect(calls).toEqual([]);
    expect(JSON.stringify([delivery, recheck, gate])).not.toMatch(/synthetic-account/);
  });

  it('a read port built on account-pinned tokens (recommended for the #228 wiring) refuses after a switch between the guard and the read', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.driveReadonly], true, true);
    const A = await accountIdOf(SUB_A);
    const f = fakeFetch(() => json({ id: 'SyntheticFile0000', name: 'Synthetic report', mimeType: 'application/vnd.google-apps.document', parents: ['SyntheticRootA0000'] }));
    const drive = new DriveClient(accountBoundTokens(w.auth, () => A), f.fn, { drive: ENDPOINTS.drive, upload: ENDPOINTS.drive }, { scopes: [SCOPES.driveReadonly], sleep: async () => undefined });
    await drive.fileMeta('SyntheticFile0000');
    await switchTo(w, 'b');
    expect((await errorOf(drive.fileMeta('SyntheticFile0000')))?.details?.kind).toBe('account_mismatch');
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1']);
  });
});

describe('6. the opaque account ID: hashed, never the e-mail, stable across restarts', () => {
  it('is a fixed-label SHA-256 of Google’s user ID: same for the same account, different per account, no e-mail or ID inside', async () => {
    const a = await accountIdOf(SUB_A);
    expect(isAccountId(a)).toBe(true);
    expect(await accountIdOf(SUB_A)).toBe(a);
    expect(await accountIdOf(SUB_B)).not.toBe(a);
    expect(a).not.toContain(SUB_A);
    expect(a).not.toMatch(/synthetic|example/);
    // Without `sub`, the lower-cased e-mail is hashed instead: still opaque.
    const fromEmail = (await parseIdentity({ email: 'Synthetic-A@Example.test' }))!.accountId!;
    expect(isAccountId(fromEmail)).toBe(true);
    expect(fromEmail).toBe((await parseIdentity({ email: A_EMAIL }))!.accountId);
    expect(fromEmail).not.toMatch(/synthetic|example/);
  });

  it('a restarted worker and a fresh sign-in after a browser restart give the same ID', async () => {
    const w = world();
    await w.auth.getToken([SCOPES.sheets], true, true);
    const first = (await w.auth.account())!.accountId;
    const restarted = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy, identityLookup: lookup() });
    expect((await restarted.account())!.accountId).toBe(first);
    const browserRestart = new GoogleAuth({ identity: identityApi(), session: new Area(), local: w.local, strategy: w.strategy, identityLookup: lookup() });
    await browserRestart.getToken([SCOPES.sheets], true, true);
    expect((await browserRestart.account())!.accountId).toBe(first);
    expect(JSON.stringify(w.local.data)).not.toContain(first!);
  });
});

describe('7. after Disconnect nothing signs in again until Connect (owner decision 2026-12-20)', () => {
  /** Disconnect whose revocation Google did not confirm: Google would still allow a silent sign-in. */
  async function disconnected() {
    const w = world();
    await w.auth.connect([SCOPES.sheets, SCOPES.driveReadonly], true);
    const A = await accountIdOf(SUB_A);
    const auth = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy, revoke: async () => Promise.reject(new Error('offline')), identityLookup: lookup(), metrics: (r) => w.records.push(r) });
    expect(await auth.disconnect()).toBe('not_confirmed');
    w.strategy.calls.length = 0;
    w.records.length = 0;
    return { ...w, auth, A };
  }
  const refused = { code: 'AUTH_REQUIRED', message: DISCONNECTED_MESSAGE };

  it('every background request (silent renewal, pinned tokens, CRM, read ports, Data tab, Publish) fails fast with AUTH_REQUIRED and sends nothing', async () => {
    const w = await disconnected();
    const f = fakeFetch((_u, a) => valuesOf(a));
    // Silent renewal, an interactive request that is not Connect (Publish to Drive), pinned tokens.
    await expect(w.auth.getToken([SCOPES.sheets])).rejects.toMatchObject({ ...refused, details: { kind: 'disconnected' } });
    await expect(w.auth.getToken([SCOPES.driveFile], true)).rejects.toMatchObject({ ...refused, details: { kind: 'disconnected' } });
    await expect(w.auth.getTokenAs([SCOPES.sheets], w.A)).rejects.toMatchObject(refused);
    expect(await w.auth.currentAccountId()).toBeUndefined();
    await expect(w.auth.withCurrentToken(async () => 'checked')).rejects.toMatchObject(refused);
    await expect(routeData({ type: 'googleVerify' }, { google: w.auth } as unknown as DataDeps)).rejects.toMatchObject(refused);
    // Data tab: the plain SheetsClient.
    const sheets = new SheetsClient(w.auth, f.fn, ENDPOINTS, { sleep: async () => undefined });
    await expect(sheets.getValues(SHEET, 'A1:B2')).rejects.toMatchObject(refused);
    await expect(sheets.getSpreadsheet(SHEET)).rejects.toMatchObject(refused);
    // CRM: bound to A, on account-pinned tokens, through the service.
    const store = new CrmStore(memoryArea());
    await store.update((s) => {
      s.config.accountId = w.A;
      s.config.sheet = { spreadsheetId: SHEET, sheetId: 7, sheetTitle: 'Contacts' };
    });
    const crmSheets = new SheetsClient(accountBoundTokens(w.auth, async () => (await store.load()).config.accountId), f.fn, ENDPOINTS, { retries: 2, writeRetries: 0, lane: 'crm', sleep: async () => undefined });
    const crm = new CrmService({ store, transport: (ref) => sheetsClientTransport(crmSheets, ref), workbook: (id) => sheetsClientWorkbook(crmSheets, id), newId: () => 'crm-0000', account: async (signIn) => (signIn ? w.auth.currentAccountId() : (await w.auth.account())?.accountId) });
    await expect(crm.importQueue()).rejects.toMatchObject(refused);
    // Research verification read ports (Drive and Sheets).
    const drive = new DriveClient(accountBoundTokens(w.auth, () => w.A), f.fn, { drive: ENDPOINTS.drive, upload: ENDPOINTS.drive }, { scopes: [SCOPES.driveReadonly], sleep: async () => undefined });
    await expect(createDriveReadPort(drive).fileMeta('SyntheticFile0000')).rejects.toMatchObject(refused);
    await expect(createSheetsReadPort(sheets).getValues(SHEET, 'Register!A1:H')).rejects.toMatchObject(refused);
    expect(f.calls).toEqual([]);
    expect(w.strategy.calls).toEqual([]);
    expect(w.records.filter((r) => r.api === 'oauth')).toEqual([]);
  });

  it('a delayed lookup cannot launch an old OAuth client after it has been replaced', async () => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const first = 'FixtureOld.apps.googleusercontent.com';
    const second = 'FixtureNew.apps.googleusercontent.com';
    const local = new Area();
    await local.set({ 'google.clientId': first });
    const read = local.get.bind(local);
    let hold = true;
    local.get = async (key) => {
      const result = await read(key);
      if (key === 'google.clientId' && hold) {
        hold = false;
        started.resolve();
        await gate.promise;
      }
      return result;
    };
    const seen: string[] = [];
    const identity = identityApi({ launchWebAuthFlow: async ({ url }) => {
      seen.push(new URL(url).searchParams.get('client_id')!);
      return undefined;
    } });
    const auth = new GoogleAuth({ identity, session: new Area(), local });
    const stale = errorOf(auth.connect([SCOPES.driveReadonly]));
    await started.promise;
    await auth.setClientId(second);
    gate.resolve();
    expect(await stale).toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'connection_changed' } });
    expect(seen).toEqual([]);
    await expect(auth.connect([SCOPES.driveReadonly])).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(seen).toEqual([second]);
  });

  it('Disconnect wins if a successful Connect was still finishing its storage write', async () => {
    const w = world();
    await w.auth.disconnect();
    const connectedWrite = deferred<void>();
    const release = deferred<void>();
    const save = w.local.set.bind(w.local);
    w.local.set = async (items) => {
      if (items[DISCONNECTED_KEY] === false) {
        connectedWrite.resolve();
        await release.promise;
      }
      await save(items);
    };
    const connect = errorOf(w.auth.connect([SCOPES.driveReadonly]));
    await connectedWrite.promise;
    const disconnect = w.auth.disconnect();
    await w.auth.isDisconnected();
    release.resolve();
    expect(await connect).toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'connection_changed' } });
    await disconnect;
    expect(w.local.data[DISCONNECTED_KEY]).toBe(true);
    const restarted = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy });
    await expect(restarted.getToken([SCOPES.driveReadonly])).rejects.toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'disconnected' } });
  });

  it('holds a saved grant after a restart when the explicit Connect flag was never committed', async () => {
    const w = world();
    await w.auth.connect([SCOPES.driveReadonly]);
    await w.local.set({ [DISCONNECTED_KEY]: true });
    const restarted = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy });
    expect((await restarted.status()).connected).toBe(false);
    await expect(restarted.getToken([SCOPES.driveReadonly])).rejects.toMatchObject({ details: { kind: 'disconnected' } });
    expect(w.strategy.calls).toHaveLength(1);
    await restarted.connect([SCOPES.driveReadonly]);
    expect((await restarted.status()).connected).toBe(true);
    expect(w.strategy.calls).toHaveLength(2);
  });

  it('a delayed removal after 401 cannot erase the grant from an explicit reconnect', async () => {
    const w = world();
    const old = await w.auth.connect([SCOPES.driveReadonly]);
    const entered = deferred<void>();
    const release = deferred<void>();
    const remove = w.session.remove.bind(w.session);
    w.session.remove = async (key) => {
      entered.resolve();
      await release.promise;
      await remove(key);
    };
    const clearing = w.auth.invalidate(old);
    await entered.promise;
    const replacing = w.auth.connect([SCOPES.driveReadonly], true);
    release.resolve();
    await clearing;
    const fresh = await replacing;
    expect(fresh).not.toBe(old);
    const restarted = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy });
    expect(await restarted.getToken([SCOPES.driveReadonly])).toBe(fresh);
  });

  it('the web flow is never launched (not even prompt=none) while disconnected', async () => {
    let launched = 0;
    const identity = identityApi({ launchWebAuthFlow: async () => (launched++, undefined) });
    const local = new Area();
    await local.set({ 'google.clientId': 'synthetic-0000.apps.googleusercontent.com' });
    const auth = new GoogleAuth({ identity, session: new Area(), local });
    await auth.disconnect();
    await expect(auth.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);
    expect(launched).toBe(0);
  });

  it('a 401 refresh after Disconnect does not sign in again: the request sends nothing more', async () => {
    const w = world();
    await w.auth.connect([SCOPES.sheets], true);
    const gate = deferred<void>();
    const f = fakeFetch(async (_u, a) => {
      if (a === 'Bearer tok-a-1') {
        await gate.promise;
        return json({ error: { code: 401 } }, 401);
      }
      return valuesOf(a);
    });
    const sheets = new SheetsClient(w.auth, f.fn, ENDPOINTS, { sleep: async () => undefined });
    const read = sheets.getValues(SHEET, 'A1:B2');
    await new Promise((r) => setTimeout(r, 0));
    await w.auth.disconnect();
    gate.resolve();
    await expect(read).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(f.calls.map((c) => c.auth)).toEqual(['Bearer tok-a-1']);
    expect(w.strategy.calls).toHaveLength(1);
  });

  it('survives a service-worker restart and a browser restart; the flag holds no e-mail, account ID or token', async () => {
    const w = await disconnected();
    expect(w.local.data[DISCONNECTED_KEY]).toBe(true);
    const workerRestart = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: w.strategy, identityLookup: lookup() });
    await expect(workerRestart.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);
    const browserRestart = new GoogleAuth({ identity: identityApi(), session: new Area(), local: w.local, strategy: w.strategy, identityLookup: lookup() });
    expect(await browserRestart.isDisconnected()).toBe(true);
    await expect(browserRestart.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);
    expect(w.strategy.calls).toEqual([]);
    const stored = JSON.stringify(w.local.data);
    expect(stored).not.toMatch(EMAIL_RE);
    expect(stored).not.toContain('tok-');
    expect(stored).not.toContain(w.A);
  });

  it('a cancelled Connect leaves it disconnected; a completed Connect signs in and background work resumes, also after a restart', async () => {
    const w = await disconnected();
    const cancelled = new GoogleAuth({ identity: identityApi(), session: w.session, local: w.local, strategy: { method: 'test', acquire: async () => Promise.reject(new Error('cancelled')), invalidate: async () => undefined }, identityLookup: lookup() });
    await expect(cancelled.connect([SCOPES.sheets], true)).rejects.toThrow('cancelled');
    expect(await cancelled.isDisconnected()).toBe(true);
    await expect(cancelled.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);

    expect(await routeData({ type: 'googleConnect' }, { google: w.auth } as unknown as DataDeps)).toMatchObject({ connected: true });
    expect(w.strategy.calls).toEqual([{ interactive: true, account: 'a' }]);
    expect(await w.auth.isDisconnected()).toBe(false);
    const f = fakeFetch((_u, a) => valuesOf(a));
    const sheets = new SheetsClient(accountBoundTokens(w.auth, () => w.A), f.fn, ENDPOINTS, { sleep: async () => undefined });
    expect(await sheets.getValues(SHEET, 'A1:B2')).toEqual([['row of account A']]);
    // After a browser restart the background may sign in silently again (as before Disconnect).
    const browserRestart = new GoogleAuth({ identity: identityApi(), session: new Area(), local: w.local, strategy: w.strategy, identityLookup: lookup() });
    expect(await browserRestart.getToken([SCOPES.sheets])).toMatch(/^tok-a-/);
  });

  it('a renewal that has not reached Google when Disconnect is pressed never starts (no token served or stored)', async () => {
    // Disconnect lands after 0..6 microtask steps of the renewal: before, while or after it reads the flag.
    for (let ticks = 0; ticks <= 6; ticks++) {
      const w = world();
      w.strategy.ttlMs = 30_000; // inside the renewal margin: the next request renews
      await w.auth.connect([SCOPES.sheets], true);
      w.strategy.ttlMs = 3_600_000;
      const renewal = w.auth.getToken([SCOPES.sheets]);
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      await w.auth.disconnect();
      expect(await errorOf(renewal)).toMatchObject({ code: 'AUTH_REQUIRED' });
      expect(JSON.stringify(w.session.data)).not.toContain('tok-');
      await expect(w.auth.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);
    }
  });

  it('a Disconnect pressed while a Connect is finishing wins', async () => {
    const w = world();
    const gate = deferred<void>();
    w.strategy.gate = gate.promise;
    const connecting = w.auth.connect([SCOPES.sheets], true);
    await new Promise((r) => setTimeout(r, 0));
    await w.auth.disconnect();
    gate.resolve();
    await expect(connecting).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await w.auth.isDisconnected()).toBe(true);
    await expect(w.auth.getToken([SCOPES.sheets])).rejects.toMatchObject(refused);
  });

  it('Connect as a different account: the #253 rules apply (CRM bound to A pauses, pinned tokens refuse, B is not held)', async () => {
    const w = await disconnected();
    w.strategy.account = 'b';
    expect(await w.auth.connect([SCOPES.sheets], true)).toMatch(/^tok-b-/);
    expect((await w.auth.status()).account?.known).toBe(true);
    const f = fakeFetch((_u, a) => valuesOf(a));
    const pinnedA = new SheetsClient(accountBoundTokens(w.auth, () => w.A), f.fn, ENDPOINTS, { sleep: async () => undefined });
    expect((await errorOf(pinnedA.getValues(SHEET, 'A1:B2')))?.details?.kind).toBe('account_mismatch');
    const store = new CrmStore(memoryArea());
    await store.update((s) => {
      s.config.accountId = w.A;
      s.config.sheet = { spreadsheetId: SHEET, sheetId: 7, sheetTitle: 'Contacts' };
    });
    const crm = new CrmService({ store, transport: (ref) => sheetsClientTransport(pinnedA, ref), workbook: (id) => sheetsClientWorkbook(pinnedA, id), newId: () => 'crm-0000', account: async (signIn) => (signIn ? w.auth.currentAccountId() : (await w.auth.account())?.accountId) });
    expect((await errorOf(crm.importQueue()))?.details?.kind).toBe('account_mismatch');
    expect(f.calls).toEqual([]);
    // Background work as B (unbound) runs: Connect chose B.
    expect(await w.auth.getToken([SCOPES.sheets])).toMatch(/^tok-b-/);
  });
});
