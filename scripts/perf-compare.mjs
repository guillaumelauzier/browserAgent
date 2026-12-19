#!/usr/bin/env node
// Before/after comparison of two `bench:inference` result files (#174, PERF-23).
//
//   npm run perf:compare -- <before.json> <after.json> [--md out.md] [--all] [--allow-mixed]
//
// Input: the JSON that `BENCH_OUT=<file> npm run bench:inference` writes (synthetic
// mode) or `BENCH_LIVE=1 ... npm run bench:inference` writes (live mode).
// Output: one Markdown table per scenario (metric, before, after, delta, % change,
// better/worse by the metric's declared direction), under a header that copies
// each file's "mode". By default only changed metrics are listed; --all lists
// every metric. A synthetic file is never compared with a live one unless
// --allow-mixed is given, and then the report carries a warning row.
//
// Exit codes: 0 report written; 1 usage or input error; 2 synthetic vs live refused.
// Numbers only: the result files carry no prompt or page text, and neither does
// the report.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SYNTHETIC_LABEL = 'synthetic, Linux container, modelled latency';
export const LIVE_LABEL = 'live';

/**
 * Declared direction per metric, first match wins (matched against the dotted
 * metric path, e.g. `modelled.qwen3:8b warm.totalModelMs`). "lower" and
 * "higher" say which way is better; "none" means a change is reported without
 * a verdict (counts that must be reviewed, such as approvals asked).
 * A result file may prepend its own rules in a `directions` object
 * (`{ "<regex>": "lower" | "higher" | "none" }`).
 * @type {[RegExp, 'lower' | 'higher' | 'none'][]}
 */
export const DIRECTIONS = [
  [/(^|\.)(status|note|label|summarySource|serverSource|source)$/, 'none'],
  [/approvals?Asked|refused|blocked/i, 'none'],
  [/prefixReuseShare|cachedTokens|rowsWithIdenticalToolSequence|compilableToDeterministicPlan|rowsWritten|TokPerS$|tokensPerS/i, 'higher'],
  [/(calls|call)$|calls(\.|\[|$)|byPurpose\.|callsPerRow/i, 'lower'],
  [/tokens?$|tokens\./i, 'lower'],
  [/ms$|Ms$|MB$/, 'lower'],
  [/ops$|Ops$|opTypes|contentRequests|requests$|Requests$|Resends$|Snapshots$|Decisions$|separateInterpretAndPlan|duplicate/i, 'lower'],
  [/^composition\./, 'lower'],
  [/Chars(Sent)?$|compressionVs|LagMs\.|engineTicks|Inspections$|Seconds/, 'lower'],
  [/compressionRatio|inFlight|concurrent|count$|Count$/i, 'lower'],
];

/** "synthetic", "live" or "unknown", from the file's mode (or, for files written before PERF-23, its env.label). */
export function modeOf(doc) {
  const mode = typeof doc?.mode === 'string' ? doc.mode : typeof doc?.env?.mode === 'string' ? doc.env.mode : typeof doc?.env?.label === 'string' ? doc.env.label : undefined;
  if (mode === undefined) return { mode: '(no mode field)', kind: 'unknown' };
  const kind = /^live\b/i.test(mode) ? 'live' : /synthetic/i.test(mode) ? 'synthetic' : 'unknown';
  return { mode, kind };
}

/** Numeric, boolean and string leaves of a row as dotted paths. Arrays of strings become one `a>b>c` value. */
export function flatten(value, prefix = '', out = new Map()) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    out.set(prefix, value);
    return out;
  }
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string')) out.set(prefix, value.join('>'));
    else value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (!prefix && (k === 'scenario' || k === 'label')) continue;
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function fileRules(doc) {
  const d = doc?.directions;
  if (!d || typeof d !== 'object') return [];
  return Object.entries(d)
    .filter(([, dir]) => dir === 'lower' || dir === 'higher' || dir === 'none')
    .map(([re, dir]) => [new RegExp(re), dir]);
}

