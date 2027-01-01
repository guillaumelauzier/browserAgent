import { describe, expect, it } from 'vitest';
import { GoogleAuth, SCOPES, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { TOKENINFO_ENDPOINT, verifyGrant, type TokeninfoFetch } from '../../src/integrations/google-sheets/googleVerify';
import { routeLoop, type LoopDeps } from '../../src/background/loopRoutes';
import { routeData, type DataDeps } from '../../src/background/dataRoutes';
import { AgentError } from '../../src/shared/types/results';
import {
  INITIAL_FACTS,
  WIZARD_ERROR_KINDS,
  canOpen,
  classifyWizardError,
  firstIncomplete,
  initialWizardState,
  stepState,
  wizardErrorOf,
  wizardReducer,
  type WizardEvent,
  type WizardState,
} from '../../src/ui/components/google/wizardModel';
import { googleReadiness } from '../../src/ui/components/google/GoogleStatusNotice';

// Synthetic values only.
const TOKEN = 'synthetic-access-token-0000';
const GOOGLE_RAW = 'Request had insufficient authentication scopes. Spreadsheet SYNTHETIC0000 owned by someone@example.test';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const run = (events: WizardEvent[], from: WizardState = initialWizardState()) => events.reduce(wizardReducer, from);
const connectedStatus = { method: 'webAuthFlow' as const, configured: true, connected: true };

describe('setup wizard state machine', () => {
  it('starts at the explanation and walks every step in order', () => {
    let s = initialWizardState();
    expect(s.step).toBe('explain');
    s = run([{ type: 'acknowledge' }], s);
    expect(s.step).toBe('configure');
    s = run([{ type: 'status', status: { method: 'webAuthFlow', configured: true, connected: false }, permission: false }], s);
    expect(s.step).toBe('permission');
    s = run([{ type: 'permission', granted: true }], s);
    expect(s.step).toBe('connect');
    s = run([{ type: 'status', status: connectedStatus }], s);
    expect(s.step).toBe('verify');
    s = run([{ type: 'verified', result: { ok: true, granted: [SCOPES.sheets], required: [SCOPES.sheets], missing: [], excessCount: 0 } }], s);
    expect(s.step).toBe('test');
    s = run([{ type: 'tested', title: 'Synthetic test sheet', worksheets: ['Contacts', 'Archive'] }], s);
    expect(s.step).toBe('done');
    expect(s.testSheets).toEqual({ title: 'Synthetic test sheet', worksheets: ['Contacts', 'Archive'] });
    expect(s.error).toBeNull();
  });

  it('resumes at the first incomplete step from real state and saved progress', () => {
    const s = run([{ type: 'restore', acknowledged: true, testDone: true }, { type: 'status', status: connectedStatus, permission: true }]);
    // Connected but not verified in this session: resume at verification.
    expect(s.step).toBe('verify');
    expect(firstIncomplete({ ...INITIAL_FACTS, acknowledged: true })).toBe('configure');
  });

  it('cannot skip ahead to a locked step; can revisit completed ones', () => {
    const s = run([{ type: 'acknowledge' }]);
    expect(canOpen('connect', s.facts)).toBe(false);
    expect(run([{ type: 'goto', step: 'connect' }], s).step).toBe('configure');
    expect(run([{ type: 'goto', step: 'explain' }], s).step).toBe('explain');
    expect(stepState('explain', 'configure', s.facts)).toBe('complete');
    expect(stepState('connect', 'configure', s.facts)).toBe('locked');
  });

  it('keeps the owner on verify with a stable missing-scope error when spreadsheet access is not granted', () => {
    const s = run([{ type: 'restore', acknowledged: true, testDone: false }, { type: 'status', status: connectedStatus, permission: true }, { type: 'verified', result: { ok: false, granted: [SCOPES.driveFile], required: [SCOPES.sheets], missing: [SCOPES.sheets], excessCount: 0 } }]);
    expect(s.step).toBe('verify');
    expect(s.error?.kind).toBe('scope_insufficient');
    expect(s.error?.title).toBe('Missing scope');
  });

  it('a refused Chrome permission stays on the permission step with a fixed message', () => {
    const s = run([{ type: 'acknowledge' }, { type: 'status', status: { method: 'chrome', configured: true, connected: false }, permission: false }, { type: 'permission', granted: false }]);
    expect(s.step).toBe('permission');
    expect(s.error?.kind).toBe('permission_refused');
  });

  it('disconnect records the revoke outcome and drops verification', () => {
    const done = run([{ type: 'restore', acknowledged: true, testDone: true }, { type: 'status', status: connectedStatus, permission: true }, { type: 'verified', result: { ok: true, granted: [SCOPES.sheets], required: [SCOPES.sheets], missing: [], excessCount: 0 } }]);
    expect(done.step).toBe('done');
    for (const outcome of ['revoked', 'not_confirmed', 'no_token'] as const) {
      const s = wizardReducer(done, { type: 'disconnected', outcome, status: { ...connectedStatus, connected: false } });
      expect(s.revoke).toBe(outcome);
      expect(s.facts.verification).toBeNull();
      expect(s.step).toBe('connect');
    }
  });

  it('a lost sign-in invalidates an earlier verification', () => {
    const v = run([{ type: 'restore', acknowledged: true, testDone: true }, { type: 'status', status: connectedStatus, permission: true }, { type: 'verified', result: { ok: true, granted: [SCOPES.sheets], required: [SCOPES.sheets], missing: [], excessCount: 0 } }]);
    const s = wizardReducer(v, { type: 'status', status: { ...connectedStatus, connected: false } });
    expect(s.facts.verification).toBeNull();
    expect(s.step).toBe('connect');
  });
});

describe('wizard error mapping', () => {
  it('maps every diagnostics kind and wizard failure to a fixed message, never Google text', () => {
    const cases: [unknown, Parameters<typeof classifyWizardError>[1], string][] = [
      [new AgentError('AUTH_REQUIRED', GOOGLE_RAW, true, { kind: 'not_signed_in' }), 'verify', 'not_signed_in'],
      [new AgentError('AUTH_REQUIRED', GOOGLE_RAW, true), 'connect', 'auth_revoked'],
      [new AgentError('AUTH_REQUIRED', GOOGLE_RAW, true, { kind: 'not_signed_in' }), 'connect', 'auth_revoked'],
      [new AgentError('AUTH_REQUIRED', GOOGLE_RAW, true, { kind: 'scope_insufficient' }), 'connect', 'scope_insufficient'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, false, { kind: 'api_disabled' }), 'test', 'api_disabled'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, true, { kind: 'quota' }), 'test', 'quota'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, true, { kind: 'rate_limit' }), 'test', 'rate_limit'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, false, { kind: 'protected_range' }), 'test', 'protected_range'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, false, { kind: 'permission_denied' }), 'test', 'permission_denied'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, false, { kind: 'not_found' }), 'test', 'not_found'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, false, { kind: 'bad_request' }), 'test', 'bad_request'],
      [new AgentError('DATA_SOURCE_ERROR', GOOGLE_RAW, true, { kind: 'unavailable' }), 'verify', 'unavailable'],
      [new AgentError('TIMEOUT', GOOGLE_RAW, true), 'verify', 'unavailable'],
      [new AgentError('PERMISSION_REQUIRED', GOOGLE_RAW), 'connect', 'permission_refused'],
      [new AgentError('INVALID_ACTION', GOOGLE_RAW), 'configure', 'invalid_client_id'],
      [new AgentError('INVALID_ACTION', GOOGLE_RAW), 'test', 'invalid_link'],
      [new AgentError('AUTH_REQUIRED', GOOGLE_RAW, false, { kind: 'not_configured' }), 'connect', 'not_configured'],
      [new Error(GOOGLE_RAW), 'verify', 'other'],
      ['not even an error', 'verify', 'other'],
    ];
    for (const [err, step, kind] of cases) {
      const e = classifyWizardError(err, step);
      expect(e.kind, `${step} ${kind}`).toBe(kind);
      expect(`${e.title} ${e.fix}`).not.toMatch(/insufficient authentication|SYNTHETIC0000|example\.test/);
    }
  });

  it('every kind has a title and an actionable fix', () => {
    for (const k of WIZARD_ERROR_KINDS) {
      const e = wizardErrorOf(k);
      expect(e.title.length).toBeGreaterThan(3);
      expect(e.fix.length).toBeGreaterThan(20);
    }
  });
});

