import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { IDENTITY_SCOPES_REQUESTED, type GoogleAccount, type IdentityLookup } from './googleAccount';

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
  launchWebAuthFlow(details: { url: string; interactive: boolean }): Promise<string | undefined>;
  getRedirectURL(path?: string): string;
}

const now = () => Date.now();

/**
 * chrome.identity.getAuthToken: Google Chrome's built-in account flow. Needs
 * an OAuth client of type "Chrome extension" in the manifest's `oauth2`
 * section (injected at build time from BIA_GOOGLE_CLIENT_ID). Chrome caches
 * and refreshes the token itself.
 */
export class ChromeIdentityStrategy implements TokenStrategy {
  readonly method = 'chrome' as const;
  constructor(private readonly identity: IdentityApi) {}

  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    let res: Awaited<ReturnType<IdentityApi['getAuthToken']>>;
    try {
      res = await this.identity.getAuthToken({ interactive, scopes });
    } catch (e) {
      throw new AgentError('AUTH_REQUIRED', interactive ? `Google sign-in failed: ${errMsg(e)}` : 'Connect your Google account (Data tab).', true);
    }
    const token = typeof res === 'string' ? res : res?.token;
    if (!token) throw new AgentError('AUTH_REQUIRED', 'Google did not return a token.', true);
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
  ) {}

  authUrl(scopes: string[], state: string, interactive: boolean): string {
    const p = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'token',
      redirect_uri: this.identity.getRedirectURL(),
      scope: scopes.join(' '),
      include_granted_scopes: 'true',
      state,
    });
    // Interactive: Google always shows its account chooser, so the owner picks the account on every connect
    // (consent is still shown by Google whenever a scope is new). Silent renewal: no window at all.
    p.set('prompt', interactive ? 'select_account' : 'none');
    return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
  }

  async acquire(scopes: string[], interactive: boolean): Promise<TokenGrant> {
    const state = this.random();
    let redirect: string | undefined;
    try {
      redirect = await this.identity.launchWebAuthFlow({ url: this.authUrl(scopes, state, interactive), interactive });
    } catch (e) {
      throw new AgentError('AUTH_REQUIRED', interactive ? `Google sign-in did not complete: ${errMsg(e)}` : 'Your Google session expired. Reconnect Google (Data tab).', true);
    }
    return parseRedirect(redirect, state, scopes);
  }

  async invalidate(): Promise<void> {
    /* implicit-flow tokens are not cached by Chrome */
  }
}

