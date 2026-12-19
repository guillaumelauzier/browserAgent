/** PERF-23 (#174): the before/after compare script, on synthetic fixtures under tests/fixtures/perf/. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compare, compareMetric, directionOf, flatten, main, modeOf } from '../../scripts/perf-compare.mjs';

const FIX = resolve(import.meta.dirname, '../fixtures/perf');
const load = (name: string) => JSON.parse(readFileSync(resolve(FIX, name), 'utf8')) as Record<string, unknown>;
const before = load('synthetic-before.json');
const after = load('synthetic-after.json');
const live = load('live.json');

function cli(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const written = new Map<string, string>();
  const code = main(argv, { read: (p: string) => readFileSync(resolve(FIX, p), 'utf8'), write: (p: string, s: string) => written.set(p, s), out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { code, out: out.join(''), err: err.join(''), written };
}

describe('perf-compare: modes', () => {
  it('reads the mode field, falls back to env.label, and marks a file without either as unknown', () => {
    expect(modeOf(before)).toEqual({ mode: 'synthetic, Linux container, modelled latency', kind: 'synthetic' });
    expect(modeOf(live)).toEqual({ mode: 'live', kind: 'live' });
    expect(modeOf({ env: { label: 'synthetic, Linux container, modelled latency' } }).kind).toBe('synthetic');
    expect(modeOf(load('legacy-no-mode.json')).kind).toBe('unknown');
  });

  it('refuses synthetic vs live (exit 2, clear message) unless --allow-mixed, then warns in the header', () => {
    expect(() => compare(before, live)).toThrow(/refusing to compare .*synthetic.*live.*--allow-mixed/);
    const refused = cli(['synthetic-before.json', 'live.json']);
    expect(refused.code).toBe(2);
    expect(refused.out).toBe('');
    expect(refused.err).toMatch(/not comparable/);

    const mixed = cli(['synthetic-before.json', 'live.json', '--allow-mixed']);
    expect(mixed.code).toBe(0);
    expect(mixed.err).toMatch(/WARNING mixed modes/);
    expect(mixed.out).toMatch(/\| Mode \| synthetic, Linux container, modelled latency \| live \|/);
    expect(mixed.out).toMatch(/\| ⚠️ Warning \| Mixed modes \(synthetic vs live\)/);
  });

  it('refuses a file whose mode is unknown, even against a synthetic one', () => {
    expect(cli(['legacy-no-mode.json', 'synthetic-after.json']).code).toBe(2);
  });

  it('compares live with live without a warning', () => {
    const r = compare(live, live);
    expect(r.mixed).toBe(false);
    expect(r.markdown).toMatch(/\| Mode \| live \| live \|/);
    expect(r.markdown).toMatch(/\| Models \| qwen3:0\.6b \| qwen3:0\.6b \|/);
    expect(r.markdown).not.toMatch(/Warning/);
  });
});

describe('perf-compare: metrics', () => {
  it('declares directions: fewer calls, tokens and ms are better; more prefix reuse is better; approvals have no verdict', () => {
    expect(directionOf('modelCalls')).toBe('lower');
    expect(directionOf('byPurpose.summary')).toBe('lower');
    expect(directionOf('promptTokens')).toBe('lower');
    expect(directionOf('modelled.qwen3:8b warm.totalModelMs')).toBe('lower');
    expect(directionOf('redundant.unchangedPageResends')).toBe('lower');
    expect(directionOf('prefixReuseShare')).toBe('higher');
    expect(directionOf('cachedTokens')).toBe('higher');
    expect(directionOf('approvalsAsked')).toBe('none');
    expect(directionOf('status')).toBe('none');
  });

  it('computes delta, % change and the verdict', () => {
    expect(compareMetric('modelCalls', 7, 6)).toMatchObject({ delta: -1, pct: -14.3, verdict: 'better' });
    expect(compareMetric('promptTokens', 12000, 13200)).toMatchObject({ delta: 1200, pct: 10, verdict: 'worse' });
    expect(compareMetric('prefixReuseShare', 0.4, 0.5)).toMatchObject({ delta: 0.1, pct: 25, verdict: 'better' });
    expect(compareMetric('approvalsAsked', 1, 2)).toMatchObject({ delta: 1, verdict: 'changed' });
    expect(compareMetric('modelCalls', 0, 2)).toMatchObject({ delta: 2, pct: null, verdict: 'worse' });
    expect(compareMetric('byPurpose.summary', 1, undefined)).toMatchObject({ verdict: 'removed', delta: null });
    expect(compareMetric('status', 'completed', 'failed')).toMatchObject({ verdict: 'changed' });
  });

  it('flattens nested rows and arrays; string arrays become one value', () => {
    const f = flatten({ scenario: 's', label: 'l', a: { b: 1 }, xs: [1, 2], ops: ['x', 'y'], ok: true });
    expect([...f.entries()]).toEqual([
      ['a.b', 1],
      ['xs[0]', 1],
      ['xs[1]', 2],
      ['ops', 'x>y'],
      ['ok', true],
    ]);
  });
});

describe('perf-compare: report', () => {
  const r = compare(before, after);
  const md = r.markdown;

  it('copies both modes and SHAs into the header', () => {
    expect(md).toMatch(/^# Inference benchmark: before \/ after/);
    expect(md).toMatch(/\| Mode \| synthetic, Linux container, modelled latency \| synthetic, Linux container, modelled latency \|/);
    expect(md).toMatch(/\| SHA \| 0{40} \| 1{40} \|/);
    expect(r.mixed).toBe(false);
  });

  it('prints one table per changed scenario with metric, before, after, delta, % change and direction', () => {
    expect(md).toMatch(/## simple interaction \(form\)\n\n\| Metric \| Before \| After \| Delta \| % change \| Direction \|/);
    expect(md).toContain('| modelCalls | 7 | 6 | -1 | -14.3 % | better ✅ (lower is better) |');
    expect(md).toContain('| promptTokens | 12000 | 13200 | +1200 | +10 % | worse ⚠️ (lower is better) |');
    expect(md).toContain('| prefixReuseShare | 0.4 | 0.5 | +0.1 | +25 % | better ✅ (higher is better) |');
    expect(md).toContain('| approvalsAsked | 1 | 2 | +1 | +100 % | changed |');
    expect(md).toContain('| byPurpose.summary | 1 | — | — | — | removed (lower is better) |');
    expect(md).toContain('| modelled.qwen3:8b warm.totalModelMs | 30000 | 27000 | -3000 | -10 % | better ✅ (lower is better) |');
    expect(md).toContain('| callsPerRow[0] | 5 | 4 | -1 | -20 % | better ✅ (lower is better) |');
    // Unchanged metrics are hidden by default.
    expect(md).not.toContain('| modelled.qwen3:8b warm.ttftMs |');
  });

  it('lists unchanged, new and removed scenarios; escapes pipes', () => {
    expect(md).toMatch(/Unchanged scenarios: read: title; extra\./);
    expect(md).toContain('## new scenario \\| with pipe (new scenario)');
    expect(md).toContain('## removed later (removed scenario)');
    expect(md).toMatch(/5 scenarios: 4 metrics better, 1 worse, 4 changed/);
  });

  it('--all shows unchanged metrics too', () => {
    const all = compare(before, after, { all: true }).markdown;
    expect(all).toContain('| modelled.qwen3:8b warm.ttftMs | 900 | 900 | 0 | 0 % | same (lower is better) |');
    expect(all).toContain('## read: title');
  });

  it('CLI: writes --md, rejects bad usage and unreadable JSON', () => {
    const ok = cli(['synthetic-before.json', 'synthetic-after.json', '--md', 'out.md']);
    expect(ok.code).toBe(0);
    expect(ok.written.get('out.md')).toBe(ok.out);
    expect(cli(['synthetic-before.json']).code).toBe(1);
    expect(cli(['synthetic-before.json', 'synthetic-after.json', '--bogus']).code).toBe(1);
    expect(cli(['synthetic-before.json', 'missing.json']).code).toBe(1);
  });
});
