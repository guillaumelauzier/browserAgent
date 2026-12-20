/**
 * Google account selection, identity and isolation (#5 items 2, 3, 9).
 * Synthetic accounts and a fake tokeninfo endpoint only: this is not live
 * certification against Google.
 */
import { describe, expect, it } from 'vitest';
import { GoogleAuth, SCOPES, WebAuthFlowStrategy, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { accountBindingStatus, accountIdOf, isAccountId, lookupGoogleAccount, parseIdentity, type GoogleAccount } from '../../src/integrations/google-sheets/googleAccount';
import { verifyGrant } from '../../src/integrations/google-sheets/googleVerify';
import type { FieldApproval } from '../../src/crm/plan';
import { CrmService } from '../../src/crm/service';
import { CrmStore, memoryArea } from '../../src/crm/store';
import type { SyncJob } from '../../src/crm/sync';
import { syntheticCrm } from '../integration/crmFakes';

const OWNER = 'synthetic.owner@example.test';
const OTHER = 'synthetic.second@example.test';
const SUB_OWNER = '000000000000000000001';
const SUB_OTHER = '000000000000000000002';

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
  getAuthToken: async () => ({ token: 'chrome-token', grantedScopes: [SCOPES.sheets] }),
  removeCachedAuthToken: async () => undefined,
  launchWebAuthFlow: async () => undefined,
  getRedirectURL: () => 'https://extid.chromiumapp.org/',
  ...over,
});

class CountingStrategy implements TokenStrategy {
  readonly method = 'test' as const;
  calls: { scopes: string[]; interactive: boolean }[] = [];
  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    this.calls.push({ scopes, interactive });
    return { token: `t${this.calls.length}`, expiresAt: Date.now() + 3_600_000, scopes };
  }
  async invalidate() {}
}

/** A fake identity lookup whose current account the test switches. */
function accounts() {
  const who: { sub?: string; email?: string } = { sub: SUB_OWNER, email: OWNER };
  const lookup = async (): Promise<GoogleAccount | undefined> => parseIdentity({ ...who });
  return { who, lookup };
}

describe('account chooser and identity scopes (#5 item 2)', () => {
  it('an interactive web sign-in always asks Google for the account chooser; a silent renewal never opens a window', () => {
    const s = new WebAuthFlowStrategy(identityApi(), 'Synthetic0000.apps.googleusercontent.com', () => 'st');
    const interactive = new URL(s.authUrl([SCOPES.sheets, 'openid', 'email'], 'st', true)).searchParams;
    expect(interactive.get('prompt')).toBe('select_account');
    expect(interactive.get('scope')!.split(' ')).toEqual(expect.arrayContaining(['openid', 'email', SCOPES.sheets]));
    expect(interactive.get('include_granted_scopes')).toBe('true');
    expect(new URL(s.authUrl([SCOPES.sheets], 'st', false)).searchParams.get('prompt')).toBe('none');
  });

  it('every sign-in requests openid and email with the feature scopes', async () => {
    const strategy = new CountingStrategy();
    const auth = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy });
    await auth.getToken([SCOPES.sheets], true);
    expect(strategy.calls[0]!.scopes).toEqual(expect.arrayContaining([SCOPES.sheets, 'openid', 'email']));
  });

  it('Connect (chooseAccount) signs in again even with a live token, so the owner can switch accounts', async () => {
    const strategy = new CountingStrategy();
    const auth = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy });
    await auth.getToken([SCOPES.sheets], true);
    await auth.getToken([SCOPES.sheets], true);
    expect(strategy.calls).toHaveLength(1);
    await auth.getToken([SCOPES.sheets], true, true);
    expect(strategy.calls).toHaveLength(2);
    // Never without interaction: a background call cannot force a window.
    await auth.getToken([SCOPES.sheets], false, true);
    expect(strategy.calls).toHaveLength(2);
  });
});

