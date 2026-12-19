/**
 * LinkedIn profile URL validation and normalization (#71).
 *
 * The result is only ever shown to the owner as a link they click
 * themselves; the extension never navigates to it, reads it or clicks
 * anything on it (manual-only policy, docs/SECURITY.md).
 */
import { isLinkedInUrl } from '../jobs/rows';

export type ProfileUrlResult = { ok: true; url: string; slug: string } | { ok: false; reason: string };

const SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{1,99}$/u;

/**
 * Normalizes a public profile link to `https://www.linkedin.com/in/<slug>`:
 * https only, `www.` host, lowercase slug, no query (tracking parameters),
 * fragment, trailing segments (`/overlay/contact-info`, `/details/...`) or
 * trailing slash. Company pages, search results, posts, credentials in the
 * URL, ports and non-http(s) schemes are rejected.
 */
export function normalizeProfileUrl(input: string): ProfileUrlResult {
  let s = input.trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (s.length > 2_048) return { ok: false, reason: 'too long' };
  if (/^(www\.|[a-z]{2,3}\.)?linkedin\.com\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'not an http(s) link' };
  if (!isLinkedInUrl(u.href)) return { ok: false, reason: 'not a linkedin.com link' };
  if (u.username || u.password) return { ok: false, reason: 'credentials in URL' };
  if (u.port) return { ok: false, reason: 'unexpected port' };
  const m = u.pathname.match(/^\/in\/([^/]+)(\/.*)?$/);
  if (!m) return { ok: false, reason: 'not a profile link (/in/<name>)' };
  let slug: string;
  try {
    slug = decodeURIComponent(m[1]!).normalize('NFC').toLowerCase();
  } catch {
    return { ok: false, reason: 'malformed profile name' };
  }
  if (!SLUG_RE.test(slug)) return { ok: false, reason: 'malformed profile name' };
  return { ok: true, url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}`, slug };
}

/** Picks the profile link of a CRM cell: its hyperlink target first, then its text. */
export function profileUrlFromCell(cell: { value: string; link?: string } | undefined): ProfileUrlResult {
  if (!cell) return { ok: false, reason: 'empty' };
  if (cell.link) {
    const r = normalizeProfileUrl(cell.link);
    if (r.ok) return r;
  }
  return normalizeProfileUrl(cell.value);
}

/**
 * Picks the link of a multi-link cell (#76): the first candidate that is a
 * valid LinkedIn profile link, otherwise the first candidate. Order is the
 * cell's own order (cell hyperlink, rich-text runs, chips, cell format).
 */
export function pickProfileLink(candidates: readonly string[] | undefined): string | undefined {
  if (!candidates?.length) return undefined;
  return candidates.find((u) => normalizeProfileUrl(u).ok) ?? candidates[0];
}
