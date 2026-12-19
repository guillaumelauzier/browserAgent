/**
 * Review-result background formatting for the CRM sheet (#76).
 *
 * - Grey (#E0E0E0) on empty contact-information cells only when the owner's
 *   review confirmed no contact information is available.
 * - Red (#F4CCCC) on the profile and status cells only when the owner
 *   confirmed the profile is unavailable or deleted.
 * - Login walls, rate limits, permission errors and transient failures never
 *   colour anything and never clear anything.
 * - Only formatting the extension applied (recorded in `OwnedFormat`) is ever
 *   cleared, and only if the cell still has the colour we set; the previous
 *   background is restored.
 */
import type { ColumnIndexes } from './schema';
import { CONTACT_INFO_FIELDS, isInconclusive, type CrmColumnKey, type ReviewOutcome, type Rgb, type SheetCell } from './types';

export type FormatColor = 'grey' | 'red';

export const COLORS: Record<FormatColor, Rgb> = {
  grey: { red: 0xe0 / 255, green: 0xe0 / 255, blue: 0xe0 / 255 },
  red: { red: 0xf4 / 255, green: 0xcc / 255, blue: 0xcc / 255 },
};

export const RED_KEYS: readonly CrmColumnKey[] = ['profileUrl', 'reviewStatus'];

/** A cell background the extension set, keyed by contact and column key (never by row). */
export interface OwnedFormat {
  contactId: string;
  key: CrmColumnKey;
  color: FormatColor;
  /** Background before we coloured it (absent: default). */
  previous?: Rgb;
}

export interface FormatOp {
  contactId: string;
  key: CrmColumnKey;
  row: number;
  column: number;
  action: 'apply' | 'clear';
  color?: FormatColor;
  /** For `clear`: the background to restore (absent: default). */
  restore?: Rgb;
}

const to255 = (c: Rgb | undefined) => (c ? [c.red, c.green, c.blue].map((x) => Math.round((x ?? 0) * 255)).join(',') : 'none');
export const sameColor = (a: Rgb | undefined, b: Rgb | undefined): boolean => to255(a) === to255(b);

const isWhite = (c: Rgb | undefined) => !c || to255(c) === '255,255,255';

/** Formatting changes for one contact after a conclusive review. Pure. */
export function planFormatting(contactId: string, outcome: ReviewOutcome | undefined, row: number, cells: readonly SheetCell[], indexes: ColumnIndexes, owned: readonly OwnedFormat[]): FormatOp[] {
  if (!outcome || isInconclusive(outcome)) return [];
  const mine = owned.filter((o) => o.contactId === contactId);
  const want = new Map<CrmColumnKey, FormatColor>();
  if (outcome === 'no_contact_info') {
    for (const key of CONTACT_INFO_FIELDS) {
      const col = indexes[key];
      if (col && !(cells[col - 1]?.value ?? '').trim()) want.set(key, 'grey');
    }
  } else if (outcome === 'profile_unavailable') {
    for (const key of RED_KEYS) if (indexes[key]) want.set(key, 'red');
  }
  const ops: FormatOp[] = [];
  for (const [key, color] of want) {
    const column = indexes[key]!;
    if (mine.some((o) => o.key === key && o.color === color) && sameColor(cells[column - 1]?.background, COLORS[color])) continue;
    ops.push({ contactId, key, row, column, action: 'apply', color });
  }
  for (const o of mine) {
    if (want.get(o.key) === o.color) continue;
    const column = indexes[o.key];
    if (!column) continue;
    ops.push({ contactId, key: o.key, row, column, action: 'clear', ...(o.previous && { restore: o.previous }) });
  }
  return ops;
}

/** Sheets API `repeatCell` requests for the ops (background colour only). */
export function toSheetsRequests(ops: readonly FormatOp[], sheetId: number): object[] {
  return ops.map((op) => {
    const color = op.action === 'apply' ? COLORS[op.color!] : op.restore;
    return {
      repeatCell: {
        range: { sheetId, startRowIndex: op.row - 1, endRowIndex: op.row, startColumnIndex: op.column - 1, endColumnIndex: op.column },
        cell: { userEnteredFormat: color ? { backgroundColor: color } : {} },
        fields: 'userEnteredFormat.backgroundColor',
      },
    };
  });
}

/**
 * Drops clear ops whose cell no longer has our colour (the owner changed
 * it): we forget the ownership but leave their formatting alone.
 */
export function guardClears(ops: readonly FormatOp[], owned: readonly OwnedFormat[], cellsByRow: (row: number) => readonly SheetCell[] | undefined): { ops: FormatOp[]; forget: OwnedFormat[] } {
  const keep: FormatOp[] = [];
  const forget: OwnedFormat[] = [];
  for (const op of ops) {
    if (op.action === 'apply') {
      keep.push(op);
      continue;
    }
    const o = owned.find((x) => x.contactId === op.contactId && x.key === op.key);
    const bg = cellsByRow(op.row)?.[op.column - 1]?.background;
    if (o && sameColor(bg, COLORS[o.color])) keep.push(op);
    else if (o) forget.push(o);
  }
  return { ops: keep, forget };
}

/** Ownership after the ops were applied and verified. Records the previous colour on apply. */
export function updateOwnership(owned: readonly OwnedFormat[], verified: readonly FormatOp[], before: (op: FormatOp) => Rgb | undefined): OwnedFormat[] {
  let next = [...owned];
  for (const op of verified) {
    const existing = next.find((o) => o.contactId === op.contactId && o.key === op.key);
    next = next.filter((o) => o !== existing);
    if (op.action === 'apply') {
      const prev = existing ? existing.previous : before(op);
      next.push({ contactId: op.contactId, key: op.key, color: op.color!, ...(prev && !isWhite(prev) && !Object.values(COLORS).some((c) => sameColor(c, prev)) && { previous: prev }) });
    }
  }
  return next;
}

/** Whether a cell now shows what the op intended. */
export function formatApplied(op: FormatOp, cell: SheetCell | undefined): boolean {
  if (op.action === 'apply') return sameColor(cell?.background, COLORS[op.color!]);
  return op.restore ? sameColor(cell?.background, op.restore) : isWhite(cell?.background);
}