describe('connected account stored on this device and cleared (#5 item 2)', () => {
  it('stores e-mail and opaque ID with the session grant, shows them in status, clears them on disconnect', async () => {
    const a = accounts();
    const session = new Area();
    const local = new Area();
    const auth = new GoogleAuth({ identity: identityApi(), session, local, strategy: new CountingStrategy(), revoke: async () => undefined, identityLookup: a.lookup });
    expect((await auth.status()).account).toBeUndefined();
    await auth.getToken([SCOPES.sheets], true);
    const st = await auth.status();
    expect(st.account).toEqual({ known: true, email: OWNER });
    const acct = await auth.account();
    expect(isAccountId(acct?.accountId)).toBe(true);
    expect(acct?.accountId).not.toContain('synthetic');
    // Session (memory) only: nothing about the account is written to local (disk) storage.
    expect(JSON.stringify(local.data)).not.toContain(OWNER);
    expect(JSON.stringify(session.data)).toContain(OWNER);

    await auth.disconnect();
    expect(JSON.stringify(session.data)).not.toContain(OWNER);
    expect(await auth.account()).toBeUndefined();
    expect((await auth.status()).account).toBeUndefined();
  });

  it('missing identity scope or a failed lookup: the account is unknown and the token still works', async () => {
    const auth = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy: new CountingStrategy(), identityLookup: async () => undefined });
    expect(await auth.getToken([SCOPES.sheets], true)).toBe('t1');
    expect((await auth.status()).account).toEqual({ known: false });
    const failing = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy: new CountingStrategy(), identityLookup: () => Promise.reject(new Error(`lookup failed for ${OWNER}`)) });
    expect(await failing.getToken([SCOPES.sheets], true)).toBe('t1');
    expect((await failing.status()).account).toEqual({ known: false });
  });

  it('a new token is identified again (a silent renewal could belong to another account)', async () => {
    const a = accounts();
    const auth = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy: new CountingStrategy(), identityLookup: a.lookup });
    await auth.getToken([SCOPES.sheets], true);
    const first = (await auth.account())!.accountId;
    Object.assign(a.who, { sub: SUB_OTHER, email: OTHER });
    await auth.getToken([SCOPES.sheets], true, true);
    expect((await auth.account())!.accountId).not.toBe(first);
    expect((await auth.status()).account?.email).toBe(OTHER);
  });

  it('currentAccountId signs in silently first when no live token is held (checked before any request)', async () => {
    const a = accounts();
    const strategy = new CountingStrategy();
    const auth = new GoogleAuth({ identity: identityApi(), session: new Area(), local: new Area(), strategy, identityLookup: a.lookup });
    expect(await auth.currentAccountId()).toBe(await accountIdOf(SUB_OWNER));
    expect(strategy.calls).toEqual([expect.objectContaining({ interactive: false })]);
  });
});

describe('identity parsing and lookup', () => {
  it('keeps only a well-formed e-mail and a hash of sub', async () => {
    const acct = await parseIdentity({ email: OWNER, sub: SUB_OWNER, aud: 'Synthetic0000.apps.googleusercontent.com', scope: 'openid email' });
    expect(acct).toEqual({ accountEmail: OWNER, accountId: await accountIdOf(SUB_OWNER) });
    expect(Object.keys(acct!).sort()).toEqual(['accountEmail', 'accountId']);
    expect(await parseIdentity({ sub: SUB_OWNER })).toEqual({ accountId: await accountIdOf(SUB_OWNER) });
    expect(await parseIdentity({ email: 'not an address' })).toBeUndefined();
    expect(await parseIdentity({ scope: SCOPES.sheets })).toBeUndefined();
    expect(await parseIdentity(null)).toBeUndefined();
  });

  it('POSTs the token in the body, refuses redirects and resolves undefined on any failure', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response(JSON.stringify({ email: OWNER, sub: SUB_OWNER }), { status: 200 }));
    expect((await lookupGoogleAccount('tok', ok, 'https://oauth2.googleapis.com/tokeninfo'))?.accountEmail).toBe(OWNER);
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/tokeninfo');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(String(calls[0]!.init.body)).toBe('access_token=tok');
    expect(await lookupGoogleAccount('tok', async () => new Response('{"error":"invalid_token"}', { status: 400 }), 'https://x.example.test')).toBeUndefined();
    expect(await lookupGoogleAccount('tok', async () => Promise.reject(new Error('offline')), 'https://x.example.test')).toBeUndefined();
  });

  it('binding status', () => {
    expect(accountBindingStatus(undefined, undefined, true)).toBe('unknown');
    expect(accountBindingStatus('gacct-a', undefined, true)).toBe('unknown');
    expect(accountBindingStatus(undefined, 'gacct-a', false)).toBe('none');
    expect(accountBindingStatus(undefined, 'gacct-a', true)).toBe('unbound');
    expect(accountBindingStatus('gacct-a', 'gacct-a', true)).toBe('bound');
    expect(accountBindingStatus('gacct-a', 'gacct-b', true)).toBe('mismatch');
  });
});

