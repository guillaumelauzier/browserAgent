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
import { EXTENSION_OWNED_KEYS, type CrmColumnKey, type SheetCell } from './types';

export type ChangeKind = 'fill' | 'overwrite' | 'unchanged';

export interface FieldChange {
  key: CrmColumnKey;
  /** 1-based column. */
  column: number;
  before: string;
  after: string;
  kind: ChangeKind;
}

export interface RowPlan {
  contactId: string;
  /** 1-based sheet row the plan was computed against; 0 for a new row (append). */
  row: number;
  /** Hash of the row as read; a different hash at write time is a conflict. */
  rowHash: string;
  changes: FieldChange[];
}

export interface FieldApproval {
  contactId: string;
  key: CrmColumnKey;
  approved: boolean;
  /** Required in addition to `approved` to replace a non-empty, owner-maintained value. */
  allowOverwrite?: boolean;
}

/** FNV-1a 32-bit over the row's values: cheap, deterministic, enough to notice edits. */
export function rowHash(values: readonly string[]): string {
  let h = 0x811c9dc5;
  const s = JSON.stringify(trimTrailing(values));
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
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

/** Indexes data rows by every identity key (CRM ID and normalized profile). */
export function indexRows(rows: readonly SheetCell[][], indexes: ColumnIndexes, firstRow: number): RowIndex {
  const groups = new Map<string, IndexedRow[]>();
  let lastDataRow = firstRow - 1;
  rows.forEach((cells, i) => {
    const row = firstRow + i;
    if (cells.some((c) => c.value.trim() || c.link)) lastDataRow = row;
    const crmId = indexes.crmId ? normalizeCrmId(cells[indexes.crmId - 1]?.value) : undefined;
    const pc = indexes.profileUrl ? cells[indexes.profileUrl - 1] : undefined;
    const keys = [...new Set([...identityKeys(crmId, pc?.link), ...identityKeys(undefined, pc?.value)])];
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

/** Field-level diff of one row against proposed values. Blank proposals are ignored. */
export function diffRow(values: readonly string[], indexes: ColumnIndexes, proposed: Partial<Record<CrmColumnKey, string>>): FieldChange[] {
  const out: FieldChange[] = [];
  for (const [key, raw] of Object.entries(proposed) as [CrmColumnKey, string | undefined][]) {
    const column = indexes[key];
    const after = (raw ?? '').trim();
    if (!column || !after) continue;
    const before = values[column - 1] ?? '';
    out.push({ key, column, before, after, kind: !before.trim() ? 'fill' : same(before, after) ? 'unchanged' : 'overwrite' });
  }
  return out;
}

/**
 * Keeps the changes the owner approved. A fill needs `approved`; an
 * overwrite of an owner value also needs `allowOverwrite`. Extension-owned
 * status/date columns only need `approved`. Unchanged fields are dropped.
 */
export function approvedChanges(plan: RowPlan, approvals: readonly FieldApproval[]): FieldChange[] {
  return plan.changes.filter((c) => {
    if (c.kind === 'unchanged') return false;
    const a = approvals.find((x) => x.contactId === plan.contactId && x.key === c.key);
    if (!a?.approved) return false;
    if (c.kind === 'overwrite' && !EXTENSION_OWNED_KEYS.includes(c.key)) return a.allowOverwrite === true;
    return true;
  });
}
