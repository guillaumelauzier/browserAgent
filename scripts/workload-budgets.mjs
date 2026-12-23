#!/usr/bin/env node
// Limits for bench:workloads results (#372).
//
//   node scripts/workload-budgets.mjs check <result.json> [--times limits.json]
//   node scripts/workload-budgets.mjs calibrate <result.json>... --out limits.json
//
// Counts and correctness have fixed limits in tests/perf/budgets/workloads.json and
// hold on every machine. Times have none until they are calibrated from at least
// four runs on one machine; those limits are refused on any other machine.
//
// Exit codes: 0 within the limits; 1 usage or input error; 2 time limits of another
// machine or build of the fixtures; 3 over a limit.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUDGETS = JSON.parse(readFileSync(resolve(import.meta.dirname, '../tests/perf/budgets/workloads.json'), 'utf8')).workloads;
export const MIN_RUNS = 4;
/** Room above the slowest calibration run. */
const MARGIN = 1.5;
const TIMES = ['wall', 'firstVerified'];

/** Every broken count or correctness limit, in words. `complete`: a workload that is missing counts too. */
export function overBudget(doc, { budgets = BUDGETS, complete = false } = {}) {
  const out = [];
  for (const r of doc.rows) {
    const b = budgets[r.workload];
    if (!b) {
      out.push(`${r.scenario}: has no limits in tests/perf/budgets/workloads.json`);
      continue;
    }
    const c = r.correctness;
    const wrong = c.checks - c.correct - c.skipped;
    if (wrong) out.push(`${r.scenario}: ${wrong} of ${c.checks} results are wrong`);
    if (c.skipped) out.push(`${r.scenario}: ${c.skipped} of ${c.checks} results are missing`);
    if (c.duplicateWrites) out.push(`${r.scenario}: ${c.duplicateWrites} repeated write(s) or page load(s)`);
    if (c.checks / r.samples < b.checks) out.push(`${r.scenario}: ${c.checks / r.samples} checks per run, at least ${b.checks} are required`);
    for (const key of ['modelCalls', 'modelTokens', 'tabs']) {
      if (r[key] === undefined) {
        if (!r.unmeasured?.[key]) out.push(`${r.scenario}: ${key} is missing without a reason`);
      } else if (r[key] > b[key]) out.push(`${r.scenario}: ${key} ${r[key]}, limit ${b[key]}`);
    }
  }
  if (complete) for (const name of Object.keys(budgets)) if (!doc.rows.some((r) => r.workload === name)) out.push(`${name}: not run`);
  return out;
}

const machineOf = (doc) => ({ mode: doc.mode, cpu: doc.env.cpu, cpus: doc.env.cpus, memoryGb: doc.env.memoryGb, node: doc.env.node, browser: doc.env.browser, fixtures: doc.fixtures });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Time limits from repeated runs on one machine. */
export function calibrate(docs) {
  if (docs.length < MIN_RUNS) throw new Error(`calibration needs at least ${MIN_RUNS} runs, got ${docs.length}`);
  const machine = machineOf(docs[0]);
  if (!docs.every((d) => same(machineOf(d), machine))) throw new Error('the runs come from different machines, browsers or fixtures');
  const bad = docs.flatMap((d) => overBudget(d));
  if (bad.length) throw new Error(`a run is wrong, so its times say nothing: ${bad[0]}`);
  /** @type {Record<string, Record<string, { limitMs: number, slowestMs: number, fastestMs: number }>>} */
  const limits = {};
  for (const name of new Set(docs.flatMap((d) => d.rows.map((r) => r.scenario)))) {
    const rows = docs.flatMap((d) => d.rows.filter((r) => r.scenario === name));
    if (rows.length !== docs.length) throw new Error(`${name}: not in every run`);
    limits[name] = Object.fromEntries(TIMES.map((t) => {
      const p95 = rows.map((r) => r.ms[t].p95);
      return [t, { limitMs: Math.ceil(Math.max(...p95) * MARGIN), slowestMs: Math.max(...p95), fastestMs: Math.min(...p95) }];
    }));
  }
  return { kind: 'workload-times', runs: docs.length, margin: MARGIN, machine, limits };
}

/** Broken time limits; throws when they were calibrated somewhere else. */
export function overTime(doc, times) {
  if (times?.kind !== 'workload-times') throw new Error('this is not a file made by calibrate');
  if (!same(machineOf(doc), times.machine)) throw new Error('these time limits were calibrated on another machine, browser or fixture version');
  return doc.rows.flatMap((r) => TIMES.flatMap((t) => {
    const l = times.limits[r.scenario]?.[t];
    return l && r.ms[t].p95 > l.limitMs ? [`${r.scenario}: ${t} p95 ${r.ms[t].p95} ms, limit ${l.limitMs} ms (slowest calibration run ${l.slowestMs} ms)`] : [];
  }));
}

export function main(argv) {
  const [command, ...rest] = argv;
  const files = [];
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[++i];
    else files.push(rest[i]);
  }
  const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
  try {
    if (command === 'calibrate' && files.length && opt.out) {
      const made = calibrate(files.map(read));
      writeFileSync(opt.out, `${JSON.stringify(made, null, 2)}\n`);
      console.log(`Time limits for ${Object.keys(made.limits).length} workloads from ${made.runs} runs: ${opt.out}`);
      return 0;
    }
    if (command === 'check' && files.length === 1) {
      const doc = read(files[0]);
      const over = overBudget(doc, { complete: true });
      if (opt.times) {
        try {
          const times = read(opt.times);
          over.push(...overTime(doc, times));
          const without = doc.rows.filter((r) => !times.limits[r.scenario]).map((r) => r.scenario);
          if (without.length) console.log(`No time limit yet for: ${without.join(', ')}`);
        } catch (e) {
          console.error(`workload-budgets: ${e.message}`);
          return 2;
        }
      }
      for (const o of over) console.error(`OVER ${o}`);
      if (!over.length) console.log(`Within the limits${opt.times ? ', times included' : '. Times were not checked'}.`);
      return over.length ? 3 : 0;
    }
  } catch (e) {
    console.error(`workload-budgets: ${e.message}`);
    return 1;
  }
  console.error('usage: node scripts/workload-budgets.mjs check <result.json> [--times limits.json] | calibrate <result.json>... --out limits.json');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
