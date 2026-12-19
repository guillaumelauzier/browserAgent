#!/usr/bin/env node
// Release dry run (#51). Verifies release evidence for the current version and
// produces a deterministic checksum manifest (and optionally a store-only zip)
// of an existing build. It builds nothing, uploads nothing and never publishes.
//
// Usage: node scripts/release-dry-run.mjs [--dist dist] [--out <dir>] [--root <repo>]
//   --out writes <dir>/SHA256SUMS, <dir>/<name>-<version>.zip and <dir>/release-evidence.json
// Exit code: 0 evidence complete, 1 evidence missing or inconsistent, 2 usage error.
// Publication additionally requires certification and owner approval, reported
// as "publication: BLOCKED" without failing the dry run.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectPackage, listFiles } from './manifest-audit.mjs';

/** @typedef {{ path: string, bytes: Uint8Array }} PackageFile */

/** Chrome accepts 1–4 dot-separated integers; releases use exactly MAJOR.MINOR.PATCH. */
const RELEASE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/**
 * Version evidence. The source manifest keeps the `0.0.0` placeholder (the
 * build injects package.json's version) or must equal package.json.
 * @param {{ packageVersion: string, sourceManifestVersion: string, distManifestVersion?: string }} v
 * @returns {string[]} problems
 */
export function checkVersions(v) {
  /** @type {string[]} */
  const problems = [];
  if (!RELEASE_VERSION.test(v.packageVersion)) problems.push(`package.json version "${v.packageVersion}" must be MAJOR.MINOR.PATCH without pre-release or build tags (Chrome manifest versions are numeric)`);
  if (v.sourceManifestVersion !== '0.0.0' && v.sourceManifestVersion !== v.packageVersion) problems.push(`extension/manifest.json version "${v.sourceManifestVersion}" must be the 0.0.0 placeholder or equal package.json "${v.packageVersion}"`);
  if (v.distManifestVersion === undefined) problems.push('built manifest.json not found: run npm run build first');
  else if (v.distManifestVersion !== v.packageVersion) problems.push(`built manifest version "${v.distManifestVersion}" differs from package.json "${v.packageVersion}" (stale build?)`);
  return problems;
}

/**
 * Finds the Keep a Changelog section for a version.
 * @param {string} text @param {string} version
 * @returns {{ present: boolean, date?: string, hasUnreleased: boolean, hasContent: boolean }}
 */
