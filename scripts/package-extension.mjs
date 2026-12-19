#!/usr/bin/env node
// Reproducible installation package (Session 03 release readiness, #46).
// Builds the extension from a clean dist/ (unless --skip-build) and writes, into
// an ignored output directory (default release-artifacts/):
//   <name>-<version>.zip         store-only zip, entries sorted by path, fixed
//                                1980-01-01 timestamps (same dist/ => same bytes)
//   <name>-<version>.zip.sha256  `sha256sum -c` line for the zip
//   SHA256SUMS                   `sha256sum -c` manifest of the unpacked files
//   package-evidence.json        commit, clean-tree flag, digests (no private data)
// It never uploads, tags, signs or publishes. Publication needs the gates in
// docs/RELEASE-CERTIFICATION.md and explicit owner approval.
//
// Usage: node scripts/package-extension.mjs [--out <dir>] [--dist dist] [--skip-build] [--root <repo>]
// Exit code: 0 package written, 1 build failed or package audit problems, 2 usage error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectPackage, listFiles } from './manifest-audit.mjs';
import { checksumManifest, storeZip } from './release-dry-run.mjs';

/** @typedef {{ path: string, bytes: Uint8Array }} PackageFile */

const sha256 = (/** @type {Uint8Array | string} */ b) => createHash('sha256').update(b).digest('hex');

/**
 * Environment for the packaging build: the caller's environment unchanged, so `npm run package`
 * embeds exactly what a plain `npm run build` of the same commit embeds.
 * @param {NodeJS.ProcessEnv} env
 */
export function buildEnv(env) {
  return { ...env };
}

/**
 * Pure packaging step: the same files (in any order) always give the same zip
 * bytes, checksum manifest and digests.
 * @param {PackageFile[]} files @param {{ name: string, version: string }} meta
 */
export function buildPackage(files, meta) {
  const paths = files.map((f) => f.path);
  const dup = paths.find((p, i) => paths.indexOf(p) !== i);
  if (dup) throw new Error(`duplicate package path ${dup}`);
  const bad = paths.find((p) => p.startsWith('/') || p.split('/').includes('..') || p.includes('\\'));
  if (bad) throw new Error(`unsafe package path ${bad}`);
  const zipName = `${meta.name}-${meta.version}.zip`;
  const zip = storeZip(files);
  const sums = checksumManifest(files);
  const zipSha256 = sha256(zip);
  return { zipName, zip, zipSha256, zipSumLine: `${zipSha256}  ${zipName}\n`, sums };
}

/** Runs git read-only; returns trimmed stdout or '' on failure. */
function git(/** @type {string} */ root, /** @type {string[]} */ args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

function main(/** @type {string[]} */ argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let out = 'release-artifacts';
  let dist = 'dist';
  let build = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i] ?? '';
    else if (argv[i] === '--dist') dist = argv[++i] ?? '';
    else if (argv[i] === '--skip-build') build = false;
    else if (argv[i] === '--root') root = resolve(argv[++i] ?? '.');
    else {
      console.error(`package-extension: unknown argument ${argv[i]}`);
      return 2;
    }
  }
  if (!out || !dist) {
    console.error('package-extension: --out and --dist need a value');
    return 2;
  }
  const distDir = resolve(root, dist);
  const outDir = resolve(root, out);
  const commit = git(root, ['rev-parse', 'HEAD']);
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']) !== '';
  // The build embeds a build date (scripts/build-info.mjs): SOURCE_DATE_EPOCH when the caller set it,
  // else the commit time. Do not inject SOURCE_DATE_EPOCH here: the build would then record
  // dateSource "source-date-epoch" instead of "commit", and the package would differ from a plain
  // `npm run build` of the same commit (#46 certification re-run).
  const epoch = process.env.SOURCE_DATE_EPOCH || null;
  if (build) {
    rmSync(distDir, { recursive: true, force: true });
    const r = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', env: buildEnv(process.env) });
    if (r.status !== 0) {
      console.error('package-extension: npm run build failed');
      return 1;
    }
  }
  if (!existsSync(distDir)) {
    console.error(`package-extension: ${dist} is missing; run without --skip-build`);
    return 1;
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const source = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8'));
  const paths = listFiles(distDir);
  const readIf = (/** @type {string} */ f) => (existsSync(join(distDir, f)) ? readFileSync(join(distDir, f), 'utf8') : undefined);
  const manifestText = readIf('manifest.json');
  const problems = inspectPackage(paths, manifestText ? JSON.parse(manifestText) : undefined, source, readIf);
  if (manifestText && JSON.parse(manifestText).version !== pkg.version) problems.push('built manifest version differs from package.json (stale build?)');
  if (problems.length) {
    for (const p of problems) console.error(`package-extension: FAIL ${p}`);
    return 1;
  }
  const files = paths.map((p) => ({ path: p, bytes: readFileSync(join(distDir, p)) }));
  const p = buildPackage(files, { name: String(pkg.name), version: String(pkg.version) });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, p.zipName), p.zip);
  writeFileSync(join(outDir, `${p.zipName}.sha256`), p.zipSumLine);
  writeFileSync(join(outDir, 'SHA256SUMS'), p.sums.text);
  const evidence = { version: pkg.version, commit: commit || null, cleanTree: !dirty, sourceDateEpoch: epoch || null, files: p.sums.count, bytes: p.sums.bytes, packageDigest: p.sums.aggregate, zip: { name: p.zipName, sha256: p.zipSha256, bytes: p.zip.length }, published: false };
  writeFileSync(join(outDir, 'package-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`package-extension: commit ${commit || '(unknown)'}${dirty ? ' (uncommitted changes: not a release candidate)' : ''}`);
  console.log(`package-extension: ${p.sums.count} files, ${p.sums.bytes} bytes; package digest sha256:${p.sums.aggregate}`);
  console.log(`package-extension: ${p.zipName} sha256:${p.zipSha256} (${p.zip.length} bytes)`);
  console.log(`package-extension: wrote ${p.zipName}, ${p.zipName}.sha256, SHA256SUMS and package-evidence.json to ${outDir}; nothing was published`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
