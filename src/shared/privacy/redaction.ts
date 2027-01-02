/**
 * Private-data redaction (#44). Pure, dependency-free helpers shared by the
 * logger (every record), diagnostics and the orchestration privacy module.
 *
 * Private: conversation URLs on ChatGPT, Perplexity, Gemini, Grok, DeepSeek and Claude, Google Drive
 * and Docs/Sheets URLs, Sheets and Drive REST API URLs that name a document,
 * LinkedIn profile links, Drive-like ids next to a folder/file/spreadsheet key,
 * and prompt or configuration values under private-looking keys. Conversation
 * URLs configured on a `custom` platform are masked by value
 * ({@link rememberConfiguredUrl}). Contact data
 * (emails, phone numbers) is masked by {@link redactContactData} where asked. A redacted
 * value names only the kind of data (`[private:chatgpt-conversation]`), never
 * a hash or a part of the identifier.
 */

export type PrivateKind =
  | 'chatgpt-conversation'
  | 'chatgpt-project'
  | 'chatgpt-url'
  | 'perplexity-conversation'
  | 'perplexity-url'
  | 'gemini-conversation'
  | 'gemini-url'
  | 'grok-conversation'
  | 'grok-url'
  | 'deepseek-conversation'
  | 'deepseek-url'
  | 'claude-conversation'
  | 'claude-url'
  | 'drive-folder'
  | 'drive-file'
  | 'google-document'
  | 'google-spreadsheet'
  | 'google-presentation'
  | 'google-docs-url'
  | 'drive-id'
  | 'linkedin-profile'
  | 'sheets-api'
  | 'drive-api'
  | 'configured-url';

const HOST_RE = String.raw`(?:chatgpt\.com|chat\.openai\.com|perplexity\.ai|gemini\.google\.com|grok\.com|x\.com|deepseek\.com|claude\.ai|drive\.google\.com|docs\.google\.com|linkedin\.com|sheets\.googleapis\.com|googleapis\.com)`;
/**
 * A separator as it is written in an address, or as it looks once the address was put inside another
 * one or inside JSON text: `/`, `\/`, `%2F`, `%252F`. A link in a redirect parameter or in a logged
 * request body is the same private link.
 */
