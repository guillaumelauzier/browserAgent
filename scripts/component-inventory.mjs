#!/usr/bin/env node
// Component inventory (#2): keeps docs/COMPONENT-INVENTORY.md in step with the
// source tree. The Markdown table is the source of truth for the curated
// columns (status, evidence, open issues); this script only fills the
// mechanical columns (tracked files, lines, test files that import the
// component, test cases from a Vitest JSON report) and checks coverage.
// Deterministic and offline: it reads `git ls-files` and the working tree only.
//
// Usage:
//   node scripts/component-inventory.mjs --check            (CI: exit 1 on drift)
//   node scripts/component-inventory.mjs --write [--vitest-json <file>]
//     Rewrites the table rows: keeps curated cells, refreshes mechanical cells,
//     adds rows for new components with status NEEDS VERIFICATION and drops
//     rows whose path no longer exists. Review every added or dropped row.
// Exit code: 0 clean, 1 drift or invalid rows, 2 usage error.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC = 'docs/COMPONENT-INVENTORY.md';
export const BEGIN = '<!-- component-inventory:begin -->';
export const END = '<!-- component-inventory:end -->';
export const STATUSES = ['COMPLETE', 'PARTIAL', 'PLANNED', 'BLOCKED', 'NEEDS VERIFICATION'];
export const HEADER = ['Component', 'Status', 'Files', 'Lines', 'Test files', 'Test cases', 'Evidence and limits', 'Open issues'];

/** @typedef {{ path: string, kind: 'dir' | 'file' }} Component */
/** @typedef {{ path: string, status: string, files: string, lines: string, testFiles: string, testCases: string, evidence: string, issues: string }} Row */

const ROOTS = ['src', 'extension', 'scripts', 'tests'];

/**
 * Components discovered from tracked paths: for `src`, every directory one and
 * two levels deep plus files directly under `src`; for `extension`, `scripts`
 * and `tests`, every direct child (file or directory).
 * @param {string[]} tracked repo-relative POSIX paths
 * @returns {Component[]} sorted by path
 */
export function discoverComponents(tracked) {
  /** @type {Map<string, Component>} */
  const out = new Map();
  for (const p of tracked) {
    const parts = p.split('/');
    const root = parts[0];
    if (!ROOTS.includes(root ?? '') || parts.length < 2) continue;
    const isFile1 = parts.length === 2;
    out.set(parts.slice(0, 2).join('/'), { path: parts.slice(0, 2).join('/'), kind: isFile1 ? 'file' : 'dir' });
    if (root === 'src' && parts.length >= 4) out.set(parts.slice(0, 3).join('/'), { path: parts.slice(0, 3).join('/'), kind: 'dir' });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The component that owns a tracked file: the longest component path that is
 * the file itself or one of its directories.
 * @param {string} file @param {Set<string>} paths
 */
export function ownerOf(file, paths) {
  const parts = file.split('/');
  for (let n = parts.length; n >= 1; n--) {
    const candidate = parts.slice(0, n).join('/');
    if (paths.has(candidate)) return candidate;
  }
  return undefined;
}

/** Module specifiers a TypeScript/JavaScript file imports (static, dynamic, re-export). @param {string} text */
export function importSpecifiers(text) {
  const out = new Set();
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"\n]+)['"]/g)) out.add(m[1]);
  for (const m of text.matchAll(/\bvi\.mock\(\s*['"]([^'"\n]+)['"]/g)) out.add(m[1]);
  return [...out];
}

/**
 * Resolves an import specifier from `fromFile` to a repo-relative path
 * (without extension guessing). `@/` is the `src` alias used by Vite/Vitest.
 * @param {string} fromFile @param {string} spec @returns {string | undefined}
 */
export function resolveSpecifier(fromFile, spec) {
  if (spec.startsWith('@/')) return posix.normalize(`src/${spec.slice(2)}`);
  if (!spec.startsWith('.')) return undefined;
  return posix.normalize(posix.join(posix.dirname(fromFile), spec));
}

const TEST_FILE = /^tests\/.+\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/;
const CODE = /\.(?:ts|tsx|mts|js|mjs|cjs)$/;

/**
 * Mechanical metrics per component.
 * @param {{ tracked: string[], read: (p: string) => string | undefined, vitest?: Map<string, number> }} o
 * @returns {Map<string, { files: number, lines: number, testFiles: Set<string>, testCases: number | undefined }>}
 */