/** Parses the implicit-flow redirect (#access_token=...). Exported for tests. */
export function parseRedirect(redirect: string | undefined, expectedState: string, requested: string[]): TokenGrant {
  if (!redirect) throw new AgentError('AUTH_REQUIRED', 'Google sign-in was cancelled.', true);
  const hash = new URL(redirect).hash.replace(/^#/, '');
  const q = new URLSearchParams(hash || new URL(redirect).search);
  const error = q.get('error');
  if (error) throw new AgentError('AUTH_REQUIRED', `Google sign-in failed: ${error}.`, true);
  // The state check binds the response to this request (CSRF protection).
  if (q.get('state') !== expectedState) throw new AgentError('AUTH_REQUIRED', 'Google sign-in response did not match the request.', false);
  const token = q.get('access_token');
  if (!token) throw new AgentError('AUTH_REQUIRED', 'Google sign-in returned no token.', true);
  const expiresIn = Number(q.get('expires_in') ?? '3600');
  const scopes = q.get('scope')?.split(/\s+/).filter(Boolean) ?? requested;
  return { token, expiresAt: now() + Math.max(60, expiresIn) * 1000, scopes };
}

function randomState(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface GoogleAuthStatus {
  method: AuthMethod | null;
  /** A sign-in method is available (manifest client or a saved client ID). */
  configured: boolean;
  connected: boolean;
  scopes: string[];
  /** For the web flow: the redirect URI to register in Google Cloud. */
  redirectUrl?: string;
  clientId?: string;
  /**
   * The connected account (#5 items 2, 9). `email` is shown in Settings and
   * the setup wizard only; `known: false` when the identity scopes were not
   * granted (nothing else is affected). Absent when not connected.
   */
  account?: { known: boolean; email?: string };
}

const GRANT_KEY = 'google.grant';
const CLIENT_KEY = 'google.clientId';

export interface GoogleAuthDeps {
  identity: IdentityApi;
  /** chrome.storage.session: in-memory, cleared when the browser closes. Holds the access token. */
  session: KeyValueArea & { remove(key: string): Promise<void> };
  /** chrome.storage.local: holds the (public) web client ID. */
  local: KeyValueArea;
  /** Client ID from the manifest's oauth2 section, if built with one. */
  manifestClientId?: string;
  /** Overrides strategy selection (e2e tests). */
  strategy?: TokenStrategy;
  /** Revokes a token at Google; resolves only when Google confirmed it (default: `revokeToken`). */
  revoke?: (token: string) => Promise<void>;
  /** Reads who a new token belongs to (tokeninfo). Without it the account is always unknown. */
  identityLookup?: IdentityLookup;
}

/** The grant as stored in session storage: the token and, once known, its account. */
type StoredGrant = TokenGrant & { account?: GoogleAccount };

/** What `disconnect` could confirm: the token was revoked at Google, or only forgotten locally. */
export type RevokeOutcome = 'revoked' | 'not_confirmed' | 'no_token';

/**
 * Google sign-in facade. Tokens are kept only in session storage (memory),
 * never written to disk, never logged and never sent to the UI.
 */
export class GoogleAuth {
  constructor(private readonly d: GoogleAuthDeps) {}

  private async clientId(): Promise<string | undefined> {
    const v = (await this.d.local.get(CLIENT_KEY))[CLIENT_KEY];
    return typeof v === 'string' && v ? v : undefined;
  }

  async setClientId(clientId: string): Promise<GoogleAuthStatus> {
    const v = clientId.trim();
    if (v && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(v)) {
      throw new AgentError('INVALID_ACTION', 'That does not look like a Google OAuth client ID (…apps.googleusercontent.com).');
    }
    await this.d.local.set({ [CLIENT_KEY]: v });
    await this.d.session.remove(GRANT_KEY);
    return this.status();
  }

  private async strategy(): Promise<TokenStrategy | null> {
    if (this.d.strategy) return this.d.strategy;
    if (this.d.manifestClientId) return new ChromeIdentityStrategy(this.d.identity);
    const id = await this.clientId();
    return id ? new WebAuthFlowStrategy(this.d.identity, id) : null;
  }

  private async cached(): Promise<StoredGrant | undefined> {
    const g = (await this.d.session.get(GRANT_KEY))[GRANT_KEY] as StoredGrant | undefined;
    return g && typeof g.token === 'string' ? g : undefined;
  }

  async status(): Promise<GoogleAuthStatus> {
    const s = await this.strategy();
    const g = await this.cached();
    const st: GoogleAuthStatus = { method: s?.method ?? null, configured: !!s, connected: !!g && g.expiresAt > now(), scopes: g?.scopes ?? [] };
    if (st.connected) st.account = { known: !!g?.account?.accountId, ...(g?.account?.accountEmail && { email: g.account.accountEmail }) };
    if (!this.d.manifestClientId && !this.d.strategy) {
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
    const s = await this.strategy();
    if (!s) throw new AgentError('AUTH_REQUIRED', 'Google sign-in is not set up. Add an OAuth client ID in Settings → Google account.', false, { kind: 'not_configured' });
    const g = await this.cached();
    if (!(interactive && chooseAccount) && g && g.expiresAt - now() > 60_000 && scopes.every((x) => g.scopes.includes(x))) return g.token;
    // Ask for everything already granted plus the new scopes (incremental authorisation),
    // and the owner-approved identity scopes (openid, email) so the connected account can be shown.
    const want = [...new Set([...(g?.scopes ?? []), ...scopes, ...IDENTITY_SCOPES_REQUESTED])];
    const grant = await s.acquire(want, interactive);
    const missing = scopes.filter((x) => !grant.scopes.includes(x));
    if (missing.length) throw new AgentError('AUTH_REQUIRED', `Google access was granted without: ${missing.join(', ')}.`, true, { kind: 'scope_insufficient' });
    // Every new token is checked once: a silent renewal could belong to another account.
    const account = await this.lookup(grant);
    await this.d.session.set({ [GRANT_KEY]: account ? { ...grant, account } : grant });
    // Least privilege: scopes this extension never requests (identity scopes aside) are counted, never named.
    const excess = grant.scopes.filter((x) => !KNOWN_SCOPES.has(x) && !IDENTITY_SCOPES.has(x)).length;
    log.info('google token acquired', { method: s.method, scopes: grant.scopes.length, ...(excess && { excessScopes: excess }) });
    return grant.token;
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
    return g && g.expiresAt > now() ? g.account : undefined;
  }

  /**
   * The opaque ID of the account Google work would run as now (CRM isolation, #5 item 9).
   * When no live token is held, a silent (non-interactive) sign-in is tried first, so the
   * account is checked before a request is sent, never after. Undefined when unknown.
   */
  async currentAccountId(scopes: string[] = [SCOPES.sheets]): Promise<string | undefined> {
    let g = await this.cached();
    if (!g || g.expiresAt - now() <= 60_000) {
      await this.getToken(scopes, false).catch(() => undefined);
      g = await this.cached();
    }
    return g && g.expiresAt > now() ? g.account?.accountId : undefined;
  }

  /**
   * Runs a read-only check (e.g. tokeninfo) with the token already held.
   * Never opens a sign-in window; the token is passed to `check` only and
   * never returned. Throws `not_signed_in` when no live token is held.
   */
  async withCurrentToken<T>(check: (token: string) => Promise<T>): Promise<T> {
    const g = await this.cached();
    if (!g || g.expiresAt <= now()) throw new AgentError('AUTH_REQUIRED', 'Connect your Google account first.', true, { kind: 'not_signed_in' });
    return check(g.token);
  }

  /** Drops a token the API rejected (401) so the next call obtains a fresh one. */
  async invalidate(token: string): Promise<void> {
    const g = await this.cached();
    if (g?.token === token) await this.d.session.remove(GRANT_KEY);
    await (await this.strategy())?.invalidate(token);
  }

  /**
   * Forgets the token locally, then revokes it at Google. Returns whether
   * Google confirmed the revocation; a failure is logged without the token.
   */
  async disconnect(): Promise<RevokeOutcome> {
    const g = await this.cached();
    await this.d.session.remove(GRANT_KEY);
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
