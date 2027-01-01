/**
 * Compares a view with its worksheet and proposes changes (#369). Pure: reads
 * nothing and writes nothing. Rows are found by company key, columns by their
 * header, so moved rows and columns do no harm.
 */
import { toCsv } from '../../integrations/table/csv';
import type { SheetCell } from '../../crm/types';
import { MANAGED, headersOf, type ManagedColumn, type Unplaced, type View, type ViewRow } from './views';

/** Where the plan applies. All parts are fixed by the approval. */
export interface SheetBinding {
  /** Hashed account id (`accountIdOf`), never an address. */
  accountId: string;
  spreadsheetId: string;
  sheetId: number;
  view: View;
}

/** Cells this tool wrote and read back, by company key. Tells its own values from the owner's edits. */
export type Written = Record<string, Partial<Record<ManagedColumn, string>>>;

export interface SheetSnapshot {
  /** 1-based. */
  headerRow: number;
  header: readonly string[];
  /** Rows below the header, in sheet order. */
  rows: readonly (readonly SheetCell[])[];
}

export interface CellChange {
  column: ManagedColumn;
  before: string;
  after: string;
}

export interface RowChange {
  /** What an approval names. */
  id: string;
  kind: 'add' | 'update' | 'rekey';
  /** The key to find the row by. For `rekey` the old, provisional one. */
  key: string;
  newKey: string;
  recordId: string;
  changes: CellChange[];
}

export type Held =
  /** The owner changed the cell, or wrote it: it is not replaced. */
  | { kind: 'edited_by_hand'; key: string; column: ManagedColumn; current: string; proposed: string }
  | { kind: 'formula'; key: string; column: ManagedColumn }
  /** Several sheet rows carry this key. */
  | { kind: 'duplicate_rows'; key: string; count: number }
  /** The sheet has a provisional row and a row with the registration. */
  | { kind: 'two_rows_for_one_company'; key: string; provisionalKey: string }
  /** Several companies share the domain of a provisional row: which one it is, a person has to say. */
  | { kind: 'provisional_row_ambiguous'; key: string; provisionalKey: string }
  /** A row in the sheet that no record matches. It is left alone. */
  | { kind: 'unmatched_row'; key: string };

export type HeaderProblem = { column: string; problem: 'missing' | 'duplicate' };

export interface SheetPlan {
  binding: SheetBinding;
  headerRow: number;
  changes: RowChange[];
  held: Held[];
  unplaced: Unplaced[];
  /** Rows already up to date. */
  unchanged: number;
  /** Rows where only the source date moved on. Not written: nothing about the company changed. */
  dateOnly: number;
}

export type PlanResult = { ok: true; plan: SheetPlan } | { ok: false; header: HeaderProblem[] };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** 1-based column of each managed field. A renamed, missing or repeated header stops everything. */
export function findColumns(view: View, header: readonly string[]): { ok: true; at: Record<ManagedColumn, number> } | { ok: false; header: HeaderProblem[] } {
  const problems: HeaderProblem[] = [];
  const at = {} as Record<ManagedColumn, number>;
  const names = headersOf(view);
  for (const c of MANAGED) {
    const hits = header.flatMap((h, i) => (norm(h) === norm(names[c]) ? [i + 1] : []));
    if (hits.length === 1) at[c] = hits[0]!;
    else problems.push({ column: names[c], problem: hits.length ? 'duplicate' : 'missing' });
  }
  return problems.length ? { ok: false, header: problems } : { ok: true, at };
}

export const indexByKey = (rows: SheetSnapshot['rows'], keyCol: number): Map<string, number[]> => {
  const m = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const k = (r[keyCol - 1]?.value ?? '').trim();
    if (k) m.set(k, [...(m.get(k) ?? []), i]);
  });
  return m;
};

export function planSheet(binding: SheetBinding, view: { rows: readonly ViewRow[]; unplaced: readonly Unplaced[] }, sheet: SheetSnapshot, written: Written): PlanResult {
  const cols = findColumns(binding.view, sheet.header);
  if (!cols.ok) return cols;
  const { at } = cols;
  const index = indexByKey(sheet.rows, at.key);
  const plan: SheetPlan = { binding: { ...binding }, headerRow: sheet.headerRow, changes: [], held: [], unplaced: [...view.unplaced], unchanged: 0, dateOnly: 0 };
  const matched = new Set<string>();

  for (const row of view.rows) {
    const old = !row.provisional && row.domainKey ? index.get(row.domainKey) : undefined;
    const own = index.get(row.key);
    matched.add(row.key);
    if (old && row.domainKey) matched.add(row.domainKey);
    const hits = own ?? old;
    if (old && view.rows.some((r) => r !== row && r.domainKey === row.domainKey)) {
      plan.held.push({ kind: 'provisional_row_ambiguous', key: row.key, provisionalKey: row.domainKey! });
      continue;
    } else if (own && old) {
      plan.held.push({ kind: 'two_rows_for_one_company', key: row.key, provisionalKey: row.domainKey! });
      continue;
    }
    if (hits && hits.length > 1) {
      plan.held.push({ kind: 'duplicate_rows', key: own ? row.key : row.domainKey!, count: hits.length });
      continue;
    }
    if (!hits) {
      plan.changes.push({ id: `add:${row.key}`, kind: 'add', key: row.key, newKey: row.key, recordId: row.recordId, changes: MANAGED.filter((c) => row.cells[c]).map((c) => ({ column: c, before: '', after: row.cells[c] })) });
      continue;
    }
    const sheetKey = own ? row.key : row.domainKey!;
    if (sheet.rows[hits[0]!]![at.key - 1]?.formula) {
      plan.held.push({ kind: 'formula', key: sheetKey, column: 'key' });
      continue;
    }
    const changes: CellChange[] = [];
    for (const c of MANAGED) {
      const cell = sheet.rows[hits[0]!]![at[c] - 1];
      const before = cell?.value ?? '';
      const after = row.cells[c];
      if (before.trim() === after) continue;
      if (cell?.formula) plan.held.push({ kind: 'formula', key: sheetKey, column: c });
      // An empty new value never clears a cell: a missing fact is not a reason to delete one.
      else if (!after) continue;
      else if (c !== 'key' && before.trim() && before !== written[sheetKey]?.[c]) plan.held.push({ kind: 'edited_by_hand', key: sheetKey, column: c, current: before, proposed: after });
      else changes.push({ column: c, before, after });
    }
    if (!own && !changes.some((c) => c.column === 'key')) continue;
    if (!changes.length) plan.unchanged++;
    else if (changes.every((x) => x.column === 'sourceDate')) plan.dateOnly++;
    else plan.changes.push({ id: `${own ? 'update' : 'rekey'}:${sheetKey}`, kind: own ? 'update' : 'rekey', key: sheetKey, newKey: row.key, recordId: row.recordId, changes });
  }
  for (const key of index.keys()) if (!matched.has(key)) plan.held.push({ kind: 'unmatched_row', key });
  return { ok: true, plan };
}

/** The proposed changes as a file for review. Cells that a spreadsheet would run as a formula are made harmless. */
export function planToCsv(plan: SheetPlan): string {
  const names = headersOf(plan.binding.view);
  return toCsv([['Change', 'Company key', 'Column', 'Before', 'After'], ...plan.changes.flatMap((r) => r.changes.map((c) => [r.kind, r.key, names[c.column], c.before, c.after]))], { guardFormulas: true });
}
