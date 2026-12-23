#!/usr/bin/env node
// Before/after measurement of two builds on the same machine and workloads (#372).
//
//   npm run bench:builds -- --before <git ref> [--after <git ref>] [--rounds 4] [--out-dir dir]
//
// Each ref is checked out and built in its own temporary worktree. The builds take
// turns (before, after, after, before, ...), so a machine that gets slower or faster
// meanwhile affects both. Writes every result file and report.md to --out-dir.
// Synthetic data and local mock services only; nothing leaves the machine.
//
// Exit codes: 0 compared; 1 usage or a run failed; 2 not comparable (other fixtures
// or machine); 3 the later build did less, did it wrong or wrote something twice.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { failures } from './workload-compare.mjs';

/** The harness itself. When it differs between the refs, the report says so. */
const HARNESS = ['scripts/bench-workloads.mjs', 'tests/perf/workloads.perf.test.ts', 'tests/perf/workloadNode.ts', 'tests/perf/workloadStats.ts', 'tests/perf/workloadFixtures.ts', 'tests/e2e/perf-workloads.spec.ts'];
const TIMES = [['Whole run', 'wall'], ['Local time', 'active'], ['First verified result', 'firstVerified']];
const COUNTS = [['Model calls', 'modelCalls'], ['Model tokens', 'modelTokens'], ['Most tabs', 'tabs']];

const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(n < 10 ? 1 : 0)} ms`);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const range = (xs) => `${ms(median(xs))} (${ms(Math.min(...xs))} to ${ms(Math.max(...xs))})`;

/** Clear only when no round of one build overlaps a round of the other. */
export function difference(before, after) {
  const percent = Math.round((median(after) / median(before) - 1) * 100);
  if (Math.max(...after) < Math.min(...before)) return { clear: 'faster', percent };
  if (Math.min(...after) > Math.max(...before)) return { clear: 'slower', percent };
  return { clear: undefined, percent };
}

/** Why the two sets of runs must not be compared. */
export function incomparable(before, after) {
  const all = [...before, ...after];
  const same = (what, f) => (new Set(all.map((d) => JSON.stringify(f(d)))).size > 1 ? [`the runs differ in ${what}`] : []);
  return [...same('fixtures', (d) => d.fixtures), ...same('mode', (d) => d.mode), ...same('machine', (d) => [d.env.cpu, d.env.cpus, d.env.memoryGb]), ...same('browser', (d) => d.env.browser), ...same('Node version', (d) => d.env.node)];
}

/** @returns {{ failed: string[], markdown: string }} */
export function report(before, after, { sameHarness = true } = {}) {
  // Each later run against every earlier one: one bad round is enough to fail.
  const failed = [...new Set(after.flatMap((a) => before.flatMap((b) => failures(b, a))))];
  const rows = (docs, name) => docs.map((d) => d.rows.find((r) => r.scenario === name)).filter(Boolean);
  const names = [...new Set(after.flatMap((d) => d.rows.map((r) => r.scenario)))];
  const equal = (b, a) => b.length === before.length && a.length === after.length && new Set([...b, ...a].map((r) => r.correctness.checks / r.samples)).size === 1 && [...b, ...a].every((r) => r.correctness.correct === r.correctness.checks && !r.correctness.skipped && !r.correctness.duplicateWrites);
  const e = after[0].env;
  const out = [
    '# Two builds on the same workloads', '',
    failed.length ? `**FAILED**\n\n${failed.map((f) => `- ${f}`).join('\n')}` : 'Passed: the later build did the same checks, all correct, and wrote nothing twice.', '',
    `- Before: \`${before[0].env.sha.slice(0, 8)}\`, after: \`${e.sha.slice(0, 8)}\`. ${before.length} rounds each, in turns.`,
    `- ${after[0].mode}. ${e.cpu}, ${e.cpus} CPUs, ${e.memoryGb} GB, Node ${e.node}, ${/Chrome\/\d+/.exec(e.browser ?? '')?.[0] ?? 'browser unknown'}.`,
    `- ${sameHarness ? 'Both builds ran the same benchmark code.' : '**The benchmark code differs between the builds.** Part of a difference may come from it.'}`,
    '- Local mocks and a scripted model: no provider time, no cost.', '',
    'Times are the median of the rounds\' p50, with the lowest and highest round. "Faster" and "slower" are said only when no round of one build overlaps the other, and only when both did the same checks correctly.', '',
    '| Workload | Time | Before | After | Difference |', '|---|---|---|---|---|',
  ];
  for (const name of names) {
    const [b, a] = [rows(before, name), rows(after, name)];
    for (const [label, key] of TIMES) {
      const [x, y] = [b, a].map((r) => r.map((v) => v.ms[key].p50));
      if (!x.length) out.push(`| ${name} | ${label} | not measured | ${range(y)} | new |`);
      else {
        const d = difference(x, y);
        out.push(`| ${name} | ${label} | ${range(x)} | ${range(y)} | ${!equal(b, a) ? 'not compared: different or wrong results' : d.clear ? `**${d.clear}**, ${d.percent > 0 ? '+' : ''}${d.percent} %` : 'no clear difference'} |`);
      }
    }
  }
  out.push('', '| Workload | Runs before / after | p95 whole run, worst round | Waiting for services, worst p50 | Waiting for approval, worst p50 | Memory, largest | Correct |', '|---|---|---|---|---|---|---|');
  for (const name of names) {
    const sides = [rows(before, name), rows(after, name)];
    // The largest value over the rounds; a metric missing from one round is unmeasured.
    const most = (get, f) => sides.map((r) => {
      const values = r.map(get);
      return !values.length || values.includes(undefined) ? 'unmeasured' : f(Math.max(...values));
    }).join(' / ');
    const total = (r, k) => r.reduce((n, x) => n + x.correctness[k], 0);
    out.push(`| ${name} | ${sides.map((r) => r.reduce((n, x) => n + x.samples, 0)).join(' / ')} | ${most((r) => r.ms.wall.p95, ms)} | ${most((r) => r.ms.networkMs?.p50, ms)} | ${most((r) => r.ms.approvalMs?.p50, ms)} | ${most((r) => r.memoryMb, (n) => `${Math.round(n)} MB`)} | ${sides.map((r) => `${total(r, 'correct')} of ${total(r, 'checks')}`).join(' / ')} |`);
  }
  const changed = names.flatMap((name) => COUNTS.flatMap(([label, key]) => {
    const [b, a] = [rows(before, name), rows(after, name)].map((r) => [...new Set(r.map((x) => x[key]))].join(' or '));
    return b && a !== b ? [`- ${name}, ${label.toLowerCase()}: ${b} before, ${a} after`] : [];
  }));
  out.push('', changed.length ? `Counts that changed:\n\n${changed.join('\n')}` : 'Model calls, model tokens and the most tabs open are the same in both builds.');
  return { failed, markdown: `${out.join('\n')}\n` };
}

