/** The retest queue as CSV (#355), one row per finding. */
import { toCsv } from '../../integrations/table/csv';
import { AREA_LABELS, filterText, runState, type FindingView, type ReportView } from './view';

const COLUMNS: readonly (readonly [string, (f: FindingView) => string])[] = [
  ['finding', (f) => f.fingerprint],
  ['title', (f) => f.title],
  ['class', (f) => f.state],
  ['priority', (f) => f.priority],
  ['severity', (f) => f.severity.level],
  ['component', (f) => f.component],
  ['routes', (f) => f.routes.join('; ')],
  ['devices', (f) => f.devices.join('; ')],
  ['audiences', (f) => f.audiences.join('; ')],
  ['owner', (f) => f.owner ?? ''],
  ['fixed_when', (f) => f.criteria.join('; ')],
  ['retest_status', (f) => f.retest.status],
  ['retest_note', (f) => f.retest.note ?? ''],
  ['observed', (f) => f.actual],
  ['suggested_before', (f) => f.suggestion?.before ?? ''],
  ['suggested_after', (f) => f.suggestion?.after ?? ''],
];

/** `toCsv` guards a formula at the very start; some spreadsheets also skip spaces before it. */
export const guardCell = (v: string): string => (/^\s+[=+\-@]/.test(v) ? `'${v}` : v);

export function renderCsv(v: ReportView): string {
  // The run's own fields are on every row, so sorting or filtering the sheet cannot lose them.
  const run = [v.runId, runState(v), v.incompleteBecause.join(' '), filterText(v), `${v.shown.findings}`, `${v.totals.findings}`, v.notSupported.map((g) => `${AREA_LABELS[g.area]}: ${g.name}`).join('; ')];
  const rows = v.findings.length ? v.findings.map((f) => COLUMNS.map(([, value]) => value(f))) : [COLUMNS.map(() => '')];
  return `${toCsv([['run', 'run_state', 'incomplete_because', 'filter', 'findings_in_file', 'findings_in_run', 'not_supported', ...COLUMNS.map(([name]) => name)], ...rows.map((r) => [...run, ...r].map(guardCell))], { guardFormulas: true })}\r\n`;
}