const SLASH = String.raw`(?:\\*\/|%(?:25)*2F)`;
const COLON = String.raw`(?::|%(?:25)*3A)`;
/** A private-host URL, with or without scheme/subdomain; the path is optional (a bare origin is not private). */
const PRIVATE_URL_RE = new RegExp(String.raw`(?:https?${COLON}${SLASH}{2})?(?:[a-z0-9-]+\.)*${HOST_RE}\.?(?:${COLON}\d+)?(${SLASH}[^\s"'<>\`)\]]*)?`, 'gi');
/** Sentence punctuation, or the backslash of an escaped quote, after a link: not part of it. */
const TAIL_RE = /[.,;:!?\\]+$/;
/** An address as `classifyPrivateUrl` reads it: escaped and percent-encoded separators written plainly. */
const plainUrl = (url: string) =>
  url.replace(/\\+\//g, '/').replace(/%(?:25)*(2F|3A|3F|3D|26|23)/gi, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
/** A Drive-like id after a folder/file/spreadsheet key: `folderId=1AbC…`, `"registerSpreadsheetId": "…"`, also in escaped or encoded text. */
const DRIVE_ID_RE = /\b((?:drive[_-]?)?(?:folder|file|spreadsheet|sheet|document|doc|register[_-]?spreadsheet|library[_-]?folder)[_-]?ids?)((?:\\*["'])?\s*(?:[:=]|%(?:25)*3[AD])\s*(?:\\*["'])?)([A-Za-z0-9_-]{10,200})/gi;

/**
 * Conversation addresses the owner configured on a `custom` platform (#44 C1).
 * Any https host is allowed there, so no pattern can recognise them; they are
 * masked by value instead. Held in this process's memory only, filled by
 * SessionRegistry whenever it reads or saves sessions. Addresses are only
 * added: a replaced or deleted one is still private.
 */
const configuredUrls = new Set<string>();
let configuredRe: RegExp | undefined;

/** Masks `url` in every redacted text from now on. A bare origin or an unparsable value is ignored. */
export function rememberConfiguredUrl(url: string | undefined): void {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    return;
  }
  const path = u.pathname.replace(/\/+$/, '');
  // Without a path, the query or fragment is what names the conversation.
  const rest = path || (u.search || u.hash ? `/${u.search}${u.hash}` : '');
  if (!u.host || !rest || configuredUrls.has(u.host + rest)) return;
  configuredUrls.add(u.host + rest);
  const encoded = (c: string) => `(?:${c === '/' ? String.raw`\\*\/` : `\\${c}`}|%(?:25)*${c.charCodeAt(0).toString(16)})`;
  const alternatives = [...configuredUrls]
    .sort((a, b) => b.length - a.length)
    .map((s) => {
      const host = s.slice(0, s.indexOf('/'));
      const escape = (t: string) => t.replace(/[.*+^${}()|[\]\\]/g, '\\$&').replace(/[/?#=&:]/g, encoded);
      const [, name, port] = /^(.*?)(:\d+)?$/.exec(host)!; // the optional dot of "chat.example.:8443" is before the port
      return `${escape(name!)}\\.?${escape((port ?? '') + s.slice(host.length))}`;
    });
  // A whole address: not a longer host before it, nor a longer path segment after it.
  configuredRe = new RegExp(String.raw`(?:https?${COLON}${SLASH}{2})?(?:(?<=%(?:25)*2F)|(?<![A-Za-z0-9.-]))(?:${alternatives.join('|')})(?![A-Za-z0-9_~-]|%(?!(?:25)*(?:2F|3F|23|26)))(?:(?:[/?#&%]|\\+\/)[^\s"'<>\`)\]]*)?`, 'gi');
}

/** Forgets every configured address (tests). */
export function forgetConfiguredUrls(): void {
  configuredUrls.clear();
  configuredRe = undefined;
}

function hostOf(match: string): string {
  const noScheme = match.replace(/^https?:\/\//i, '');
  return noScheme.split(/[/:?#]/)[0]!.toLowerCase();
}

/** The kind of private URL, or undefined when the URL carries no private identifier (a bare origin). */
export function classifyPrivateUrl(written: string): PrivateKind | undefined {
  const url = plainUrl(written);
  const authority = hostOf(url);
  const host = authority.replace(/\.$/, ''); // "chatgpt.com." is the same host
  const path = url.replace(/^https?:\/\//i, '').slice(authority.length).replace(/^:\d+/, '');
  if (!path || path === '/' || /^\/?[?#]?$/.test(path)) return undefined;
  const has = (re: RegExp) => re.test(path);
  if (host.endsWith('chatgpt.com') || host.endsWith('chat.openai.com')) {
    if (has(/\/c\/[A-Za-z0-9_-]/)) return 'chatgpt-conversation';
    if (has(/^\/g\/[A-Za-z0-9_-]/)) return 'chatgpt-project';
    return 'chatgpt-url';
  }
  if (host.endsWith('perplexity.ai')) return has(/^\/search\/[A-Za-z0-9_-]/) ? 'perplexity-conversation' : 'perplexity-url';
  if (host.endsWith('gemini.google.com')) return has(/\/(?:app|gem)\/[A-Za-z0-9_-]/) ? 'gemini-conversation' : 'gemini-url';
  // Grok and DeepSeek are research platforms too (src/research/platforms.ts); Claude chats are provider conversations (#44 audit).
  if (host === 'grok.com' || host.endsWith('.grok.com')) return has(/^\/(?:c|chat|share)\/[A-Za-z0-9_-]/) ? 'grok-conversation' : 'grok-url';
  // On x.com only the Grok pages are private; the conversation id is a query parameter.
  if (host === 'x.com' || host === 'www.x.com') {
    if (!/^\/i\/grok(?:[/?#]|$)/.test(path)) return undefined;
    return /[?&]conversation=[A-Za-z0-9_-]/.test(path) || has(/^\/i\/grok\/share\//) ? 'grok-conversation' : 'grok-url';
  }
  if (host === 'deepseek.com' || host.endsWith('.deepseek.com')) {
    if (host !== 'chat.deepseek.com') return undefined;
    return has(/\/(?:chat\/)?s\/[A-Za-z0-9_-]|^\/share\/[A-Za-z0-9_-]/) ? 'deepseek-conversation' : 'deepseek-url';
  }
  if (host === 'claude.ai' || host.endsWith('.claude.ai')) return has(/^\/(?:chat|share|project)\/[A-Za-z0-9_-]/) ? 'claude-conversation' : 'claude-url';
  if (host.endsWith('drive.google.com')) return has(/\/folders\//) ? 'drive-folder' : 'drive-file';
  if (host.endsWith('docs.google.com')) {
    if (has(/^\/(?:u\/\d+\/)?document\//)) return 'google-document';
    if (has(/^\/(?:u\/\d+\/)?spreadsheets\//)) return 'google-spreadsheet';
    if (has(/^\/(?:u\/\d+\/)?presentation\//)) return 'google-presentation';
    return 'google-docs-url';
  }
  // Profile links only: company pages, jobs and bare origins are not personal data.
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return has(/^\/(?:in|pub)\/[^/?#\s]/) ? 'linkedin-profile' : undefined;
  // REST API URLs that name a document (#44 G4). Other googleapis.com paths (OAuth, userinfo) are kept.
  if (host === 'sheets.googleapis.com') return has(/^\/v\d+\/spreadsheets\/[A-Za-z0-9_-]/) ? 'sheets-api' : undefined;
  if (host === 'www.googleapis.com' || host === 'googleapis.com') return has(/^\/(?:upload\/)?drive\/v\d+\/files\/[A-Za-z0-9_-]/) ? 'drive-api' : undefined;
  return undefined;
}

/** Replaces private URLs and Drive-like ids in free text with `[private:<kind>]`. Other text is kept. */
export function redactPrivate(text: string): string {
  if (!text) return text;
  const known = configuredRe ? text.replace(configuredRe, (m) => `[private:configured-url]${TAIL_RE.exec(m)?.[0] ?? ''}`) : text;
  const out = known.replace(PRIVATE_URL_RE, (match: string) => {
    const tail = TAIL_RE.exec(match)?.[0] ?? '';
    const url = match.slice(0, match.length - tail.length);
    const kind = classifyPrivateUrl(url);
    return kind ? `[private:${kind}]${tail}` : match;
  });
  return out.replace(DRIVE_ID_RE, (_m: string, key: string, sep: string) => `${key}${sep}[private:drive-id]`);
}

/** An email address, optionally as a `mailto:` link. Shared with src/crm/redact.ts. */
export const EMAIL_RE = /(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** A phone-number-shaped run of digits. Shared with src/crm/redact.ts, which applies it as it is. */
export const PHONE_RE = /(?:tel:)?\+?\d[\d\s().-]{5,}\d/g;

/** Digit runs that look like a phone number but are dates, times, IP addresses or versions. */
const NOT_A_PHONE = /^(?:\d{4}-\d{2}-\d{2}(?:[T\s].*)?|\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+){1,3})$/;

/**
 * Masks emails as `[email]` and phone numbers as `[phone]` in free text
 * (#44 G2). Used by the logger. Dates, times, IP addresses, version numbers
 * and runs of fewer than 7 digits are kept, so diagnostics stay readable.
 */
export function redactContactData(text: string): string {
  if (!text) return text;
  return text.replace(EMAIL_RE, '[email]').replace(PHONE_RE, (m: string, at: number, all: string) => {
    // Digits inside a word (an id, a token, a hash) are not a phone number.
    if (/[A-Za-z0-9_-]/.test(all.charAt(at - 1)) || /[A-Za-z_]/.test(all.charAt(at + m.length))) return m;
    const bare = m.replace(/^tel:/, '');
    if (NOT_A_PHONE.test(bare.trim())) return m;
    return (bare.match(/\d/g)?.length ?? 0) >= 7 ? '[phone]' : m;
  });
}

/**
 * Keys whose values are private configuration or prompt content. Compared on
 * the key lower-cased with `-`/`_` removed: `conversationUrl`, `coordinator_url`,
 * `masterPrompt`, `folderId`, `registerSpreadsheetId`, `libraryFolderIds`, …
 */
export const PRIVATE_KEY_RE = /(url|uri|href|link|prompt|instructions|conversation|coordinator|researchers|folderid|spreadsheetid|fileid|registerrange|drive|transcript|reply|answer|^text$|^body$)/;
const normKey = (k: string) => k.toLowerCase().replace(/[-_]/g, '');
export const isPrivateKey = (k: string) => PRIVATE_KEY_RE.test(normKey(k));

export const PRIVATE_PLACEHOLDER = '[private]';
export const SECRET_PLACEHOLDER = '[redacted]';

export interface RedactOptions {
  /** Keys whose values are secrets (replaced by `[redacted]`), checked before private keys. */
  secretKeys?: RegExp;
  /** Extra scrubbing for every string (e.g. bearer tokens); runs after URL redaction. */
  scrub?: (s: string) => string;
  /** Depth past which values are replaced by `[truncated]`. Default 8. */
  maxDepth?: number;
  /** Also mask emails and phone numbers in every string ({@link redactContactData}). */
  contactData?: boolean;
}

/**
 * Deep redaction of structured data (log data, diagnostics). Values under
 * private keys become `[private]`, secret keys `[redacted]`, every other string
 * goes through {@link redactPrivate}. Arrays and nested objects are walked;
 * cycles become `[circular]`. The input is never modified.
 */
export function redactValue<T>(value: T, opts: RedactOptions = {}): T {
  const maxDepth = opts.maxDepth ?? 8;
  const seen = new WeakSet<object>();
  // Contact data last: secrets are scrubbed whole before their digits could read as a phone number.
  const scrubbed = (s: string) => (opts.scrub ? opts.scrub(redactPrivate(s)) : redactPrivate(s));
  const str = (s: string) => (opts.contactData ? redactContactData(scrubbed(s)) : scrubbed(s));
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return str(v);
    if (!v || typeof v !== 'object') return v;
    if (depth >= maxDepth) return '[truncated]';
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    if (v instanceof Error) return { name: v.name, message: str(v.message) };
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (opts.secretKeys?.test(k)) out[k] = SECRET_PLACEHOLDER;
      else if (isPrivateKey(k) && x !== undefined && x !== null && typeof x !== 'boolean' && typeof x !== 'number') out[k] = PRIVATE_PLACEHOLDER;
      else out[k] = walk(x, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}

export interface PrivateLeak {
  kind: PrivateKind | 'canary';
  /** Offset of the match in the text. */
  index: number;
  /** A preview that does not reveal the identifier. */
  preview: string;
}

/**
 * Private URLs and Drive-like ids in `text`, plus every occurrence of an exact
 * `canary` string. For tests and pre-export checks; the preview never contains
 * the identifier.
 */
export function findPrivateLeaks(text: string, canaries: readonly string[] = []): PrivateLeak[] {
  const out: PrivateLeak[] = [];
  for (const m of text.matchAll(PRIVATE_URL_RE)) {
    const kind = classifyPrivateUrl(m[0].replace(TAIL_RE, ''));
    if (kind) out.push({ kind, index: m.index ?? 0, preview: `[private:${kind}]` });
  }
  if (configuredRe) for (const m of text.matchAll(configuredRe)) out.push({ kind: 'configured-url', index: m.index ?? 0, preview: '[private:configured-url]' });
  for (const m of text.matchAll(DRIVE_ID_RE)) out.push({ kind: 'drive-id', index: m.index ?? 0, preview: `${m[1]}=[private:drive-id]` });
  for (const c of canaries) {
    if (!c) continue;
    for (let i = text.indexOf(c); i >= 0; i = text.indexOf(c, i + 1)) out.push({ kind: 'canary', index: i, preview: '[canary]' });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Scheme and host of a URL (`https://chat.example.test`), without path, query,
 * fragment or credentials (#144): what diagnostics may say about a page.
 * `[invalid-url]` for anything that does not parse or has no host.
 */
export function originOnly(url: string | undefined | null): string {
  if (!url) return '[invalid-url]';
  try {
    const u = new URL(url);
    if (!u.host) return '[invalid-url]';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '[invalid-url]';
  }
}

const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]]+/gi;
const ELEMENT_REF_RE = /\b(?:f\d+:)?e\d+\b/g;

/**
 * Text for a diagnostics line or export (#144): URLs reduced to their origin
 * and element references (`e12`, `f3:e40`) replaced by "an element", so a
 * message neither reveals a page path nor invites the owner to resolve an
 * internal reference. Private URLs are redacted first.
 */
export function withoutRefsAndPaths(text: string): string {
  return redactPrivate(text)
    .replace(URL_IN_TEXT_RE, (m) => {
      const tail = /[.,;:!?]+$/.exec(m)?.[0] ?? '';
      return originOnly(m.slice(0, m.length - tail.length)) + tail;
    })
    .replace(ELEMENT_REF_RE, 'an element');
}