/** The declared direction of a metric path. */
export function directionOf(path, rules = DIRECTIONS) {
  for (const [re, dir] of rules) if (re.test(path)) return dir;
  return 'none';
}

/** Scenario name → flattened metrics; `extra` becomes a scenario of its own. */
export function scenarios(doc) {
  const out = new Map();
  for (const row of Array.isArray(doc?.rows) ? doc.rows : []) {
    if (!row || typeof row.scenario !== 'string') continue;
    out.set(row.scenario, flatten(row));
  }
  if (doc?.extra && typeof doc.extra === 'object' && Object.keys(doc.extra).length) out.set('extra', flatten(doc.extra));
  return out;
}

const asNumber = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
const round = (n) => (Number.isInteger(n) ? n : Math.round(n * 1000) / 1000);
const cell = (v) => (v === undefined ? '—' : String(typeof v === 'number' ? round(v) : v).replace(/\|/g, '\\|'));

/** One metric line: delta, % change and the verdict. */
export function compareMetric(path, before, after, rules = DIRECTIONS) {
  const dir = directionOf(path, rules);
  const b = asNumber(before);
  const a = asNumber(after);
  if (typeof b === 'number' && typeof a === 'number') {
    const delta = a - b;
    const pct = b === 0 ? (a === 0 ? 0 : null) : (delta / Math.abs(b)) * 100;
    const verdict = delta === 0 ? 'same' : dir === 'none' ? 'changed' : (dir === 'lower') === delta < 0 ? 'better' : 'worse';
    return { path, before, after, delta: round(delta), pct: pct === null ? null : Math.round(pct * 10) / 10, direction: dir, verdict };
  }
  const same = before === after;
  return { path, before, after, delta: null, pct: null, direction: dir, verdict: same ? 'same' : before === undefined ? 'added' : after === undefined ? 'removed' : 'changed' };
}

const MARK = { better: 'better ✅', worse: 'worse ⚠️', changed: 'changed', same: 'same', added: 'added', removed: 'removed' };

/**
 * The Markdown report. Throws an Error with `code = 'MIXED_MODES'` when one file
 * is synthetic and the other live (or a mode is unknown) and allowMixed is not set.
 */
