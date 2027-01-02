/** #354: fingerprints, grouping, states, priority and reviewer changes. Synthetic observations only. */
import { describe, expect, it } from 'vitest';
import { buildSnapshot, type FindingSnapshot } from '../../src/qa/findings/group';
import { fingerprintOf, normalizeCondition } from '../../src/qa/findings/fingerprint';
import { prioritize } from '../../src/qa/findings/priority';
import { redactOverride, type OverrideData } from '../../src/qa/findings/redact';
import { restoreSnapshot, serializeSnapshot } from '../../src/qa/findings/snapshot';
import { PROJECT, kept, seeded } from '../fixtures/qa/observations';

const all = (s: FindingSnapshot) => [...s.defects, ...s.hypotheses, ...s.untested];
const override = (o: Partial<OverrideData>) => {
  const r = redactOverride({ fingerprint: '', from: 'P0', to: 'P2', reason: 'Only the old layout', reviewer: 'QA lead', at: 10, ...o });
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};

describe('fingerprints (#354)', () => {
  it('golden values: a change here breaks every saved fingerprint', async () => {
    const id = { projectKey: PROJECT, component: 'checkout-form', rule: 'save-persists', failureCondition: 'Saved order is missing after reload' };
    expect(await fingerprintOf(id)).toBe('qaf1_522a234b3e427c2e0c76120ccd1bdcc8');
    expect(await fingerprintOf({ ...id, failureCondition: 'Request failed with HTTP 500' })).toBe('qaf1_220e7261ddcc510136a4850e17e1f1fb');
  });

  it('ignores counts, dates, times and identifiers but keeps what says which failure it is', () => {
    const same = (a: string, b: string) => expect(normalizeCondition(a)).toBe(normalizeCondition(b));
    const differ = (a: string, b: string) => expect(normalizeCondition(a)).not.toBe(normalizeCondition(b));
    same('3 of 12 images are broken.', '4 of 9 images  are broken');
    same('Stale since 2026-12-23 10:25', 'Stale since 2026-12-24 09:01');
    same('Stale since 3 March 2026', 'Stale since March 4, 2026');
    same('Row a1b2c3d4 missing', 'Row 99ffee00 missing');
    same('Loaded after 500 ms', 'Loaded after 2.5 s');
    same('Save is clipped at 390x844', 'Save is clipped at 320 x 640');
    differ('Request failed with 404', 'Request failed with 500');
    differ('Focus lost at step 2', 'Focus lost at step 3');
    differ('WCAG 1.4.3 fails', 'WCAG 2.4.7 fails');
    differ('h1 is missing', 'h2 is missing');
    differ('Save does nothing', 'Cancel does nothing');
  });

  it('ignores title, build, route, viewport and time; depends on project, component, rule and condition', async () => {
    const base = await fingerprintOf(kept());
    expect(await fingerprintOf(kept({ title: 'Other', build: 'b2', url: '/x', viewport: { width: 1, height: 2 }, observedAt: 9 }))).toBe(base);
    for (const over of [{ projectKey: `qp_${'1'.repeat(32)}` }, { component: 'other' }, { rule: 'other' }, { failureCondition: 'Other' }]) expect(await fingerprintOf(kept(over))).not.toBe(base);
  });
});

