/**
 * Master register reconciliation gate (#38 slice of #8).
 *
 * The coordinator keeps an authoritative register (a Google Sheet). Before
 * the next wave, the extension reads it — read-only — and checks that every
 * verified delivery receipt, of this wave and of every earlier wave, is
 * recorded exactly once with the matching research id and agent (and
 * assignment id, round and evidence id when the register has those columns).
 * Missing, duplicate, conflicting or vanished rows, an invalid header or a
 * register that cannot be read all block "Next". Rows for other files are
 * left alone: the register may hold other libraries.
 */
import type { DeliveryReceipt, RegisterReconciliationRecord, RegisterSettings } from './types';

/** Reads a range of the register (read-only). Values are untrusted text. */
export interface RegisterReader {
  read(settings: RegisterSettings): Promise<string[][]>;
}

/** Adapter over SheetsClient.getValues (spreadsheets.readonly is enough). */
export function sheetsRegisterReader(sheets: { getValues(spreadsheetId: string, range: string): Promise<string[][]> }): RegisterReader {
  return { read: (s) => sheets.getValues(s.spreadsheetId, s.range) };
}

export const REGISTER_REQUIRED_COLUMNS = ['research_id', 'agent', 'file_id'] as const;
export const REGISTER_OPTIONAL_COLUMNS = ['assignment_id', 'round', 'evidence_id', 'project_id'] as const;
type Column = (typeof REGISTER_REQUIRED_COLUMNS)[number] | (typeof REGISTER_OPTIONAL_COLUMNS)[number];

export type RegisterProblemReason =
  | 'unreadable'
  | 'schema_invalid'
  | 'missing_row'
  /** A receipt from an earlier wave is no longer in the register (history not preserved). */
  | 'history_missing'
  | 'duplicate_row'
  | 'conflicting_row'
  | 'missing_evidence'
  | 'duplicate_evidence';

export interface RegisterProblem {
  reason: RegisterProblemReason;
  fileId?: string;
  detail: string;
}

export interface RegisterResult {
  ok: boolean;
  rows: number;
  checked: number;
  problems: RegisterProblem[];
}

const normHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');
const cell = (row: readonly string[], i: number | undefined) => (i === undefined ? '' : String(row[i] ?? '').trim());
const MAX_ROWS = 50_000;

/**
 * Reconciles the register's values (first row = header) against receipts.
 * `currentRoundId` marks the wave being closed: its receipts that are absent
 * are `missing_row`; earlier ones are `history_missing`.
 */
