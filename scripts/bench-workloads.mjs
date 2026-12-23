#!/usr/bin/env node
// The five workloads (#338) and the long-run scenarios (#372): runs the Node part and
// the two Chromium parts, and merges them into one result file that scripts/workload-compare.mjs reads.
//
//   npm run bench:workloads -- [--out result.json] [--skip-build]
//
// --skip-build reuses dist-e2e/ (it must be the build of this commit). Synthetic
// data and local mock services only; nothing leaves the machine.
//
// Exit codes: 0 every part ran, every check was done, correct and written once, and the
// counts are within tests/perf/budgets/workloads.json; 1 usage or a part failed; 3 a
// check or a limit was broken (the file is still written, so the run can be compared).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { overBudget } from './workload-budgets.mjs';
import { targets } from './workload-compare.mjs';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
let out;
let build = true;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) out = resolve(args[++i]);
  else if (args[i] === '--skip-build') build = false;
  else {
    console.error('usage: npm run bench:workloads -- [--out result.json] [--skip-build]');
    process.exit(1);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'bia-workloads-'));
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const run = (cmd, a, env = {}) => {
  const r = spawnSync(cmd, a, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} failed`);
};
const part = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

try {
  const loadBefore = loadavg()[0];
  if (build) run('npm', ['run', '-s', 'build:e2e']);
  run('npx', ['vitest', 'run', '-c', 'vitest.perf.config.ts', 'tests/perf/workloads.perf'], { BENCH_OUT: join(dir, 'node.json') });
  run('npx', ['playwright', 'test', '--trace', 'off', '--workers=1', 'tests/e2e/perf-workloads.spec.ts'], { BENCH_E2E: '1', BENCH_OUT: join(dir, 'chromium.json') });
  run('npx', ['playwright', 'test', '--trace', 'off', '--workers=1', 'tests/e2e/perf-scenarios.spec.ts'], { BENCH_E2E: '1', BENCH_SCENARIOS_OUT: join(dir, 'scenarios.json') });
  const node = part('node.json');
  const chromium = part('chromium.json');
  const doc = {
    kind: 'workloads',
    mode: `synthetic, ${process.env.CI ? 'CI' : 'local machine'}, ${process.platform} ${process.arch}`,
    fixtures: node.fixtures,
    env: {
      sha: git('rev-parse', 'HEAD') + (git('status', '--porcelain', '--untracked-files=no') ? '-dirty' : ''),
      platform: `${process.platform} ${process.arch}`,
      cpu: cpus()[0]?.model ?? 'unknown', cpus: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30),
      loadBefore, node: process.version, browser: chromium.userAgent, at: new Date().toISOString(),
    },
    directions: { '^throughputPerSecond$|^correctness\\.correct$': 'higher', '^correctness\\.(skipped|duplicateWrites)$': 'lower', '^(samples|targetP95Ms|correctness\\.checks)$': 'none' },
    rows: [...node.rows, ...chromium.rows, ...part('scenarios.json').rows],
  };
  if (out) writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  for (const r of doc.rows) {
    const t = (s) => `${s.p50}/${s.p95}`;
    const c = r.correctness;
    console.log(`BENCH ${r.scenario}: n=${r.samples} wall p50/p95=${t(r.ms.wall)} ms active=${t(r.ms.active)} ms first=${t(r.ms.firstVerified)} ms model=${r.modelCalls ?? 'unmeasured'} tabs=${r.tabs ?? 'unmeasured'} ${r.throughputPerSecond} ${r.unit}/s correct=${c.correct}/${c.checks} skipped=${c.skipped} duplicates=${c.duplicateWrites}`);
  }
  for (const t of targets(doc)) console.log(`TARGET ${t.scenario}: p95 ${t.p95} ms, limit ${t.target} ms: ${t.met ? 'met' : 'missed'} (informational)`);
  const wrong = overBudget(doc, { complete: true });
  for (const w of wrong) console.error(`FAILED ${w}`);
  if (wrong.length) process.exitCode = 3;
} catch (e) {
  console.error(`bench-workloads: ${e.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
