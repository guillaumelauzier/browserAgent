import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { IDENTITY_SCOPES_REQUESTED, type GoogleAccount, type IdentityLookup } from './googleAccount';
import { recordIntegrationCall, startIntegrationCall, statusFromError, type IntegrationCallSink } from '../integrationCallMetrics';

const log = createLogger('google-auth');

export const SCOPES = {
  /** Read and write the user's spreadsheets (needed for any Sheets access). */
  sheets: 'https://www.googleapis.com/auth/spreadsheets',
  /** List spreadsheet names (requested only when the user browses Drive). */
  driveMetadata: 'https://www.googleapis.com/auth/drive.metadata.readonly',
  /** Create files in Drive and see only the files this extension created (research publication). */
  driveFile: 'https://www.googleapis.com/auth/drive.file',
  /** Read files the user's AI integrations created, to check a research document's text (research loop, optional). */
  driveReadonly: 'https://www.googleapis.com/auth/drive.readonly',
} as const;

/**
 * Google Drive files.get/list accept either metadata.readonly or drive.readonly.
 * Match the status panel: an already granted full read-only scope also covers
 * metadata reads. Never infer content, Sheets or write access from metadata.
 * https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list
 */
function coversScope(granted: readonly string[], requested: string): boolean {
  return granted.includes(requested) || (requested === SCOPES.driveMetadata && granted.includes(SCOPES.driveReadonly));
}

/** Hosts the background worker talks to for Google data (requested as optional host permissions). */
export const GOOGLE_API_ORIGINS = ['https://sheets.googleapis.com/*', 'https://www.googleapis.com/*', 'https://oauth2.googleapis.com/*'];

export interface TokenGrant {
  token: string;
  expiresAt: number;
  scopes: string[];
}

export type AuthMethod = 'chrome' | 'webAuthFlow' | 'test';

/** How tokens are obtained. Implementations never persist tokens themselves. */
export interface TokenStrategy {
  readonly method: AuthMethod;
  acquire(scopes: string[], interactive: boolean): Promise<TokenGrant>;
  invalidate(token: string): Promise<void>;
}

/** The subset of chrome.identity used here (injectable for tests). */
export interface IdentityApi {
  getAuthToken(details: { interactive: boolean; scopes: string[] }): Promise<{ token?: string; grantedScopes?: string[] } | string | undefined>;
  removeCachedAuthToken(details: { token: string }): Promise<void>;
  launchWebAuthFlow(details: { url: string; interactive: boolean; abortOnLoadForNonInteractive?: boolean; timeoutMsForNonInteractive?: number }): Promise<string | undefined>;
  getRedirectURL(path?: string): string;
}

const now = () => Date.now();

// Only fixed classifications cross the worker boundary. Browser errors can
// contain full callback URLs, account identifiers or authorization parameters.
const signInFailures = {
  oauth_chrome_profile: 'Chrome could not use the signed-in profile.',
  oauth_chrome_client: 'Chrome rejected the extension OAuth client.',
  oauth_chrome_unavailable: 'This browser does not support the built-in Chrome sign-in method.',
  oauth_chrome_unknown: 'Chrome returned no Google authorization.',
  oauth_cancelled: 'Google sign-in was cancelled.',
  oauth_denied: 'Google access was denied (access_denied). Check account eligibility and consent.',
  oauth_policy: 'Google blocked this account or OAuth app by policy.',
  oauth_client: 'The OAuth client is invalid or disabled. Check the client type and ID.',
  oauth_redirect: 'The OAuth redirect URI does not match this extension installation.',
  oauth_callback: 'Google sign-in response did not match the request.',
  oauth_consent: 'A fresh Google sign-in or consent is required.',
  oauth_window_create: 'Chrome could not open a Google authorization window. Keep this browser profile open and check whether it allows extension sign-in windows.',
  oauth_window: 'Chrome could not load the Google authorization page.',
  oauth_unknown: 'Google sign-in did not complete. Check the Google window and the saved client configuration.',
} as const;
export type SignInFailure = keyof typeof signInFailures;

function signInError(kind: SignInFailure): AgentError {
  return new AgentError('AUTH_REQUIRED', signInFailures[kind], kind !== 'oauth_callback', { kind });
}