export function reconcileRegister(values: readonly (readonly string[])[], receipts: readonly DeliveryReceipt[], currentRoundId: string, projectId: string): RegisterResult {
  const problems: RegisterProblem[] = [];
  const done = (rows: number): RegisterResult => ({ ok: problems.length === 0, rows, checked: receipts.length, problems });
  const [header, ...body] = values;
  if (!header) {
    problems.push({ reason: 'schema_invalid', detail: 'The register is empty: it has no header row.' });
    return done(0);
  }
  if (body.length > MAX_ROWS) {
    problems.push({ reason: 'schema_invalid', detail: `The register has more than ${MAX_ROWS} rows; narrow the configured range.` });
    return done(body.length);
  }
  const col: Partial<Record<Column, number>> = {};
  header.forEach((h, i) => {
    const k = normHeader(h) as Column;
    if (([...REGISTER_REQUIRED_COLUMNS, ...REGISTER_OPTIONAL_COLUMNS] as string[]).includes(k)) {
      if (col[k] !== undefined) problems.push({ reason: 'schema_invalid', detail: `The register has two "${k}" columns.` });
      else col[k] = i;
    }
  });
  const absent = REGISTER_REQUIRED_COLUMNS.filter((c) => col[c] === undefined);
  if (absent.length) problems.push({ reason: 'schema_invalid', detail: `The register header lacks ${absent.map((c) => `"${c}"`).join(', ')}.` });
  if (problems.length) return done(body.length);

  // Rows of this project only, when the register names projects.
  const rows = body.filter((r) => r.some((v) => String(v ?? '').trim()) && (col.project_id === undefined || !cell(r, col.project_id) || cell(r, col.project_id) === projectId));
  const byFile = new Map<string, (readonly string[])[]>();
  for (const r of rows) {
    const f = cell(r, col.file_id);
    if (f) byFile.set(f, [...(byFile.get(f) ?? []), r]);
  }
  const evidenceSeen = new Map<string, string>();
  for (const rc of receipts) {
    const who = `${rc.researchId} (${rc.agent})`;
    const found = byFile.get(rc.fileId) ?? [];
    if (!found.length) {
      problems.push(rc.roundId === currentRoundId ? { reason: 'missing_row', fileId: rc.fileId, detail: `${who} is not recorded in the register.` } : { reason: 'history_missing', fileId: rc.fileId, detail: `${who} from round ${rc.round} was recorded earlier but is no longer in the register.` });
      continue;
    }
    if (found.length > 1) {
      problems.push({ reason: 'duplicate_row', fileId: rc.fileId, detail: `${who} is recorded ${found.length} times in the register.` });
      continue;
    }
    const r = found[0]!;
    const mismatch: string[] = [];
    if (cell(r, col.research_id).toLowerCase() !== rc.researchId.toLowerCase()) mismatch.push('research_id');
    if (cell(r, col.agent).toLowerCase() !== rc.agent) mismatch.push('agent');
    if (col.assignment_id !== undefined && cell(r, col.assignment_id) && cell(r, col.assignment_id) !== rc.assignmentId) mismatch.push('assignment_id');
    if (col.round !== undefined && cell(r, col.round) && Number(cell(r, col.round)) !== rc.round) mismatch.push('round');
    if (mismatch.length) {
      problems.push({ reason: 'conflicting_row', fileId: rc.fileId, detail: `${who}: the register row disagrees on ${mismatch.join(', ')}.` });
      continue;
    }
    if (col.evidence_id !== undefined) {
      const ev = cell(r, col.evidence_id);
      if (!ev) {
        problems.push({ reason: 'missing_evidence', fileId: rc.fileId, detail: `${who}: the register row has no evidence id.` });
        continue;
      }
      const prev = evidenceSeen.get(ev);
      if (prev) {
        problems.push({ reason: 'duplicate_evidence', fileId: rc.fileId, detail: `${who}: evidence id "${ev.slice(0, 64)}" is also used for ${prev}.` });
        continue;
      }
      evidenceSeen.set(ev, who);
    }
  }
  return done(rows.length);
}

/** Reads and reconciles; an unreadable register is a blocking problem, never a pass. */
export async function checkRegister(reader: RegisterReader | undefined, settings: RegisterSettings, receipts: readonly DeliveryReceipt[], currentRoundId: string, projectId: string): Promise<RegisterResult> {
  if (!reader) return { ok: false, rows: 0, checked: receipts.length, problems: [{ reason: 'unreadable', detail: 'The master register is configured but Google Sheets read access is not set up.' }] };
  let values: string[][];
  try {
    values = await reader.read(settings);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, rows: 0, checked: receipts.length, problems: [{ reason: 'unreadable', detail: `The master register could not be read: ${msg.slice(0, 200)}` }] };
  }
  return reconcileRegister(values, receipts, currentRoundId, projectId);
}

export function reconciliationRecord(r: RegisterResult, at: number): RegisterReconciliationRecord {
  return { at, ok: r.ok, rows: r.rows, checked: r.checked, problems: r.problems.slice(0, 20).map((p) => p.detail) };
}

export function registerGateMessage(r: RegisterResult): string {
  const shown = r.problems.slice(0, 5).map((p) => p.detail);
  const more = r.problems.length > shown.length ? ` (+${r.problems.length - shown.length} more)` : '';
  return `"Next" was not sent: the master register does not reconcile with the verified receipts. ${shown.join(' ')}${more} Ask the coordinator to record the receipts, then request Next again.`;
}
