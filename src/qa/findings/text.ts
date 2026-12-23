/**
 * Redaction of untrusted text and page addresses for QA findings (#354).
 *
 * Builds on the shared detectors (src/shared/privacy/redaction.ts and
 * src/security/credentials.ts) and adds only what they leave: findings may be
 * published, so dotted phone numbers, addresses with a path, query strings and
 * opaque tokens go too. Losing some harmless text is accepted.
 */
import { scrubSecrets } from '../../security/credentials';
import { PHONE_RE, redactContactData, redactPrivate } from '../../shared/privacy/redaction';
import { stripInvisibleFormatting } from '../../shared/util/text';

export const WITHHELD_TEXT = '[withheld]';
export const UNKNOWN_ROUTE = '(unknown route)';
const CUSTOMER_DATA = '[customer-data]';

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const DATA_URI_RE = /\b(?:data|blob|javascript):[^\s"'<>]+/gi;
/** `host.tld/path` without a scheme. */
const BARE_LINK_RE = /(?<![\w./@-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/[^\s"'<>`]*/gi;
const LOCAL_PATH_RE = /(?:\/(?:Users|home)\/|\b[a-z]:\\)[^\s"'<>]+/gi;
const QUERY_RE = /\?[^\s"'<>=?]+=[^\s"'<>]*/g;
const FRAGMENT_RE = /#[^\s"'<>=#]+=[^\s"'<>]*/g;
const PATH_RE = /(^|[\s"'(=])(\/[\p{L}\p{N}_%~.:@/-]+)/gu;
/** Wider than the shared pattern: any script, and `user:password@host`. */
const AT_ADDRESS_RE = /[^\s@<>"'(),;]+@[^\s@<>"'(),;]+/g;
const NAMED_SECRET_RE = /\b(pass(?:word|code|wd)?|pwd|secret|otp|pin)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi;
/** Names that also occur in ordinary sentences: only `name=value`, or a value with a digit. */
const NAMED_TOKEN_RE = /\b((?:api|access)[-_]?key|token|session(?:[-_]?id)?|sid|auth)(["']?\s*(?:=\s*["']?|:\s*["']?(?=[^\s"',;]*\d)))[^\s"',;]+/gi;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization\s*[:=]\s*).+$/gi;
const COOKIE_RE = /\b((?:set-)?cookie\s*:\s*)[^\s=;]+=.*$/gi;
const TOKEN_RE = /[A-Za-z0-9_-]{16,}/g;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * "Basic information", "Token expiration": words, but the shared pattern reads
 * them as credentials, and hiding them would make different failures look the
 * same. A private-use character keeps the two words apart while it runs.
 */
const PLAIN_WORDS_RE = /\b(Basic|Token) (?=[a-z]{8,14}(?![\w.~+/=-]))/gi;
const HOLD = '\ue000';

const digits = (s: string) => s.match(/\d/g)?.length ?? 0;

/** An identifier or token of no known format, as opposed to a long readable name. */
function looksOpaque(token: string): boolean {
  if (UUID_RE.test(token)) return true;
  if (digits(token) >= 2 && /[a-z]/.test(token) && /[A-Z]/.test(token)) return true;
  return token.split(/[-_]/).some((part) => part.length >= 40 || (part.length >= 16 && digits(part) >= 2));
}

/** Plain single-line text: compatibility forms folded, invisible, bidi and control characters removed. */
function clean(text: string): string {
  return stripInvisibleFormatting(text.normalize('NFKC'))
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ue000-\uf8ff]+/g, ' ')
    // Arabic-Indic digits, so a phone number written with them is recognised.
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) & 0xf))
    .replace(/\s+/g, ' ')
    .trim();
}

const trailing = (s: string) => /[.,;:!?)\]]+$/.exec(s)?.[0] ?? '';

function maskOnce(text: string): string {
  return redactContactData(
    scrubSecrets(
      redactPrivate(text)
        .replace(URL_RE, (m) => {
          const tail = trailing(m);
          const route = routeTemplate(m.slice(0, m.length - tail.length));
          return `${route === UNKNOWN_ROUTE ? '[link]' : `[link ${route}]`}${tail}`;
        })
        .replace(DATA_URI_RE, '[data]')
        .replace(AT_ADDRESS_RE, '[email]')
        .replace(BARE_LINK_RE, '[link]')
        .replace(LOCAL_PATH_RE, '[path]')
        .replace(COOKIE_RE, '$1[redacted]')
        .replace(AUTH_HEADER_RE, '$1[redacted]')
        .replace(NAMED_SECRET_RE, '$1$2[redacted]')
        .replace(NAMED_TOKEN_RE, '$1$2[redacted]')
        .replace(PLAIN_WORDS_RE, `$1${HOLD}`),
    )
      .replaceAll(HOLD, ' ')
      .replace(QUERY_RE, '?[query]')
      .replace(FRAGMENT_RE, '#[fragment]')
      .replace(PATH_RE, (_m, before: string, path: string) => {
        const tail = trailing(path);
        return `${before}${routeTemplate(path.slice(0, path.length - tail.length))}${tail}`;
      }),
  )
    // The shared masker reads 415.555.0100 as a version and skips digits next to a letter.
    .replace(PHONE_RE, (m) => (digits(m) >= 10 && !/^(?:19|20)\d\d-\d\d-\d\d(?:\s\d{1,2})?$/.test(m) ? '[phone]' : m))
    .replace(TOKEN_RE, (m) => (looksOpaque(m) ? '[id]' : m));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/** Removes known private values from a text. */
export type ValueMask = (text: string) => string;

/**
 * Masks the given form values, whatever their case. With `words`, also the
 * single words of a value, so "Jane Roe" in a field hides "Welcome, Jane".
 */
export function valueMask(values: readonly string[], words: boolean): ValueMask {
  const parts = new Set<string>();
  for (const v of values) {
    const whole = clean(v);
    if (whole.length >= 2) parts.add(whole);
    const each = whole.split(/[\s,;]+/);
    if (words) for (const w of each) if (w.length >= 3 && (each.length <= 4 || /^\p{Lu}|\d|@/u.test(w))) parts.add(w);
  }
  if (!parts.size) return (t) => t;
  const alternatives = [...parts].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).map((p) => (p.length >= 4 ? escapeRe(p) : `(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`));
  const re = new RegExp(alternatives.join('|'), 'giu');
  return (t) => t.replace(re, CUSTOMER_DATA);
}

/** Longest secret worth expecting at the edge of a cut input. */
const EDGE = 200;

/**
 * Text that may be kept: cleaned, redacted and at most `max` characters.
 * Applying it again changes nothing, which is what the check on stored data
 * relies on; text that does not settle is withheld whole.
 */
export function redactText(input: unknown, max: number, mask: ValueMask = (t) => t): string {
  if (typeof input !== 'string') return '';
  // Page text can be huge. Cut the input first, but redact before the final cut:
  // half a secret would no longer be recognised.
  const cap = max * 4 + EDGE;
  let text = maskOnce(clean(input.slice(0, cap)));
  if (input.length > cap) text = text.slice(0, -EDGE) || WITHHELD_TEXT;
  text = mask(text);
  for (let i = 0; i < 5; i++) {
    let next = maskOnce(clean(text));
    if (next.length > max) next = `${next.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…`;
    if (next === text) return text;
    text = next;
  }
  return WITHHELD_TEXT;
}

/** Path words whose next segment names one record: a product, a person, an invitation. */
const COLLECTIONS = new Set(
  ('product item article post blog news event story category tag collection user customer client account profile member people person team author artist artwork ' +
    'order invoice booking ticket message thread conversation project document file video photo image gallery listing job company invite invitation reset share verify confirm token unsubscribe')
    .split(' ')
    .flatMap((w) => [w, `${w}s`, w.replace(/y$/, 'ies')]),
);
/** Segments that are pages of their own even under a collection. */
const PAGES = new Set('new create add edit delete search settings login logout signup register password all list archive latest popular overview preview about help checkout cart security billing index success error'.split(' '));

const MAX_SEGMENTS = 12;

function concreteSegment(seg: string, previous: string | undefined): boolean {
  // Letters, digits and simple separators only; an existing parameter (`:id`, `[slug]`) is not.
  if (!/^[\p{L}\p{N}._~-]+$/u.test(seg)) return true;
  if (/^\d+(?:\.\w+)?$/.test(seg) || /\d{3,}/.test(seg)) return true;
  if (/^[0-9a-f]{8,}$/i.test(seg) && /\d/.test(seg)) return true;
  if (seg.length > 60 || (seg.length >= 16 && looksOpaque(seg)) || scrubSecrets(seg) !== seg) return true;
  return previous !== undefined && COLLECTIONS.has(previous.toLowerCase()) && !PAGES.has(seg.toLowerCase());
}

/**
 * The route a page address belongs to: `/product/1?ref=x` and `/product/2` are
 * both `/product/:id`. Host, credentials, query and fragment are dropped. A
 * segment is replaced only when it looks like an identifier or follows a word
 * for a kind of record; other segments are kept, so two real pages stay two.
 */
export function routeTemplate(address: unknown, mask: ValueMask = (t) => t): string {
  if (typeof address !== 'string' || address.length > 4000 || redactPrivate(address) !== address) return UNKNOWN_ROUTE;
  let path: string;
  try {
    const u = new URL(address, 'https://example.invalid');
    if (!/^https?:$/.test(u.protocol) || !/^(?:https?:\/\/|\/(?!\/))/i.test(address)) return UNKNOWN_ROUTE;
    path = decodeURIComponent(u.pathname);
  } catch {
    return UNKNOWN_ROUTE;
  }
  const segments = clean(path).split('/').filter(Boolean).slice(0, MAX_SEGMENTS);
  const out = segments.map((seg, i) => {
    const words = seg.replace(/[-_.]+/g, ' ');
    return concreteSegment(seg, segments[i - 1]) || mask(seg) !== seg || mask(words) !== words ? ':id' : seg;
  });
  return `/${out.join('/')}`;
}