describe('scope verification treats identity as non-blocking (#5 item 3)', () => {
  const tokeninfo = (scope: string) => async () => new Response(JSON.stringify({ scope, expires_in: '3599', email: OWNER, sub: SUB_OWNER }), { status: 200 });
  it('missing openid/email: still ok, identity reported missing, nothing else changes', async () => {
    const v = await verifyGrant('tok', ['sheets'], tokeninfo(SCOPES.sheets));
    expect(v).toMatchObject({ ok: true, missing: [], identity: 'missing' });
    expect(JSON.stringify(v)).not.toContain(OWNER);
  });
  it('granted identity scopes are listed, never counted as excess or required', async () => {
    const v = await verifyGrant('tok', ['sheets'], tokeninfo(`${SCOPES.sheets} openid https://www.googleapis.com/auth/userinfo.email`));
    expect(v).toMatchObject({ ok: true, excessCount: 0, identity: 'granted', required: [SCOPES.sheets] });
    expect(v.granted).toEqual(expect.arrayContaining(['openid', 'https://www.googleapis.com/auth/userinfo.email']));
    expect(JSON.stringify(v)).not.toContain(OWNER);
  });
});

/* ---------------- CRM isolation (#5 item 9) ---------------- */

const REF = { spreadsheetId: 'SYNTHETIC-spreadsheet-EXAMPLE-id-0000', sheetId: 7, sheetTitle: 'Contacts' };
const SCHEMA = {
  headerRow: 1,
  columns: { crmId: 'CRM ID', name: 'Name', profileUrl: 'LinkedIn', company: 'Company', role: 'Role', location: 'Location', email: 'Business email', phone: 'Business phone', website: 'Website', industry: 'Industry', reviewStatus: 'Review status' },
};
const approveAll = (job: SyncJob): FieldApproval[] => [...job.plans, ...(job.appends ?? [])].flatMap((p) => p.changes.map((c) => ({ contactId: p.contactId, key: c.key, approved: true })));

async function crmSetup(initial: string | undefined) {
  const sheet = syntheticCrm();
  const area = memoryArea();
  const store = new CrmStore(area);
  const current = { id: initial };
  let n = 0;
  const svc = new CrmService({ store, transport: () => sheet, newId: () => `id${++n}`, account: async () => current.id });
  return { sheet, area, store, svc, current };
}

async function prepared(s: Awaited<ReturnType<typeof crmSetup>>) {
  await s.svc.configure({ sheet: REF, schema: SCHEMA, batchRows: 1 });
  await s.svc.importQueue();
  for (const [id, email] of [['crm:c-001', 'ada.synthetic@example.test'], ['crm:c-003', 'cy.synthetic@example.test']] as const) {
    await s.svc.review(id, 'contact_info_found');
    await s.svc.capture({ contactId: id, source: 'manual_entry', lawfulBasis: 'consent', ownerConfirmed: true, fields: { email } });
  }
  const job = await s.svc.preview();
  await s.svc.approve(job.id, approveAll(job), false);
  return job;
}