function main(argv) {
  const root = resolve(import.meta.dirname, '..');
  const opt = { after: 'HEAD', rounds: '4', 'out-dir': 'bench-builds' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].slice(2);
    if (!argv[i].startsWith('--') || !['before', 'after', 'rounds', 'out-dir'].includes(key) || !argv[i + 1]) return usage();
    opt[key] = argv[i + 1];
  }
  const rounds = Number(opt.rounds);
  if (!opt.before || !Number.isInteger(rounds) || rounds < 1 || rounds > 20) return usage();
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  const run = (cwd, cmd, a) => {
    const r = spawnSync(cmd, a, { cwd, stdio: 'inherit' });
    if (r.status !== 0 && r.status !== 3) throw new Error(`${cmd} ${a.join(' ')} failed`);
  };
  const out = resolve(opt['out-dir']);
  mkdirSync(out, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'bia-builds-'));
  const sides = ['before', 'after'].map((name) => ({ name, sha: git('rev-parse', '--verify', `${opt[name]}^{commit}`), dir: join(tmp, name), docs: [] }));
  try {
    for (const s of sides) {
      git('worktree', 'add', '--detach', s.dir, s.sha);
      if (!existsSync(join(s.dir, HARNESS[0]))) throw new Error(`${s.name} (${s.sha.slice(0, 8)}) has no bench:workloads: use dae7d287 or later`);
      // The same dependencies are shared, others are installed from that ref's lockfile.
      if (readFileSync(join(s.dir, 'package-lock.json'), 'utf8') === readFileSync(join(root, 'package-lock.json'), 'utf8')) symlinkSync(join(root, 'node_modules'), join(s.dir, 'node_modules'), 'dir');
      else run(s.dir, 'npm', ['ci']);
      run(s.dir, 'npm', ['run', '-s', 'build:e2e']);
    }
    for (let i = 0; i < rounds; i++) {
      for (const s of i % 2 ? [...sides].reverse() : sides) {
        const file = join(out, `${s.name}-${i + 1}.json`);
        run(s.dir, 'node', ['scripts/bench-workloads.mjs', '--skip-build', '--out', file]);
        s.docs.push(JSON.parse(readFileSync(file, 'utf8')));
      }
    }
    const [b, a] = sides.map((s) => s.docs);
    const no = incomparable(b, a);
    if (no.length) {
      console.error(`bench-builds: ${no.join('; ')}`);
      return 2;
    }
    const { failed, markdown } = report(b, a, { sameHarness: !git('diff', '--name-only', sides[0].sha, sides[1].sha, '--', ...HARNESS) });
    writeFileSync(join(out, 'report.md'), markdown);
    console.log(markdown);
    return failed.length ? 3 : 0;
  } catch (e) {
    console.error(`bench-builds: ${e.message}`);
    return 1;
  } finally {
    for (const s of sides) if (existsSync(s.dir)) git('worktree', 'remove', '--force', s.dir);
    rmSync(tmp, { recursive: true, force: true });
  }
}
function usage() {
  console.error('usage: npm run bench:builds -- --before <git ref> [--after <git ref>] [--rounds 4] [--out-dir dir]');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
