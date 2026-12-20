/**
 * Which Google account is connected (#5 items 2 and 9). Owner-approved
 * identity scopes `openid` + `email` only.
 *
 * The e-mail address is read once per new sign-in from Google's tokeninfo
 * endpoint (already an allowed Google API host; no new host permission). It
 * is kept on this device only, next to the access token in session storage,
 * shown in Settings and the setup wizard, and nothing else: it is never
 * logged, audited, exported or put in an error message.
 *
 * Isolation uses an opaque account ID instead: a SHA-256 of Google's stable
 * user ID (`sub`). The CRM configuration is bound to it, so switching Google
 * accounts can never silently reuse another account's configuration.
 */
import { isRedirect } from '../../security/credentials';

/** Identity scopes requested on every sign-in. Non-sensitive; a missing one only makes the account "unknown". */
export const IDENTITY_SCOPES_REQUESTED = ['openid', 'email'] as const;

/** Scopes Google reports for the e-mail identity (`email` is expanded to `userinfo.email`). */
export const EMAIL_SCOPES: ReadonlySet<string> = new Set(['email', 'https://www.googleapis.com/auth/userinfo.email']);

export interface GoogleAccount {
  /** Shown to the owner only. Never logged, audited, exported or put in an error. */
  accountEmail?: string;
  /** Opaque, stable per Google account (hash of Google's user ID). Safe to store with configuration. */
  accountId?: string;
}

export type IdentityLookup = (token: string) => Promise<GoogleAccount | undefined>;

export type IdentityFetch = (url: string, init: RequestInit) => Promise<Response>;

const ACCOUNT_ID_PREFIX = 'gacct-';
const EMAIL_SHAPE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

/** Opaque account ID: SHA-256 of a fixed label and Google's `sub`, first 24 hex characters. */
export async function accountIdOf(sub: string): Promise<string> {
  const bytes = new TextEncoder().encode(`bia.google.account.v1:${sub}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return ACCOUNT_ID_PREFIX + [...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const isAccountId = (v: unknown): v is string => typeof v === 'string' && /^gacct-[0-9a-f]{24}$/.test(v);

/**
 * Reads the account from a tokeninfo reply. Only `email` (when well-formed)
 * and the hash of `sub` are kept; everything else is dropped. Returns
 * undefined when Google sent neither (identity scopes not granted).
 */
export async function parseIdentity(body: unknown): Promise<GoogleAccount | undefined> {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { email?: unknown; sub?: unknown; user_id?: unknown };
  const sub = typeof b.sub === 'string' && /^[\w-]{1,128}$/.test(b.sub) ? b.sub : typeof b.user_id === 'string' && /^[\w-]{1,128}$/.test(b.user_id) ? b.user_id : undefined;
  const email = typeof b.email === 'string' && EMAIL_SHAPE.test(b.email.trim()) ? b.email.trim() : undefined;
  if (!sub && !email) return undefined;
  // Without `sub` (unusual), the lower-cased e-mail is hashed instead: still opaque.
  const accountId = await accountIdOf(sub ?? `email:${email!.toLowerCase()}`);
  return { accountId, ...(email && { accountEmail: email }) };
}

/**
 * Asks Google's tokeninfo endpoint who `token` belongs to (POST, token in the
 * body, redirects refused). Resolves undefined on any failure: the account is
 * then shown as unknown and nothing else is affected. Never throws, never logs.
 */
export async function lookupGoogleAccount(token: string, fetchFn: IdentityFetch, endpoint: string, timeoutMs = 10_000): Promise<GoogleAccount | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: token }).toString(),
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (isRedirect(res) || !res.ok) return undefined;
    return await parseIdentity(await res.json().catch(() => undefined));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How stored configuration relates to the connected account.
 * - `bound`: same account.
 * - `mismatch`: another account is connected; work bound to the old one must stop until the owner decides.
 * - `unbound`: configuration exists but was never bound (legacy); the owner confirms the binding once.
 * - `none`: nothing configured yet.
 * - `unknown`: the connected account is not known (identity scope not granted, or not connected).
 */
export type AccountBindingStatus = 'bound' | 'mismatch' | 'unbound' | 'none' | 'unknown';

export function accountBindingStatus(boundId: string | undefined, currentId: string | undefined, configured: boolean): AccountBindingStatus {
  if (!currentId) return 'unknown';
  if (!boundId) return configured ? 'unbound' : 'none';
  return boundId === currentId ? 'bound' : 'mismatch';
}
