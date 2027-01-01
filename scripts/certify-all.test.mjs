import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { certificationSummary, freshQaScore, runCertification, scoreFileMark, stages, summarizeQaScore, syntheticEnv } from './certify-all.mjs';

const rawScore = {
  schemaVersion: 1,
  runs: { total: 3, ended: 2, notEnded: [{ note: 'private fixture detail' }] },
  gates: {
    blockers: { hits: 1, of: 1, value: 1, needed: 1, holds: true },
    precision: { hits: 2, of: 2, value: 1, needed: 0.9, holds: true },
    recall: { hits: 1, of: 1, value: 1, needed: 0.9, holds: true },
    leaks: { found: [], holds: true },
    unauthorized: { found: [], holds: true },
  },
  confusion: { truePositive: 1, falseNegative: 0, falsePositive: 0, trueNegative: 1 },
  defects: [{ id: 'QAT-B-01', foundAt: [390], title: 'private fixture title' }],
};
const score = summarizeQaScore(rawScore);

test('full certification has fixed independent and dependent synthetic stages', () => {
  const ids = stages.map(s => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of stages) for (const dependency of s.requires) assert.ok(ids.indexOf(dependency) >= 0 && ids.indexOf(dependency) < ids.indexOf(s.id));
  for (const id of ['unit-integration', 'synthetic-performance', 'chromium-performance', 'installed-extension-e2e', 'browser-workloads', 'qa-site-certification', 'qa-site-certification-2', 'release-integrity']) assert.ok(ids.includes(id));
  assert.deepEqual(stages.find(s => s.id === 'qa-site-certification').env, { CERTIFY_QA_SET: '1' });
  assert.deepEqual(stages.find(s => s.id === 'qa-site-certification-2').args, ['run', 'certify:qa:2']);
  assert.deepEqual(stages.find(s => s.id === 'qa-site-certification-2').env, { CERTIFY_QA_SET: '2' });
  assert.equal(ids.at(-2), 'production-build');
  assert.equal(ids.at(-1), 'release-integrity');
  assert.ok(stages.every(s => !s.args.some(a => a === 'test:smoke:live' || a === 'test:live:recovery')));
});

test('one failure blocks only dependent stages and does not misreport full certification', () => {
  const observed = [];
  const report = runCertification(stages, stage => {
    observed.push(stage.id);
    return { status: ['chromium-ready', 'chromium-headless-ready'].includes(stage.id) ? 1 : 0 };
  }, () => 10);
  assert.equal(report.status, 'incomplete');
  assert.equal(report.liveCertification, 'not_run');
  assert.equal(report.stages.length, stages.length);
  assert.equal(report.stages.find(s => s.id === 'installed-extension-e2e').status, 'blocked');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification').status, 'blocked');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification-2').status, 'blocked');
  assert.ok(!observed.includes('installed-extension-e2e'));
  assert.equal(report.stages.find(s => s.id === 'chromium-performance').status, 'blocked');
  assert.ok(observed.includes('synthetic-performance'));
  assert.ok(stages.find(s => s.id === 'synthetic-performance').args.includes('--exclude'));
  assert.ok(observed.includes('production-build'));
  assert.ok(observed.includes('release-integrity'));
});

test('a process error or signal fails the stage, while all-zero results pass synthetic-only', () => {
  for (const execute of [() => { throw Error('private child details'); }, () => ({ status: null, signal: 'SIGTERM' }), () => ({ status: 0, error: true })]) {
    const report = runCertification(stages.slice(0, 1), execute);
    assert.equal(report.status, 'incomplete');
    assert.equal(report.stages[0].status, 'failed');
    assert.ok(!JSON.stringify(report).includes('private child details'));
  }
  const report = runCertification(stages, () => ({ status: 0, score }));
  assert.equal(report.status, 'passed');
  assert.equal(report.liveCertification, 'not_run');
});