describe('CRM configuration is bound to the connected account (#5 item 9)', () => {
  it('the first worksheet chosen binds the CRM to the connected account (opaque ID, never the e-mail)', async () => {
    const A = await accountIdOf(SUB_OWNER);
    const s = await crmSetup(A);
    expect((await s.svc.view()).account).toEqual({ status: 'none' });
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    expect((await s.store.load()).config.accountId).toBe(A);
    expect((await s.svc.view()).account).toEqual({ status: 'bound' });
    expect(JSON.stringify(s.area.data)).not.toContain('@example.test');
  });

  it('another account connected: every Google request is refused with a fixed message; local pause and discard still work', async () => {
    const s = await crmSetup(await accountIdOf(SUB_OWNER));
    const job = await prepared(s);
    const writesBefore = s.sheet.log.length;
    s.current.id = await accountIdOf(SUB_OTHER);
    expect((await s.svc.view()).account).toEqual({ status: 'mismatch' });
    for (const call of [() => s.svc.importQueue(), () => s.svc.preview(), () => s.svc.run(job.id), () => s.svc.resume(job.id), () => s.svc.reconcile(job.id), () => s.svc.configure({ sheet: REF })]) {
      const err = await call().then(() => undefined, (e: unknown) => e as { message: string; details?: { kind?: string } });
      expect(err?.details?.kind).toBe('account_mismatch');
      expect(err?.message).not.toMatch(/@|gacct-/);
    }
    await expect(s.svc.assertAccountAllowed()).rejects.toMatchObject({ details: { kind: 'account_mismatch' } });
    expect(s.sheet.log.length).toBe(writesBefore);
    expect((await s.svc.cancel(job.id)).status).toBe('cancelled');
  });

  it('switching accounts during a sync stops it before the next request: nothing more is written', async () => {
    const s = await crmSetup(await accountIdOf(SUB_OWNER));
    const job = await prepared(s);
    const other = await accountIdOf(SUB_OTHER);
    let writes = 0;
    s.sheet.beforeWrite = () => {
      writes++;
      s.current.id = other; // the token is renewed for another account after the first batch
    };
    await s.svc.run(job.id).catch(() => undefined);
    expect(writes).toBe(1);
    const stored = (await s.store.load()).jobs.find((j) => j.id === job.id)!;
    expect(stored.status).not.toBe('completed');
  });

  it('checkAccount after a connect pauses a ready sync when the account changed', async () => {
    const s = await crmSetup(await accountIdOf(SUB_OWNER));
    const job = await prepared(s);
    expect(await s.svc.checkAccount()).toBe('bound');
    s.current.id = await accountIdOf(SUB_OTHER);
    expect(await s.svc.checkAccount()).toBe('mismatch');
    expect((await s.store.load()).jobs.find((j) => j.id === job.id)!.status).toBe('paused');
  });

  it('re-binding needs the owner: jobs from the other account are discarded, queue and captures kept', async () => {
    const s = await crmSetup(await accountIdOf(SUB_OWNER));
    await prepared(s);
    const B = await accountIdOf(SUB_OTHER);
    s.current.id = B;
    const before = await s.store.load();
    const queued = before.queue.length;
    const v = await s.svc.bindAccount();
    expect(v.account).toEqual({ status: 'bound' });
    expect(v.jobs).toEqual([]);
    expect(v.queue).toHaveLength(queued);
    expect(v.captures).toHaveLength(2);
    expect((await s.store.load()).config.accountId).toBe(B);
    await expect(s.svc.importQueue()).resolves.toBeTruthy();
  });

  it('a legacy configuration (no binding) is held until the owner confirms, then bound', async () => {
    const s = await crmSetup(undefined);
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    expect((await s.store.load()).config.accountId).toBeUndefined();
    // Unknown account: nothing is held (identity scope not granted).
    expect((await s.svc.view()).account).toEqual({ status: 'unknown' });
    await expect(s.svc.importQueue()).resolves.toBeTruthy();
    // The account becomes known: the saved configuration must be confirmed first.
    s.current.id = await accountIdOf(SUB_OWNER);
    expect((await s.svc.view()).account).toEqual({ status: 'unbound' });
    await expect(s.svc.importQueue()).rejects.toMatchObject({ details: { kind: 'account_unconfirmed' } });
    await s.svc.bindAccount();
    expect((await s.store.load()).config.accountId).toBe(s.current.id);
    await expect(s.svc.importQueue()).resolves.toBeTruthy();
  });

  it('binding is refused while the account is unknown, and deleting all CRM data removes the binding', async () => {
    const s = await crmSetup(undefined);
    await expect(s.svc.bindAccount()).rejects.toMatchObject({ details: { kind: 'account_unknown' } });
    s.current.id = await accountIdOf(SUB_OWNER);
    await s.svc.configure({ sheet: REF, schema: SCHEMA });
    expect((await s.store.load()).config.accountId).toBeDefined();
    await s.svc.wipe();
    expect((await s.store.load()).config.accountId).toBeUndefined();
  });
});
