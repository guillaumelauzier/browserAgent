#!/usr/bin/env node
// Before/after comparison of two `bench:workloads` result files (#338).
//
//   node scripts/workload-compare.mjs <before.json> <after.json> [--md out.md] [--all]
//
// The comparison FAILS when the later run did less or did it wrong: a workload or
// phase is missing, a mandatory check was skipped or dropped, something was written
// twice, or a smaller share of the checks was correct. Times never fail it: they
// are printed, with the initial targets of #338, for a person to read.
//
// Exit codes: 0 no failure; 1 usage or input error; 2 files that cannot be compared
// (other fixture seed or version, synthetic vs live); 3 the comparison failed.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compare } from './perf-compare.mjs';

const share = (c) => c.correct / c.checks;
const rowsOf = (doc) => new Map(doc.rows.map((r) => [r.scenario, r]));

/** Throws unless `doc` is a workload result file whose figures can be judged. */
function assertShape(doc, name) {
  const counts = (c) => c && ['checks', 'correct', 'skipped', 'duplicateWrites'].every((k) => Number.isInteger(c[k]) && c[k] >= 0) && c.checks > 0;
  if (doc?.kind !== 'workloads' || !doc.fixtures || !Array.isArray(doc.rows) || !doc.rows.length || !doc.rows.every((r) => typeof r?.scenario === 'string' && counts(r.correctness))) {
    throw new Error(`${name} is not a bench:workloads result file`);
  }
}

/** What is wrong with one run on its own. */
export function runFailures(doc) {
  return doc.rows.flatMap(({ scenario, correctness: c }) => [
    ...(c.skipped ? [`${scenario}: ${c.skipped} of ${c.checks} mandatory checks were skipped`] : []),
    ...(c.duplicateWrites ? [`${scenario}: ${c.duplicateWrites} duplicate write(s)`] : []),
  ]);
}

/** Why `after` is not an acceptable successor of `before`, whatever its speed. */
export function failures(before, after) {
  const out = runFailures(after);
  const now = rowsOf(after);
  for (const [name, b] of rowsOf(before)) {
    const a = now.get(name);
    if (!a) {
      out.push(`${name}: not run`);
      continue;
    }
    // Per repetition, so a run with another number of repetitions can still be compared.
    const was = b.correctness.checks / b.samples;
    const is = a.correctness.checks / a.samples;
    if (is < was) out.push(`${name}: ${is} mandatory checks per run, ${was} before`);
    if (share(a.correctness) < share(b.correctness)) out.push(`${name}: ${a.correctness.correct}/${a.correctness.checks} correct, ${b.correctness.correct}/${b.correctness.checks} before`);
  }
  return out;
}

/** The initial targets, met or missed. Informational: a shared machine is too noisy to fail on. */
export function targets(doc) {
  return doc.rows.filter((r) => typeof r.targetP95Ms === 'number').map((r) => ({ scenario: r.scenario, p95: r.ms.wall.p95, target: r.targetP95Ms, met: r.ms.wall.p95 < r.targetP95Ms, modelCalls: r.modelCalls }));
}

const targetTable = (doc) => ['| Target (informational) | p95 wall | Limit | Result | Model calls |', '|---|---|---|---|---|', ...targets(doc).map((t) => `| ${t.scenario} | ${t.p95} ms | ${t.target} ms | ${t.met ? 'met' : 'missed'} | ${t.modelCalls ?? 'unmeasured'} |`)].join('\n');

const usage = 'usage: node scripts/workload-compare.mjs <before.json> <after.json> [--md out.md] [--all]';

/**
 * @param {string[]} argv
 * @param {{ read: (p: string) => string, write: (p: string, s: string) => void, out: (s: string) => void, err: (s: string) => void }} [io]
 * @returns {number}
 */
export function main(argv, io = { read: (p) => readFileSync(p, 'utf8'), write: (p, s) => writeFileSync(p, s), out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }) {
  const files = [];
  let md;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--md') md = argv[++i] ?? '';
    else if (argv[i] === '--all') all = true;
    else files.push(argv[i]);
  }
  if (files.length !== 2 || files.some((f) => f.startsWith('--')) || md === '') {
    io.err(`${usage}\n`);
    return 1;
  }
  let before;
  let after;
  try {
    [before, after] = files.map((f) => {
      const doc = JSON.parse(io.read(f));
      assertShape(doc, f);
      return doc;
    });
  } catch (e) {
    io.err(`workload-compare: ${e.message}\n`);
    return 1;
  }
  if (JSON.stringify(before.fixtures) !== JSON.stringify(after.fixtures)) {
    io.err(`workload-compare: different fixtures (${JSON.stringify(before.fixtures)} and ${JSON.stringify(after.fixtures)}): the runs did not do the same work\n`);
    return 2;
  }
  let table;
  try {
    table = compare(before, after, { all, names: files }).markdown;
  } catch (e) {
    if (e?.code !== 'MIXED_MODES') throw e;
    io.err(`workload-compare: ${e.message}\n`);
    return 2;
  }
  const failed = failures(before, after);
  const verdict = failed.length ? `**FAILED**\n\n${failed.map((f) => `- ${f}`).join('\n')}` : 'Passed: no skipped check, no duplicate write, correctness not lower. Times are informational.';
  const report = table.replace(/^# .*\n/, `# Workload baseline: before / after\n\n${verdict}\n\n${targetTable(after)}\n`);
  io.out(report);
  if (md) io.write(md, report);
  return failed.length ? 3 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
