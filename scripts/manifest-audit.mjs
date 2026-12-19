#!/usr/bin/env node
// Chrome Web Store readiness audit (#60). Checks that every manifest
// permission, host permission and content script is justified in
// scripts/manifest-permissions.json with evidence that still exists in the
// source, that docs/CHROME-WEB-STORE.md names each one, and (with --dist) that
// the built package contains only allowed files and a production manifest.
// It never submits anything.
//
// Usage: node scripts/manifest-audit.mjs [--dist <dir>] [--root <repo>]
// Exit code: 0 clean, 1 problems.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {{ file: string, pattern: string }} Evidence
 * @typedef {{ feature: string, evidence: Evidence[] }} Justification
 * @typedef {Record<'permissions' | 'optional_permissions' | 'host_permissions' | 'optional_host_permissions' | 'content_scripts', Record<string, Justification>>} JustificationTable
 */

export const SECTIONS = /** @type {const} */ (['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions', 'content_scripts']);

/**
 * Items a manifest declares, per section. Content scripts are keyed by their
 * sorted `matches` joined with commas.
 * @param {Record<string, unknown>} manifest
 */
export function declared(manifest) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const s of SECTIONS) {
    const v = manifest[s];
    if (s === 'content_scripts') out[s] = Array.isArray(v) ? v.map((c) => [...(Array.isArray(c?.matches) ? c.matches : [])].sort().join(',')) : [];
    else out[s] = Array.isArray(v) ? v.map(String) : [];
  }
  return out;
}

/**
 * Compares a manifest with the justification table and verifies evidence.
 * @param {Record<string, unknown>} manifest @param {JustificationTable} table
 * @param {(file: string) => string | undefined} readSource @param {string} [docText]
 * @returns {string[]} problems
 */
export function auditManifest(manifest, table, readSource, docText) {
  /** @type {string[]} */
  const problems = [];
  const d = declared(manifest);
  for (const s of SECTIONS) {
    const justified = table[s] ?? {};
    for (const item of d[s] ?? []) if (!justified[item]) problems.push(`${s}: "${item}" is declared in the manifest but has no justification in scripts/manifest-permissions.json`);
    for (const [item, j] of Object.entries(justified)) {
      if (!(d[s] ?? []).includes(item)) problems.push(`${s}: "${item}" is justified but no longer declared; remove the stale entry`);
      if (!j || typeof j.feature !== 'string' || j.feature.trim().length < 10) problems.push(`${s}: "${item}" needs a feature description`);
      if (!Array.isArray(j?.evidence) || !j.evidence.length) problems.push(`${s}: "${item}" needs at least one source evidence entry`);
      for (const e of j?.evidence ?? []) {
        const text = readSource(e.file);
        if (text === undefined) problems.push(`${s}: "${item}" evidence file ${e.file} does not exist`);
        else if (!text.includes(e.pattern)) problems.push(`${s}: "${item}" evidence "${e.pattern}" not found in ${e.file}`);
      }
      if (docText !== undefined && !docText.includes(`\`${item}\``)) problems.push(`${s}: "${item}" is not named (in backticks) in docs/CHROME-WEB-STORE.md`);
    }
  }
  if (manifest.manifest_version !== 3) problems.push('manifest_version must be 3');
  const csp = /** @type {{ extension_pages?: string } | undefined} */ (manifest.content_security_policy)?.extension_pages ?? '';
  problems.push(...cspProblems(csp));
  return problems;
}

/**
 * The only CSP allowed for extension pages: scripts from the package only,
 * plus `'wasm-unsafe-eval'`, which lets the bundled OCR engine (#3) compile
 * its packaged WebAssembly. It does not allow eval() or new Function();
 * `'unsafe-eval'`, `'unsafe-inline'`, remote hosts and any other source stay
 * refused.
 */
export const ALLOWED_SCRIPT_SOURCES = ["'self'", "'wasm-unsafe-eval'"];