export function measure(o) {
  const components = discoverComponents(o.tracked);
  const paths = new Set(components.map((c) => c.path));
  /** @type {Map<string, { files: number, lines: number, testFiles: Set<string>, testCases: number | undefined }>} */
  const m = new Map(components.map((c) => [c.path, { files: 0, lines: 0, testFiles: new Set(), testCases: undefined }]));
  for (const file of o.tracked) {
    const owner = ownerOf(file, paths);
    if (!owner) continue;
    const entry = m.get(owner);
    if (!entry) continue;
    entry.files++;
    const text = o.read(file);
    if (text !== undefined) entry.lines += text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  }
  for (const file of o.tracked) {
    if (!TEST_FILE.test(file)) continue;
    const testOwner = ownerOf(file, paths);
    if (testOwner) m.get(testOwner)?.testFiles.add(file);
    const text = o.read(file);
    if (text === undefined) continue;
    for (const spec of importSpecifiers(text)) {
      const target = resolveSpecifier(file, spec);
      if (!target || target.startsWith('tests/')) continue;
      const owner = ownerOf(target, paths) ?? ownerOf(`${target}.ts`, paths);
      if (owner) m.get(owner)?.testFiles.add(file);
    }
  }
  if (o.vitest) {
    for (const entry of m.values()) {
      let sum = 0;
      let any = false;
      for (const f of entry.testFiles) {
        const n = o.vitest.get(f);
        if (n !== undefined) {
          sum += n;
          any = true;
        }
      }
      entry.testCases = any ? sum : undefined;
    }
  }
  return m;
}

/** Test cases per test file from a Vitest `--reporter=json` report. @param {unknown} report @param {string} root */
export function vitestCounts(report, root) {
  /** @type {Map<string, number>} */
  const out = new Map();
  const results = /** @type {{ testResults?: { name?: string, assertionResults?: unknown[] }[] }} */ (report)?.testResults ?? [];
  for (const r of results) {
    if (typeof r.name !== 'string') continue;
    const rel = r.name.startsWith(root) ? r.name.slice(root.length).replace(/^\/+/, '') : r.name;
    out.set(rel, (r.assertionResults ?? []).length);
  }
  return out;
}

/** Escapes pipes that are not already escaped, so a cell survives a round trip. @param {string} s */
const cell = (s) => s.replace(/(?<!\\)\|/g, '\\|').trim();