function providerFailure(error: unknown, native = false): AgentError {
  if (error instanceof AgentError && error.code === 'PERMISSION_REQUIRED')
    return new AgentError('PERMISSION_REQUIRED', 'Chrome sign-in is unavailable. Allow Google access, then reload the extension if Chrome has already granted access.', true, { kind: 'permission_refused' });
  const raw = typeof error === 'string' ? error : error && typeof error === 'object' && 'message' in error ? error.message : '';
  const code = typeof raw === 'string' ? raw.slice(0, 1024) : '';
  if (/(?:could not|cannot|failed to|unable to) (?:create|open) (?:an? |the )?(?:(?:authorization|authentication|sign.in|popup|browser) )?window|no active browser window/i.test(code)) return signInError('oauth_window_create');
  if (native && /getAuthToken is not a function|not supported (?:in|on|by) this browser/i.test(code)) return signInError('oauth_chrome_unavailable');
  if (native && /not signed in|sign.in (?:is )?disabled|primary account|no signed.in|user not signed/i.test(code)) return signInError('oauth_chrome_profile');
  if (native && /invalid_client|unauthorized_client|deleted_client|disabled_client|(?:invalid|bad|missing) (?:oauth2? )?client|invalid oauth2? (?:manifest )?configuration|oauth2? key (?:is )?missing|redirect.uri.mismatch/i.test(code)) return signInError('oauth_chrome_client');
  if (/redirect_uri_mismatch|redirect uri mismatch/i.test(code)) return signInError('oauth_redirect');
  if (/invalid_client|unauthorized_client|deleted_client|disabled_client|invalid client id|bad client id/i.test(code)) return signInError('oauth_client');
  if (/admin_policy_enforced|org_internal|restricted_client|disallowed_useragent/i.test(code)) return signInError('oauth_policy');
  if (/access_denied|user did not approve|user denied/i.test(code)) return signInError('oauth_denied');
  if (/consent_required|interaction_required|login_required|account_selection_required|user is not signed in|session (?:has )?expired/i.test(code)) return signInError('oauth_consent');
  if (/cancelled|canceled|window was closed|closed by the user/i.test(code)) return signInError('oauth_cancelled');
  if (/(?:authorization |authentication )?page could not be loaded|could not load|network error/i.test(code)) return signInError('oauth_window');
  return signInError(native ? 'oauth_chrome_unknown' : 'oauth_unknown');
}

/**
 * chrome.identity.getAuthToken: Google Chrome's built-in account flow. Needs
 * an OAuth client of type "Chrome extension" in the manifest's `oauth2`
 * section (injected at build time from BIA_GOOGLE_CLIENT_ID). Chrome caches
 * and refreshes the token itself.
 */
export class ChromeIdentityStrategy implements TokenStrategy {
  readonly method = 'chrome' as const;
  constructor(private readonly identity: IdentityApi, private readonly clientId?: string) {}

  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    if (this.clientId !== undefined && !WEB_CLIENT_ID.test(this.clientId)) throw signInError('oauth_chrome_client');
    let res: Awaited<ReturnType<IdentityApi['getAuthToken']>>;
    try {
      res = await this.identity.getAuthToken({ interactive, scopes });
    } catch (e) {
      throw interactive ? providerFailure(e, true) : new AgentError('AUTH_REQUIRED', 'Connect your Google account (Data tab).', true, { kind: 'not_signed_in' });
    }
    const token = typeof res === 'string' ? res : res?.token;
    if (!token && interactive) throw signInError('oauth_chrome_unknown');
    if (!token) throw new AgentError('AUTH_REQUIRED', 'Google did not return a token.', true, { kind: 'not_signed_in' });
    const granted = typeof res === 'object' && res?.grantedScopes ? res.grantedScopes : scopes;
    // Chrome refreshes cached tokens itself; treat ours as short-lived.
    return { token, expiresAt: now() + 45 * 60_000, scopes: granted };
  }

  async invalidate(token: string): Promise<void> {
    await this.identity.removeCachedAuthToken({ token }).catch(() => undefined);
  }
}

/**
 * chrome.identity.launchWebAuthFlow with the OAuth 2.0 implicit flow and a
 * user-supplied "Web application" client ID whose redirect URI is
 * chrome.identity.getRedirectURL(). Works in every Chromium browser. No
 * refresh token is issued: renewal is silent (interactive: false) while the
 * user's Google session lasts, otherwise the user reconnects.
 */
export class WebAuthFlowStrategy implements TokenStrategy {
  readonly method = 'webAuthFlow' as const;
  constructor(
    private readonly identity: IdentityApi,
    private readonly clientId: string,
    private readonly random: () => string = randomState,
    private readonly freshConsent = false,
  ) {}

