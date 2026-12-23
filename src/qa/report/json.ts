/**
 * The report as JSON (#355), the one format that can be read back. It always
 * holds the whole run; a filter only changes what `shown` lists. Reading
 * trusts nothing in the file: every record is redacted or checked again, and
 * the counts are made anew.
 */
import { restoreSnapshot, serializeSnapshot } from '../findings/snapshot';
import { restoreAnnotation, type Annotation } from './annotations';
import type { RawRunFacts } from './contract';
import { createRun, type QaRun } from './run';
import { buildReport, runState, type ReportFilter } from './view';

export const REPORT_SCHEMA = 'qa-report/1';
/** Larger files are refused before they are parsed. */
export const MAX_REPORT_CHARS = 20_000_000;

/** The part of the file that never changes for a run. */
export const runRecord = (run: QaRun) => ({ facts: run.facts, leftOut: run.leftOut, findings: JSON.parse(serializeSnapshot(run.snapshot)) as unknown });
export type RunRecord = ReturnType<typeof runRecord>;

export function renderJson(run: QaRun, annotations: readonly Annotation[] = [], filter: ReportFilter = {}): string {
  const v = buildReport(run, annotations, filter);
  return `${JSON.stringify(
    {
      schema: REPORT_SCHEMA,
      runState: runState(v),
      incompleteBecause: v.incompleteBecause,
      filter: v.filter,
      totals: v.totals,
      shown: { counts: v.shown, findings: v.findings.map((f) => f.fingerprint) },
      run: runRecord(run),
      annotations,
    },
    null,
    2,
  )}\n`;
}

export type ReadRun = { ok: true; run: QaRun } | { ok: false; reason: string };

export async function readRunRecord(stored: unknown): Promise<ReadRun> {
  const s = stored as { facts?: RawRunFacts; leftOut?: number; findings?: unknown } | null;
  if (!s?.facts || !s.findings) return { ok: false, reason: 'The run is missing or damaged.' };
  const snapshot = await restoreSnapshot(JSON.stringify(s.findings));
  if (!snapshot.ok) return snapshot;
  const run = createRun(s.facts, snapshot.snapshot, (s.leftOut ?? 0) + snapshot.refused.length);
  return run.ok ? { ok: true, run: run.value } : run;
}

export async function readReport(json: string, now: number): Promise<{ ok: true; run: QaRun; annotations: Annotation[]; /** Owner notes that could not be read. */ refusedNotes: number } | { ok: false; reason: string }> {
  if (typeof json !== 'string' || json.length > MAX_REPORT_CHARS) return { ok: false, reason: 'The file is too large to be a report.' };
  let file: { schema?: unknown; run?: unknown; annotations?: unknown } | null;
  try {
    file = JSON.parse(json) as typeof file;
  } catch {
    return { ok: false, reason: 'The file is not valid JSON.' };
  }
  if (file?.schema !== REPORT_SCHEMA || !Array.isArray(file.annotations)) return { ok: false, reason: 'The file is not a QA report this version can read.' };
  const read = await readRunRecord(file.run);
  if (!read.ok) return read;
  const { defects, hypotheses, untested } = read.run.snapshot;
  const known = new Set([...defects, ...hypotheses, ...untested].map((f) => f.fingerprint));
  const annotations = file.annotations.flatMap((a) => {
    const r = restoreAnnotation(a, now);
    return r.ok && known.has(r.value.fingerprint) ? [r.value] : [];
  });
  return { ok: true, run: read.run, annotations, refusedNotes: file.annotations.length - annotations.length };
}
