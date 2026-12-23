/** A synthetic mixed run for the QA report tests (#355): repeats, a flaky check, an opinion, a check that did not run, blocked and unsupported parts, stopped early. */
import { buildSnapshot } from '../../../src/qa/findings/group';
import type { RawObservation } from '../../../src/qa/findings/contract';
import type { RawRunFacts } from '../../../src/qa/report/contract';
import { createRun, type QaRun } from '../../../src/qa/report/run';
import { kept } from './observations';

const START = Date.UTC(2026, 0, 5, 9, 0, 0);
const box = { x: 10, y: 10, width: 50, height: 20 };

export const facts = (over: Partial<RawRunFacts> = {}): RawRunFacts => ({
  id: 'run-1',
  startedAt: START,
  endedAt: START + 754_000,
  status: 'partial',
  coverage: [
    { area: 'journey', name: 'Buy an item', outcome: 'tested' },
    { area: 'journey', name: 'Return an item', outcome: 'blocked', reason: 'The sign-in page asked for a code' },
    { area: 'journey', name: 'Change the address', outcome: 'not-run' },
    { area: 'role', name: 'Buyer', outcome: 'tested' },
    { area: 'device', name: 'Phone 390x844', outcome: 'tested' },
    { area: 'device', name: 'Watch', outcome: 'unsupported', reason: 'This size cannot be emulated' },
    { area: 'route', name: 'https://shop.example.test/checkout?step=1', outcome: 'tested' },
  ],
  ...over,
});

export const mixedObservations = (over: Partial<RawObservation> = {}) => {
  const at = (n: number) => ({ observedAt: START + n * 1000 });
  return [
    // Seen three times, on two devices.
    kept({ ...at(1), ...over, evidence: [{ kind: 'text', ref: 'log-1', text: 'Save finished without a body' }, { kind: 'image', ref: 'shot-1', note: 'Order list', regions: [box], mask: { sourceRef: 'shot-1', maskedRef: 'shot-1m', covered: [box] } }, { kind: 'other', ref: 'video-1' }] }),
    kept({ ...at(2), id: 'obs-2', evidence: [{ kind: 'text', ref: 'log-1', text: 'Second try, same result' }] }),
    kept({ ...at(3), id: 'obs-3', viewport: { width: 1280, height: 800, name: 'laptop' }, audience: { label: 'staff', reach: 'some' }, url: 'https://shop.example.test/orders' }),
    // Flaky, never assigned.
    kept({ ...at(4), id: 'obs-4', component: 'menu', rule: 'opens', failureCondition: 'The menu stays closed', title: 'Menu does not always open', failures: 1, severity: { level: 'medium', rationale: 'A second press helps' }, impact: { blocksCriticalPath: false, accessibilityBarrier: true }, acceptanceTest: 'The menu opens on the first press' }),
    kept({ ...at(5), id: 'obs-5', component: 'hero', rule: 'copy-clear', failureCondition: 'The headline names no benefit', title: 'Headline is vague', basis: 'opinion', severity: { level: 'low', rationale: 'Visitors may leave' }, impact: { blocksCriticalPath: false, accessibilityBarrier: false } }),
    kept({ ...at(6), id: 'obs-6', component: 'refund-form', rule: 'submits', failureCondition: 'The refund is not sent', title: 'Refund form', attempts: 0, failures: 0, severity: { level: 'critical', rationale: 'Money is involved' } }),
    // Ran and passed.
    kept({ ...at(7), id: 'obs-7', component: 'footer', rule: 'links-work', failureCondition: 'A footer link is broken', failures: 0 }),
  ];
};

export async function makeRun(over: Partial<RawRunFacts> = {}, observations = mixedObservations()): Promise<QaRun> {
  const r = createRun(facts(over), await buildSnapshot(observations));
  if (!r.ok) throw new Error(r.reason);
  return r.value;
}
