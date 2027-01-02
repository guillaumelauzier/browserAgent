import type { LoopPlatform } from './types';

/**
 * Which conversation a URL points at. Two URLs are the same session only when
 * their platform and conversation key are equal: a redirect to a new chat, to
 * another account (`/u/1/`), to another GPT or project gives a different key.
 */
export interface ConversationIdentity {
  platform: LoopPlatform;
  key: string;
}

const MAX_URL = 2048;
const E2E = import.meta.env.MODE === 'e2e';
/** The e2e mock chat pages (tests/e2e/server.mjs). Never accepted in a production build. */
const fixturePort = E2E ? import.meta.env.VITE_BIA_E2E_FIXTURE_PORT ?? '4173' : '4173';
if (!/^[1-9]\d{0,4}$/.test(fixturePort) || Number(fixturePort) > 65535) throw new Error('Invalid synthetic fixture port');
export const E2E_ORIGIN = `http://127.0.0.1:${fixturePort}`;

const HOSTS: Record<LoopPlatform, string[]> = {
  chatgpt: ['chatgpt.com', 'chat.openai.com'],
  perplexity: ['www.perplexity.ai', 'perplexity.ai'],
  gemini: ['gemini.google.com'],
};

export const PLATFORM_ORIGINS: Record<LoopPlatform, string[]> = {
  chatgpt: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  perplexity: ['https://www.perplexity.ai/*', 'https://perplexity.ai/*'],
  gemini: ['https://gemini.google.com/*'],
};

const ID = '[A-Za-z0-9_-]{6,200}';
const PATTERNS: Record<LoopPlatform, { re: RegExp; key: (m: RegExpMatchArray) => string }[]> = {
  chatgpt: [
    // A conversation inside a custom GPT or a project: /g/<gpt or g-p-project>/c/<id>
    { re: new RegExp(`^/g/(${ID})/c/(${ID})/?$`), key: (m) => `g:${m[1]}/c:${m[2]}` },
    { re: new RegExp(`^/c/(${ID})/?$`), key: (m) => `c:${m[1]}` },
  ],
  perplexity: [
    { re: new RegExp(`^/search/(${ID})/?$`), key: (m) => `search:${m[1]}` },
    { re: new RegExp(`^/session/(${ID})/?$`), key: (m) => `session:${m[1]}` },
  ],
  gemini: [
    { re: new RegExp(`^(?:/u/(\\d{1,2}))?/app/(${ID})/?$`), key: (m) => `u${Number(m[1] ?? 0)}:app:${m[2]}` },
    { re: new RegExp(`^(?:/u/(\\d{1,2}))?/gem/(${ID})/(${ID})/?$`), key: (m) => `u${Number(m[1] ?? 0)}:gem:${m[2]}/${m[3]}` },
  ],
};

function parse(raw: string): URL | null {
  if (!raw || raw.length > MAX_URL) return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

/** The conversation a URL identifies, or undefined when it is not an existing conversation. */
export function conversationIdentity(raw: string | undefined): ConversationIdentity | undefined {
  const u = raw ? parse(raw) : null;
  if (!u || u.username || u.password) return undefined;
  if (E2E && u.origin === E2E_ORIGIN) {
    const m = u.pathname.match(new RegExp(`^/mock-chat/(chatgpt|perplexity|gemini)/c/(${ID})$`));
    return m ? { platform: m[1] as LoopPlatform, key: `mock:${m[2]}` } : undefined;
  }
  if (u.protocol !== 'https:' || u.port) return undefined;
  const host = u.hostname.toLowerCase();
  for (const platform of Object.keys(HOSTS) as LoopPlatform[]) {
    if (!HOSTS[platform].includes(host)) continue;
    for (const p of PATTERNS[platform]) {
      const m = u.pathname.match(p.re);
      if (m) return { platform, key: p.key(m) };
    }
    return undefined;
  }
  return undefined;
}

/**
 * The provider a page belongs to, from its address alone (any path, not only a
 * conversation), or undefined for other sites. Used for display and selection
 * in the tab control centre; it never grants anything by itself.
 */
export function providerOfUrl(raw: string | undefined): LoopPlatform | undefined {
  const u = raw ? parse(raw) : null;
  if (!u) return undefined;
  if (E2E && u.origin === E2E_ORIGIN) return u.pathname.match(/^\/mock-chat\/(chatgpt|perplexity|gemini)\//)?.[1] as LoopPlatform | undefined;
  if (u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase();
  return (Object.keys(HOSTS) as LoopPlatform[]).find((platform) => HOSTS[platform].includes(host));
}

export function sameConversation(a: string | undefined, b: string | undefined): boolean {
  const x = conversationIdentity(a);
  const y = conversationIdentity(b);
  return !!x && !!y && x.platform === y.platform && x.key === y.key;
}

/** Match the assigned conversation or the plain new-chat page of an approved ChatGPT rollover. */
export function matchesChatWritePage(platform: LoopPlatform, actual: string | undefined, expected: string): boolean {
  const target = conversationIdentity(expected);
  if (target) return target.platform === platform && sameConversation(actual, expected);
  if (platform !== 'chatgpt' || !actual) return false;
  const page = parse(actual);
  const bound = parse(expected);
  if (!page || !bound || page.username || page.password || bound.username || bound.password || page.origin !== bound.origin) return false;
  if (E2E && bound.origin === E2E_ORIGIN) return bound.pathname === '/mock-chat/chatgpt/new' && page.pathname === bound.pathname;
  return providerOfUrl(expected) === 'chatgpt' && !bound.port && bound.pathname === '/' && page.pathname === '/';
}

const PLATFORM_NAME: Record<LoopPlatform, string> = { chatgpt: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
const EXAMPLE: Record<LoopPlatform, string> = {
  chatgpt: 'https://chatgpt.com/c/…',
  perplexity: 'https://www.perplexity.ai/search/…',
  gemini: 'https://gemini.google.com/app/…',
};

/** Validates a configured conversation URL for a platform. Returns the normalised URL or an error. */
export function checkLoopConversationUrl(platform: LoopPlatform, raw: string): { url: string } | { error: string } {
  const id = conversationIdentity(raw);
  if (!id || id.platform !== platform) {
    return { error: `Paste the link of an existing ${PLATFORM_NAME[platform]} conversation (${EXAMPLE[platform]}). New-chat pages are not accepted.` };
  }
  const u = new URL(raw.trim());
  u.hash = '';
  return { url: u.toString() };
}

/* ------------------------------------------------------------------ */
/* Google Drive ids                                                    */
/* ------------------------------------------------------------------ */

const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com']);

/** A folder id from a Drive folder URL or a bare id. */
export function parseDriveFolder(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (DRIVE_ID.test(v)) return v;
  const u = parse(v);
  if (!u || u.protocol !== 'https:' || !DRIVE_HOSTS.has(u.hostname)) return undefined;
  const m = u.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,200})/);
  if (m) return m[1];
  const q = u.searchParams.get('id');
  return q && DRIVE_ID.test(q) ? q : undefined;
}

/** A file id from a Docs/Drive file URL or a bare id. Nothing is fetched. */
export function parseDriveFileId(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (DRIVE_ID.test(v)) return v;
  const u = parse(v);
  if (!u || u.protocol !== 'https:' || !DRIVE_HOSTS.has(u.hostname)) return undefined;
  const m = u.pathname.match(/\/(?:document|spreadsheets|presentation|file|drawings|forms)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,200})/);
  if (m) return m[1];
  const q = u.searchParams.get('id');
  return q && DRIVE_ID.test(q) ? q : undefined;
}

export const driveFolderUrl = (id: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
