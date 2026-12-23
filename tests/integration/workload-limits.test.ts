/** #372: the workloads without a browser, once each, against the fixed limits. Runs in `npm test`, so also in CI. */
import { expect, it } from 'vitest';
import { overBudget } from '../../scripts/workload-budgets.mjs';
import { employerPages, importCrm, importTable } from '../perf/workloadNode';
import { resultRow, type Sample } from '../perf/workloadStats';

const reason = 'not needed for the limits';
const row = (workload: string, sample: Sample, unmeasured: Record<string, string> = {}) => resultRow({ workload, phase: 'cold', runtime: 'node', unit: 'rows', samples: [sample], unmeasured: { memoryMb: reason, ...unmeasured } });

it('1,000 rows to a table and to the CRM queue: every row right, no model call', async () => {
  expect(overBudget({ rows: [row('import-1000-table', await importTable()), row('import-1000-crm', await importCrm())] })).toEqual([]);
});

it('100 employer pages: counted model calls, no repeated write, and the ten incomplete pages are not called done', async () => {
  expect(overBudget({ rows: [row('employers-100', await employerPages(), { networkMs: reason, overlapMs: reason })] })).toEqual([]);
}, 20_000);
