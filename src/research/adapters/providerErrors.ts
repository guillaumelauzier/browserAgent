/**
 * Typed classification of research provider errors (#5).
 *
 * Turns the raw HTTP reply of an OpenAI-compatible provider into a stable
 * kind (revoked key, quota, rate limit, unavailable capability, ...) that
 * smoke evidence records and tests compare, and states which adapter
 * outcome each kind must produce. Pure: no network, no secrets kept; only a
 * provider's machine-readable error code is retained, never its free text.
 */
import type { GoogleErrorKind } from '../../integrations/google-sheets/oauthVerification';
import type { DispatchOutcome } from '../types';

export type ProviderErrorKind =
  | 'auth_revoked'
  | 'scope_insufficient'
  | 'quota'
  | 'rate_limit'
  | 'capability_unavailable'
  | 'not_found'
  | 'consent_declined'
  | 'redirect'
  | 'uncertain'
  | 'unavailable'
  | 'other';

export const PROVIDER_ERROR_KINDS: readonly ProviderErrorKind[] = [
  'auth_revoked',
  'scope_insufficient',
  'quota',
  'rate_limit',
  'capability_unavailable',
  'not_found',
  'consent_declined',
  'redirect',
  'uncertain',
  'unavailable',
  'other',
];

// Every Google error kind is a provider error kind (compile-time check).
const _googleKindsAreProviderKinds: ProviderErrorKind = '' as GoogleErrorKind;
void _googleKindsAreProviderKinds;

export interface ProviderErrorClass {
  kind: ProviderErrorKind;
  httpStatus: number;
  /** The provider's machine error code or type (e.g. `insufficient_quota`), when it is a safe token. */
  code?: string;
}

const SAFE_CODE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const QUOTA_TEXT = /insufficient_quota|quota|billing/i;
const CAPABILITY_CODES = /^(model_not_found|unsupported_model|invalid_model|model_not_available|unsupported_parameter|feature_not_available)$/i;
const CAPABILITY_TEXT = /\bmodel\b.*\b(not found|does not exist|not supported|not available|unavailable|invalid)\b|\b(invalid|unknown|unsupported) model\b/i;

function errorCode(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { error?: { code?: unknown; type?: unknown; status?: unknown } | string };
    if (typeof j.error === 'string') return SAFE_CODE.test(j.error) ? j.error : undefined;
    for (const c of [j.error?.code, j.error?.type, j.error?.status]) if (typeof c === 'string' && SAFE_CODE.test(c)) return c;
  } catch {
    /* not JSON */
  }
  return undefined;
}

/**
 * Classifies a non-2xx reply. The order mirrors ApiAdapter so the kind
 * recorded as evidence matches what the adapter told the user: a refused
 * key first, then quota or billing (which may arrive as 429), then rate
 * limiting, then an unsupported model or feature.
 */
export function classifyProviderHttp(status: number, bodyText: string): ProviderErrorClass {
  const code = errorCode(bodyText);
  const out = (kind: ProviderErrorKind): ProviderErrorClass => (code ? { kind, httpStatus: status, code } : { kind, httpStatus: status });
  if (status >= 300 && status < 400) return out('redirect');
  if (status === 401 || status === 403) return out('auth_revoked');
  if (status === 402 || QUOTA_TEXT.test(bodyText)) return out('quota');
  if (status === 429 || status === 503) return out('rate_limit');
  if (status === 502 || status === 504) return out('uncertain');
  if ((code && CAPABILITY_CODES.test(code)) || ((status === 400 || status === 404 || status === 422) && CAPABILITY_TEXT.test(bodyText))) return out('capability_unavailable');
  if (status === 404) return out('not_found');
  if (status >= 500) return out('unavailable');
  return out('other');
}

/**
 * The adapter outcome each provider error must produce: a revoked key or
 * exhausted quota stops for the user; rate limits fail retryably (after the
 * adapter's bounded 429/503 retries); a possibly processed request is
 * `uncertain` and never re-sent. Regression oracle for ApiAdapter.
 */
export const EXPECTED_DISPATCH: Record<ProviderErrorKind, readonly DispatchOutcome['status'][]> = {
  auth_revoked: ['needs_user'],
  scope_insufficient: ['needs_user', 'failed'],
  quota: ['needs_user'],
  rate_limit: ['failed'],
  capability_unavailable: ['failed'],
  not_found: ['failed'],
  consent_declined: ['needs_user'],
  redirect: ['failed'],
  uncertain: ['uncertain'],
  unavailable: ['failed'],
  other: ['failed'],
};

/** Whether an adapter outcome is the one the classified error requires (and, for failures, its retryability). */
export function outcomeMatchesKind(kind: ProviderErrorKind, outcome: DispatchOutcome): boolean {
  if (!EXPECTED_DISPATCH[kind].includes(outcome.status)) return false;
  if (outcome.status !== 'failed') return true;
  if (kind === 'rate_limit' || kind === 'unavailable') return outcome.retryable;
  if (kind === 'capability_unavailable' || kind === 'redirect' || kind === 'not_found') return !outcome.retryable;
  return true;
}
