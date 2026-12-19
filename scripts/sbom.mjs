#!/usr/bin/env node
// Dependency inventory and supply-chain check (#52). Derives every package from
// package-lock.json (v2/v3), reads licenses from installed node_modules when
// present, emits a deterministic CycloneDX-like SBOM or a license summary, and
// in --check mode fails when the install drifts from the lockfile, a license
// is unknown or strongly copyleft, or a package lacks registry provenance.
// Never touches the network.
//
// Usage:
//   node scripts/sbom.mjs [--summary]                 license summary (default)
//   node scripts/sbom.mjs --cyclonedx [--out <file>]   CycloneDX 1.5 JSON
//   node scripts/sbom.mjs --check                      gate (exit 1 on problems)
//   node scripts/sbom.mjs --notices [--out <file>]     third-party notices for prod deps
//   [--root <dir>] selects the project directory.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {'permissive' | 'weak-copyleft' | 'strong-copyleft' | 'unknown'} LicenseClass
 * @typedef {{
 *   name: string, version: string, path: string, license: string, licenseSource: 'installed' | 'lockfile' | 'none',
 *   licenseClass: LicenseClass, resolved: string, integrity: string, scope: 'prod' | 'dev', optional: boolean,
 *   direct: boolean, installed: boolean, installedVersion?: string
 * }} Component
 * @typedef {{ name?: string, version?: string, license?: string, resolved?: string, integrity?: string, dev?: boolean,
 *   optional?: boolean, devOptional?: boolean, peer?: boolean, link?: boolean, dependencies?: Record<string, string>,
 *   devDependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }} LockEntry
 * @typedef {{ lockfileVersion?: number, name?: string, version?: string, packages?: Record<string, LockEntry> }} Lockfile
 * @typedef {(path: string) => { version?: string, license?: unknown, licenses?: unknown } | undefined} ReadInstalled
 */

const PERMISSIVE = new Set(['MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Apache-2.0', 'BlueOak-1.0.0', 'Unlicense', 'CC0-1.0', 'CC-BY-3.0', 'CC-BY-4.0', 'Python-2.0', 'Zlib', 'BSL-1.0']);
const WEAK = /^(?:MPL-|LGPL-|EPL-|CDDL-|CPL-)/;
const STRONG = /^(?:GPL-|AGPL-|SSPL-|EUPL-|OSL-|CC-BY-SA-|CC-BY-NC)/;
const RANK = { permissive: 0, 'weak-copyleft': 1, 'strong-copyleft': 2, unknown: 3 };

/**
 * Classifies an SPDX expression. `OR` takes the most permissive choice, `AND`
 * the most restrictive; anything unrecognised is `unknown`.
 * @param {string} expr @returns {LicenseClass}
 */
export function classifyLicense(expr) {
  const e = (expr ?? '').trim().replace(/^\((.*)\)$/, '$1').trim();
  if (!e) return 'unknown';
  if (/\s+OR\s+/i.test(e)) return /** @type {LicenseClass} */ (e.split(/\s+OR\s+/i).map(classifyLicense).sort((a, b) => RANK[a] - RANK[b])[0]);
  if (/\s+AND\s+/i.test(e)) return /** @type {LicenseClass} */ (e.split(/\s+AND\s+/i).map(classifyLicense).sort((a, b) => RANK[b] - RANK[a])[0]);
  const id = e.replace(/\s+WITH\s+.*$/i, '').replace(/\+$/, '');
  if (PERMISSIVE.has(id)) return 'permissive';
  if (WEAK.test(id)) return 'weak-copyleft';
  if (STRONG.test(id)) return 'strong-copyleft';
  return 'unknown';
}

/** License string from a package.json `license`/`licenses` field. @param {{ license?: unknown, licenses?: unknown } | undefined} pkg */
export function packageLicense(pkg) {
  if (!pkg) return '';
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === 'string') return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : x && typeof x.type === 'string' ? x.type : '')).filter(Boolean).join(' OR ');
  if (l && typeof l === 'object' && typeof (/** @type {{type?: unknown}} */ (l).type) === 'string') return /** @type {{type: string}} */ (l).type;
  return '';
}

/** Package name for a lockfile key such as `node_modules/a/node_modules/@s/b`. @param {string} key */
export function nameFromPath(key) {
  const i = key.lastIndexOf('node_modules/');
  return i < 0 ? key : key.slice(i + 'node_modules/'.length);
}

/**
 * Inventory of every package in a v2/v3 lockfile.
 * @param {Lockfile} lock @param {ReadInstalled} [readInstalled] @returns {Component[]}
 */