describe('grouping (#354)', () => {
  it('a benign change in the page gives no finding', async () => {
    const s = await buildSnapshot([kept({ failures: 0, actual: 'Listed, with a new button colour' }), kept({ id: 'obs-2', failures: 0, title: 'Reworded heading' })]);
    expect(all(s)).toEqual([]);
    expect(s.observations).toHaveLength(2);
  });

  it('two failures with the same title stay two findings', async () => {
    const s = await buildSnapshot([kept(), kept({ id: 'obs-2', failureCondition: 'Save returns HTTP 500' })]);
    expect(s.defects).toHaveLength(2);
  });

  it('repeats across devices, routes and builds are one finding with every occurrence', async () => {
    const s = await buildSnapshot([
      kept({ url: '/product/1' }),
      kept({ id: 'obs-2', url: '/product/2', viewport: { width: 1280, height: 720 } }),
      kept({ id: 'obs-3', url: '/product/3', build: 'build-42', attempts: 1, failures: 1 }),
    ]);
    expect(s.defects).toHaveLength(1);
    expect(s.defects[0]).toMatchObject({ state: 'confirmed', routes: ['/product/:id'], viewports: ['1280x720', '390x844'], builds: ['build-41', 'build-42'], frequency: { failures: 7, attempts: 7 } });
    expect(s.defects[0]!.occurrences.map((o) => o.id)).toEqual(['obs-1', 'obs-2', 'obs-3']);
  });

  it('a failure that comes and goes is intermittent; one that depends on the device is confirmed there', async () => {
    expect((await buildSnapshot([kept({ failures: 1 })])).defects[0]!.state).toBe('intermittent');
    expect((await buildSnapshot([kept({ attempts: 1, failures: 1 }), kept({ id: 'obs-2', attempts: 1, failures: 0 })])).defects[0]!.state).toBe('intermittent');
    const byDevice = await buildSnapshot([kept(), kept({ id: 'obs-2', failures: 0, viewport: { width: 1280, height: 720 } })]);
    expect(byDevice.defects[0]).toMatchObject({ state: 'confirmed', viewports: ['390x844'], frequency: { failures: 3, attempts: 6 } });
  });

  it('does not make a finding flaky using a pass from another audience or journey step', async () => {
    const journey = { id: 'delivery', version: 1, digest: 'abc123ef'.repeat(4), step: 'receipt' };
    const before = kept({ journey });
    for (const other of [
      { audience: { label: 'staff', reach: 'few' as const } },
      { journey: { ...journey, step: 'navigation' } },
      { journey: { ...journey, version: 2 } },
    ]) {
      const after = kept({ id: 'obs-2', journey, failures: 0, ...other });
      const { defects } = await buildSnapshot([before, after]);
      expect(defects).toMatchObject([{ state: 'confirmed', occurrences: [before, after] }]);
    }
  });

  it('a check that did not run is untested, not passed', async () => {
    const s = await buildSnapshot([kept({ attempts: 0, failures: 0 })]);
    expect(s.untested).toHaveLength(1);
    expect(s.defects).toEqual([]);
  });

  it('opinions and rules of thumb are never confirmed and never above P2, whatever they claim', async () => {
    const claim = { severity: { level: 'critical', rationale: 'Conversion will drop' }, confidence: 'high' } as const;
    const s = await buildSnapshot([kept({ basis: 'opinion', ...claim }), kept({ id: 'obs-2', basis: 'heuristic', rule: 'cta-order', ...claim })]);
    expect(s.defects).toEqual([]);
    expect(s.hypotheses).toHaveLength(2);
    for (const f of s.hypotheses) expect(f).toMatchObject({ state: 'hypothesis', confidence: 'medium', priority: { level: 'P2' } });
    const raised = await buildSnapshot(s.observations, s.hypotheses.map((f) => override({ fingerprint: f.fingerprint, from: 'P2', to: 'P0' })));
    for (const f of raised.hypotheses) expect(f.priority).toMatchObject({ level: 'P2', override: { to: 'P0' } });
  });

  it('an opinion on a measured defect does not change its severity', async () => {
    const s = await buildSnapshot([kept({ severity: { level: 'low', rationale: 'Small' } }), kept({ id: 'obs-2', basis: 'opinion', severity: { level: 'critical', rationale: 'Ugly' } })]);
    expect(s.defects[0]).toMatchObject({ state: 'confirmed', severity: { level: 'low' }, frequency: { attempts: 3 } });
    expect(s.defects[0]!.occurrences).toHaveLength(2);
  });

  it('the order and repetition of the input do not matter', async () => {
    const rnd = seeded(354);
    const observations = Array.from({ length: 60 }, (_, i) =>
      kept({ id: `obs-${i}`, rule: `rule-${i % 7}`, observedAt: i % 5, failures: i % 4, title: `Title ${i % 3}`, basis: i % 6 ? 'observed' : 'opinion', severity: { level: i % 2 ? 'low' : 'high', rationale: 'Synthetic' } }));
    const expected = serializeSnapshot(await buildSnapshot(observations));
    for (let i = 0; i < 20; i++) {
      const shuffled = [...observations, ...observations.slice(0, 10)].map((o) => [rnd(), o] as const).sort((a, b) => a[0] - b[0]).map(([, o]) => o);
      expect(serializeSnapshot(await buildSnapshot(shuffled))).toBe(expected);
    }
  });

  it('refuses to mix projects', async () => {
    await expect(buildSnapshot([kept(), kept({ id: 'obs-2', projectKey: `qp_${'1'.repeat(32)}` })])).rejects.toThrow('one project');
  });
});

