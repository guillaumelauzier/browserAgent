import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');

interface Scenario {
  id: string;
  component: string;
  title: string;
  fixture: string;
  oracle: string;
  expectedFailureMode: string;
  coverage: 'unit' | 'integration' | 'e2e' | 'perf' | 'live';
  status: 'executed' | 'proposed';
  test?: { path: string; name: string };
  executedAt?: { sha: string; date: string; command: string; result: 'pass' | 'fail' };
  issues?: number[];
  risk?: string;
}

const catalog = JSON.parse(readFileSync(join(ROOT, 'tests/benchmarks/catalog.json'), 'utf8')) as { schemaVersion: number; scenarios: Scenario[] };
const doc = readFileSync(join(ROOT, 'docs/BENCHMARKS.md'), 'utf8');
const executed = catalog.scenarios.filter((s) => s.status === 'executed');
const proposed = catalog.scenarios.filter((s) => s.status === 'proposed');

describe('benchmark scenario catalog (#58)', () => {
  it('has unique ids and every required field', () => {
    expect(catalog.schemaVersion).toBe(1);
    const ids = catalog.scenarios.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of catalog.scenarios) {
      expect(s.id, s.id).toMatch(/^[A-Z]{3}-\d{3}$/);
      for (const k of ['component', 'title', 'fixture', 'oracle', 'expectedFailureMode', 'coverage'] as const) expect(s[k], `${s.id}.${k}`).toBeTruthy();
      expect(['executed', 'proposed'], s.id).toContain(s.status);
    }
  });

  it('covers navigation, DOM, providers, Drive, rollover, security and recovery', () => {
    const components = new Set(catalog.scenarios.map((s) => s.component));
    for (const c of ['navigation', 'dom', 'providers', 'drive', 'rollover', 'security', 'recovery']) expect(components.has(c), c).toBe(true);
  });

  it.each(executed.map((s) => [s.id, s] as const))('%s: executed scenario points to an existing test and a dated passing run', (_id, s) => {
    expect(s.test, 'test reference').toBeDefined();
    const path = join(ROOT, s.test!.path);
    expect(existsSync(path), s.test!.path).toBe(true);
    expect(readFileSync(path, 'utf8').includes(s.test!.name), `"${s.test!.name}" in ${s.test!.path}`).toBe(true);
    expect(s.executedAt?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(s.executedAt?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(s.executedAt?.result).toBe('pass');
    expect(s.coverage).not.toBe('live');
  });

  it('keeps proposed scenarios separate: no test reference, no execution record, linked issues', () => {
    expect(proposed.length).toBeGreaterThan(0);
    for (const s of proposed) {
      expect(s.test, s.id).toBeUndefined();
      expect(s.executedAt, s.id).toBeUndefined();
      expect(s.issues?.length, s.id).toBeGreaterThan(0);
    }
  });

  it('maps every TESTING.md risk to at least one executed scenario', () => {
    const risks = ['prompt-injection', 'ambiguous-target', 'restart', 'header-drift', 'stale-artifact', 'vision-consent'];
    for (const r of risks) expect(executed.some((s) => s.risk === r), r).toBe(true);
  });

  it('lists every scenario in docs/BENCHMARKS.md with its status, and nothing else', () => {
    const rows = [...doc.matchAll(/^\| ([A-Z]{3}-\d{3}) \|.*\| (executed|proposed)[^|]*\|$/gm)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(rows)).toEqual(Object.fromEntries(catalog.scenarios.map((s) => [s.id, s.status])));
  });
});
