import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBudgets, formatBudgetReport, metricAt, parseBudgets, type BenchRow, type BudgetDoc } from '../perf/googleBudgets';

const ROOT = resolve(import.meta.dirname, '../..');
const doc: BudgetDoc = { schemaVersion: 1, budgets: { 'a.verify': { requests: 5, 'byKind.driveMeta': 4 }, 'c.crm.run': { requests: 7, gridRowsRead: 83 } } };
const rows: BenchRow[] = [
  { scenario: 'a.verify', requests: 5, byKind: { driveMeta: 4, driveExport: 1 }, modelledSerialMs: 570 },
  { scenario: 'c.crm.run', requests: 7, gridRowsRead: 83, modelledSerialMs: 1183 },
  { scenario: 'e.storage.x', p50Ms: 9 },
];

describe('bench:google request-count budgets (#174)', () => {
  it('passes when every gated count equals its ceiling, whatever the times', () => {
    const slow = rows.map((r) => ({ ...r, modelledSerialMs: 1e9, p50Ms: 1e9 }));
    expect(checkBudgets(slow, doc)).toEqual({ violations: [], slack: [], unbudgeted: [] });
    expect(formatBudgetReport(checkBudgets(slow, doc))).toMatch(/equals its ceiling/);
  });

  it('fails on one extra request, one extra row read or a missing metric', () => {
    const worse = [{ ...rows[0]!, byKind: { driveMeta: 5, driveExport: 1 }, requests: 6 }, { ...rows[1]!, gridRowsRead: 84 }];
    const r = checkBudgets(worse, doc);
    expect(r.violations.map((v) => `${v.scenario}:${v.metric}:${v.actual}`)).toEqual(['a.verify:requests:6', 'a.verify:byKind.driveMeta:5', 'c.crm.run:gridRowsRead:84']);
    const missing = checkBudgets([rows[0]!], doc);
    expect(missing.violations.map((v) => [v.scenario, v.metric, v.actual])).toEqual([
      ['c.crm.run', 'requests', undefined],
      ['c.crm.run', 'gridRowsRead', undefined],
    ]);
    expect(formatBudgetReport(missing)).toMatch(/BUDGET FAIL c\.crm\.run requests: missing > ceiling 7/);
  });

  it('reports slack without failing, and flags a scenario with requests but no budget', () => {
    const better = [{ ...rows[0]!, requests: 3, byKind: { driveMeta: 2, driveExport: 1 } }, rows[1]!, { scenario: 'new.scenario', requests: 1 }];
    const r = checkBudgets(better, doc);
    expect(r.violations).toEqual([]);
    expect(r.slack.map((s) => `${s.metric}:${s.actual}<${s.ceiling}`)).toEqual(['requests:3<5', 'byKind.driveMeta:2<4']);
    expect(r.unbudgeted).toEqual(['new.scenario']);
  });

  it('refuses to gate anything but request counts and rows read', () => {
    expect(() => parseBudgets({ schemaVersion: 1, budgets: { x: { modelledSerialMs: 100 } } })).toThrow(/only request counts and rows read/);
    expect(() => parseBudgets({ schemaVersion: 1, budgets: { x: { p50Ms: 1 } } })).toThrow(/only request counts/);
    expect(() => parseBudgets({ schemaVersion: 1, budgets: { x: { requests: 1.5 } } })).toThrow(/non-negative integer/);
    expect(() => parseBudgets({ budgets: {} })).toThrow(/schemaVersion/);
    // Token-storage reads are a count (Google perf PR-1): accepted; their time is not.
    expect(parseBudgets({ schemaVersion: 1, budgets: { x: { tokenReads: 1 } } }).budgets.x).toEqual({ tokenReads: 1 });
    expect(() => parseBudgets({ schemaVersion: 1, budgets: { x: { tokenReadMs: 1 } } })).toThrow(/only request counts/);
    // The most requests in flight at once is a count (Google perf PR-2: the owner's 6 Drive / 4 Sheets limit); a wait time is not.
    expect(parseBudgets({ schemaVersion: 1, budgets: { x: { maxInFlight: 6 } } }).budgets.x).toEqual({ maxInFlight: 6 });
    expect(() => parseBudgets({ schemaVersion: 1, budgets: { x: { waitedMs: 1 } } })).toThrow(/only request counts/);
    expect(metricAt(rows[0]!, 'byKind.driveExport')).toBe(1);
    expect(metricAt(rows[0]!, 'byKind.nope')).toBeUndefined();
  });

  it('the committed budget file is valid and budgets every Google scenario of the bench', () => {
    const committed = parseBudgets(JSON.parse(readFileSync(join(ROOT, 'tests/perf/budgets/google-integrations.json'), 'utf8')));
    const bench = readFileSync(join(ROOT, 'tests/perf/google-integrations.perf.test.ts'), 'utf8');
    for (const name of ['a.verify.20.reportedId', 'b.registerGate.500rows', 'c.crmSync.500rows.run', 'd.poll.nothingDelivered', 'd.poll.allDelivered']) {
      expect(committed.budgets[name]?.requests, name).toBeGreaterThan(0);
    }
    expect(committed.budgets['d.poll.allDelivered.unboundedParallel']?.maxInFlight).toBeLessThanOrEqual(6);
    expect(bench).toContain('budgets/google-integrations.json');
  });
});