describe('priority (#354)', () => {
  const none = { blocksCriticalPath: false, accessibilityBarrier: false };
  it.each([
    ['P0', { severity: 'critical', reach: 'some', impact: { ...none, blocksCriticalPath: true } }],
    ['P0', { severity: 'high', reach: 'most', impact: { ...none, accessibilityBarrier: true } }],
    ['P1', { severity: 'critical', reach: 'all', impact: none }],
    ['P1', { severity: 'medium', reach: 'unknown', impact: { ...none, accessibilityBarrier: true } }],
    ['P2', { severity: 'high', reach: 'some', impact: none }],
    ['P3', { severity: 'low', reach: 'some', impact: none }],
  ] as const)('%s for %o', (level, input) => {
    expect(prioritize({ ...input, speculative: false }).level).toBe(level);
  });

  it('is explained in words', () => {
    expect(prioritize({ severity: 'high', reach: 'most', impact: { ...none, blocksCriticalPath: true }, speculative: false }).explanation).toBe('P0: high severity, blocks a critical path, affects most of the audience.');
  });

  it('puts the most urgent defect first', async () => {
    const s = await buildSnapshot([kept({ rule: 'small', impact: none, audience: { label: 'buyers', reach: 'some' }, severity: { level: 'low', rationale: 'Small' } }), kept({ id: 'obs-2' })]);
    expect(s.defects.map((f) => f.priority.level)).toEqual(['P0', 'P3']);
  });

  it('a reviewer change survives grouping again, a new run and storage, next to the calculated level', async () => {
    const first = await buildSnapshot([kept()]);
    const f = first.defects[0]!;
    const older = override({ fingerprint: f.fingerprint, to: 'P3', at: 1 });
    const change = override({ fingerprint: f.fingerprint, from: f.priority.level, to: 'P2' });
    const orphan = override({ fingerprint: `qaf1_${'0'.repeat(32)}` });
    const next = await buildSnapshot([...first.observations, kept({ id: 'obs-9', runId: 'run-2', build: 'build-42' })], [change, orphan, older]);
    const back = await restoreSnapshot(serializeSnapshot(next));
    if (!back.ok) throw new Error(back.reason);
    for (const s of [next, back.snapshot]) {
      expect(s.defects[0]!.priority).toMatchObject({ level: 'P2', calculated: { level: 'P0' }, override: { from: 'P0', to: 'P2', reason: 'Only the old layout', reviewer: 'QA lead' } });
      // Changes for findings that did not come back are kept for the next run.
      expect(s.overrides).toHaveLength(3);
    }
  });

  it('a reviewer change needs a reason and is redacted', () => {
    expect(redactOverride({ fingerprint: `qaf1_${'0'.repeat(32)}`, from: 'P0', to: 'P1', reason: ' ', reviewer: 'QA', at: 1 }).ok).toBe(false);
    expect(override({ fingerprint: `qaf1_${'0'.repeat(32)}`, reviewer: 'lead@example.com' }).reviewer).toBe('[email]');
  });
});