describe('verifyGrant (tokeninfo, read-only)', () => {
  it('sends the token in the body, keeps only known scopes and counts the rest', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f: TokeninfoFetch = async (url, init) => {
      calls.push({ url, init });
      return json(200, { scope: `${SCOPES.sheets} openid https://www.googleapis.com/auth/drive`, expires_in: '3599', email: 'synthetic@example.test', aud: 'Synthetic0000.apps.googleusercontent.com' });
    };
    const v = await verifyGrant(TOKEN, ['sheets'], f);
    expect(calls[0]!.url).toBe(TOKENINFO_ENDPOINT);
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(String(calls[0]!.init.body)).toContain('access_token=');
    expect(v).toEqual({ ok: false, granted: [SCOPES.sheets, 'openid'], required: [SCOPES.sheets], missing: [], excessCount: 1, expiresInSec: 3599, identity: 'missing' });
    expect(JSON.stringify(v)).not.toMatch(/example\.test|Synthetic0000|synthetic-access-token/);
  });

  it('reports a missing scope', async () => {
    const v = await verifyGrant(TOKEN, ['sheets'], async () => json(200, { scope: SCOPES.driveFile }));
    expect(v.missing).toEqual([SCOPES.sheets]);
    expect(v.ok).toBe(false);
  });

  it('maps failures to stable kinds with fixed messages', async () => {
    const kindOf = async (f: TokeninfoFetch) => {
      try {
        await verifyGrant(TOKEN, ['sheets'], f);
        return 'none';
      } catch (e) {
        expect((e as Error).message).not.toMatch(/SYNTHETIC0000|example\.test/);
        return (e as AgentError).details?.kind;
      }
    };
    expect(await kindOf(async () => json(400, { error: 'invalid_token', error_description: GOOGLE_RAW }))).toBe('auth_revoked');
    expect(await kindOf(async () => json(403, { error: { message: GOOGLE_RAW, errors: [{ reason: 'accessNotConfigured' }] } }))).toBe('api_disabled');
    expect(await kindOf(async () => json(429, { error: { message: GOOGLE_RAW } }))).toBe('rate_limit');
    expect(await kindOf(async () => json(503, { error: { message: GOOGLE_RAW } }))).toBe('unavailable');
    expect(await kindOf(async () => Promise.reject(new Error('offline')))).toBe('unavailable');
    expect(await kindOf(async () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } }))).toBe('unavailable');
  });
});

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
const identity: IdentityApi = { getAuthToken: async () => undefined, removeCachedAuthToken: async () => undefined, launchWebAuthFlow: async () => undefined, getRedirectURL: () => 'https://synthetic0000.chromiumapp.org/' };
const strategy: TokenStrategy = { method: 'test', acquire: async (scopes): Promise<TokenGrant> => ({ token: TOKEN, expiresAt: Date.now() + 3_600_000, scopes }), invalidate: async () => undefined };

