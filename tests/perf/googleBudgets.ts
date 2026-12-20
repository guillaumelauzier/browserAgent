/**
 * Request-count budget gate for `npm run bench:google` (#174, #5).
 *
 * Owner decision: CI blocks a PR on Google request counts and rows read only.
 * Modelled and measured times are printed and written to BENCH_OUT, never
 * gated. Budgets live in ./budgets/google-integrations.json; a metric path is
 * the dotted path of a leaf in a bench row (for example `byKind.driveMeta`).
 *
 * Pure functions, no I/O: the bench and its unit test both call checkBudgets.
 */

export interface BudgetDoc {
  schemaVersion: 1;
  /** Scenario name → metric path → ceiling (inclusive). */
  budgets: Record<string, Record<string, number>>;
}

export interface BenchRow {
  scenario: string;
  [metric: string]: unknown;
}

export interface BudgetFinding {
  scenario: string;
  metric: string;
  ceiling: number;
  /** Undefined when the scenario or metric is missing from the run. */
  actual: number | undefined;
}

export interface BudgetReport {
  /** actual > ceiling, or the budgeted metric is missing: the gate fails. */
  violations: BudgetFinding[];
  /** actual < ceiling: passes; the PR that caused it should lower the ceiling. */
  slack: BudgetFinding[];
  /** Rows with a numeric `requests` metric and no budget entry: the gate fails (a new scenario must be budgeted). */
  unbudgeted: string[];
}

/**
 * Gated metric names: total requests, requests per kind, rows read, token-storage reads (`tokenReads`) and the most
 * requests seen in flight at once (`maxInFlight`, #174 Google perf PR-2: the owner's 6 Drive / 4 Sheets limit). All counts, nothing time-based.
 */
export const GATED_METRIC = /^(requests|byKind\.[A-Za-z]+|gridRowsRead|valueRowsRead|tokenReads|maxInFlight)$/;

/** Numeric leaf at a dotted path, or undefined. */
export function metricAt(row: BenchRow, path: string): number | undefined {
  let v: unknown = row;
  for (const k of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Validates the budget file shape; throws with the first problem. Rejects any non-count metric. */
export function parseBudgets(raw: unknown): BudgetDoc {
  const doc = raw as Partial<BudgetDoc> | null;
  if (!doc || doc.schemaVersion !== 1 || typeof doc.budgets !== 'object' || doc.budgets === null) throw new Error('budget file: expected { schemaVersion: 1, budgets: {...} }');
  for (const [scenario, metrics] of Object.entries(doc.budgets)) {
    if (!metrics || typeof metrics !== 'object') throw new Error(`budget ${scenario}: expected an object of metric ceilings`);
    for (const [metric, ceiling] of Object.entries(metrics)) {
      if (!GATED_METRIC.test(metric)) throw new Error(`budget ${scenario}.${metric}: only request counts and rows read may be gated`);
      if (typeof ceiling !== 'number' || !Number.isInteger(ceiling) || ceiling < 0) throw new Error(`budget ${scenario}.${metric}: ceiling must be a non-negative integer`);
    }
  }
  return doc as BudgetDoc;
}

/** Compares a run with the budgets. */
export function checkBudgets(rows: readonly BenchRow[], doc: BudgetDoc): BudgetReport {
  const byName = new Map(rows.map((r) => [r.scenario, r]));
  const violations: BudgetFinding[] = [];
  const slack: BudgetFinding[] = [];
  for (const [scenario, metrics] of Object.entries(doc.budgets)) {
    const row = byName.get(scenario);
    for (const [metric, ceiling] of Object.entries(metrics)) {
      const actual = row ? metricAt(row, metric) : undefined;
      if (actual === undefined || actual > ceiling) violations.push({ scenario, metric, ceiling, actual });
      else if (actual < ceiling) slack.push({ scenario, metric, ceiling, actual });
    }
  }
  const unbudgeted = rows.filter((r) => metricAt(r, 'requests') !== undefined && !doc.budgets[r.scenario]).map((r) => r.scenario);
  return { violations, slack, unbudgeted };
}

/** Human-readable lines for the console. */
export function formatBudgetReport(r: BudgetReport): string {
  const lines: string[] = [];
  for (const v of r.violations) lines.push(`BUDGET FAIL ${v.scenario} ${v.metric}: ${v.actual ?? 'missing'} > ceiling ${v.ceiling}`);
  for (const s of r.unbudgeted) lines.push(`BUDGET FAIL ${s}: scenario has request counts but no budget entry`);
  for (const s of r.slack) lines.push(`budget slack ${s.scenario} ${s.metric}: ${s.actual} < ceiling ${s.ceiling} (lower the ceiling in this PR)`);
  if (!lines.length) lines.push('budgets: every gated count equals its ceiling');
  return lines.join('\n');
}
