#!/usr/bin/env node
// Privacy release gate (#47, #44): scans git-tracked files (and optionally build
// output) for secrets and private conversation/Drive URLs. Findings report the
// file, line, rule and a redacted fingerprint; the matched value is never printed.
//
// Usage: node scripts/privacy-scan.mjs [--dist <dir>]... [--allowlist <file>] [--json] [--suggest] [--root <repo>]
//   --suggest prints allowlist entries for the current findings with an empty
//   rationale; a reviewer must confirm each value is synthetic and write one.
// Exit code: 0 clean, 1 findings, 2 usage/configuration error.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {{ id: string, description: string, re: RegExp }} Rule
 * @typedef {{ path: string, line: number, rule: string, fingerprint: string }} Finding
 * @typedef {{ path: string, rule: string, fingerprint?: string, rationale: string }} AllowEntry
 */

const ID = '[A-Za-z0-9_-]';

/** @type {Rule[]} Ordered most specific first; one finding per overlapping span. */
export const RULES = [
  { id: 'private-key', description: 'PEM private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'github-token', description: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { id: 'google-api-key', description: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: 'google-oauth-token', description: 'Google OAuth access/refresh token', re: /\b(?:ya29\.[0-9A-Za-z_-]{20,}|1\/\/0[0-9A-Za-z_-]{30,})/g },
  { id: 'google-oauth-secret', description: 'Google OAuth client secret', re: /\bGOCSPX-[0-9A-Za-z_-]{20,}/g },
  { id: 'aws-access-key', description: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'anthropic-key', description: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'openai-key', description: 'OpenAI-style API key', re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'provider-key', description: 'Perplexity/xAI/Slack-style key', re: /\b(?:pplx-[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{20,})/g },
  { id: 'bearer-token', description: 'Bearer credential', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/g },
  { id: 'chatgpt-conversation', description: 'ChatGPT conversation/share URL', re: new RegExp(`(?:chatgpt\\.com|chat\\.openai\\.com)/(?:g/${ID}+/)?(?:c|share)/${ID}{6,}`, 'g') },
  { id: 'gemini-conversation', description: 'Gemini conversation/gem/share URL', re: new RegExp(`(?:gemini\\.google\\.com/(?:u/\\d+/)?(?:app|gem|share)/${ID}{6,}|g\\.co/gemini/share/${ID}{6,})`, 'g') },
  { id: 'perplexity-thread', description: 'Perplexity thread/page URL', re: new RegExp(`perplexity\\.ai/(?:search|page)/${ID}{6,}`, 'g') },
  { id: 'grok-conversation', description: 'Grok conversation/share URL', re: new RegExp(`(?:grok\\.com/(?:c|chat|share)/${ID}{6,}|x\\.com/i/grok(?:/share/|\\?(?:[^\\s"'&]*&)?conversation=)${ID}{6,})`, 'g') },
  { id: 'deepseek-conversation', description: 'DeepSeek conversation/share URL', re: new RegExp(`chat\\.deepseek\\.com/(?:a/)?(?:chat/)?(?:s|share)/${ID}{6,}`, 'g') },
  { id: 'claude-conversation', description: 'Claude chat/share/project URL', re: new RegExp(`claude\\.ai/(?:chat|share|project)/${ID}{8,}`, 'g') },
  { id: 'google-doc', description: 'Google Docs/Sheets/Slides/Forms document URL', re: new RegExp(`docs\\.google\\.com/(?:document|spreadsheets|presentation|forms)/d/(?:e/)?${ID}{15,}`, 'g') },
  { id: 'google-drive', description: 'Google Drive folder/file URL', re: new RegExp(`drive\\.google\\.com/(?:drive/(?:u/\\d+/)?folders/|file/d/|open\\?id=)${ID}{10,}`, 'g') },
  // CRM and Google shapes (#44 G5). Generic fixture slugs (`/in/someone`) do not match: only LinkedIn's random suffix does.
  { id: 'linkedin-profile', description: 'LinkedIn profile URL with a generated suffix', re: /linkedin\.com\/(?:in|pub)\/[A-Za-z0-9%_-]*-(?:[0-9a-f]{6,}|\d{5,})(?![A-Za-z0-9])/g },
  { id: 'google-oauth-client-id', description: 'Google OAuth client ID', re: /\b\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com/g },
  { id: 'sheets-api-url', description: 'Google Sheets API URL naming a spreadsheet', re: new RegExp(`sheets\\.googleapis\\.com/v\\d+/spreadsheets/${ID}{25,}`, 'g') },
  { id: 'chrome-extension-id', description: 'Chrome extension origin with a real-looking ID', re: /chrome-extension:\/\/[a-p]{32}(?![a-z])/g },
];

/** Markers that identify an obviously synthetic placeholder value. */
const SYNTHETIC = /example|synthetic|placeholder|fixture|dummy|redacted|fake|0000|xxxx|\.\.\./i;

/** True when the matched value is a recognisable synthetic placeholder. */
export function isSyntheticPlaceholder(value) {
  return SYNTHETIC.test(value);
}

/** A non-reversible label for a match: its first 4 characters and a SHA-256 prefix. */
export function fingerprint(value) {
  return `${value.slice(0, 4)}…#${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
}

/** @param {AllowEntry[]} allowlist @param {Finding} f */
function allowed(allowlist, f) {
  return allowlist.some((a) => a.path === f.path && a.rule === f.rule && (!a.fingerprint || a.fingerprint === f.fingerprint));
}

/**
 * Scans one text. Synthetic placeholders and allowlisted findings are dropped.
 * @param {string} text @param {string} path @param {{ allowlist?: AllowEntry[], rules?: Rule[] }} [opts]
 * @returns {Finding[]}
 */
export function scanText(text, path, opts = {}) {
  const rules = opts.rules ?? RULES;
  const allowlist = opts.allowlist ?? [];
  /** @type {Finding[]} */
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    /** @type {[number, number][]} */
    const taken = [];
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (taken.some(([s, e]) => start < e && end > s)) continue;
        taken.push([start, end]);
        if (isSyntheticPlaceholder(m[0])) continue;
        const f = { path, line: i + 1, rule: rule.id, fingerprint: fingerprint(m[0]) };
        if (!allowed(allowlist, f)) out.push(f);
      }
    }
  });
  return out;
}

/** @param {Finding} f */
export function formatFinding(f) {
  return `${f.path}:${f.line} ${f.rule} ${f.fingerprint}`;
}

/**
 * Validates the allowlist: every entry needs a path, a known rule and a rationale.
 * @param {unknown} raw @returns {AllowEntry[]}
 */
export function parseAllowlist(raw) {
  const entries = raw && typeof raw === 'object' && Array.isArray(/** @type {{entries?: unknown}} */ (raw).entries) ? /** @type {{entries: unknown[]}} */ (raw).entries : null;
  if (!entries) throw new Error('allowlist must be an object with an "entries" array');
  const known = new Set(RULES.map((r) => r.id));
  return entries.map((e, i) => {
    const x = /** @type {Partial<AllowEntry>} */ (e ?? {});
    if (typeof x.path !== 'string' || !x.path) throw new Error(`allowlist entry ${i}: path is required`);
    if (typeof x.rule !== 'string' || !known.has(x.rule)) throw new Error(`allowlist entry ${i}: unknown rule`);
    if (typeof x.rationale !== 'string' || x.rationale.trim().length < 10) throw new Error(`allowlist entry ${i}: a rationale is required`);
    if (x.fingerprint !== undefined && typeof x.fingerprint !== 'string') throw new Error(`allowlist entry ${i}: fingerprint must be a string`);
    return { path: x.path, rule: x.rule, rationale: x.rationale, ...(x.fingerprint ? { fingerprint: x.fingerprint } : {}) };
  });
}

const MAX_BYTES = 8 * 1024 * 1024;

/** Reads a file as text, or undefined for binary/oversized files. */
function readText(abs) {
  const st = statSync(abs);
  if (!st.isFile() || st.size > MAX_BYTES) return undefined;
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return undefined;
  return buf.toString('utf8');
}

function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...walk(abs));
    else out.push(abs);
  }
  return out;
}

/**
 * Scans the tracked files of `root` and every file under each `dists` directory.
 * @param {{ root: string, dists?: string[], allowlist?: AllowEntry[] }} o
 */
export function scanRepository(o) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: o.root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const files = tracked.map((p) => join(o.root, p));
  for (const d of o.dists ?? []) files.push(...walk(resolve(o.root, d)));
  /** @type {Finding[]} */
  const findings = [];
  let scanned = 0;
  let skipped = 0;
  for (const abs of files) {
    if (!existsSync(abs)) continue; // deleted in the working tree
    const text = readText(abs);
    if (text === undefined) {
      skipped++;
      continue;
    }
    scanned++;
    findings.push(...scanText(text, relative(o.root, abs).split(sep).join('/'), { allowlist: o.allowlist ?? [] }));
  }
  return { scanned, skipped, findings };
}

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const rootAt = argv.indexOf('--root');
  if (rootAt >= 0) {
    root = resolve(argv[rootAt + 1] ?? '.');
    argv = argv.filter((_, i) => i !== rootAt && i !== rootAt + 1);
  }
  /** @type {string[]} */
  const dists = [];
  let allowFile = join(root, 'scripts/privacy-allowlist.json');
  let json = false;
  let suggest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dist') dists.push(argv[++i] ?? '');
    else if (a === '--allowlist') allowFile = resolve(argv[++i] ?? '');
    else if (a === '--json') json = true;
    else if (a === '--suggest') suggest = true;
    else {
      console.error(`privacy-scan: unknown argument ${a}`);
      return 2;
    }
  }
  for (const d of dists) {
    if (!d || !existsSync(resolve(root, d))) {
      console.error(`privacy-scan: build output directory not found: ${d || '(missing)'} (run the build first)`);
      return 2;
    }
  }
  let allowlist;
  try {
    allowlist = existsSync(allowFile) ? parseAllowlist(JSON.parse(readFileSync(allowFile, 'utf8'))) : [];
  } catch (e) {
    console.error(`privacy-scan: invalid allowlist: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const r = scanRepository({ root, dists, allowlist });
  if (suggest) {
    const entries = r.findings.filter((f, i, all) => all.findIndex((g) => g.path === f.path && g.rule === f.rule && g.fingerprint === f.fingerprint) === i).map((f) => ({ path: f.path, rule: f.rule, fingerprint: f.fingerprint, rationale: '' }));
    console.log(JSON.stringify(entries, null, 2));
    return r.findings.length ? 1 : 0;
  }
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    for (const f of r.findings) console.log(formatFinding(f));
    console.log(`privacy-scan: ${r.scanned} text files scanned, ${r.skipped} binary/oversized skipped, ${allowlist.length} allowlist entries, ${r.findings.length} findings${dists.length ? ` (build output: ${dists.join(', ')})` : ''}`);
  }
  return r.findings.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