export function changelogEntry(text, version) {
  const lines = text.split(/\r?\n/);
  const esc = version.replace(/\./g, '\\.');
  const i = lines.findIndex((l) => new RegExp(`^##\\s+\\[${esc}\\](?:\\s+-\\s+(.*))?\\s*$`).test(l));
  const hasUnreleased = lines.some((l) => /^##\s+\[Unreleased\]/i.test(l));
  if (i < 0) return { present: false, hasUnreleased, hasContent: false };
  const m = new RegExp(`^##\\s+\\[${esc}\\](?:\\s+-\\s+(.*))?`).exec(lines[i] ?? '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test((m?.[1] ?? '').trim()) ? (m?.[1] ?? '').trim() : undefined;
  const end = lines.findIndex((l, j) => j > i && /^##\s/.test(l));
  const body = lines.slice(i + 1, end < 0 ? undefined : end);
  return { present: true, ...(date ? { date } : {}), hasUnreleased, hasContent: body.some((l) => /^\s*[-*]\s+\S/.test(l)) };
}

const sha256 = (/** @type {Uint8Array | string} */ b) => createHash('sha256').update(b).digest('hex');

/**
 * `sha256sum`-compatible manifest over files sorted by path, plus an aggregate
 * digest (SHA-256 of the manifest text) that identifies the whole package.
 * @param {PackageFile[]} files
 */
export function checksumManifest(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = sorted.map((f) => `${sha256(f.bytes)}  ${f.path}\n`).join('');
  return { text, aggregate: sha256(text), count: sorted.length, bytes: sorted.reduce((n, f) => n + f.bytes.length, 0) };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** @param {Uint8Array} b */
export function crc32(b) {
  let c = 0xffffffff;
  for (const x of b) c = (CRC_TABLE[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Deterministic store-only (uncompressed) zip: entries sorted by path, fixed
 * timestamp 1980-01-01 00:00, no extra fields, UTF-8 names. The same files
 * always give the same bytes.
 * @param {PackageFile[]} files @returns {Buffer}
 */
export function storeZip(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  /** @type {Buffer[]} */
  const local = [];
  /** @type {Buffer[]} */
  const central = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  for (const f of sorted) {
    const name = Buffer.from(f.path, 'utf8');
    const data = Buffer.from(f.bytes);
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6);
    h.writeUInt16LE(0, 8);
    h.writeUInt16LE(DOS_TIME, 10);
    h.writeUInt16LE(DOS_DATE, 12);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(name.length, 26);
    h.writeUInt16LE(0, 28);
    local.push(h, name, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(DOS_TIME, 12);
    c.writeUInt16LE(DOS_DATE, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += h.length + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

/**
 * Release status line of docs/RELEASE-CERTIFICATION.md (`Status: ...`).
 * @param {string} text
 */
export function certificationStatus(text) {
  const line = text.split(/\r?\n/).find((l) => /^Status:/i.test(l.trim()));
  return line ? line.trim().replace(/^Status:\s*/i, '').replace(/\*/g, '').split('.')[0]?.trim() ?? '' : '';
}

/**
 * Combines evidence: `problems` fail the dry run; `blockers` only block publication.
 * @param {{ packageVersion: string, sourceManifestVersion: string, distManifestVersion?: string, changelog?: string,
 *   certification?: string, license: boolean, packageProblems: string[], notices: boolean }} e
 */
export function evaluateRelease(e) {
  const problems = checkVersions(e);
  /** @type {string[]} */
  const blockers = [];
  if (e.changelog === undefined) problems.push('CHANGELOG.md is missing');
  else {
    const c = changelogEntry(e.changelog, e.packageVersion);
    if (!c.hasUnreleased) problems.push('CHANGELOG.md has no [Unreleased] section');
    if (!c.present) problems.push(`CHANGELOG.md has no "## [${e.packageVersion}]" entry`);
    else if (!c.hasContent) problems.push(`CHANGELOG.md entry for ${e.packageVersion} lists no changes`);
    else if (!c.date) blockers.push(`CHANGELOG.md entry for ${e.packageVersion} has no release date`);
  }
  if (!e.license) problems.push('LICENSE is missing');
  problems.push(...e.packageProblems);
  const status = e.certification === undefined ? '' : certificationStatus(e.certification);
  if (e.certification === undefined) problems.push('docs/RELEASE-CERTIFICATION.md is missing');
  else if (status.toUpperCase() !== 'CERTIFIED') blockers.push(`release certification status is "${status || 'missing'}", not CERTIFIED`);
  if (!e.notices) blockers.push('package has no THIRD_PARTY_NOTICES.txt (see docs/SUPPLY-CHAIN.md)');
  blockers.push('owner approval to publish is required and is never inferred by automation');
  return { problems, blockers };
}

const readIf = (/** @type {string} */ f) => (existsSync(f) ? readFileSync(f, 'utf8') : undefined);

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let dist = 'dist';
  let out;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = resolve(argv[++i] ?? '.');
    else if (argv[i] === '--dist') dist = argv[++i] ?? '';
    else if (argv[i] === '--out') out = resolve(argv[++i] ?? '');
    else {
      console.error(`release-dry-run: unknown argument ${argv[i]}`);
      return 2;
    }
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const source = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8'));
  const distDir = resolve(root, dist);
  const paths = existsSync(distDir) ? listFiles(distDir) : [];
  const distManifestText = readIf(join(distDir, 'manifest.json'));
  const distManifest = distManifestText ? JSON.parse(distManifestText) : undefined;
  const files = paths.map((p) => ({ path: p, bytes: readFileSync(join(distDir, p)) }));
  const packageProblems = paths.length ? inspectPackage(paths, distManifest, source, (f) => readIf(join(distDir, f))) : [`package directory ${dist} is empty or missing`];
  const { problems, blockers } = evaluateRelease({
    packageVersion: String(pkg.version),
    sourceManifestVersion: String(source.version),
    distManifestVersion: distManifest ? String(distManifest.version) : undefined,
    changelog: readIf(join(root, 'CHANGELOG.md')),
    certification: readIf(join(root, 'docs/RELEASE-CERTIFICATION.md')),
    license: existsSync(join(root, 'LICENSE')),
    packageProblems,
    notices: paths.includes('THIRD_PARTY_NOTICES.txt'),
  });
  const sums = checksumManifest(files);
  const zip = storeZip(files);
  const zipName = `${pkg.name}-${pkg.version}.zip`;
  console.log(`release-dry-run: version ${pkg.version} (package.json), source manifest ${source.version}, built manifest ${distManifest?.version ?? '(none)'}`);
  console.log(`release-dry-run: ${sums.count} files, ${sums.bytes} bytes; package digest sha256:${sums.aggregate}`);
  console.log(`release-dry-run: deterministic store-only zip ${zipName} sha256:${sha256(zip)} (${zip.length} bytes)`);
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'SHA256SUMS'), sums.text);
    writeFileSync(join(out, zipName), zip);
    writeFileSync(join(out, 'release-evidence.json'), `${JSON.stringify({ version: pkg.version, packageDigest: sums.aggregate, zip: { name: zipName, sha256: sha256(zip) }, problems, blockers }, null, 2)}\n`);
    console.log(`release-dry-run: wrote SHA256SUMS, ${zipName} and release-evidence.json to ${out}`);
  }
  for (const p of problems) console.log(`release-dry-run: FAIL ${p}`);
  for (const b of blockers) console.log(`release-dry-run: publication blocker: ${b}`);
  console.log(`release-dry-run: evidence ${problems.length ? `INCOMPLETE (${problems.length} problems)` : 'complete'}; publication: BLOCKED (${blockers.length} blockers); nothing was published`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
