import test from 'node:test';
import assert from 'node:assert/strict';
import { runCertification, stages, syntheticEnv } from './certify-all.mjs';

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
  const report = runCertification(stages, () => ({ status: 0 }));
  assert.equal(report.status, 'passed');
  assert.equal(report.liveCertification, 'not_run');
});

test('ambient live settings and custom benchmark output paths are not inherited', () => {
  const env = syntheticEnv({ PATH: 'fixture', BENCH_LIVE: '1', BENCH_E2E: '1', BENCH_OUT: 'private', BIA_BENCH_BASE_URL: 'private', BIA_REAL_SERVICE_ALLOW_SPEND: '1', CERTIFY_QA_OUT: 'private', CERTIFY_QA_SET: '2', BIA_LIVE_PROJECT: 'private' });
  assert.deepEqual(env, { PATH: 'fixture' });
});

test('a failed second QA set cannot be hidden by a passing first set or release build', () => {
  const report = runCertification(stages, stage => ({ status: stage.id === 'qa-site-certification-2' ? 1 : 0 }));
  assert.equal(report.status, 'incomplete');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification').status, 'passed');
  assert.equal(report.stages.find(s => s.id === 'qa-site-certification-2').status, 'failed');
  assert.equal(report.stages.find(s => s.id === 'release-integrity').status, 'passed');
});