/** @param {string} csp @returns {string[]} */
export function cspProblems(csp) {
  /** @type {string[]} */
  const problems = [];
  if (/(^|[\s'])unsafe-eval|unsafe-inline|unsafe-hashes|https?:|data:|blob:|\*/.test(csp.replace(/'wasm-unsafe-eval'/g, ''))) {
    problems.push('content_security_policy.extension_pages must not allow unsafe-eval, unsafe-inline or remote script hosts');
  }
  const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map((d) => [d[0], d.slice(1)]));
  const script = directives['script-src'];
  if (!script) problems.push("content_security_policy.extension_pages must set script-src 'self'");
  else {
    if (!script.includes("'self'")) problems.push("content_security_policy.extension_pages script-src must include 'self'");
    for (const src of script) if (!ALLOWED_SCRIPT_SOURCES.includes(src)) problems.push(`content_security_policy.extension_pages script-src ${src} is not allowed (only ${ALLOWED_SCRIPT_SOURCES.join(' ')})`);
  }
  return problems;
}

/**
 * Version identification: package.json is the single source of the version.
 * The source manifest keeps the `0.0.0` placeholder (or equals package.json),
 * and a built manifest must carry package.json's version exactly, so the
 * version Chrome shows, the zip name and the CHANGELOG agree
 * (docs/RELEASE.md#versioning).
 * @param {Record<string, unknown>} source extension/manifest.json
 * @param {string} packageVersion package.json version
 * @param {Record<string, unknown>} [built] the built manifest, when a package is inspected
 * @returns {string[]} problems
 */
export function versionProblems(source, packageVersion, built) {
  /** @type {string[]} */
  const problems = [];
  const src = String(source.version);
  if (src !== '0.0.0' && src !== packageVersion) problems.push(`extension/manifest.json version "${src}" must be the 0.0.0 placeholder or equal package.json "${packageVersion}"`);
  if (built && String(built.version) !== packageVersion) problems.push(`built manifest version "${String(built.version)}" differs from package.json "${packageVersion}" (stale or modified build?)`);
  return problems;
}

/** Disallowed files in a store package, with the reason. */
export const DISALLOWED = [
  { re: /\.map$/i, why: 'source map (production packages ship without source maps)' },
  { re: /(^|\/)\.env(\..*)?$/i, why: 'environment file' },
  { re: /(^|\/)(tests?|__tests__|e2e|fixtures)\//i, why: 'test directory' },
  { re: /\.(test|spec)\.[cm]?[jt]sx?$/i, why: 'test file' },
  { re: /(^|\/)node_modules\//, why: 'node_modules' },
  { re: /(^|\/)\.git(\/|$)/, why: 'git metadata' },
  { re: /\.(ts|tsx|mts|cts)$/i, why: 'TypeScript source' },
  { re: /\.(pem|key|p12|pfx|crx)$/i, why: 'key or signed package' },
  { re: /(^|\/)(\.DS_Store|Thumbs\.db)$/, why: 'OS metadata' },
  { re: /\.(log|zip)$/i, why: 'log or archive' },
];

/**
 * Inspects a package's file list and manifest.
 * @param {string[]} files package-relative POSIX paths
 * @param {Record<string, unknown> | undefined} manifest the packaged manifest.json
 * @param {Record<string, unknown>} source extension/manifest.json
 * @param {(file: string) => string | undefined} [readFile] reads a packaged text file (to find sourceMappingURL comments)
 * @returns {string[]} problems
 */
export function inspectPackage(files, manifest, source, readFile = () => undefined) {
  /** @type {string[]} */
  const problems = [];
  for (const f of files) {
    const bad = DISALLOWED.find((d) => d.re.test(f));
    if (bad) problems.push(`package contains ${f}: ${bad.why}`);
    else if (/\.(m?js|css)$/.test(f) && /[#@]\s*sourceMappingURL=/.test(readFile(f) ?? '')) problems.push(`package file ${f} references a source map`);
  }
  if (!manifest) return [...problems, 'package has no manifest.json'];
  for (const s of SECTIONS) {
    const a = JSON.stringify([...(declared(manifest)[s] ?? [])].sort());
    const b = JSON.stringify([...(declared(source)[s] ?? [])].sort());
    if (a !== b) problems.push(`packaged manifest ${s} ${a} differs from extension/manifest.json ${b} (an e2e or modified build?)`);
  }
  if (/\(E2E\)/.test(String(manifest.name))) problems.push('packaged manifest is an E2E build');
  const has = new Set(files);
  /** @type {string[]} */
  const referenced = [];
  const bg = /** @type {{ service_worker?: string } | undefined} */ (manifest.background)?.service_worker;
  if (bg) referenced.push(bg);
  const panel = /** @type {{ default_path?: string } | undefined} */ (manifest.side_panel)?.default_path;
  if (panel) referenced.push(panel);
  for (const icons of [manifest.icons, /** @type {{ default_icon?: unknown } | undefined} */ (manifest.action)?.default_icon]) if (icons && typeof icons === 'object') referenced.push(...Object.values(icons).map(String));
  for (const r of new Set(referenced)) if (!has.has(r)) problems.push(`manifest references ${r}, which is not in the package`);
  return problems;
}

/** Sorted package-relative POSIX paths of every file under `dir`. @param {string} dir */
export function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  const walk = (/** @type {string} */ d) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.push(relative(dir, abs).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

const readIfExists = (/** @type {string} */ f) => (existsSync(f) && statSync(f).isFile() ? readFileSync(f, 'utf8') : undefined);

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let dist;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = resolve(argv[++i] ?? '.');
    else if (argv[i] === '--dist') dist = argv[++i];
    else {
      console.error(`manifest-audit: unknown argument ${argv[i]}`);
      return 2;
    }
  }
  const source = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8'));
  const table = JSON.parse(readFileSync(join(root, 'scripts/manifest-permissions.json'), 'utf8'));
  const packageVersion = String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  const problems = auditManifest(source, table, (f) => readIfExists(join(root, f)), readIfExists(join(root, 'docs/CHROME-WEB-STORE.md')) ?? '');
  const d = declared(source);
  let pkgNote = '';
  /** @type {Record<string, unknown> | undefined} */
  let built;
  if (dist) {
    const dir = resolve(root, dist);
    if (!existsSync(dir)) {
      console.error(`manifest-audit: package directory not found: ${dist} (run the build first)`);
      return 2;
    }
    const files = listFiles(dir);
    const packaged = readIfExists(join(dir, 'manifest.json'));
    built = packaged ? JSON.parse(packaged) : undefined;
    problems.push(...inspectPackage(files, built, source, (f) => readIfExists(join(dir, f))));
    pkgNote = `; package ${dist}: ${files.length} files inspected, version ${built?.version ?? '(none)'}`;
  }
  problems.push(...versionProblems(source, packageVersion, built));
  for (const p of problems) console.log(`manifest-audit: FAIL ${p}`);
  console.log(`manifest-audit: ${SECTIONS.map((s) => `${s} ${(d[s] ?? []).length}`).join(', ')}${pkgNote}; ${problems.length} problems`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