  authUrl(scopes: string[], state: string, interactive: boolean): string {
    if (!WEB_CLIENT_ID.test(this.clientId)) throw signInError('oauth_client');
    const redirectUri = this.identity.getRedirectURL();
    let redirect: URL;
    try { redirect = new URL(redirectUri); } catch { throw signInError('oauth_redirect'); }
    if (redirect.protocol !== 'https:' || !redirect.hostname.endsWith('.chromiumapp.org') ||
        redirect.port || redirect.username || redirect.password || redirectUri !== redirect.origin + '/') {
      throw signInError('oauth_redirect');
    }
    const p = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'token',
      redirect_uri: redirectUri,
      scope: scopes.join(' '),
      include_granted_scopes: 'true',
      state,
    });
    // Interactive: Google always shows its account chooser, so the owner picks the account on every connect
    // (consent is still shown by Google whenever a scope is new). Silent renewal: no window at all.
    p.set('prompt', !interactive ? 'none' : this.freshConsent ? 'select_account consent' : 'select_account');
    return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
  }

  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    const state = this.random();
    let redirect: string | undefined;
    let url: string;
    try {
      url = this.authUrl(scopes, state, interactive);
      // A silent flow can finish with an in-page redirect after the first
      // load. Bound that wait without ever showing UI during background work.
      redirect = await this.identity.launchWebAuthFlow({ url, interactive,
        ...(!interactive && { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 8_000 }) });
    } catch (e) {
      if (e instanceof AgentError && (e.details?.kind === 'oauth_redirect' || e.details?.kind === 'oauth_client')) throw e;
      throw interactive ? providerFailure(e) : new AgentError('AUTH_REQUIRED', 'Your Google session expired. Reconnect Google (Data tab).', true, { kind: 'session_expired' });
    }
    return parseRedirect(redirect, state, scopes, new URL(url).searchParams.get('redirect_uri')!);
  }

  async invalidate(): Promise<void> {
    /* implicit-flow tokens are not cached by Chrome */
  }
}

/** Parses the implicit-flow redirect (#access_token=...). Exported for tests. */
export function parseRedirect(redirect: string | undefined, expectedState: string, requested: string[], expectedUri?: string): TokenGrant {
  if (!redirect) throw signInError('oauth_cancelled');
  let callback: URL;
  try { callback = new URL(redirect); } catch { throw signInError('oauth_callback'); }
  if (callback.protocol !== 'https:' || callback.username || callback.password ||
      (expectedUri && callback.origin + callback.pathname !== expectedUri)) throw signInError('oauth_callback');
  const fragment = new URLSearchParams(callback.hash.slice(1));
  const query = callback.searchParams;
  // Google can return an error in the query. A successful implicit grant
  // belongs only in the fragment. Never combine two responses.
  if (query.has('access_token') || (callback.hash && ['state', 'error'].some(k => query.has(k)))) throw signInError('oauth_callback');
  const q = callback.hash ? fragment : query;
  if (!expectedState || q.getAll('state').length !== 1 || q.get('state') !== expectedState ||
      ['access_token', 'error', 'expires_in', 'scope'].some(k => q.getAll(k).length > 1)) throw signInError('oauth_callback');
  if (q.has('error')) throw providerFailure(q.get('error'));
  const token = q.get('access_token');
  const expiresIn = Number(q.get('expires_in') ?? '3600');
  if (!token?.trim() || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 ||
      !Number.isSafeInteger(now() + expiresIn * 1000)) throw signInError('oauth_callback');
  const scopes = q.get('scope')?.split(/\s+/).filter(Boolean) ?? requested;
  return { token, expiresAt: now() + expiresIn * 1000, scopes };
}

