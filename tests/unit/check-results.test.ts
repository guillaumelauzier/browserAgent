/** Page check results as findings (#370). */
import { expect, it } from 'vitest';
import { checkObservations } from '../../src/capabilities/checkResults';
import { newProjectKey } from '../../src/qa/findings/contract';
import { redactObservation } from '../../src/qa/findings/redact';
import { RULES } from '../../src/qa/a11y/criteria';
import { CHECKS } from '../../src/qa/visual/rules';
import type { QaCheckResult } from '../../src/qa/types';

const ctx = { runId: 'run-1', projectKey: newProjectKey(), checkId: 'page-1', area: 'page-home', url: 'https://alpha.example.test/', userState: 'signed out', audience: { label: 'visitors', reach: 'unknown' as const } };
const page = { build: 'not stated', viewport: { width: 800, height: 600 } };
const result = (checkId: string, over: Partial<QaCheckResult> = {}): QaCheckResult => ({ checkId, outcome: 'fail', method: 'programmatic', message: 'Something is wrong.', observedAt: 1, ...over });

it('has words for every rule of both checks, and they pass redaction unchanged', () => {
  const ids = [...Object.values(CHECKS), 'visual.configuration', ...Object.keys(RULES)];
  const made = checkObservations(ids.map((id) => result(id)), page, ctx);
  // A picture that did not load is reported by the runtime check.
  expect(made).toHaveLength(ids.length - 1);
  for (const o of made) {
    const r = redactObservation(o);
    expect(r.ok && [r.value.rule, r.value.failureCondition, r.value.title]).toEqual([o.rule, o.failureCondition, o.title]);
  }
});

it('one result decides per rule: failure over doubt over gap over pass', () => {
  const one = (...outcomes: QaCheckResult['outcome'][]) => checkObservations(outcomes.map((outcome) => result('a11y.contrast.text', { outcome })), page, ctx)[0]!;
  expect(one('pass', 'untested', 'uncertain', 'fail')).toMatchObject({ basis: 'observed', attempts: 1, failures: 1, impact: { accessibilityBarrier: true } });
  expect(one('pass', 'untested', 'uncertain')).toMatchObject({ basis: 'heuristic', attempts: 1, failures: 1, impact: { accessibilityBarrier: false } });
  expect(one('pass', 'untested')).toMatchObject({ attempts: 0, failures: 0 });
  expect(one('pass')).toMatchObject({ attempts: 1, failures: 0 });
});

it('keeps the same finding when only counts and elements change', () => {
  const [a] = checkObservations([result('visual.clipped', { message: '"A" is cut off: 12px' })], page, ctx);
  const [b] = checkObservations([result('visual.clipped', { message: '"B" is cut off: 40px' }), result('visual.clipped')], page, ctx);
  expect([b!.component, b!.rule, b!.failureCondition]).toEqual([a!.component, a!.rule, a!.failureCondition]);
});