describe('googleVerify and googleDisconnect routes', () => {
  const deps = (google: GoogleAuth): DataDeps => ({ google, sheets: {} as DataDeps['sheets'], tables: {} as DataDeps['tables'], jobs: {} as DataDeps['jobs'], tokeninfoEndpoint: 'http://127.0.0.1:4173/mock-google/oauth2/tokeninfo' });

  it('googleVerify refuses with not_signed_in when no token is held, without any network call', async () => {
    const google = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy });
    await expect(routeData({ type: 'googleVerify' }, deps(google))).rejects.toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'not_signed_in' } });
  });

  it('googleDisconnect returns the revoke outcome with the status; afterwards only Connect signs in (owner decision 2026-12-20)', async () => {
    const google = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy, revoke: async () => undefined });
    expect(await routeData({ type: 'googleDisconnect' }, deps(google))).toMatchObject({ connected: false, revoke: 'no_token' });
    // Owner decision 2026-12-20: after Disconnect even an interactive request other than Connect is refused.
    await expect(google.getToken([SCOPES.sheets], true)).rejects.toMatchObject({ code: 'AUTH_REQUIRED', details: { kind: 'disconnected' } });
    expect(await routeData({ type: 'googleConnect' }, deps(google))).toMatchObject({ connected: true });
    expect(await routeData({ type: 'googleDisconnect' }, deps(google))).toMatchObject({ connected: false, revoke: 'revoked' });
    const failing = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy, revoke: async () => Promise.reject(new Error('offline')) });
    await failing.getToken([SCOPES.sheets], true);
    expect(await routeData({ type: 'googleDisconnect' }, deps(failing))).toMatchObject({ revoke: 'not_confirmed' });
  });

  it('getToken tags a partial grant as scope_insufficient', async () => {
    const partial: TokenStrategy = { ...strategy, acquire: async () => ({ token: TOKEN, expiresAt: Date.now() + 3_600_000, scopes: [SCOPES.driveFile] }) };
    const google = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy: partial });
    await expect(google.getToken([SCOPES.sheets], true)).rejects.toMatchObject({ details: { kind: 'scope_insufficient' } });
  });

  it('withCurrentToken never returns the token itself to the route', async () => {
    const google = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy });
    await google.getToken([SCOPES.sheets], true);
    expect(await google.withCurrentToken(async (t) => t.length)).toBe(TOKEN.length);
  });
});

