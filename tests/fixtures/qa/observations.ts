/** Synthetic checker output for the QA findings tests and benchmark (#354). Fictional site, no real data. */
import type { RawObservation } from '../../../src/qa/findings/contract';
import { redactObservation, type RedactedObservation } from '../../../src/qa/findings/redact';

export const PROJECT = 'qp_00000000000000000000000000000354';

export function raw(over: Partial<RawObservation> = {}): RawObservation {
  return {
    id: 'obs-1',
    runId: 'run-1',
    projectKey: PROJECT,
    basis: 'observed',
    component: 'checkout-form',
    rule: 'save-persists',
    failureCondition: 'Saved order is missing after reload',
    title: 'Order is lost after saving',
    build: 'build-41',
    url: 'https://shop.example.test/checkout',
    viewport: { width: 390, height: 844, name: 'phone' },
    locale: 'en-GB',
    userState: 'signed in as synthetic buyer',
    expected: 'The order is listed after a reload',
    actual: 'The list is empty',
    steps: ['Open the checkout', 'Press Save', 'Reload the page'],
    attempts: 3,
    failures: 3,
    audience: { label: 'buyers', reach: 'most' },
    workaround: 'Save twice',
    severity: { level: 'high', rationale: 'The order has to be entered again' },
    impact: { blocksCriticalPath: true, accessibilityBarrier: false },
    confidence: 'high',
    acceptanceTest: 'A saved order is listed after a reload',
    observedAt: 1_000,
    evidence: [],
    ...over,
  };
}

export function kept(over: Partial<RawObservation> = {}): RedactedObservation {
  const r = redactObservation(raw(over));
  if (!r.ok) throw new Error(r.reason);
  return r.value;
}

/** Small seeded generator (mulberry32), so a failing case can be repeated. */
export function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