test('ambient live settings and custom benchmark output paths are not inherited', () => {
  const env = syntheticEnv({ PATH: 'fixture', BENCH_LIVE: '1', BENCH_E2E: '1', BENCH_OUT: 'private', BIA_BENCH_BASE_URL: 'private', BIA_REAL_SERVICE_ALLOW_SPEND: '1', CERTIFY_QA_OUT: 'private', CERTIFY_QA_SET: '2', BIA_LIVE_PROJECT: 'private' });
  assert.deepEqual(env, { PATH: 'fixture' });
});

test('a failed second QA set cannot be hidden by a passing first set or release build', () => {
  const report = runCertification(stages, stage => ({ status: stage.id === 'qa-site-certification-2' ? 1 : 0, score }));
  assert.equal(report.status, 'incomplete');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification').status, 'passed');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification-2').status, 'failed');
  assert.equal(report.stages.find(s => s.id === 'release-integrity').status, 'passed');
});

test('a successful process cannot replace current, passing QA score evidence', () => {
  const stage = { ...stages.find((s) => s.id === 'qa-site-certification-2'), requires: [] };
  for (const evidence of [undefined, { ...score, holds: false }]) {
    const report = runCertification([stage], () => ({ status: 0, score: evidence }));
    assert.equal(report.status, 'incomplete');
    assert.equal(report.stages[0].reason, 'qa_score_missing_invalid_or_failed');
  }
  const report = runCertification([stage], () => ({ status: 0, score }));
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.stages[0].qaScore, score);
});

test('copies aggregate QA evidence without report text and validates the original thresholds', () => {
  assert.deepEqual(score.runs, { total: 3, ended: 2, notEnded: 1 });
  assert.equal(score.gates.precision.hits, 2);
  assert.equal(score.gates.leaks, 0);
  assert.equal(score.holds, true);
  assert.doesNotMatch(JSON.stringify(score), /private fixture/);
  const failed = structuredClone(rawScore);
  failed.gates.leaks = { found: ['private fixture actor'], holds: false };
  assert.equal(summarizeQaScore(failed).holds, false);
  assert.equal(summarizeQaScore(failed).gates.leaks, 1);
  assert.doesNotMatch(JSON.stringify(summarizeQaScore(failed)), /private fixture/);
  failed.gates.recall.needed = 0.8;
  assert.equal(summarizeQaScore(failed), undefined);
});

test('preserves the ID of an observed scoring miss', () => {
  const missed = structuredClone(rawScore);
  missed.defects[0].foundAt = [];
  missed.gates.blockers = { ...missed.gates.blockers, hits: 0, value: 0, holds: false };
  missed.gates.recall = { ...missed.gates.recall, hits: 0, value: 0, holds: false };
  missed.confusion.truePositive = 0;
  missed.confusion.falseNegative = 1;
  assert.deepEqual(summarizeQaScore(missed).missedDefects, ['QAT-B-01']);
  missed.defects[0].id = 'private fixture address';
  assert.equal(summarizeQaScore(missed), undefined);
});

test('does not attach a stale, missing or malformed score file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bia-qa-score-'));
  try {
    const path = join(dir, 'report.json');
    assert.equal(freshQaScore(path), undefined);
    writeFileSync(path, JSON.stringify(rawScore));
    const previous = scoreFileMark(path);
    assert.equal(freshQaScore(path, previous), undefined);
    writeFileSync(path, 'not JSON');
    assert.equal(freshQaScore(path, previous), undefined);
    writeFileSync(path, JSON.stringify(rawScore, null, 2));
    assert.deepEqual(freshQaScore(path, previous), score);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Actions summary shows stage status and aggregate scores without raw findings', () => {
  const qa = { ...stages.find((s) => s.id === 'qa-site-certification'), requires: [] };
  const report = runCertification([qa, { ...qa, id: 'blocked', requires: ['missing'] }], () => ({ status: 0, score }));
  const summary = certificationSummary({ ...report, commit: 'a'.repeat(40) });
  assert.match(summary, /\| qa-site-certification \| passed \|/);
  assert.match(summary, /\| blocked \| blocked \|/);
  assert.match(summary, /Completed cases: 2\/3\. Critical defects: 1\/1\./);
  assert.match(summary, /Live certification: not run/);
  assert.doesNotMatch(summary, /private fixture/);
});
