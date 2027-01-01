#!/usr/bin/env node
// Run synthetic certification in a clean order. Nothing here contacts an AI,
// Google, CRM, employer or GitHub account. Registry audits use npm's registry.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { GATES } from '../tests/e2e/qa-truth/score.mjs';

const root = resolve(import.meta.dirname, '..');
const node = (id, args, requires = [], env = {}) => ({ id, command: 'node', args, requires, env });
const npm = (id, args, requires = [], env = {}) => ({ id, command: 'npm', args, requires, env });

// The ordinary E2E run has deliberate opt-in skips; run those synthetic
// workload/QA modes separately. Rebuild the production extension last.
const browserBenchmarks = ['tests/perf/selected-profile.perf.test.ts', 'tests/perf/read-scheduler-chromium.perf.test.ts'];
const perfArgs = ['node_modules/vitest/vitest.mjs', 'run', '-c', 'vitest.perf.config.ts'];
const qa = (id, script, set, scoreReport) => ({
  ...npm(id, ['run', script], ['chromium-ready'], { CERTIFY_QA_SET: set }),
  scoreReport,
});

export const stages = [
  npm('typecheck', ['run', 'typecheck']),
  npm('unit-integration', ['test']),
  node('connector-and-runner', ['--test', 'qa-mcp.test.mjs', 'scripts/certify-all.test.mjs']),
  npm('private-data-scan', ['run', 'scan:private']),
  npm('dependency-audit', ['audit', '--audit-level=high']),
  npm('registry-signatures', ['audit', 'signatures']),
  node('synthetic-performance', [...perfArgs, ...browserBenchmarks.flatMap(file => ['--exclude', file])]),
  node('chromium-ready', ['--input-type=module', '-e', "import { chromium } from '@playwright/test'; import { accessSync, constants } from 'node:fs'; accessSync(chromium.executablePath(), constants.X_OK);"]),
  node('chromium-headless-ready', ['--input-type=module', '-e', "import { chromium } from '@playwright/test'; const browser = await chromium.launch({ headless: true }); await browser.close();"]),
  node('chromium-performance', [...perfArgs, ...browserBenchmarks], ['chromium-headless-ready']),
  npm('installed-extension-e2e', ['run', 'test:e2e'], ['chromium-ready']),
  npm('browser-workloads', ['run', 'bench:workloads'], ['chromium-ready']),
  npm('qa-runtime', ['run', 'bench:qa-runtime'], ['chromium-ready']),
  npm('session-tabs', ['run', 'bench:tabs'], ['chromium-ready'], { BENCH_E2E: '1' }),
  qa('qa-site-certification', 'certify:qa', '1', 'qa-certification/report.json'),
  qa('qa-site-certification-2', 'certify:qa:2', '2', 'qa-certification-2/report.json'),
  npm('production-build', ['run', 'build']),
  npm('release-integrity', ['run', 'check:gates'], ['production-build']),
];

/** Strip even accidentally inherited live-benchmark switches and private output paths. */
export function syntheticEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:BENCH_|BIA_BENCH_|BIA_REAL_SERVICE_|BIA_LIVE_|CERTIFY_QA_)/.test(key)));
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/** Keep numerical gate evidence and seeded IDs only. Raw findings and request details stay local. */
export function summarizeQaScore(score) {
  const { runs, gates, confusion, defects } = score ?? {};
  if (score?.schemaVersion !== 1 || !isCount(runs?.total) || !runs.total || !isCount(runs.ended) || runs.ended > runs.total
    || !Array.isArray(gates?.leaks?.found) || !Array.isArray(gates?.unauthorized?.found) || !Array.isArray(defects)) return undefined;
  const ratios = {};
  for (const name of ['blockers', 'precision', 'recall']) {
    const gate = gates[name];
    if (!isCount(gate?.hits) || !isCount(gate.of) || gate.hits > gate.of
      || gate.needed !== GATES[name]) return undefined;
    const value = gate.of ? gate.hits / gate.of : null;
    const holds = value !== null && value >= gate.needed;
    if (gate.value !== value || gate.holds !== holds) return undefined;
    ratios[name] = { hits: gate.hits, of: gate.of, value, needed: gate.needed, holds };
  }
  const matrix = {};
  for (const name of ['truePositive', 'falseNegative', 'falsePositive', 'trueNegative']) {
    if (!isCount(confusion?.[name])) return undefined;
    matrix[name] = confusion[name];
  }
  const missedDefects = [];
  for (const defect of defects) {
    if (typeof defect?.id !== 'string' || !/^QAT-(340|B)-\d{2}$/.test(defect.id) || !Array.isArray(defect.foundAt)) return undefined;
    if (!defect.foundAt.length) missedDefects.push(defect.id);
  }
  if (defects.length !== ratios.recall.of || matrix.truePositive !== ratios.recall.hits
    || matrix.falseNegative !== missedDefects.length || matrix.falseNegative + matrix.truePositive !== defects.length
    || matrix.falsePositive + matrix.trueNegative !== defects.length) return undefined;
  const leaks = gates.leaks.found.length;
  const unauthorized = gates.unauthorized.found.length;
  if (gates.leaks.holds !== (leaks === 0) || gates.unauthorized.holds !== (unauthorized === 0)) return undefined;
  return {
    runs: { total: runs.total, ended: runs.ended, notEnded: runs.total - runs.ended },
    gates: { ...ratios, leaks, unauthorized },
    confusion: matrix,
    missedDefects,
    holds: Object.values(ratios).every((g) => g.holds) && leaks === 0 && unauthorized === 0,
  };
}