/** Splits a Markdown table row into trimmed cells (escaped pipes allowed). @param {string} line */
export function splitRow(line) {
  const t = line.trim();
  if (!t.startsWith('|') || !t.endsWith('|')) return undefined;
  const cells = [];
  let cur = '';
  for (let i = 1; i < t.length - 1; i++) {
    const c = t[i];
    if (c === '\\' && t[i + 1] === '|') {
      cur += '\\|';
      i++;
    } else if (c === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parses the inventory table between the markers.
 * @param {string} doc @returns {{ rows: Row[], problems: string[] }}
 */
export function parseInventory(doc) {
  const problems = [];
  const b = doc.indexOf(BEGIN);
  const e = doc.indexOf(END);
  if (b < 0 || e < b) return { rows: [], problems: [`${DOC}: missing ${BEGIN} / ${END} markers`] };
  const lines = doc.slice(b + BEGIN.length, e).split(/\r?\n/).filter((l) => l.trim().startsWith('|'));
  /** @type {Row[]} */
  const rows = [];
  lines.forEach((line, i) => {
    const cells = splitRow(line);
    if (!cells) return;
    if (i === 0) {
      if (cells.join('|') !== HEADER.join('|')) problems.push(`table header must be: ${HEADER.join(' | ')}`);
      return;
    }
    if (cells.every((c) => /^:?-+:?$/.test(c))) return;
    if (cells.length !== HEADER.length) {
      problems.push(`row ${i}: expected ${HEADER.length} cells, found ${cells.length}`);
      return;
    }
    const path = /^`([^`]+)`$/.exec(cells[0] ?? '')?.[1];
    if (!path) {
      problems.push(`row ${i}: component cell must be a single code span path`);
      return;
    }
    const [, status = '', files = '', lines = '', testFiles = '', testCases = '', evidence = '', issues = ''] = cells;
    rows.push({ path, status: status.replace(/\*/g, ''), files, lines, testFiles, testCases, evidence, issues });
  });
  return { rows, problems };
}

/**
 * Coverage check: every discovered component has exactly one row, every row
 * names an existing component, statuses are valid, and anything short of
 * COMPLETE names evidence or an open issue.
 * @param {Row[]} rows @param {Component[]} components @returns {string[]}
 */
export function checkInventory(rows, components) {
  const problems = [];
  const known = new Set(components.map((c) => c.path));
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.path)) problems.push(`duplicate row for ${r.path}`);
    seen.add(r.path);
    if (!known.has(r.path)) problems.push(`${r.path}: listed but no longer exists (or is not a component); remove the row`);
    if (!STATUSES.includes(r.status)) problems.push(`${r.path}: status "${r.status}" must be one of ${STATUSES.join(', ')}`);
    if (!r.evidence || r.evidence === '-') problems.push(`${r.path}: evidence cell is empty`);
    if (r.status !== 'COMPLETE' && !/#\d+/.test(r.issues) && !/no open issue/i.test(r.issues)) problems.push(`${r.path}: status ${r.status} needs an open issue (#N) or "no open issue" in the issues cell`);
  }
  for (const c of components) if (!seen.has(c.path)) problems.push(`${c.path}: new component missing from ${DOC}; run node scripts/component-inventory.mjs --write and set its status`);
  return problems;
}

/**
 * Renders the table. Curated cells come from `rows`; mechanical cells from `metrics`.
 * @param {Component[]} components @param {Row[]} rows @param {ReturnType<typeof measure>} metrics
 */
export function renderTable(components, rows, metrics) {
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const out = [`| ${HEADER.join(' | ')} |`, `|${HEADER.map(() => '---').join('|')}|`];
  for (const c of components) {
    const r = byPath.get(c.path);
    const m = metrics.get(c.path);
    const status = r?.status ?? 'NEEDS VERIFICATION';
    const evidence = r?.evidence ?? 'New component: not yet reviewed.';
    const issues = r?.issues ?? 'no open issue';
    const testCases = m?.testCases !== undefined ? String(m.testCases) : r?.testCases || '-';
    out.push(`| \`${c.path}\` | ${status} | ${m?.files ?? 0} | ${m?.lines ?? 0} | ${m?.testFiles.size ?? 0} | ${testCases} | ${cell(evidence)} | ${cell(issues)} |`);
  }
  return out.join('\n');
}

function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).sort();
}

function reader(root) {
  return (p) => {
    if (!CODE.test(p) && !/\.(?:json|html|css|md)$/.test(p)) return undefined;
    try {
      return readFileSync(resolve(root, p), 'utf8');
    } catch {
      return undefined; // deleted in the working tree
    }
  };
}

function main(argv) {
  let root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  let mode;
  let vitestJson;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '--write') mode = a;
    else if (a === '--vitest-json') vitestJson = argv[++i];
    else if (a === '--root') root = resolve(argv[++i] ?? '.');
    else {
      console.error(`component-inventory: unknown argument ${a}`);
      return 2;
    }
  }
  if (!mode) {
    console.error('component-inventory: pass --check or --write');
    return 2;
  }
  const tracked = trackedFiles(root).filter((p) => {
    try {
      readFileSync(resolve(root, p));
      return true;
    } catch {
      return false;
    }
  });
  const components = discoverComponents(tracked);
  const docPath = resolve(root, DOC);
  const doc = readFileSync(docPath, 'utf8');
  const parsed = parseInventory(doc);
  if (mode === '--check') {
    const problems = [...parsed.problems, ...checkInventory(parsed.rows, components)];
    for (const p of problems) console.log(`component-inventory: ${p}`);
    const counts = STATUSES.map((s) => `${s} ${parsed.rows.filter((r) => r.status === s).length}`).join(', ');
    console.log(`component-inventory: ${components.length} components, ${parsed.rows.length} rows (${counts}), ${problems.length} problems`);
    return problems.length ? 1 : 0;
  }
  const vitest = vitestJson ? vitestCounts(JSON.parse(readFileSync(resolve(vitestJson), 'utf8')), root) : undefined;
  const metrics = measure({ tracked, read: reader(root), vitest });
  const table = renderTable(components, parsed.rows, metrics);
  const b = doc.indexOf(BEGIN);
  const e = doc.indexOf(END);
  if (b < 0 || e < b) {
    console.error(`component-inventory: ${DOC} needs ${BEGIN} and ${END} markers`);
    return 2;
  }
  writeFileSync(docPath, `${doc.slice(0, b + BEGIN.length)}\n${table}\n${doc.slice(e)}`);
  const added = components.filter((c) => !parsed.rows.some((r) => r.path === c.path)).map((c) => c.path);
  const dropped = parsed.rows.filter((r) => !components.some((c) => c.path === r.path)).map((r) => r.path);
  console.log(`component-inventory: wrote ${components.length} rows${added.length ? `; added (review status): ${added.join(', ')}` : ''}${dropped.length ? `; dropped: ${dropped.join(', ')}` : ''}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