export function compare(before, after, { allowMixed = false, all = false, names = ['before', 'after'] } = {}) {
  const mb = modeOf(before);
  const ma = modeOf(after);
  const mixed = mb.kind !== ma.kind || mb.kind === 'unknown';
  if (mixed && !allowMixed) {
    const err = new Error(
      `refusing to compare ${names[0]} (mode "${mb.mode}") with ${names[1]} (mode "${ma.mode}"): ` +
        'synthetic (modelled latency) and live numbers are not comparable. Pass --allow-mixed to compare anyway.',
    );
    err.code = 'MIXED_MODES';
    throw err;
  }
  const rules = [...fileRules(after), ...fileRules(before), ...DIRECTIONS];
  const sb = scenarios(before);
  const sa = scenarios(after);
  const names_ = [...new Set([...sb.keys(), ...sa.keys()])];
  const lines = [];
  const env = (d, k) => cell(d?.env?.[k]);
  lines.push('# Inference benchmark: before / after', '');
  lines.push('| | Before | After |', '|---|---|---|');
  lines.push(`| Mode | ${cell(mb.mode)} | ${cell(ma.mode)} |`);
  if (mixed) lines.push(`| ⚠️ Warning | Mixed modes (${cell(mb.kind)} vs ${cell(ma.kind)}): these numbers are not comparable | compared only because --allow-mixed was given |`);
  lines.push(`| SHA | ${env(before, 'sha')} | ${env(after, 'sha')} |`);
  lines.push(`| Platform | ${env(before, 'platform')} | ${env(after, 'platform')} |`);
  if (before?.env?.models || after?.env?.models) lines.push(`| Models | ${cell((before?.env?.models ?? []).join(', ') || undefined)} | ${cell((after?.env?.models ?? []).join(', ') || undefined)} |`);
  lines.push(`| Run at | ${env(before, 'at')} | ${env(after, 'at')} |`);
  lines.push('');
  const totals = { better: 0, worse: 0, changed: 0 };
  const body = [];
  const unchanged = [];
  for (const name of names_) {
    const b = sb.get(name);
    const a = sa.get(name);
    const keys = [...new Set([...(b?.keys() ?? []), ...(a?.keys() ?? [])])];
    const metrics = keys.map((k) => compareMetric(k, b?.get(k), a?.get(k), rules));
    const shown = all ? metrics : metrics.filter((m) => m.verdict !== 'same');
    for (const m of metrics) {
      if (m.verdict === 'better') totals.better++;
      else if (m.verdict === 'worse') totals.worse++;
      else if (m.verdict !== 'same') totals.changed++;
    }
    if (!shown.length) {
      unchanged.push(name);
      continue;
    }
    body.push(`## ${cell(name)}${!b ? ' (new scenario)' : !a ? ' (removed scenario)' : ''}`, '');
    body.push('| Metric | Before | After | Delta | % change | Direction |', '|---|---|---|---|---|---|');
    for (const m of shown) {
      const pct = m.pct === null ? (m.delta === null ? '—' : 'n/a') : `${m.pct > 0 ? '+' : ''}${m.pct} %`;
      const delta = m.delta === null ? '—' : `${m.delta > 0 ? '+' : ''}${cell(m.delta)}`;
      const dir = m.direction === 'none' ? '' : ` (${m.direction} is better)`;
      body.push(`| ${cell(m.path)} | ${cell(m.before)} | ${cell(m.after)} | ${delta} | ${pct} | ${MARK[m.verdict]}${dir} |`);
    }
    body.push('');
  }
  lines.push(`${names_.length} scenarios: ${totals.better} metrics better, ${totals.worse} worse, ${totals.changed} changed without a declared direction.${all ? '' : ' Unchanged metrics are hidden (--all shows them).'}`, '');
  if (unchanged.length) body.push(`Unchanged scenarios: ${unchanged.map(cell).join('; ')}.`, '');
  return { markdown: `${[...lines, ...body].join('\n').trimEnd()}\n`, mixed, totals };
}

function usage() {
  return 'usage: npm run perf:compare -- <before.json> <after.json> [--md out.md] [--all] [--allow-mixed]';
}

/**
 * CLI entry point; returns the exit code.
 * @param {string[]} argv
 * @param {{ read: (p: string) => string, write: (p: string, s: string) => void, out: (s: string) => void, err: (s: string) => void }} [io]
 * @returns {number}
 */
export function main(argv, io = { read: (p) => readFileSync(p, 'utf8'), write: (p, s) => writeFileSync(p, s), out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }) {
  const files = [];
  let md;
  let all = false;
  let allowMixed = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--md') md = argv[++i];
    else if (a === '--all') all = true;
    else if (a === '--allow-mixed') allowMixed = true;
    else if (a === '--help' || a === '-h') {
      io.out(`${usage()}\n`);
      return 0;
    } else if (a.startsWith('--')) {
      io.err(`unknown option ${a}\n${usage()}\n`);
      return 1;
    } else files.push(a);
  }
  if (files.length !== 2 || (md !== undefined && !md)) {
    io.err(`${usage()}\n`);
    return 1;
  }
  const docs = [];
  for (const f of files) {
    try {
      docs.push(JSON.parse(io.read(f)));
    } catch (e) {
      io.err(`cannot read ${f} as JSON: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }
  let report;
  try {
    report = compare(docs[0], docs[1], { all, allowMixed, names: files });
  } catch (e) {
    if (e?.code === 'MIXED_MODES') {
      io.err(`perf-compare: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  if (report.mixed) io.err('perf-compare: WARNING mixed modes; the report says so in its header.\n');
  io.out(report.markdown);
  if (md) io.write(md, report.markdown);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
