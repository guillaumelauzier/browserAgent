/**
 * Read-only check of the Google grant the extension holds (#76, setup
 * wizard and diagnostics). One POST to Google's tokeninfo endpoint with the
 * token in the body (never the URL); only the scope list and lifetime are
 * kept. Failures carry a stable `details.kind` (SheetsDiagnosticKind) and a
 * fixed message: Google's free text never reaches the caller.
 */
import { isRedirect } from '../../security/credentials';
import { AgentError } from '../../shared/types/results';
import { EMAIL_SCOPES } from './googleAccount';
import { diagnoseSheetsError, parseTokenInfo, sheetsDiagnosticMessage, verifyScopes, FEATURE_SCOPES, KNOWN_SCOPES, type GoogleFeature, type SheetsDiagnosticKind } from './oauthVerification';

export const TOKENINFO_ENDPOINT = 'https://oauth2.googleapis.com/tokeninfo';

export type TokeninfoFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GoogleVerification {
  /** Every required scope is granted and nothing broader than the extension's own scopes. */
  ok: boolean;
  /** Granted scopes the extension knows (its own and identity scopes); others are only counted. */
  granted: string[];
  /** Scopes the checked features need. */
  required: string[];
  /** Required scopes Google did not grant. */
  missing: string[];
  /** Granted scopes the extension never requests (least-privilege warning); never named. */
  excessCount: number;
  expiresInSec?: number;
  /**
   * Whether the e-mail identity scope (owner-approved `openid` + `email`) is
   * granted. Never blocking and never part of `ok`/`missing`: without it the
   * connected account is shown as unknown and nothing else changes.
   */
  identity?: 'granted' | 'missing';
}

const IDENTITY = new Set(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile']);

const fail = (kind: SheetsDiagnosticKind, code: 'AUTH_REQUIRED' | 'DATA_SOURCE_ERROR' = 'DATA_SOURCE_ERROR') =>
  new AgentError(kind === 'auth_revoked' || kind === 'not_signed_in' ? 'AUTH_REQUIRED' : code, sheetsDiagnosticMessage(kind), kind !== 'scope_insufficient', { kind });

/** Asks Google which scopes `token` carries and compares them with what `features` need. */
export async function verifyGrant(token: string, features: readonly GoogleFeature[], fetchFn: TokeninfoFetch, endpoint = TOKENINFO_ENDPOINT, timeoutMs = 15_000): Promise<GoogleVerification> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: token }).toString(),
      redirect: 'manual',
      signal: ctrl.signal,
    });
  } catch {
    throw fail('unavailable');
  } finally {
    clearTimeout(timer);
  }
  if (isRedirect(res)) throw fail('unavailable');
  const body: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    // tokeninfo answers 400 { error: 'invalid_token' } for an expired or revoked token.
    const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    if (res.status === 400 && (err === 'invalid_token' || err === 'invalid_request')) throw fail('auth_revoked');
    throw fail(diagnoseSheetsError(res.status, body).kind);
  }
  const info = parseTokenInfo(body);
  if ('error' in info) throw fail(info.error === 'invalid_token' ? 'auth_revoked' : 'other');
  const v = verifyScopes(info.scopes, features);
  const required = [...new Set(features.flatMap((f) => FEATURE_SCOPES[f]))];
  return {
    ok: v.ok,
    granted: info.scopes.filter((s) => KNOWN_SCOPES.has(s) || IDENTITY.has(s)),
    required,
    missing: v.missing,
    excessCount: v.excess.length,
    identity: info.scopes.some((s) => EMAIL_SCOPES.has(s)) ? 'granted' : 'missing',
    ...(info.expiresInSec !== undefined && { expiresInSec: info.expiresInSec }),
  };
}
