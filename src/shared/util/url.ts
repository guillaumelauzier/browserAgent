/** URL helpers shared by policy, navigation and UI. */

const RESTRICTED_SCHEMES = ['chrome:', 'chrome-extension:', 'edge:', 'about:', 'view-source:', 'devtools:', 'chrome-search:', 'chrome-untrusted:', 'data:', 'javascript:', 'file:'];
const RESTRICTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];

export function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Normalises user input into an absolute http(s) URL.
 * "example.com" → "https://example.com/". Returns null for unsupported input.
 */
export function normalizeNavigableUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  const looksLikeHostPort = /^[^/\s:]+:\d+(\/|$)/.test(trimmed);
  const candidate = hasScheme && !looksLikeHostPort ? trimmed : `https://${trimmed}`;
  const u = parseUrl(candidate);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
  return u.toString();
}

/** Pages extensions cannot (or must not) script. */
export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return true;
  const u = parseUrl(url);
  if (!u) return true;
  if (RESTRICTED_SCHEMES.includes(u.protocol)) return true;
  const host = u.hostname.replace(/\.$/, ''); // "chromewebstore.google.com." is the same site
  if (RESTRICTED_HOSTS.includes(host) && (host !== 'chrome.google.com' || u.pathname.startsWith('/webstore'))) return true;
  return false;
}

export function originOf(url: string | undefined): string | undefined {
  const u = url ? parseUrl(url) : null;
  return u && (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : undefined;
}

export function hostnameOf(url: string | undefined): string | undefined {
  const u = url ? parseUrl(url) : null;
  return u?.hostname || undefined;
}

/** Match pattern for chrome.permissions covering an origin, e.g. "https://example.com/*". */
export function originPermissionPattern(url: string): string | null {
  const u = parseUrl(url);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
  return `${u.protocol}//${u.hostname}/*`;
}

/**
 * Domain pattern matching.
 *  "example.com"   matches example.com and any subdomain.
 *  "*.example.com" matches subdomains only.
 */
export function domainMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  let p = pattern.trim().toLowerCase();
  if (!p) return false;
  // tolerate users pasting URLs
  const asUrl = /^[a-z]+:\/\//.test(p) ? parseUrl(p) : null;
  if (asUrl) p = asUrl.hostname;
  p = p.replace(/\/.*$/, '').replace(/\.$/, '');
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return host.endsWith(`.${base}`);
  }
  return host === p || host.endsWith(`.${p}`);
}
