/**
 * Google OAuth scope verification and typed classification of Google API
 * errors (#5). Pure helpers: no chrome APIs, no network, no tokens kept.
 *
 * Used by the opt-in real-service smoke harness to compare what Google
 * granted with what each feature needs (least privilege), and to turn an
 * HTTP error from Google into a stable kind that evidence can record.
 */
import { SCOPES } from './GoogleAuth';

/** Features that use Google, with the scopes each one needs. */
export type GoogleFeature = 'sheets' | 'driveBrowse' | 'researchPublish' | 'researchVerify';

export const FEATURE_SCOPES: Record<GoogleFeature, readonly string[]> = {
  sheets: [SCOPES.sheets],
  driveBrowse: [SCOPES.driveMetadata],
  researchPublish: [SCOPES.driveFile],
  researchVerify: [SCOPES.driveReadonly],
};

/** Every scope the extension may ever request. Anything else granted is broader than needed. */
export const KNOWN_SCOPES: ReadonlySet<string> = new Set(Object.values(SCOPES));

/** Identity scopes Google may add to a grant; harmless and not counted as excess. */
const IDENTITY_SCOPES = new Set(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile']);

export interface ScopeVerification {
  ok: boolean;
  /** Scopes the features need that were not granted. */
  missing: string[];
  /** Granted scopes the extension never requests (e.g. full `drive`): least-privilege violation. */
  excess: string[];
}

/** Checks a grant against the features in use. `ok` only when nothing is missing and nothing excess was granted. */
export function verifyScopes(granted: readonly string[], features: readonly GoogleFeature[]): ScopeVerification {
  const have = new Set(granted.map((s) => s.trim()).filter(Boolean));
  const need = [...new Set(features.flatMap((f) => FEATURE_SCOPES[f]))];
  const missing = need.filter((s) => !have.has(s));
  const excess = [...have].filter((s) => !KNOWN_SCOPES.has(s) && !IDENTITY_SCOPES.has(s)).sort();
  return { ok: missing.length === 0 && excess.length === 0, missing, excess };
}

export interface TokenInfo {
  scopes: string[];
  expiresInSec?: number;
}

/**
 * Reads the scopes from a Google tokeninfo reply. Only the scope list and
 * lifetime are kept: the token, audience, user ID and e-mail are dropped.
 */
export function parseTokenInfo(body: unknown): TokenInfo | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'tokeninfo reply is not an object' };
  const b = body as { scope?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown };
  if (typeof b.error === 'string') return { error: b.error.slice(0, 64) };
  if (typeof b.scope !== 'string') return { error: 'tokeninfo reply has no scope' };
  const exp = Number(b.expires_in);
  return { scopes: b.scope.split(/\s+/).filter(Boolean), ...(Number.isFinite(exp) && { expiresInSec: exp }) };
}

export type GoogleErrorKind =
  | 'auth_revoked'
  | 'scope_insufficient'
  | 'quota'
  | 'rate_limit'
  | 'capability_unavailable'
  | 'not_found'
  | 'consent_declined'
  | 'unavailable'
  | 'other';

export interface GoogleErrorClass {
  kind: GoogleErrorKind;
  /** Google's machine reason (e.g. `insufficientPermissions`), never its free-text message. */
  reason?: string;
}

interface GoogleErrorBody {
  error?: string | { status?: unknown; message?: unknown; errors?: { reason?: unknown }[]; details?: { reason?: unknown }[] };
}

const QUOTA_REASONS = new Set(['dailyLimitExceeded', 'quotaExceeded', 'storageQuotaExceeded', 'dailyLimitExceededUnreg', 'RATE_LIMIT_EXCEEDED_QUOTA']);
const RATE_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'RATE_LIMIT_EXCEEDED']);
const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'insufficientScopes']);
const DISABLED_REASONS = new Set(['accessNotConfigured', 'SERVICE_DISABLED', 'API_DISABLED', 'appNotAuthorizedToFile', 'domainPolicy']);
const AUTH_REASONS = new Set(['authError', 'invalid_token', 'invalid_grant', 'unauthorized_client', 'ACCESS_TOKEN_EXPIRED', 'CREDENTIALS_MISSING']);
const SAFE_REASON = /^[A-Za-z_]{1,64}$/;

/**
 * Classifies a Google API or OAuth error from its HTTP status and body.
 * Only Google's machine-readable reason is used and kept; free text is not
 * copied, so nothing a user or file name put there reaches the evidence.
 */
