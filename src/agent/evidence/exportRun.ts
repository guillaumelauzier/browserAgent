/**
 * CORE-01 (#337): what of a run may leave this computer. An allowlist: a field that is not copied here is not exported.
 *
 *  page_audit                              — report: statuses, checks and statements whose evidence is all shareable;
 *  crm_row, application, business_record,
 *  browser_task                            — counts only: they are about people, companies or private pages.
 *
 * Never exported: ids of the project, run and evidence, the objective, step titles, evidence text and local
 * references, and what a check expected or found (they quote pages and rows).
 */
import type { CheckRecord, RunKind, RunRecord, StatementRecord, VerificationMethod, WorkStatus } from '../../shared/types/evidence';

export const EXPORT_LEVEL: Readonly<Record<RunKind, 'report' | 'counts'>> = {
  page_audit: 'report',
  crm_row: 'counts',
  application: 'counts',
  business_record: 'counts',
  browser_task: 'counts',
};

export interface RunExport {
  format: 'browser-agent-run-export';
  formatVersion: 1;
  kind: RunKind;
  status: WorkStatus;
  build: string;
  steps: Partial<Record<WorkStatus, number>>;
  checks: Record<CheckRecord['result'], number>;
  report?: {
    steps: { step: number; status: WorkStatus; checks: { required: boolean; result: CheckRecord['result']; method: VerificationMethod }[] }[];
    statements: { type: StatementRecord['type']; text: string; rule?: string }[];
    /** Statements left out because something behind them is private. */
    withheld: number;
  };
}

export function exportRun(r: RunRecord): RunExport {
  const steps: RunExport['steps'] = {};
  for (const s of r.steps) steps[s.status] = (steps[s.status] ?? 0) + 1;
  const checks = { passed: 0, failed: 0, not_run: 0 };
  for (const c of r.steps.flatMap((s) => s.checks)) checks[c.result]++;
  const out: RunExport = { format: 'browser-agent-run-export', formatVersion: 1, kind: r.kind, status: r.status, build: r.environment.build, steps, checks };
  if (EXPORT_LEVEL[r.kind] !== 'report') return out;

  const open = new Set(r.evidence.filter((e) => e.privacy === 'shareable').map((e) => e.evidenceId));
  const byId = new Map(r.statements.map((s) => [s.statementId, s]));
  const shareable = (s: StatementRecord | undefined, seen: ReadonlySet<string> = new Set()): boolean => {
    if (!s || seen.has(s.statementId)) return false;
    if (s.type !== 'recommendation') return s.evidence.length > 0 && s.evidence.every((e) => open.has(e));
    return s.basedOn.length > 0 && s.basedOn.every((b) => shareable(byId.get(b), new Set([...seen, s.statementId])));
  };
  const shown = r.statements.filter((s) => shareable(s));
  out.report = {
    steps: r.steps.map((s, i) => ({ step: i + 1, status: s.status, checks: s.checks.map((c) => ({ required: c.required, result: c.result, method: c.method })) })),
    statements: shown.map((s) => ({ type: s.type, text: s.text, ...(s.type === 'heuristic' && { rule: `${s.rule}@${s.ruleVersion}` }) })),
    withheld: r.statements.length - shown.length,
  };
  return out;
}