export function inventory(lock, readInstalled = () => undefined) {
  if (!lock || typeof lock !== 'object' || !lock.packages || typeof lock.packages !== 'object') throw new Error('package-lock.json must be lockfileVersion 2 or 3 (with "packages")');
  const root = lock.packages[''] ?? {};
  const directNames = new Set([...Object.keys(root.dependencies ?? {}), ...Object.keys(root.devDependencies ?? {}), ...Object.keys(root.optionalDependencies ?? {})]);
  /** @type {Component[]} */
  const out = [];
  for (const [path, e] of Object.entries(lock.packages)) {
    if (!path || e.link) continue;
    const name = e.name ?? nameFromPath(path);
    const pkg = readInstalled(path);
    const installedLicense = packageLicense(pkg);
    const license = installedLicense || e.license || '';
    out.push({
      name,
      version: e.version ?? '',
      path,
      license,
      licenseSource: installedLicense ? 'installed' : e.license ? 'lockfile' : 'none',
      licenseClass: classifyLicense(license),
      resolved: e.resolved ?? '',
      integrity: e.integrity ?? '',
      scope: e.dev ? 'dev' : 'prod',
      optional: !!(e.optional || e.devOptional),
      direct: path === `node_modules/${name}` && directNames.has(name),
      installed: !!pkg,
      ...(pkg?.version ? { installedVersion: pkg.version } : {}),
    });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const REGISTRY = 'https://registry.npmjs.org/';

/**
 * Gate problems: install drift, unknown/strong-copyleft licenses, missing
 * provenance. Optional packages not installed on this platform are fine.
 * @param {Component[]} components @param {{ installedTree: boolean }} o @returns {string[]}
 */
export function checkComponents(components, o) {
  /** @type {string[]} */
  const problems = [];
  if (!o.installedTree) problems.push('node_modules is not installed: run npm ci before the check');
  for (const c of components) {
    const id = `${c.name}@${c.version} (${c.path})`;
    if (o.installedTree) {
      if (!c.installed && !c.optional) problems.push(`${id}: in lockfile but not installed`);
      if (c.installed && c.installedVersion !== c.version) problems.push(`${id}: installed version ${c.installedVersion ?? '(none)'} differs from lockfile`);
    }
    if (c.licenseClass === 'unknown') problems.push(`${id}: unknown license "${c.license || '(none)'}"`);
    if (c.licenseClass === 'strong-copyleft') problems.push(`${id}: strong copyleft license ${c.license} needs owner review`);
    if (!c.resolved.startsWith(REGISTRY)) problems.push(`${id}: not resolved from ${REGISTRY}`);
    if (!/^sha512-/.test(c.integrity)) problems.push(`${id}: missing sha512 integrity`);
  }
  return problems;
}

/** Counts by scope and license class/identifier. @param {Component[]} components */
export function summarize(components) {
  /** @type {Record<string, number>} */
  const byLicense = {};
  /** @type {Record<LicenseClass, number>} */
  const byClass = { permissive: 0, 'weak-copyleft': 0, 'strong-copyleft': 0, unknown: 0 };
  for (const c of components) {
    byLicense[c.license || '(none)'] = (byLicense[c.license || '(none)'] ?? 0) + 1;
    byClass[c.licenseClass]++;
  }
  return {
    total: components.length,
    prod: components.filter((c) => c.scope === 'prod').length,
    dev: components.filter((c) => c.scope === 'dev').length,
    direct: components.filter((c) => c.direct).length,
    optional: components.filter((c) => c.optional).length,
    installed: components.filter((c) => c.installed).length,
    byClass,
    byLicense: Object.fromEntries(Object.entries(byLicense).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))),
    review: components.filter((c) => c.licenseClass !== 'permissive').map((c) => `${c.name}@${c.version} ${c.license || '(none)'} ${c.scope}${c.optional ? ' optional' : ''}${c.installed ? '' : ' not-installed'}`),
  };
}

/** `pkg:npm/%40scope/name@1.0.0` @param {string} name @param {string} version */
export function purl(name, version) {
  return `pkg:npm/${name.startsWith('@') ? `%40${name.slice(1)}` : name}@${version}`;
}

/** SRI `sha512-<base64>` to a CycloneDX hash. @param {string} integrity */
function hashOf(integrity) {
  const m = /^sha512-([A-Za-z0-9+/=]+)$/.exec(integrity.split(/\s+/)[0] ?? '');
  return m ? [{ alg: 'SHA-512', content: Buffer.from(m[1] ?? '', 'base64').toString('hex') }] : [];
}

/**
 * Deterministic CycloneDX 1.5 document: no timestamp; the serial number is
 * derived from the lockfile content so identical lockfiles give identical SBOMs.
 * @param {Component[]} components @param {{ name: string, version: string, license?: string, lockText: string }} meta
 */
