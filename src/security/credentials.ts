/**
 * Credential origin binding (#26).
 *
 * A stored API key belongs to the origin it was entered for. It is attached
 * only to a request whose URL has exactly that origin, over https (or http to
 * this machine), and never follows a redirect: credentialed requests use
 * `redirect: 'manual'`, and a redirect is reported as a refusal. Text that may
 * echo a secret (provider error bodies, log values) is scrubbed first.
 *
 * Pure helpers: no chrome APIs, no network.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An API key with the origin it may be sent to. */
export interface BoundCredential {
  secret: string;
  origin: string;
}

export type EndpointCheck = { url: string; origin: string; secure: boolean } | { error: string };

/**
 * Validates an API base URL: http(s), a host, no credentials, query or
 * fragment. `secure` is true when a key may be sent to it (https, or http to
 * this machine). Trailing slashes are removed.
 */
export function checkEndpoint(raw: string): EndpointCheck {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: `"${raw.trim().slice(0, 100)}" is not a valid URL.` };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'The API base URL must start with https:// (or http:// for this machine).' };
  if (!u.hostname) return { error: 'The API base URL has no host.' };
  if (u.username || u.password) return { error: 'Put the API key in the key field, not in the URL.' };
  if (u.search || u.hash) return { error: 'The API base URL must not contain a query or fragment.' };
  return { url: u.toString().replace(/\/+$/, ''), origin: u.origin, secure: u.protocol === 'https:' || LOOPBACK.has(u.hostname) };
}

export function originOfUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

export type CredentialDecision = { send: true; secret: string } | { send: false; reason?: string };

/**
 * Whether `cred` may be attached to a request to `requestUrl`. No credential
 * is not an error (`reason` undefined); a credential that may not be sent is.
 */
export function credentialFor(cred: BoundCredential | undefined, requestUrl: string): CredentialDecision {
  if (!cred) return { send: false };
  const check = checkEndpoint(requestUrl.split('?')[0]!.split('#')[0]!);
  if ('error' in check) return { send: false, reason: check.error };
  if (check.origin !== cred.origin) return { send: false, reason: `The saved API key belongs to ${cred.origin}, not ${check.origin}. Enter the key for this address.` };
  if (!check.secure) return { send: false, reason: `API keys are sent only over https:// (or to this machine), not to ${check.origin}.` };
  return { send: true, secret: cred.secret };
}

/** Reads a stored key: `{ secret, origin }`, or a pre-#26 bare string bound to `legacyOrigin` when one is known. */
export function readStoredCredential(raw: unknown, legacyOrigin: string | undefined): BoundCredential | undefined {
  if (typeof raw === 'string') return raw && legacyOrigin ? { secret: raw, origin: legacyOrigin } : undefined;
  if (raw && typeof raw === 'object') {
    const { secret, origin } = raw as Partial<BoundCredential>;
    if (typeof secret === 'string' && secret && typeof origin === 'string' && origin) return { secret, origin };
  }
  return undefined;
}

/** A response that is a redirect the request did not follow (`redirect: 'manual'`). */
export function isRedirect(res: Pick<Response, 'type' | 'status'>): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

const TOKEN_PATTERNS: RegExp[] = [
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI-style keys
  /\bpplx-[A-Za-z0-9_-]{8,}/g, // Perplexity
  /\bxai-[A-Za-z0-9_-]{8,}/g, // xAI
  /\bya29\.[A-Za-z0-9._-]{8,}/g, // Google OAuth access tokens
  /\bAIza[A-Za-z0-9_-]{20,}/g, // Google API keys
  /\bGOCSPX-[A-Za-z0-9_-]{10,}/g, // Google OAuth client secrets
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens (personal, OAuth, user, server, refresh)
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g, // GitHub fine-grained personal access tokens
  /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, // AWS access key ids
  /\baws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+=]{30,}["']?/gi, // AWS secret keys in config text
  // A PEM private key block; without an END line everything after the header is removed.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bgsk_[A-Za-z0-9]{20,}/g, // Groq keys (#46 audit G1)
  /\bhf_[A-Za-z0-9]{20,}/g, // Hugging Face tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs (OAuth id_token, signed assertions)
  /\b1\/\/0[A-Za-z0-9_-]{20,}/g, // Google OAuth refresh tokens
  // Header lines and JSON/config fields that name a secret: `x-api-key: …`, `"api_key": "…"`, `client_secret=…`.
  /(\b(?:x-api-key|x-goog-api-key|api[-_]?key|client[-_]?secret|refresh[-_]?token|access[-_]?token|id[-_]?token|secret[-_]?key|password)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}["']?/gi,
  /([?&#](?:access_token|api_key|apikey|key|token|refresh_token|id_token|client_secret|code)=)[^&\s#]+/gi,
];

/**
 * Removes secrets from text that may be shown or logged: the given secrets
 * verbatim, then token-shaped strings (bearer values, known key prefixes,
 * token query parameters).
 */
export function scrubSecrets(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  for (const re of TOKEN_PATTERNS) out = out.replace(re, (_m: string, p1: unknown) => (typeof p1 === 'string' && /[?&#:=]/.test(p1) ? `${p1}[redacted]` : '[redacted]'));
  return out;
}