describe('CRM tab Google readiness', () => {
  it('flags missing configuration, connection and spreadsheet scope locally', () => {
    expect(googleReadiness(null)).toBe('unknown');
    expect(googleReadiness({ configured: false, connected: false, scopes: [] })).toBe('not_configured');
    expect(googleReadiness({ configured: true, connected: false, scopes: [] })).toBe('not_connected');
    expect(googleReadiness({ configured: true, connected: true, scopes: [SCOPES.driveFile] })).toBe('missing_scope');
    expect(googleReadiness({ configured: true, connected: true, scopes: [SCOPES.sheets] })).toBe('connected');
  });
});

describe('Google Connect recovery (#435)', () => {
  const setup = async (launchWebAuthFlow: IdentityApi['launchWebAuthFlow']) => {
    const google = new GoogleAuth({ identity: { ...identity, launchWebAuthFlow }, session: new Area(), local: new Area() });
    await google.setClientId('fixture.apps.googleusercontent.com');
    return { google } as DataDeps;
  };
  it.each([
    ['redirect_uri_mismatch', 'oauth_redirect'], ['invalid_client', 'oauth_client'],
    ['admin_policy_enforced', 'oauth_policy'], ['access_denied', 'oauth_denied'],
    ['Authorization page could not be loaded.', 'oauth_window'], ['Failed to create a window.', 'oauth_window_create'],
    ['The user canceled the dialog.', 'oauth_cancelled'],
    ['unknown provider error', 'oauth_unknown'],
  ])('preserves the safe classification of %s through the worker', async (message, kind) => {
    const d = await setup(async () => { throw new Error(message + ' ' + GOOGLE_RAW); });
    const err = await routeData({ type: 'googleConnect' }, d).catch(e => e as AgentError);
    expect(err).toBeInstanceOf(AgentError);
    expect(classifyWizardError(err, 'connect').kind).toBe(kind);
    expect((err as AgentError).message).not.toContain(GOOGLE_RAW);
    expect((await d.google.status()).connected).toBe(false);
  });
  it.each([
    ['The user is not signed in.', 'oauth_chrome_profile'],
    ['Invalid OAuth2 Client ID', 'oauth_chrome_client'],
    ['getAuthToken is not a function', 'oauth_chrome_unavailable'],
    ['OAuth2 request failed', 'oauth_chrome_unknown'],
    ['', 'oauth_chrome_unknown'],
    ['admin_policy_enforced', 'oauth_policy'],
  ])('handles native Chrome failure without a window (%#)', async (reason, kind) => {
    const google = new GoogleAuth({ identity: { ...identity, getAuthToken: async () => {
      if (reason) throw new Error(reason + ' ' + GOOGLE_RAW);
      return {};
    } }, session: new Area(), local: new Area(), manifestClientId: 'native.apps.googleusercontent.com' });
    const err = await routeData({ type: 'googleConnect' }, { google } as DataDeps).catch(e => e as AgentError);
    const problem = classifyWizardError(err, 'connect');
    expect(problem.kind).toBe(kind);
    expect(problem.fix).not.toContain('redirect URI');
    expect((err as AgentError).message).not.toContain(GOOGLE_RAW);
  });

  it('refuses a malformed manifest client or callback destination before opening authorization', async () => {
    let opens = 0;
    const observed = { ...identity, getAuthToken: async () => (opens++, undefined),
      launchWebAuthFlow: async () => (opens++, undefined), getRedirectURL: () => 'https://example.invalid/' };
    const native = new GoogleAuth({ identity: observed, session: new Area(), local: new Area(), manifestClientId: 'malformed' });
    await expect(native.connect([SCOPES.driveReadonly])).rejects.toMatchObject({ details: { kind: 'oauth_chrome_client' } });
    const web = new GoogleAuth({ identity: observed, session: new Area(), local: new Area() });
    await web.setClientId('fixture.apps.googleusercontent.com');
    await expect(web.connect([SCOPES.driveReadonly])).rejects.toMatchObject({ details: { kind: 'oauth_redirect' } });
    expect(opens).toBe(0);
  });

  it('shares concurrent identical owner Connect attempts without reopening the window after denial', async () => {
    let calls = 0;
    let deny!: (error: Error) => void;
    let started!: () => void;
    const opening = new Promise<void>((resolve) => { started = resolve; });
    const window = new Promise<undefined>((_resolve, reject) => { deny = reject; });
    const d = await setup(async () => { calls++; started(); return window; });
    const first = d.google.connect([SCOPES.driveReadonly], true).catch((error: unknown) => error);
    await opening;
    const second = d.google.connect([SCOPES.driveReadonly], true).catch((error: unknown) => error);
    deny(new Error('access_denied'));
    for (const result of await Promise.all([first, second])) {
      expect(result).toMatchObject({ details: { kind: 'oauth_denied' } });
    }
    expect(calls).toBe(1);
  });

  it('requires explicit Web selection on a Chrome build, survives restart and supports restoring Chrome', async () => {
    const local = new Area();
    const session = new Area();
    const clientId = 'web.apps.googleusercontent.com';
    const manifestClientId = 'native.apps.googleusercontent.com';
    await local.set({ 'google.clientId': clientId });
    const requests: URLSearchParams[] = [];
    const restart = () => new GoogleAuth({ local, session, manifestClientId, revoke: async () => undefined, identity: {
      ...identity, launchWebAuthFlow: async ({ url }) => {
        const q = new URL(url).searchParams;
        requests.push(q);
        return identity.getRedirectURL() + '#access_token=fixture&state=' + q.get('state');
      },
    } });
    let google = restart();
    expect((await google.status()).method).toBe('chrome');
    await expect(google.setClientId(manifestClientId)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
    await expect(routeData({ type: 'googleSetClientId', clientId }, { google } as DataDeps))
      .resolves.toMatchObject({ hasChromeClient: true, method: 'webAuthFlow', clientId, redirectUrl: identity.getRedirectURL() });
    google = restart();
    await expect(google.getToken([SCOPES.driveReadonly])).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(requests).toHaveLength(0);
    const status = await routeLoop({ type: 'loopDriveConnect', content: true }, { google, engine: {} as LoopDeps['engine'] });
    expect(status).toMatchObject({ method: 'webAuthFlow', metadata: true, content: true });
    expect(status).not.toHaveProperty('clientId');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.get('client_id')).toBe(clientId);
    expect(requests[0]!.get('scope')!.split(' ')).toEqual([SCOPES.driveMetadata, SCOPES.driveReadonly, 'openid', 'email']);
    await expect(google.setClientId('')).rejects.toMatchObject({ details: { kind: 'client_in_use' } });
    await google.disconnect();
    await google.setClientId('');
    expect(await restart().status()).toMatchObject({ method: 'chrome', connected: false });
  });

  it('bounds silent renewal and launches interactive Drive recovery only on request', async () => {
    const calls: Parameters<IdentityApi['launchWebAuthFlow']>[0][] = [];
    const d = await setup(async opts => {
      calls.push(opts);
      if (!opts.interactive) throw new Error('Sign-in required');
      return identity.getRedirectURL() + '#access_token=fixture&state=' + new URL(opts.url).searchParams.get('state');
    });
    await expect(d.google.getToken([SCOPES.driveReadonly])).rejects.toMatchObject({ details: { kind: 'session_expired' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ interactive: false, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 8000 });
    const result = await routeLoop({ type: 'loopDriveConnect', freshConsent: true, content: true }, { google: d.google, engine: {} as LoopDeps['engine'] });
    expect(result).toMatchObject({ metadata: true, content: true, method: 'webAuthFlow' });
    expect(calls[1]?.interactive).toBe(true);
    const q = new URL(calls[1]!.url).searchParams;
    expect(q.get('prompt')).toBe('select_account consent');
    expect(q.get('scope')!.split(' ')).toEqual([SCOPES.driveMetadata, SCOPES.driveReadonly, 'openid', 'email']);
    expect(result).not.toHaveProperty('clientId');
  });
  it('requires an explicit fresh-consent request after a declined attempt, keeps scopes and issues fresh state', async () => {
    const requests: URLSearchParams[] = [];
    const d = await setup(async ({ url }) => {
      const params = new URL(url).searchParams;
      requests.push(params);
      const result = requests.length === 1 ? '?error=access_denied' : '#access_token=fixture';
      return identity.getRedirectURL() + result + '&state=' + params.get('state');
    });
    await expect(routeData({ type: 'googleConnect' }, d)).rejects.toMatchObject({ details: { kind: 'oauth_denied' } });
    expect(requests).toHaveLength(1);
    await expect(routeData({ type: 'googleConnect', freshConsent: true }, d)).resolves.toMatchObject({ connected: true });
    expect(requests.map(q => q.get('prompt'))).toEqual(['select_account', 'select_account consent']);
    expect(requests[1]!.get('state')).not.toBe(requests[0]!.get('state'));
    expect(requests[1]!.get('scope')).toBe(requests[0]!.get('scope'));
  });
  it.each(['wrong-path#access_token=a&state=S', '#access_token=a&state=S&state=S', '?access_token=a&state=S', '#access_token=a&state=S&expires_in=NaN', '?error=access_denied&state=S#access_token=a&state=S'])('rejects an invalid callback (%#)', async suffix => {
    const d = await setup(async ({ url }) => identity.getRedirectURL() + suffix.replaceAll('=S', '=' + new URL(url).searchParams.get('state')));
    await expect(routeData({ type: 'googleConnect' }, d)).rejects.toMatchObject({ details: { kind: 'oauth_callback' } });
    expect((await d.google.status()).connected).toBe(false);
  });
});
