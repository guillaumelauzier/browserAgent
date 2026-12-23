/** #338: the workload comparison and the arithmetic behind its rows, on hand-written figures. */
import { describe, expect, it } from 'vitest';
import { main } from '../../scripts/workload-compare.mjs';
import { applicationFixture, contactsFixture, employersFixture, siteFixture } from '../perf/workloadFixtures';
import { grade, resultRow, spread, unionMs, Waits, type Correctness, type Sample } from '../perf/workloadStats';

const row = (scenario: string, c: Partial<Correctness> = {}, wall = 100, samples = 2) => ({
  scenario, samples, ms: { wall: { p50: wall, p95: wall } }, modelCalls: 0, targetP95Ms: 250,
  correctness: { checks: 40, correct: 40, skipped: 0, duplicateWrites: 0, ...c },
});
const doc = (rows: unknown[], over: Record<string, unknown> = {}) => ({ kind: 'workloads', mode: 'synthetic, local machine, linux x64', fixtures: { seed: 338, version: 1 }, env: {}, rows, ...over });

function run(before: unknown, after: unknown, extra: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, unknown> = { 'a.json': before, 'b.json': after };
  const code = main(['a.json', 'b.json', ...extra], { read: (p) => JSON.stringify(files[p]), write: () => undefined, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}

describe('workload-compare', () => {
  const base = doc([row('site (warm)')]);

  it('passes on equal correctness, however slow: a missed target is only reported', () => {
    const r = run(base, doc([row('site (warm)', {}, 9_000)]));
    expect(r.code).toBe(0);
    expect(r.out).toContain('| site (warm) | 9000 ms | 250 ms | missed | 0 |');
    expect(r.out).toContain('worse');
  });

  it.each([
    ['a skipped check', [row('site (warm)', { correct: 39, skipped: 1 })], '1 of 40 mandatory checks were skipped'],
    ['a duplicate write', [row('site (warm)', { duplicateWrites: 1 })], '1 duplicate write(s)'],
    ['lower correctness', [row('site (warm)', { correct: 39 })], '39/40 correct, 40/40 before'],
    ['fewer checks per run', [row('site (warm)', { checks: 38, correct: 38 })], '19 mandatory checks per run, 20 before'],
    ['a missing workload', [row('other (warm)')], 'site (warm): not run'],
  ])('fails on %s, even when the run is faster', (_name, rows, why) => {
    const fast = rows.map((r) => ({ ...r, ms: { wall: { p50: 1, p95: 1 } } }));
    const r = run(base, doc(fast));
    expect(r.code).toBe(3);
    expect(r.out).toContain('**FAILED**');
    expect(r.out).toContain(why);
  });

  it('a skipped check fails even when the earlier run skipped it too', () => {
    const same = doc([row('site (warm)', { correct: 39, skipped: 1 })]);
    expect(run(same, same).code).toBe(3);
  });

  it('accepts another number of repetitions', () => {
    expect(run(base, doc([row('site (warm)', { checks: 100, correct: 100 }, 100, 5)])).code).toBe(0);
  });

  it('refuses other fixtures, a live file and a file of another kind', () => {
    expect(run(base, doc([row('site (warm)')], { fixtures: { seed: 1, version: 1 } })).code).toBe(2);
    expect(run(base, doc([row('site (warm)')], { mode: 'live' })).code).toBe(2);
    expect(run(base, { mode: 'synthetic', rows: [{ scenario: 'site (warm)' }] }).code).toBe(1);
    expect(run(base, doc([])).code).toBe(1);
  });
});

describe('workload rows', () => {
  const sample: Sample = { wallMs: 100, activeMs: 60, firstVerifiedMs: 20, approvalMs: 40, networkMs: 0, overlapMs: 0, modelCalls: 0, modelTokens: 0, tabs: 1, memoryMb: 5, items: 10, checks: 2, correct: 2, skipped: 0, duplicateWrites: 0 };

  it('counts overlapping waits once', () => {
    expect(unionMs([[0, 10], [5, 20], [6, 7], [30, 31]])).toBe(21);
    const w = new Waits();
    w.add('network', 0, 30);
    w.add('network', 20, 40);
    w.add('approval', 35, 60);
    w.add('approval', 95, 200); // still waiting when the run ends
    expect(w.within(0, 100)).toEqual({ networkMs: 40, approvalMs: 30, overlapMs: 5, activeMs: 35 });
  });

  it('uses nearest-rank percentiles', () => {
    expect(spread(Array.from({ length: 20 }, (_, i) => i + 1))).toMatchObject({ p50: 10, p95: 19, min: 1, max: 20 });
    expect(spread([7])).toEqual({ p50: 7, p95: 7, min: 7, max: 7, sd: 0 });
  });

  it('never hides a gap: a missing figure needs a reason, and a measured one has none', () => {
    const id = { workload: 'x', phase: 'warm', runtime: 'node', unit: 'rows' } as const;
    const { memoryMb: _m, ...without } = sample;
    expect(() => resultRow({ ...id, samples: [sample, without] })).toThrow(/memoryMb has no value/);
    expect(() => resultRow({ ...id, samples: [sample], unmeasured: { memoryMb: 'because' } })).toThrow(/declared unmeasured/);
    const r = resultRow({ ...id, samples: [without], unmeasured: { memoryMb: 'because' } });
    expect(r).not.toHaveProperty('memoryMb');
    expect(r.unmeasured).toEqual({ memoryMb: 'because' });
    expect(resultRow({ ...id, samples: [sample, sample] })).toMatchObject({ samples: 2, throughputPerSecond: 100, correctness: { checks: 4, correct: 4 } });
  });

  it('grades an absent answer as skipped, a wrong one as wrong, and every write after the first as a duplicate', () => {
    expect(grade(new Map([['a', '1'], ['b', '2'], ['c', '3']]), new Map([['a', '1'], ['b', 'x']]), new Map([['a', 3], ['b', 1]]))).toEqual({ checks: 3, correct: 1, skipped: 1, duplicateWrites: 2 });
  });
});

describe('workload fixtures', () => {
  it('the application page counts a field typed once as one write and a field typed again as two', () => {
    const { html, fields } = applicationFixture();
    document.body.innerHTML = /<body>([\s\S]*)<script>/.exec(html)![1]!;
    new Function(/<script>([\s\S]*)<\/script>/.exec(html)![1]!)();
    const type = (id: string, values: string[]) => values.forEach((v) => {
      const el = document.getElementById(id) as HTMLInputElement;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const writes = () => (window as unknown as { writes: Record<string, number> }).writes;
    type('f1', ['', 'A', 'Ab', 'Abc']);
    type('f2', ['A', 'Ab', '', 'A', 'Ab']);
    type('f3', ['Abc', 'Abc']);
    const box = fields.find((f) => f.kind === 'check')!.id;
    document.getElementById(box)!.click();
    expect(writes()).toEqual({ f1: 1, f2: 2, f3: 2, [box]: 1 });
    document.getElementById(box)!.click();
    expect(writes()[box]).toBe(2);
  });

  it('are the same for the same seed and have the sizes of #338', () => {
    for (const make of [siteFixture, contactsFixture, employersFixture, applicationFixture]) {
      expect(make(338)).toEqual(make());
      expect(make(339)).not.toEqual(make());
    }
    const site = siteFixture();
    expect(site).toHaveLength(20);
    expect(site.filter((p) => p.hiddenAt)).toHaveLength(6);
    const contacts = contactsFixture();
    expect(contacts.rows).toHaveLength(1001);
    expect([contacts.sameProfile.size, contacts.sameId.size, contacts.noIdentity.size]).toEqual([40, 20, 10]);
    expect(employersFixture()).toHaveLength(100);
    expect(applicationFixture().fields).toHaveLength(20);
  });
});