export function classifyGoogleError(status: number, body: unknown): GoogleErrorClass {
  const b = (body && typeof body === 'object' ? body : {}) as GoogleErrorBody;
  const reasons: string[] = [];
  if (typeof b.error === 'string') reasons.push(b.error); // OAuth endpoints: { error: 'invalid_grant' }
  else if (b.error && typeof b.error === 'object') {
    if (typeof b.error.status === 'string') reasons.push(b.error.status);
    for (const e of [...(b.error.errors ?? []), ...(b.error.details ?? [])]) if (e && typeof e.reason === 'string') reasons.push(e.reason);
  }
  const safe = reasons.filter((r) => SAFE_REASON.test(r));
  const pick = (set: Set<string>) => safe.find((r) => set.has(r));
  const out = (kind: GoogleErrorKind, reason?: string): GoogleErrorClass => (reason ? { kind, reason } : { kind });

  if (safe.includes('access_denied')) return out('consent_declined', 'access_denied');
  const auth = pick(AUTH_REASONS);
  if (status === 401 || auth) return out('auth_revoked', auth ?? safe[0]);
  const scope = pick(SCOPE_REASONS);
  if (scope) return out('scope_insufficient', scope);
  const quota = pick(QUOTA_REASONS);
  if (quota) return out('quota', quota);
  const rate = pick(RATE_REASONS);
  // A bare 429 / RESOURCE_EXHAUSTED is Google's per-minute limit: wait, do not count it as an exhausted quota.
  if (rate || status === 429) return out('rate_limit', rate ?? safe[0]);
  const disabled = pick(DISABLED_REASONS);
  if (disabled) return out('capability_unavailable', disabled);
  if (status === 404) return out('not_found', safe[0]);
  if (status === 403) return out('other', safe[0]);
  if (status >= 500) return out('unavailable', safe[0]);
  return out('other', safe[0]);
}

/**
 * Stable diagnostic kinds for Google Sheets/Drive API failures shown to the
 * owner (#76). Separate from `GoogleErrorKind` (smoke evidence) so that type
 * stays a subset of the provider error kinds.
 */
export type SheetsDiagnosticKind =
  | 'not_signed_in'
  | 'auth_revoked'
  | 'scope_insufficient'
  | 'api_disabled'
  | 'quota'
  | 'rate_limit'
  | 'protected_range'
  | 'permission_denied'
  | 'not_found'
  | 'bad_request'
  | 'unavailable'
  | 'other';

export interface SheetsDiagnostic {
  kind: SheetsDiagnosticKind;
  /** Google's machine reason (validated token), never its free text. */
  reason?: string;
  /** A fixed message: no Google free text, sheet titles, ranges, IDs or tokens. */
  message: string;
}

const API_DISABLED_REASONS = new Set(['accessNotConfigured', 'SERVICE_DISABLED', 'API_DISABLED']);
// Google reports an edit of a protected range only in its free text (400 or 403, no machine reason).
const PROTECTED_TEXT = /protected (cell|range|sheet)|cell or object (that )?is protected|trying to edit a protected/i;

/** Fixed, redacted owner-facing text for each kind. */
export function sheetsDiagnosticMessage(kind: SheetsDiagnosticKind, retryAfterSec?: number): string {
  switch (kind) {
    case 'not_signed_in':
      return 'Connect your Google account (Data tab).';
    case 'auth_revoked':
      return 'Google rejected the sign-in. Reconnect Google (Data tab).';
    case 'scope_insufficient':
      return 'Google access does not include your spreadsheets. Disconnect and reconnect Google (Data tab) and allow spreadsheet access.';
    case 'api_disabled':
      return 'The Google Sheets API is not enabled for the Google Cloud project of this sign-in. Enable it in the Google Cloud console, then try again.';
    case 'quota':
      return 'The Google Sheets quota is used up. Try again later.';
    case 'rate_limit':
      return retryAfterSec && retryAfterSec > 0
        ? `Google Sheets is limiting requests. Wait about ${Math.ceil(retryAfterSec)} seconds, then try again.`
        : 'Google Sheets is limiting requests. Wait a minute, then try again.';
    case 'protected_range':
      return 'Part of this worksheet is protected. Ask the spreadsheet owner for edit access to those cells or to remove the protection.';
    case 'permission_denied':
      return 'Google denied access to this spreadsheet. Ask its owner to share it with you (edit access is needed to write).';
    case 'not_found':
      return 'Spreadsheet not found, or you do not have access to it.';
    case 'bad_request':
      return 'Google rejected the request (the worksheet may have been renamed, deleted or resized). Open the worksheet again and retry.';
    case 'unavailable':
      return 'Google Sheets is temporarily unavailable. Try again later.';
    case 'other':
      return 'Google Sheets returned an unexpected error. Try again later.';
  }
}

/**
 * Turns a Google API error response into a stable, redacted diagnostic.
 * Free text is only matched (protected ranges), never copied.
 */
export function diagnoseSheetsError(status: number, body: unknown, retryAfterSec?: number): SheetsDiagnostic {
  const cls = classifyGoogleError(status, body);
  const b = (body && typeof body === 'object' ? body : {}) as GoogleErrorBody;
  const text = b.error && typeof b.error === 'object' && typeof b.error.message === 'string' ? b.error.message : '';
  const kind = ((): SheetsDiagnosticKind => {
    if (status === 401 || cls.kind === 'auth_revoked') return 'auth_revoked';
    if (cls.kind === 'scope_insufficient') return 'scope_insufficient';
    if (cls.kind === 'capability_unavailable') return API_DISABLED_REASONS.has(cls.reason ?? '') ? 'api_disabled' : 'permission_denied';
    if (cls.kind === 'quota') return 'quota';
    if (cls.kind === 'rate_limit') return 'rate_limit';
    if ((status === 400 || status === 403) && PROTECTED_TEXT.test(text)) return 'protected_range';
    if (status === 403) return 'permission_denied';
    if (status === 404) return 'not_found';
    if (status >= 500) return 'unavailable';
    if (status >= 400 && status < 500) return 'bad_request';
    return 'other';
  })();
  return { kind, ...(cls.reason && { reason: cls.reason }), message: sheetsDiagnosticMessage(kind, kind === 'rate_limit' ? retryAfterSec : undefined) };
}