export function toCycloneDX(components, meta) {
  const digest = createHash('sha256').update(meta.lockText).digest('hex');
  const uuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${uuid}`,
    version: 1,
    metadata: {
      component: { type: 'application', name: meta.name, version: meta.version, purl: purl(meta.name, meta.version), ...(meta.license ? { licenses: [{ license: { id: meta.license } }] } : {}) },
      properties: [{ name: 'bia:lockfile-sha256', value: digest }],
    },
    components: components.map((c) => ({
      type: 'library',
      'bom-ref': c.path,
      name: c.name,
      version: c.version,
      purl: purl(c.name, c.version),
      scope: c.optional ? 'optional' : 'required',
      ...(c.license ? { licenses: [/\s(?:OR|AND|WITH)\s/.test(c.license) ? { expression: c.license } : { license: { id: c.license } }] } : {}),
      hashes: hashOf(c.integrity),
      ...(c.resolved ? { externalReferences: [{ type: 'distribution', url: c.resolved }] } : {}),
      properties: [
        { name: 'bia:dependency-scope', value: c.scope },
        { name: 'bia:direct', value: String(c.direct) },
        { name: 'bia:license-class', value: c.licenseClass },
        { name: 'bia:license-source', value: c.licenseSource },
      ],
    })),
  };
}

/**
 * Third-party notices for the production (bundled) dependencies: name,
 * version, license and the package's own license text. MIT/ISC/BSD require
 * the notice to travel with redistributed copies; the minified bundle strips
 * license comments, so this file must ship in the release package.
 * @param {Component[]} components @param {(path: string) => string | undefined} readLicenseText
 */
export function thirdPartyNotices(components, readLicenseText, readEmbedded = (/** @type {Component} */ _c) => /** @type {string | undefined} */ (undefined)) {
  const prod = components.filter((c) => c.scope === 'prod');
  const parts = prod.map((c) => {
    const text = readLicenseText(c.path);
    const embedded = readEmbedded(c);
    return `${c.name}@${c.version} (${c.license || 'license unknown'})\n${'-'.repeat(60)}\n${text ? text.trim() : `License text not found in ${c.path}; obtain it before release.`}\n${embedded ? `\n${embedded}` : ''}`;
  });
  return `Third-party software notices\n\nThis package bundles the following open-source components.\n\n${parts.join('\n')}`;
}

/** Directory of reviewed license texts for packages that ship none (`<name with / as __>@<version>.txt`). */
export const LICENSE_TEXT_DIR = 'scripts/license-texts';

/** File name of a reviewed license text for `name@version`. @param {string} name @param {string} version */
export const licenseTextFile = (name, version) => `${name.replace(/\//g, '__')}@${version}.txt`;

/**
 * Reads the first LICENSE/LICENCE/COPYING file (also LICENSE-MIT and the like)
 * of an installed package. A package that ships none falls back to a reviewed
 * text in scripts/license-texts/ for that exact name and version, so an
 * upgrade needs a new review. @param {string} root
 */
export function licenseTextReader(root) {
  return (/** @type {string} */ path) => {
    const dir = join(root, path);
    if (!existsSync(dir)) return undefined;
    const f = readdirSync(dir).sort().find((n) => /^(?:licen[cs]e|copying)(?:[.-]|$)/i.test(n));
    if (f) return readFileSync(join(dir, f), 'utf8');
    const pkg = installedReader(root)(path);
    const name = /** @type {{ name?: string } | undefined} */ (pkg)?.name ?? nameFromPath(path);
    if (!pkg?.version) return undefined;
    const reviewed = join(root, LICENSE_TEXT_DIR, licenseTextFile(name, pkg.version));
    return existsSync(reviewed) ? readFileSync(reviewed, 'utf8') : undefined;
  };
}

/**
 * Packages that ship compiled code of other projects (statically linked into
 * WebAssembly), whose notices the package's own license file does not carry.
 * Each needs a reviewed `scripts/license-texts/embedded/<name>@<version>/components.json`
 * listing every embedded component and its license text file (#3).
 */
export const EMBEDDED_NOTICES_REQUIRED = ['tesseract.js-core'];

/** Directory of the reviewed embedded-component notices for `name@version`. @param {string} name @param {string} version */
export const embeddedNoticeDir = (name, version) => `${LICENSE_TEXT_DIR}/embedded/${name.replace(/\//g, '__')}@${version}`;

/**
 * Notices of the components compiled into `name@version`, or the reasons they
 * are incomplete. `text` is undefined when the package has no embedded list.
 * @param {string} root @param {string} name @param {string} version
 * @returns {{ text?: string, problems: string[], components: string[] }}
 */
export function embeddedNotices(root, name, version) {
  const dir = join(root, embeddedNoticeDir(name, version));
  const index = join(dir, 'components.json');
  const required = EMBEDDED_NOTICES_REQUIRED.includes(name);
  if (!existsSync(index)) return { problems: required ? [`no reviewed list of embedded components (${embeddedNoticeDir(name, version)}/components.json)`] : [], components: [] };
  /** @type {{ components?: { name?: string, version?: string, license?: string, source?: string, file?: string }[] }} */
  let list;
  try {
    list = JSON.parse(readFileSync(index, 'utf8'));
  } catch {
    return { problems: ['components.json is not valid JSON'], components: [] };
  }
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const parts = [];
  const comps = Array.isArray(list.components) ? list.components : [];
  if (!comps.length) problems.push('components.json lists no components');
  for (const c of comps) {
    const file = c.file ? join(dir, c.file) : '';
    const text = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (!c.name || !c.license || !c.source) problems.push(`embedded component ${c.name ?? '(unnamed)'} needs name, license and source`);
    if (!text) {
      problems.push(`embedded component ${c.name ?? '(unnamed)'}: license text ${c.file ?? '(none)'} missing or empty`);
      continue;
    }
    parts.push(`  ${c.name} ${c.version ?? ''} (${c.license}), from ${c.source}\n  ${'-'.repeat(56)}\n${text}\n`);
  }
  return { text: `Components compiled into ${name}@${version}:\n\n${parts.join('\n')}`, problems, components: comps.map((c) => String(c.name)) };
}

/**
 * Notices for the bundled (production) dependencies of the project at `root`,
 * read from package-lock.json and the installed tree. `missing` lists the
 * production packages without a license id or license text: a package must not
 * ship while any is missing (MIT/ISC/BSD require the notice in every copy).
 * @param {string} root
 * @returns {{ text: string, packages: string[], missing: string[] }}
 */
export function bundledNotices(root) {
  /** @type {Lockfile} */
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const readText = licenseTextReader(root);
  const components = inventory(lock, installedReader(root));
  const prod = components.filter((c) => c.scope === 'prod');
  const missing = prod.filter((c) => !c.license || !readText(c.path)).map((c) => `${c.name}@${c.version}`);
  for (const c of prod) {
    const e = embeddedNotices(root, c.name, c.version);
    if (e.problems.length) missing.push(`${c.name}@${c.version} embedded components (${e.problems.join('; ')})`);
  }
  return { text: thirdPartyNotices(components, readText, (c) => embeddedNotices(root, c.name, c.version).text), packages: prod.map((c) => `${c.name}@${c.version}`), missing };
}

/** Reads `<root>/<path>/package.json`, or undefined. @param {string} root @returns {ReadInstalled} */
export function installedReader(root) {
  return (path) => {
    const f = join(root, path, 'package.json');
    if (!existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return undefined;
    }
  };
}

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let mode = 'summary';
  let out;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') root = resolve(argv[++i] ?? '.');
    else if (a === '--summary' || a === '--cyclonedx' || a === '--check' || a === '--notices') mode = a.slice(2);
    else if (a === '--out') out = resolve(argv[++i] ?? '');
    else {
      console.error(`sbom: unknown argument ${a}`);
      return 2;
    }
  }
  const lockText = readFileSync(join(root, 'package-lock.json'), 'utf8');
  /** @type {Lockfile} */
  const lock = JSON.parse(lockText);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const installedTree = existsSync(join(root, 'node_modules'));
  const components = inventory(lock, installedReader(root));
  if (mode === 'cyclonedx') {
    const text = `${JSON.stringify(toCycloneDX(components, { name: pkg.name, version: pkg.version, license: pkg.license, lockText }), null, 2)}\n`;
    if (out) writeFileSync(out, text);
    else process.stdout.write(text);
    return 0;
  }
  if (mode === 'notices') {
    const text = thirdPartyNotices(components, licenseTextReader(root), (c) => embeddedNotices(root, c.name, c.version).text);
    if (out) writeFileSync(out, text);
    else process.stdout.write(text);
    return 0;
  }
  const s = summarize(components);
  console.log(`sbom: ${s.total} packages from package-lock.json v${lock.lockfileVersion} (${s.prod} prod, ${s.dev} dev; ${s.direct} direct; ${s.optional} optional; ${s.installed} installed)`);
  console.log(`sbom: license classes: ${Object.entries(s.byClass).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`sbom: licenses: ${Object.entries(s.byLicense).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  for (const r of s.review) console.log(`sbom: review: ${r}`);
  if (mode !== 'check') return 0;
  const problems = checkComponents(components, { installedTree });
  for (const p of problems) console.log(`sbom: FAIL ${p}`);
  console.log(`sbom: check ${problems.length ? 'failed' : 'passed'} (${problems.length} problems)`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
