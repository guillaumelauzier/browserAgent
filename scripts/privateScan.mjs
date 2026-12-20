// Pure scanner for private URLs and secrets in repository text (#44).
// Shared by scripts/scan-private-data.mjs (CI) and tests/unit/orchestration-privacy.test.ts.
// No dependencies, no I/O. A finding never carries the full match: only a redacted preview.

const ID = '[A-Za-z0-9_-]{6,200}';
const DRIVE_ID = '[A-Za-z0-9_-]{10,200}';

/** What counts as private: real-looking conversation/Drive URLs and common secret formats. */
export const PRIVATE_PATTERNS = [
  { kind: 'chatgpt-conversation', re: new RegExp(`(?:chatgpt\\.com|chat\\.openai\\.com)/(?:g/${ID}/)?c/(${ID})`, 'g') },
  { kind: 'chatgpt-project', re: new RegExp(`(?:chatgpt\\.com|chat\\.openai\\.com)/g/(g-p-${ID})`, 'g') },
  { kind: 'perplexity-conversation', re: new RegExp(`perplexity\\.ai/search/(${ID})`, 'g') },
  { kind: 'gemini-conversation', re: new RegExp(`gemini\\.google\\.com/(?:u/\\d{1,2}/)?(?:app|gem/${ID})/(${ID})`, 'g') },
  // Share links and the other research platforms (#44/#46 audit): every provider in src/research/platforms.ts.
  { kind: 'chatgpt-share', re: new RegExp(`(?:chatgpt\\.com|chat\\.openai\\.com)/share/(${ID})`, 'g') },
  { kind: 'gemini-share', re: new RegExp(`(?:gemini\\.google\\.com/share|g\\.co/gemini/share)/(${ID})`, 'g') },
  { kind: 'perplexity-page', re: new RegExp(`perplexity\\.ai/page/(${ID})`, 'g') },
  { kind: 'grok-conversation', re: new RegExp(`(?:grok\\.com/(?:c|chat|share)/|x\\.com/i/grok(?:/share/|\\?(?:[^\\s"'&]*&)?conversation=))(${ID})`, 'g') },
  { kind: 'deepseek-conversation', re: new RegExp(`chat\\.deepseek\\.com/(?:a/)?(?:chat/)?(?:s|share)/(${ID})`, 'g') },
  { kind: 'claude-conversation', re: new RegExp(`claude\\.ai/(?:chat|share|project)/(${ID})`, 'g') },
  { kind: 'drive-folder', re: new RegExp(`drive\\.google\\.com/drive/(?:u/\\d{1,2}/)?folders/(${DRIVE_ID})`, 'g') },
  { kind: 'drive-file', re: new RegExp(`drive\\.google\\.com/(?:file/d/|open\\?id=)(${DRIVE_ID})`, 'g') },
  { kind: 'google-doc', re: new RegExp(`docs\\.google\\.com/(?:document|spreadsheets|presentation)/(?:u/\\d{1,2}/)?d/(${DRIVE_ID})`, 'g') },
  { kind: 'openai-key', re: /\b(sk-(?:proj-)?[A-Za-z0-9]{20,})/g },
  { kind: 'anthropic-key', re: /\b(sk-ant-[A-Za-z0-9_-]{20,})/g },
  { kind: 'google-api-key', re: /\b(AIza[0-9A-Za-z_-]{35})/g },
  { kind: 'github-token', re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36})/g },
  { kind: 'github-pat', re: /\b(github_pat_[A-Za-z0-9_]{40,})/g },
  { kind: 'private-key', re: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----)/g },
  // CRM and Google shapes (#44 G5). Generic fixture slugs (`/in/someone`) do not match: only LinkedIn's random suffix does.
  { kind: 'linkedin-profile', re: /linkedin\.com\/(?:in|pub)\/([A-Za-z0-9%_-]*-(?:[0-9a-f]{6,}|\d{5,}))(?![A-Za-z0-9])/g },
  { kind: 'google-oauth-client-id', re: /\b(\d{6,}-[a-z0-9]{20,})\.apps\.googleusercontent\.com/g },
  { kind: 'sheets-api-url', re: new RegExp(`sheets\\.googleapis\\.com/v\\d+/spreadsheets/(${DRIVE_ID})`, 'g') },
  { kind: 'chrome-extension-id', re: /chrome-extension:\/\/([a-p]{32})(?![a-z])/g },
];

/**
 * Words that mark an identifier as fictional. A match whose captured id (or,
 * for URLs, the whole match) contains one of these is a synthetic fixture.
 */
export const FICTIONAL_MARKERS = /(fixture|example|mock|test|canary|placeholder|synthetic|fake|dummy|sample|redacted|xxxx|\.\.\.|…|<|>|\{|\}|\$)/i;

/** A preview of a match that never reveals the identifier: keeps the host/prefix and 3 id characters. */
export function redactMatch(match, id) {
  if (!id || id.length < 4) return `${match.slice(0, 12)}…`;
  const at = match.indexOf(id);
  const prefix = at >= 0 ? match.slice(0, at) : '';
  return `${prefix}${id.slice(0, 3)}…[${id.length} chars]`;
}

/**
 * Compiles allow-list entries: `{ literal: string, reason }` matches the
 * captured id or the full match exactly; `{ pattern: string, reason }` is a
 * regular expression tested against the full match. Every entry needs a reason.
 */
export function compileAllowlist(entries = []) {
  return entries.map((e) => {
    if (!e || typeof e.reason !== 'string' || !e.reason.trim()) throw new Error('Every allow-list entry needs a reason.');
    if (typeof e.literal === 'string') return (match, id) => match === e.literal || id === e.literal;
    if (typeof e.pattern === 'string') {
      const re = new RegExp(e.pattern);
      return (match) => re.test(match);
    }
    throw new Error('An allow-list entry needs a literal or a pattern.');
  });
}

/**
 * Scans text. Returns `{ line, kind, preview }` per non-allowed finding;
 * `canaries` are exact strings that must never appear (any occurrence is a
 * finding, regardless of markers or the allow-list).
 */
export function scanText(text, { allow = [], canaries = [] } = {}) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((lineText, i) => {
    for (const { kind, re } of PRIVATE_PATTERNS) {
      re.lastIndex = 0;
      for (const m of lineText.matchAll(re)) {
        const match = m[0];
        const id = m[1] ?? match;
        if (FICTIONAL_MARKERS.test(id) || FICTIONAL_MARKERS.test(match)) continue;
        if (allow.some((ok) => ok(match, id))) continue;
        findings.push({ line: i + 1, kind, preview: redactMatch(match, id) });
      }
    }
    for (const c of canaries) {
      if (c && lineText.includes(c)) findings.push({ line: i + 1, kind: 'canary', preview: redactMatch(c, c) });
    }
  });
  return findings;
}

/** Files the scanner skips: binary assets and lockfiles (integrity hashes only). */
export function isScannable(path) {
  return !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz)$/i.test(path) && !/(^|\/)package-lock\.json$/.test(path);
}