function randomState(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export interface GoogleAuthStatus {
  method: AuthMethod | null;
  /** A sign-in method is available (manifest client or a saved client ID). */
  configured: boolean;
  connected: boolean;
  scopes: string[];
  /** For the web flow: the redirect URI to register in Google Cloud. */
  redirectUrl?: string;
  clientId?: string;
  /** The owner can restore the built-in Chrome client from web setup. */
  hasChromeClient?: boolean;
  /**
   * The connected account (#5 items 2, 9). `email` is shown in Settings and
   * the setup wizard only; `known: false` when the identity scopes were not
   * granted (nothing else is affected). Absent when not connected.
   */
  account?: { known: boolean; email?: string };
}

const GRANT_KEY = 'google.grant';
const CLIENT_KEY = 'google.clientId';
const WEB_CLIENT_ID = /^[\w.-]+\.apps\.googleusercontent\.com$/;
/**
 * Set by Disconnect, cleared only by a successful interactive Connect (owner decision 2026-12-20).
 * chrome.storage.local, so it survives a worker and a browser restart. Holds `true` or `false`
 * only: no e-mail, account ID or token.
 */
export const DISCONNECTED_KEY = 'google.disconnected';

/** The fixed owner-facing refusal while disconnected. Nothing is sent to Google. */
export const DISCONNECTED_MESSAGE = 'Disconnected: press Connect to use Google again.';

/** Refusal of every token request between Disconnect and the next Connect (`kind: 'disconnected'`). */
export function disconnectedError(): AgentError {
  return new AgentError('AUTH_REQUIRED', DISCONNECTED_MESSAGE, true, { kind: 'disconnected' });
}

export interface GoogleAuthDeps {
  identity: IdentityApi;
  /** chrome.storage.session: in-memory, cleared when the browser closes. Holds the access token. */
  session: KeyValueArea & { remove(key: string): Promise<void> };
  /** chrome.storage.local: holds the (public) web client ID and the "disconnected" flag. */
  local: KeyValueArea;
  /** Client ID from the manifest's oauth2 section, if built with one. */
  manifestClientId?: string;
  /** Overrides strategy selection (e2e tests). */
  strategy?: TokenStrategy;
  /** Revokes a token at Google; resolves only when Google confirmed it (default: `revokeToken`). */
  revoke?: (token: string) => Promise<void>;
  /** Reads who a new token belongs to (tokeninfo). Without it the account is always unknown. */
  identityLookup?: IdentityLookup;
  /** Receives one numbers-only record per token acquisition (default: the in-memory integration call ring). */
  metrics?: IntegrationCallSink;
}

/** Tokens are renewed this long before they expire, and never served inside this margin. */
const RENEW_MARGIN_MS = 60_000;

/** The grant as stored in session storage: the token and, once known, its account. */
type StoredGrant = TokenGrant & { account?: GoogleAccount };

/** What `disconnect` could confirm: the token was revoked at Google, or only forgotten locally. */
export type RevokeOutcome = 'revoked' | 'not_confirmed' | 'no_token';

/**
 * Google sign-in facade. Tokens are kept only in session storage (memory),
 * never written to disk, never logged and never sent to the UI.
 *
 * #174 Google perf PR-1 (#5 items 14, 15): the session-stored grant is
 * memoised in this worker, so serving a live token reads chrome.storage once
 * per service-worker lifetime and renewal instead of once per request. Session
 * storage stays the source of truth: a restarted worker reads it again. The
 * memo is cleared on disconnect, on a client ID change and when the API
 * rejects its token (401); a new grant (a renewal, or a sign-in as another
 * account) replaces it whole. Renewal is single-flight: concurrent calls that
 * need a new token share one `acquire`.
 */
export class GoogleAuth {
  /** The session-stored grant as last read or written here: undefined = not read yet; null = none. */
  private memo: StoredGrant | null | undefined;
  private memoLoad: Promise<StoredGrant | null> | undefined;
  /** The one token acquisition in flight. */
  private flight: { scopes: string[]; interactive: boolean; chooseAccount: boolean; freshConsent: boolean; epoch: number; promise: Promise<StoredGrant> } | undefined;
  /** Bumped by disconnect and a client ID change: an acquisition or read started before is not kept. */
  private epoch = 0;
  private configurationWrite?: Promise<void>;
  /**
   * The opaque account of the last grant dropped because the API rejected it (401). A silent
   * renewal must come back as this account (no silent fallback to another one). Cleared by
   * disconnect and a client ID change; replaced by the next accepted grant.
   */
  private droppedAccountId: string | undefined;
  /**
   * The persistent "disconnected" flag (DISCONNECTED_KEY) as last read or written here:
   * undefined = not read yet. While true, no token is served or acquired except by `connect`.
   */
  private disconnectedMemo: boolean | undefined;
  private disconnectedLoad: Promise<boolean> | undefined;

  constructor(private readonly d: GoogleAuthDeps) {}

  /** Forgets the memo, and makes any acquisition or storage read already in flight unusable. */
  private forget(): void {
    this.memo = null;
    this.droppedAccountId = undefined;
    this.epoch++;
  }

  private assertSignInEpoch(epoch: number): void {
    if (this.epoch !== epoch) {
      throw new AgentError('AUTH_REQUIRED', 'The Google connection changed during sign-in. Review the current client and use Connect again.', true, { kind: 'connection_changed' });
    }
  }

  private connectionWrite(write: () => Promise<void>): Promise<void> {
    const current = (this.configurationWrite ?? Promise.resolve()).catch(() => undefined).then(write);
    this.configurationWrite = current;
    const finish = () => {
      if (this.configurationWrite === current) this.configurationWrite = undefined;
    };
    void current.then(finish, finish);
    return current;
  }

  /** Whether Disconnect was pressed and no Connect succeeded since (read from storage once per worker). */
  async isDisconnected(): Promise<boolean> {
    if (this.disconnectedMemo !== undefined) return this.disconnectedMemo;
    // Concurrent first reads share one storage read.
    this.disconnectedLoad ??= this.d.local.get(DISCONNECTED_KEY).then((r) => {
      // A Disconnect or Connect while reading wins over what was read.
      if (this.disconnectedMemo === undefined) this.disconnectedMemo = r[DISCONNECTED_KEY] === true;
      return this.disconnectedMemo;
    });
    try {
      await this.disconnectedLoad;
    } finally {
      this.disconnectedLoad = undefined;
    }
    return this.disconnectedMemo ?? true;
  }

  private async clientId(): Promise<string | undefined> {
    const v = (await this.d.local.get(CLIENT_KEY))[CLIENT_KEY];
    // A plain saved ID from an older build must never override a built-in client.
    if (v && typeof v === 'object' && 'method' in v && v.method === 'webAuthFlow' && 'clientId' in v) {
      return typeof v.clientId === 'string' && WEB_CLIENT_ID.test(v.clientId) && v.clientId !== this.d.manifestClientId ? v.clientId : undefined;
    }
    return !this.d.manifestClientId && typeof v === 'string' && v ? v : undefined;
  }

  async setClientId(clientId: string): Promise<GoogleAuthStatus> {
    const v = clientId.trim();
    if (v && !WEB_CLIENT_ID.test(v)) {
      throw new AgentError('INVALID_ACTION', 'That does not look like a Google OAuth client ID (…apps.googleusercontent.com).');
    }
    if (this.d.manifestClientId) {
      if (v === this.d.manifestClientId) throw new AgentError('INVALID_ACTION', 'Choose a separate Web application client.', false, { kind: 'oauth_chrome_client' });
      const status = await this.status();
      if (this.flight || status.connected || this.live(this.memo ?? undefined, [])) throw new AgentError('INVALID_ACTION', 'Finish sign-in and disconnect before changing clients.', false, { kind: 'client_in_use' });
    }
    this.forget();
    if (this.d.manifestClientId) this.disconnectedMemo = true;
    await this.connectionWrite(async () => {
      await this.d.session.remove(GRANT_KEY);
      const configuration = this.d.manifestClientId
        ? { [CLIENT_KEY]: v ? { method: 'webAuthFlow', clientId: v } : '', [DISCONNECTED_KEY]: true }
        : { [CLIENT_KEY]: v };
      await this.d.local.set(configuration);
    });
    return this.status();
  }

  private async strategy(freshConsent = false): Promise<TokenStrategy | null> {
    if (this.d.strategy) return this.d.strategy;
    const id = await this.clientId();
    if (!id && this.d.manifestClientId) return new ChromeIdentityStrategy(this.d.identity, this.d.manifestClientId);
    return id ? new WebAuthFlowStrategy(this.d.identity, id, randomState, freshConsent) : null;
  }

  /** The grant: from the memo, else read once from session storage (concurrent first reads share it). */
  private async cached(): Promise<StoredGrant | undefined> {
    if (this.memo !== undefined) return this.memo ?? undefined;
    const epoch = this.epoch;
    if (!this.memoLoad) {
      const load = this.d.session.get(GRANT_KEY).then(async (r) => {
        const g = r[GRANT_KEY] as StoredGrant | undefined;
        // A restart can fall between saving a grant and recording that an
        // explicit Connect finished. The persisted Disconnect wins.
        const v = g && typeof g.token === 'string' && !(await this.isDisconnected()) ? g : null;
        if (this.epoch === epoch && this.memo === undefined) this.memo = v;
        return v;
      });
      this.memoLoad = load;
      const done = () => {
        if (this.memoLoad === load) this.memoLoad = undefined;
      };
      load.then(done, done);
    }
    const v = await this.memoLoad;
    // Disconnected (or the client changed) while reading: what was read is no longer valid.
    if (this.epoch !== epoch) return this.memo ?? undefined;
    return v ?? undefined;
  }

  /** A held token covering `scopes` that is not within the renewal margin of its expiry. */
  private live(g: StoredGrant | undefined, scopes: string[]): g is StoredGrant {
    return !!g && g.expiresAt - now() > RENEW_MARGIN_MS && scopes.every((x) => coversScope(g.scopes, x));
  }

  async status(): Promise<GoogleAuthStatus> {
    const s = await this.strategy();
    const g = await this.cached();
    const active = this.disconnectedMemo !== true ? g : undefined;
    const st: GoogleAuthStatus = { method: s?.method ?? null, configured: !!s, connected: !!active && active.expiresAt > now(), scopes: active?.scopes ?? [] };
    if (st.connected) st.account = { known: !!g?.account?.accountId, ...(g?.account?.accountEmail && { email: g.account.accountEmail }) };
    if (this.d.manifestClientId && !this.d.strategy) st.hasChromeClient = true;
    if (!this.d.strategy && s?.method !== 'chrome') {
      st.redirectUrl = this.d.identity.getRedirectURL();
      const id = await this.clientId();
      if (id) st.clientId = id;
    }
    return st;
  }

  /**
   * Returns a token covering `scopes`. Non-interactive calls never open a window.
   * `chooseAccount` (interactive Connect only): a new sign-in is made even when a
   * token is held, so the owner sees Google's account chooser and can switch accounts.
   */
  async getToken(scopes: string[], interactive = false, chooseAccount = false): Promise<string> {
    // After Disconnect nothing signs in again until Connect (owner decision 2026-12-20). Known in
    // memory: refused at once. Otherwise the flag is read before any new sign-in (see `token`).
    // Interactive requests other than Connect (e.g. Publish to Drive) are refused too.
    if (this.disconnectedMemo === true) throw disconnectedError();
    return this.token(scopes, interactive, chooseAccount, false);
  }

  /**
   * The owner's explicit Connect (Data tab, setup wizard, research Drive connect): an interactive
   * sign-in, and the only call that may sign in after Disconnect. On success it clears the
   * "disconnected" flag; a cancelled or failed Connect leaves it set.
   */
  async connect(scopes: string[], chooseAccount = false, freshConsent = false): Promise<string> {
    const epoch = this.epoch;
    const token = await this.token(scopes, true, chooseAccount || freshConsent, true, freshConsent, epoch);
    this.assertSignInEpoch(epoch);
    if (this.disconnectedMemo !== false) {
      await this.connectionWrite(async () => {
        this.assertSignInEpoch(epoch);
        await this.d.local.set({ [DISCONNECTED_KEY]: false });
        this.assertSignInEpoch(epoch);
        this.disconnectedMemo = false;
      });
    }
    this.assertSignInEpoch(epoch);
    return token;
  }

  private async token(scopes: string[], interactive: boolean, chooseAccount: boolean, connect: boolean, freshConsent = false, epoch = this.epoch): Promise<string> {
    if (this.configurationWrite) await this.configurationWrite;
    this.assertSignInEpoch(epoch);
    const choose = interactive && chooseAccount;
    // A live memoised token: no storage read and no strategy lookup (a client ID change clears the memo).
    if (!choose && this.live(this.memo ?? undefined, scopes)) return this.memo!.token;
    for (;;) {
      const f = this.flight;
      if (!f) break;
      // Same kind of request, for scopes the acquisition in flight already asks for: share its outcome.
      if (f.epoch === epoch && choose === f.chooseAccount && freshConsent === f.freshConsent &&
          f.interactive === interactive && scopes.every((x) => coversScope(f.scopes, x))) {
        const grant = await f.promise;
        this.assertSignInEpoch(epoch);
        return grant.token;
      }
      // Otherwise wait for it to settle (one sign-in at a time), then look again.
      await f.promise.catch(() => undefined);
      this.assertSignInEpoch(epoch);
      if (!choose && this.live(this.memo ?? undefined, scopes)) return this.memo!.token;
    }
    const s = await this.strategy(freshConsent);
    this.assertSignInEpoch(epoch);
    if (!s) throw new AgentError('AUTH_REQUIRED', 'Google sign-in is not set up. Add an OAuth client ID in Settings → Google account.', false, { kind: 'not_configured' });
    const g = await this.cached();
    this.assertSignInEpoch(epoch);
    if (!choose && this.live(g, scopes)) return g.token;
    // Another caller may have started an acquisition while storage was read.
    if (this.flight) return this.token(scopes, interactive, chooseAccount, connect, freshConsent, epoch);
    // Disconnect removes the grant and only Connect stores one, so a live grant needs no flag
    // read (#174 token-read budget). A new sign-in other than Connect is refused while
    // disconnected, with no strategy call and nothing sent to Google (owner decision 2026-12-20).
    // Checked again after the await, in the same step that starts the acquisition: a Disconnect
    // pressed while the flag was being read must not let this sign-in start under the new epoch.
    if (!connect && ((await this.isDisconnected()) || this.disconnectedMemo === true)) throw disconnectedError();
    this.assertSignInEpoch(epoch);
    if (this.flight) return this.token(scopes, interactive, chooseAccount, connect, freshConsent, epoch);
    const promise = this.acquire(s, g, scopes, interactive);
    const flight = { scopes, interactive, chooseAccount: choose, freshConsent, epoch, promise };
    this.flight = flight;
    const done = () => {
      if (this.flight === flight) this.flight = undefined;
    };
    promise.then(done, done);
    return (await promise).token;
  }

  /** The single-flight body of `getToken`: one sign-in or renewal, stored in session storage and the memo. */
  private async acquire(s: TokenStrategy, g: StoredGrant | undefined, scopes: string[], interactive: boolean): Promise<StoredGrant> {
    const epoch = this.epoch;
    const call = startIntegrationCall('oauth', 'token', this.d.metrics ?? recordIntegrationCall);
    try {
      // Ask for everything already granted plus the new scopes (incremental authorisation),
      // and the owner-approved identity scopes (openid, email) so the connected account can be shown.
      const want = [...new Set([...(g?.scopes ?? []), ...scopes, ...IDENTITY_SCOPES_REQUESTED])];
      const grant = await s.acquire(want, interactive);
      const missing = scopes.filter((x) => !coversScope(grant.scopes, x));
      if (missing.length) throw new AgentError('AUTH_REQUIRED', `Google access was granted without: ${missing.join(', ')}.`, true, { kind: 'scope_insufficient' });
      // Every new token is checked once: a silent renewal could belong to another account.
      const account = await this.lookup(grant);
      // Account isolation (#5 items 2, 9): a silent renewal (or the refresh after a 401) that comes
      // back as another account, or as an unknown one, is not kept: only Connect (interactive) may
      // change the account. Fail closed: the request is refused until the owner reconnects.
      const expected = g?.account?.accountId ?? this.droppedAccountId;
      if (!interactive && expected !== undefined && account?.accountId !== expected) {
        await s.invalidate(grant.token);
        log.warn('google silent renewal returned another account; held until reconnect', { method: s.method });
        throw new AgentError('AUTH_REQUIRED', 'Google renewed access for a different account. Reconnect Google (Data tab) and choose the account to use.', true, { kind: 'account_changed' });
      }
      const stored: StoredGrant = account ? { ...grant, account } : grant;
      try {
        await this.connectionWrite(async () => {
          this.assertSignInEpoch(epoch);
          await this.d.session.set({ [GRANT_KEY]: stored });
          this.assertSignInEpoch(epoch);
          this.memo = stored;
          this.droppedAccountId = undefined;
        });
      } catch (error) {
        await s.invalidate(grant.token).catch(() => undefined);
        if (!interactive && this.epoch !== epoch) {
          throw new AgentError('AUTH_REQUIRED', 'The saved Google connection changed. Reconnect Google before using this account.', true, { kind: 'not_signed_in' });
        }
        throw error;
      }
      // Least privilege: scopes this extension never requests (identity scopes aside) are counted, never named.
      const excess = grant.scopes.filter((x) => !KNOWN_SCOPES.has(x) && !IDENTITY_SCOPES.has(x)).length;
      log.info('google token acquired', { method: s.method, scopes: grant.scopes.length, ...(excess && { excessScopes: excess }) });
      call.end('ok');
      return stored;
    } catch (e) {
      call.end(statusFromError(e));
      throw e;
    }
  }

  /** Who the token belongs to; undefined when the identity scopes were not granted or the lookup failed. */
  private async lookup(grant: TokenGrant): Promise<GoogleAccount | undefined> {
    if (!this.d.identityLookup) return undefined;
    // Without the e-mail scope Google may still send `sub`, so the lookup always runs.
    return this.d.identityLookup(grant.token).catch(() => undefined);
  }

  /**
   * The connected account, for display (Settings, wizard). Never opens a window and never
   * requests a token: undefined when no live token is held.
   */
  async account(): Promise<GoogleAccount | undefined> {
    const g = await this.cached();
    return this.disconnectedMemo !== true && g && g.expiresAt > now() ? g.account : undefined;
  }

  /**
   * The opaque ID of the account Google work would run as now (CRM isolation, #5 item 9).
   * When no live token is held, a silent (non-interactive) sign-in is tried first, so the
   * account is checked before a request is sent, never after. Undefined when unknown.
   */
  async currentAccountId(scopes: string[] = [SCOPES.sheets]): Promise<string | undefined> {
    if (this.disconnectedMemo === true) return undefined;
    let g = await this.cached();
    if (!g || g.expiresAt - now() <= RENEW_MARGIN_MS) {
      await this.getToken(scopes, false).catch(() => undefined);
      g = await this.cached();
    }
    return g && g.expiresAt > now() ? g.account?.accountId : undefined;
  }

  /**
   * A token only if it belongs to `accountId` (account isolation, #5 item 9). Never opens a
   * window. Checked against the grant the token came from, so a token of another account, or of
   * an unknown one, is never returned: work bound to one account cannot be sent as another, even
   * when the account changed between the caller's own check and this request (or its retry).
   */
  async getTokenAs(scopes: string[], accountId: string): Promise<string> {
    const token = await this.getToken(scopes, false);
    const g = this.memo;
    if (!g || g.token !== token || g.account?.accountId !== accountId) throw accountMismatchError();
    return token;
  }

  /**
   * Runs a read-only check (e.g. tokeninfo) with the token already held.
   * Never opens a sign-in window; the token is passed to `check` only and
   * never returned. Throws `not_signed_in` when no live token is held.
   */
  async withCurrentToken<T>(check: (token: string) => Promise<T>): Promise<T> {
    const g = await this.cached();
    if (this.disconnectedMemo === true) throw disconnectedError();
    if (!g || g.expiresAt <= now()) {
      if (await this.isDisconnected()) throw disconnectedError();
      throw new AgentError('AUTH_REQUIRED', 'Connect your Google account first.', true, { kind: 'not_signed_in' });
    }
    return check(g.token);
  }

  /** Drops a token the API rejected (401) so the next call obtains a fresh one. */
  async invalidate(token: string): Promise<void> {
    await this.cached();
    await this.connectionWrite(async () => {
      const g = this.memo;
      if (g?.token === token) {
        if (g.account?.accountId) this.droppedAccountId = g.account.accountId;
        this.memo = null;
        await this.d.session.remove(GRANT_KEY);
      }
      await (await this.strategy())?.invalidate(token);
    });
  }

  /**
   * Forgets the token locally, then revokes it at Google. Returns whether
   * Google confirmed the revocation; a failure is logged without the token.
   */
  async disconnect(): Promise<RevokeOutcome> {
    const g = await this.cached();
    this.forget();
    // Nothing signs in again until Connect (owner decision 2026-12-20), also after a restart.
    // In memory at once; the grant is removed before the flag is written, so a stored grant
    // never sits next to a set flag (a live grant is served without reading the flag).
    this.disconnectedMemo = true;
    await this.connectionWrite(async () => {
      await this.d.session.remove(GRANT_KEY);
      await this.d.local.set({ [DISCONNECTED_KEY]: true });
    });
    if (!g) return 'no_token';
    await (await this.strategy())?.invalidate(g.token);
    try {
      await (this.d.revoke ?? ((t: string) => revokeToken(t)))(g.token);
      return 'revoked';
    } catch (e) {
      log.warn('token revoke not confirmed', { status: e instanceof AgentError ? e.details?.status : undefined });
      return 'not_confirmed';
    }
  }
}

/** The fixed, e-mail-free refusal of a request bound to an account that is not the connected one. */
export function accountMismatchError(): AgentError {
  return new AgentError('INVALID_STATE', 'The connected Google account is not the one this work is bound to. Nothing was sent to Google. Reconnect the original account.', false, { kind: 'account_mismatch' });
}

/**
 * A token source pinned to one account (#5 item 9): every token, the retries' included, comes
 * from `auth.getTokenAs` while `boundAccountId()` returns an ID; with no bound ID (nothing bound
 * yet) it is the plain non-interactive source. Never interactive.
 */
export function accountBoundTokens(
  auth: Pick<GoogleAuth, 'getToken' | 'getTokenAs' | 'invalidate'>,
  boundAccountId: () => string | undefined | Promise<string | undefined>,
): { getToken(scopes: string[], interactive?: boolean): Promise<string>; invalidate(token: string): Promise<void> } {
  return {
    async getToken(scopes) {
      const id = await boundAccountId();
      return id === undefined ? auth.getToken(scopes, false) : auth.getTokenAs(scopes, id);
    },
    invalidate: (token) => auth.invalidate(token),
  };
}

const KNOWN_SCOPES: ReadonlySet<string> = new Set(Object.values(SCOPES));
const IDENTITY_SCOPES: ReadonlySet<string> = new Set(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile']);

/**
 * Revokes a token at Google's OAuth endpoint. Resolves only on a 2xx, or a
 * 400 `invalid_token` (the token is already unusable); otherwise throws an
 * AgentError carrying the status only. Redirects are not followed.
 */
export async function revokeToken(token: string, fetchFn: (url: string, init: RequestInit) => Promise<Response> = (u, i) => fetch(u, i)): Promise<void> {
  let res: Response;
  try {
    res = await fetchFn('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      redirect: 'manual',
    });
  } catch {
    throw new AgentError('DATA_SOURCE_ERROR', 'Could not reach Google to revoke access.', true);
  }
  if (res.ok) return;
  if (res.status === 400) {
    const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
    if (body?.error === 'invalid_token') return;
  }
  throw new AgentError('DATA_SOURCE_ERROR', 'Google did not confirm that access was revoked.', true, { status: res.status });
}
