/** #372: the limits checker, the time calibration and the two-build report, on hand-written figures. */
import { describe, expect, it } from 'vitest';
import { difference, incomparable, report } from '../../scripts/bench-builds.mjs';
import { calibrate, overBudget, overTime } from '../../scripts/workload-budgets.mjs';

const budgets = { site: { checks: 20, modelCalls: 2, modelTokens: 100, tabs: 1 } };
const row = (over: Record<string, unknown> = {}, wall = 100, c: Record<string, number> = {}) => {
  const t = { p50: wall, p95: wall * 1.2 };
  return { workload: 'site', scenario: 'site (cold)', samples: 2, ms: { wall: t, active: t, firstVerified: t, networkMs: t, approvalMs: t }, modelCalls: 2, modelTokens: 100, tabs: 1, memoryMb: 50, correctness: { checks: 40, correct: 40, skipped: 0, duplicateWrites: 0, ...c }, ...over };
};
const doc = (rows: unknown[], env: Record<string, unknown> = {}) => ({ kind: 'workloads', mode: 'synthetic, local machine', fixtures: { seed: 1 }, env: { sha: 'abcdef1234', cpu: 'X', cpus: 4, memoryGb: 16, node: 'v22', browser: 'Chrome/1', ...env }, rows });

describe('fixed limits', () => {
  it('accepts a run at the limits', () => expect(overBudget(doc([row()]), { budgets, complete: true })).toEqual([]));

  it.each([
    ['a wrong result', row({}, 1, { correct: 39 }), '1 of 40 results are wrong'],
    ['a missing result', row({}, 1, { correct: 39, skipped: 1 }), '1 of 40 results are missing'],
    ['a repeated write', row({}, 1, { duplicateWrites: 1 }), '1 repeated write'],
    ['fewer checks', row({}, 1, { checks: 38, correct: 38 }), '19 checks per run, at least 20'],
    ['one more model call', row({ modelCalls: 3 }), 'modelCalls 3, limit 2'],
    ['more tokens', row({ modelTokens: 101 }), 'modelTokens 101, limit 100'],
    ['one more tab', row({ tabs: 2 }), 'tabs 2, limit 1'],
    ['a count left out', row({ tabs: undefined }), 'tabs is missing without a reason'],
    ['a workload without limits', row({ workload: 'new' }), 'has no limits'],
  ])('refuses %s', (_name, r, why) => {
    expect(overBudget(doc([r]), { budgets })).toEqual([expect.stringContaining(why)]);
  });

  it('refuses a workload that did not run, and accepts a count declared unmeasured', () => {
    expect(overBudget(doc([]), { budgets, complete: true })).toEqual(['site: not run']);
    expect(overBudget(doc([row({ tabs: undefined, unmeasured: { tabs: 'why' } })]), { budgets })).toEqual([]);
  });
});

describe('time limits', () => {
  // The real limits apply to calibration, so the rows use a real workload.
  const real = (wall: number, c = {}) => row({ workload: 'loaded-page-assertion', modelCalls: 0, modelTokens: 0 }, wall, c);
  const runs = [100, 110, 90, 120].map((w) => doc([real(w)]));

  it('come from the slowest of at least four correct runs, with room above', () => {
    const t = calibrate(runs);
    expect(t.limits['site (cold)']!['wall']).toEqual({ limitMs: 216, slowestMs: 144, fastestMs: 108 });
    expect(overTime(doc([real(170)]), t)).toEqual([]);
    expect(overTime(doc([real(200)]), t)).toEqual([expect.stringContaining('wall p95 240 ms, limit 216 ms'), expect.stringContaining('firstVerified')]);
  });

  it('are refused from too few runs, mixed machines or a wrong run, and on another machine', () => {
    expect(() => calibrate(runs.slice(1))).toThrow('at least 4 runs');
    expect(() => calibrate([...runs.slice(1), doc([real(100)], { cpu: 'Y' })])).toThrow('different machines');
    expect(() => calibrate([...runs.slice(1), doc([real(100, { correct: 39 })])])).toThrow('a run is wrong');
    expect(() => overTime(doc([real(100)], { cpus: 8 }), calibrate(runs))).toThrow('another machine');
  });
});

describe('two builds', () => {
  const side = (walls: number[], over = {}, c = {}) => walls.map((w) => doc([row(over, w, c)]));

  it('names a difference only when the rounds do not overlap', () => {
    expect(difference([100, 110], [50, 60])).toEqual({ clear: 'faster', percent: -48 });
    expect(difference([100, 110], [120, 130])).toEqual({ clear: 'slower', percent: 19 });
    expect(difference([100, 110], [50, 105]).clear).toBeUndefined();
  });

  it('says faster for equal work', () => {
    const r = report(side([100, 110]), side([50, 60]));
    expect(r.failed).toEqual([]);
    expect(r.markdown).toContain('| **faster**, -48 % |');
  });

  it('says nothing about speed when a result was lost, and fails', () => {
    const r = report(side([100, 110]), side([50, 60], {}, { correct: 39, skipped: 1 }));
    expect(r.failed).not.toEqual([]);
    expect(r.markdown).toContain('**FAILED**');
    expect(r.markdown).not.toContain('faster**');
    expect(r.markdown).toContain('not compared: different or wrong results');
  });

  it('reports changed counts, new workloads and changed benchmark code', () => {
    const after = [doc([row({ modelCalls: 1 }), row({ workload: 'new', scenario: 'new (cold)' })])];
    const { markdown } = report(side([100]), after, { sameHarness: false });
    expect(markdown).toContain('site (cold), model calls: 2 before, 1 after');
    expect(markdown).toContain('| new (cold) | Whole run | not measured |');
    expect(markdown).toContain('benchmark code differs');
  });

  it('refuses runs from different machines or fixtures', () => {
    expect(incomparable([doc([])], [doc([])])).toEqual([]);
    expect(incomparable([doc([])], [doc([], { cpu: 'Y' })])).toEqual(['the runs differ in machine']);
    expect(incomparable([doc([])], [{ ...doc([]), fixtures: { seed: 2 } }])).toEqual(['the runs differ in fixtures']);
  });
});