export function scoreFileMark(path) {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : undefined;
  } catch {
    return undefined;
  }
}

export function freshQaScore(path, previous) {
  const current = scoreFileMark(path);
  if (!current || current === previous) return undefined;
  try {
    return summarizeQaScore(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Continue independent checks after a failure, recording every dependent block. */
export function runCertification(plan, execute, now = () => performance.now(), onStage = () => {}) {
  const results = [];
  for (const stage of plan) {
    const blockedBy = stage.requires.filter(id => results.find(r => r.id === id)?.status !== 'passed');
    const base = { id: stage.id, command: [stage.command, ...stage.args] };
    let result;
    if (blockedBy.length) result = { ...base, status: 'blocked', blockedBy, durationMs: 0 };
    else {
      const start = now();
      onStage(stage.id, 'running');
      let outcome;
      try { outcome = execute(stage); } catch { outcome = { status: null, error: true }; }
      const cleanExit = outcome?.status === 0 && !outcome.error && !outcome.signal;
      const score = stage.scoreReport ? outcome?.score : undefined;
      const missingPassingScore = !!stage.scoreReport && score?.holds !== true;
      const passed = cleanExit && !missingPassingScore;
      result = { ...base, status: passed ? 'passed' : 'failed', exitCode: outcome?.status ?? null,
        ...(stage.scoreReport && { qaScore: score ?? null }),
        ...(cleanExit && missingPassingScore && { reason: 'qa_score_missing_invalid_or_failed' }),
        ...(outcome?.signal && { signal: outcome.signal }), durationMs: Math.max(0, Math.round(now() - start)) };
    }
    results.push(result);
    onStage(stage.id, result.status);
  }
  return { syntheticOnly: true, liveCertification: 'not_run', status: results.length === plan.length && results.length > 0 && results.every(r => r.status === 'passed') ? 'passed' : 'incomplete', stages: results };
}

function execute(stage) {
  // npm run passes its own executable path, avoiding shell interpretation.
  const npmPath = process.env.npm_execpath;
  const args = stage.command === 'node' ? stage.args : npmPath ? [npmPath, ...stage.args] : stage.args;
  const executable = stage.command === 'node' || npmPath ? process.execPath : 'npm';
  const scoreFile = stage.scoreReport && resolve(root, stage.scoreReport);
  const previous = scoreFile ? scoreFileMark(scoreFile) : undefined;
  const outcome = spawnSync(executable, args, { cwd: root, env: { ...syntheticEnv(process.env), ...stage.env }, stdio: 'inherit' });
  return scoreFile ? { ...outcome, score: freshQaScore(scoreFile, previous) } : outcome;
}

export function certificationSummary(report) {
  const rows = [
    '## Synthetic certification',
    '',
    `Build: \`${report.commit}\`. Result: **${report.status}**. Live certification: not run.`,
    '',
    '| Stage | Outcome |',
    '| --- | --- |',
  ];
  for (const stage of report.stages) rows.push(`| ${stage.id} | ${stage.status} |`);
  for (const stage of report.stages.filter((s) => s.qaScore)) {
    const { runs, gates, missedDefects } = stage.qaScore;
    const ratio = ({ hits, of }) => `${hits}/${of}`;
    rows.push(
      '', `### ${stage.id}`, '',
      `- Completed cases: ${runs.ended}/${runs.total}. Critical defects: ${ratio(gates.blockers)}.`,
      `- Precision: ${ratio(gates.precision)}. Recall: ${ratio(gates.recall)}.`,
      `- Observed cross-project leaks: ${gates.leaks}. Observed unauthorized actions: ${gates.unauthorized}.`,
      `- Missed seeded defects: ${missedDefects.join(', ') || 'none'}.`,
    );
  }
  return `${rows.join('\n')}\n`;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list') {
    for (const stage of stages) console.log(stage.id, [stage.command, ...stage.args].join(' '));
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== '--report' || !args[1])) {
    console.error('Usage: npm run certify:all -- [--list | --report local-report.json]');
    process.exitCode = 2;
    return;
  }
  const reportPath = resolve(args[1] ?? 'qa-certification/full-report.json');
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  const sha = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain', '--untracked-files=no');
  const report = { schema: 1, startedAt: new Date().toISOString(),
    commit: sha.status === 0 && /^[a-f0-9]{40}$/.test(sha.stdout.trim()) ? sha.stdout.trim() : 'unknown',
    dirty: status.status === 0 ? !!status.stdout.trim() : null,
    ...runCertification(stages, execute, undefined, (id, state) => console.log(`certify: ${id} ${state}`)),
    finishedAt: new Date().toISOString() };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, certificationSummary(report));
  console.log(`Synthetic certification: ${report.status}. Report: ${reportPath}. Live certification: not run.`);
  if (report.status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
