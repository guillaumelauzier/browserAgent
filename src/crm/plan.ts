/**
 * Dry-run diffs, deduplication and field-level approvals (#73).
 *
 * A plan is computed from what was read; nothing is written until the owner
 * approves individual field changes. Non-empty values are never replaced
 * unless the owner explicitly approves the overwrite. Blank proposals never
 * clear a cell (unknown stays blank).
 */
import { identityKeys, normalizeCrmId } from './identity';
import type { ColumnIndexes } from './schema';
import { EXTENSION_OWNED_KEYS, isEmptyCell, type CrmColumnKey, type SheetCell } from './types';

export type ChangeKind = 'fill' | 'overwrite' | 'unchanged';

export interface FieldChange {
  key: CrmColumnKey;
  /** 1-based column. */
  column: number;
  before: string;
  after: string;
  kind: ChangeKind;
  /**
   * The cell holds a formula (possibly showing blank). Shown in the preview
   * as a conflict and never written, whatever the approval (#76).
   */
  formula?: boolean;
  /** Already written and verified by this job (a resumed batch never writes it again). */
  applied?: boolean;
}

export interface RowPlan {
  contactId: string;
  /** 1-based sheet row the plan was computed against; 0 for a new row (append). */
  row: number;
  /** Fingerprint of the row as read (values, link targets, formulas); a different one at write time is a conflict. */
  rowHash: string;
  /** Identity keys the row carried at preview; re-checked before every write to the row. */
  keys?: string[];
  changes: FieldChange[];
}

export interface FieldApproval {
  contactId: string;
  key: CrmColumnKey;
  approved: boolean;
  /** Required in addition to `approved` to replace a non-empty, owner-maintained value. */
  allowOverwrite?: boolean;
}

function fnv1a(s: string, seed = 0x811c9dc5): string {
  let h = seed;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** FNV-1a 32-bit over the row's values: cheap, deterministic, enough to notice edits. */
export function rowHash(values: readonly string[]): string {
  return fnv1a(JSON.stringify(trimTrailing(values)));
}

/**
 * Fingerprint of a row as read: displayed values plus hyperlink targets and
 * formula markers, so re-pointing a link cell (same label, other profile) or
 * replacing a value by a formula is noticed before a write (#76).
 */
export function rowFingerprint(cells: readonly SheetCell[]): string {
  const parts: (string | [string, string, number])[] = cells.map((c) => (c.link || c.formula ? [c.value ?? '', c.link ?? '', c.formula ? 1 : 0] : (c.value ?? '')));
  while (parts.length && parts[parts.length - 1] === '') parts.pop();
  return fnv1a(JSON.stringify(parts));
}

/**
 * Opaque key binding sync jobs and formatting ownership to one worksheet
 * (spreadsheet ID + sheet ID). Two FNV-1a passes; the spreadsheet ID itself
 * is never stored with a job, so the panel view still never carries it.
 */
export function sheetBindingKey(spreadsheetId: string | undefined, sheetId: number): string {
  const s = `${spreadsheetId ?? ''}#${sheetId}`;
  return `${fnv1a(s)}${fnv1a(s, 0x01000193 ^ 0x5bd1e995)}`;
}

function trimTrailing(values: readonly string[]): string[] {
  const out = values.map((v) => v ?? '');
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

const same = (a: string, b: string) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

export interface IndexedRow {
  row: number;
  keys: string[];
  values: string[];
  cells: SheetCell[];
}

export interface RowIndex {
  /** identity key → row, for keys that occur in exactly one row group. */
  byKey: Map<string, IndexedRow>;
  /** Rows that share an identity with another row: ambiguous, never written. */
  duplicates: number[][];
  /** Identity keys found in more than one row. */
  duplicateKeys: Set<string>;
  lastDataRow: number;
}

/** Identity keys of one row (CRM ID, profile link target and profile text). */
export function rowIdentityKeys(cells: readonly SheetCell[], indexes: ColumnIndexes): string[] {
  const crmId = indexes.crmId ? normalizeCrmId(cells[indexes.crmId - 1]?.value) : undefined;
  const pc = indexes.profileUrl ? cells[indexes.profileUrl - 1] : undefined;
  return [...new Set([...identityKeys(crmId, pc?.link), ...identityKeys(undefined, pc?.value)])];
}

/** Indexes data rows by every identity key (CRM ID and normalized profile). */
export function indexRows(rows: readonly SheetCell[][], indexes: ColumnIndexes, firstRow: number): RowIndex {
  const groups = new Map<string, IndexedRow[]>();
  let lastDataRow = firstRow - 1;
  rows.forEach((cells, i) => {
    const row = firstRow + i;
    // A formula showing blank still occupies the row: never append over it.
    if (cells.some((c) => !isEmptyCell(c))) lastDataRow = row;
    const keys = rowIdentityKeys(cells, indexes);
    if (!keys.length) return;
    const entry: IndexedRow = { row, keys, values: cells.map((c) => c.value), cells };
    for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), entry]);
  });
  const byKey = new Map<string, IndexedRow>();
  const dupRows = new Set<number>();
  const duplicates: number[][] = [];
  const duplicateKeys = new Set<string>();
  for (const [k, list] of groups) {
    const distinct = [...new Set(list.map((e) => e.row))];
    if (distinct.length > 1) {
      duplicateKeys.add(k);
      if (!distinct.every((r) => dupRows.has(r))) duplicates.push(distinct);
      distinct.forEach((r) => dupRows.add(r));
    } else byKey.set(k, list[0]!);
  }
  for (const [k, e] of [...byKey]) {
    if (!dupRows.has(e.row)) continue;
    byKey.delete(k);
    duplicateKeys.add(k);
  }
  return { byKey, duplicates, duplicateKeys, lastDataRow };
}

/** Finds the unique row for a contact by any of its identity keys. */
export function findRow(index: RowIndex, keys: readonly string[]): IndexedRow | 'duplicate' | undefined {
  if (keys.some((k) => index.duplicateKeys.has(k))) return 'duplicate';
  const hits = new Set<IndexedRow>();
  for (const k of keys) {
    const e = index.byKey.get(k);
    if (e) hits.add(e);
  }
  if (hits.size > 1) return 'duplicate';
  return hits.size === 1 ? [...hits][0] : undefined;
}

/**
 * Field-level diff of one row against proposed values. Blank proposals are
 * ignored. Pass cells (not just values) so formula cells are recognized: a
 * formula is never "empty", even when it displays blank; a change to it is an
 * `overwrite` marked `formula`, which `approvedChanges` never returns (#76).
 */
export function diffRow(row: readonly SheetCell[] | readonly string[], indexes: ColumnIndexes, proposed: Partial<Record<CrmColumnKey, string>>): FieldChange[] {
  const out: FieldChange[] = [];
  for (const [key, raw] of Object.entries(proposed) as [CrmColumnKey, string | undefined][]) {
    const column = indexes[key];
    const after = (raw ?? '').trim();
    if (!column || !after) continue;
    const cell = row[column - 1];
    const before = (typeof cell === 'string' ? cell : cell?.value) ?? '';
    const formula = typeof cell === 'object' && cell.formula === true;
    const kind: ChangeKind = same(before, after) && before.trim() ? 'unchanged' : !before.trim() && !formula ? 'fill' : 'overwrite';
    out.push({ key, column, before, after, kind, ...(formula && { formula: true }) });
  }
  return out;
}

/**
 * Keeps the changes the owner approved. A fill needs `approved`; an
 * overwrite of an owner value also needs `allowOverwrite`. Extension-owned
 * status/date columns only need `approved`. Unchanged fields are dropped, and
 * so is every change to a formula cell, whatever the approval (#76).
 */
export function approvedChanges(plan: RowPlan, approvals: readonly FieldApproval[]): FieldChange[] {
  return plan.changes.filter((c) => {
    if (c.kind === 'unchanged' || c.applied) return false;
    const a = approvals.find((x) => x.contactId === plan.contactId && x.key === c.key);
    if (!a?.approved) return false;
    // A formula is the owner's, whatever column it is in: never overwritten, even with "replace" (#76).
    if (c.formula) return false;
    if (c.kind === 'overwrite' && !EXTENSION_OWNED_KEYS.includes(c.key)) return a.allowOverwrite === true;
    return true;
  });
}
