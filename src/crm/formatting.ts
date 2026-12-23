/**
 * Review-result background formatting for the CRM sheet (#76).
 *
 * - Grey (#E0E0E0) on empty contact-information cells only when the owner's
 *   review confirmed no contact information is available.
 * - Red (#F4CCCC) on the profile and status cells only when the owner
 *   confirmed the profile is unavailable or deleted. A selected review
 *   colours the status cell only, after the page also said "not found".
 * - Login walls, rate limits, permission errors and transient failures never
 *   colour anything and never clear anything.
 * - Only formatting the extension applied (recorded in `OwnedFormat`) is ever
 *   cleared, and only if the cell still has the colour we set; the previous
 *   background is restored.
 * - Ownership is bound to one worksheet (`sheetKey`: spreadsheet ID + sheet
 *   ID, hashed): a record made on one worksheet never clears a colour on
 *   another.
 * - Colours are written to the current `backgroundColorStyle` field and to
 *   the deprecated `backgroundColor` field (both in the fields mask), so a
 *   style colour set by the owner can't keep showing over ours, and a clear
 *   resets both.
 */
import type { ColumnIndexes } from './schema';
import { CONTACT_INFO_FIELDS, isEmptyCell, isInconclusive, type CrmColumnKey, type ReviewOutcome, type Rgb, type SheetCell } from './types';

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
  /**
   * Worksheet the colour was set on (see `sheetBindingKey`). Records without
   * one predate worksheet binding: they are never used on any worksheet.
   */
  sheetKey?: string;
}

/** The fields mask of every background write: the current style field and the deprecated one. */
export const BACKGROUND_FIELDS = 'userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle';

export interface FormatOp {
  contactId: string;
  key: CrmColumnKey;
  row: number;
  column: number;
  action: 'apply' | 'clear';
  color?: FormatColor;
  /** For `clear`: the background to restore (absent: default). */
  restore?: Rgb;
  /**
   * For `apply`: the cell's background when the write intent was saved, so
   * the owner's colour is kept even when the write is settled by reconcile.
   */
  previous?: Rgb;
}

const to255 = (c: Rgb | undefined) => (c ? [c.red, c.green, c.blue].map((x) => Math.round((x ?? 0) * 255)).join(',') : 'none');
export const sameColor = (a: Rgb | undefined, b: Rgb | undefined): boolean => to255(a) === to255(b);

const isWhite = (c: Rgb | undefined) => !c || to255(c) === '255,255,255';

/** Formatting changes for one contact after a conclusive review. Pure. */
export function planFormatting(contactId: string, outcome: ReviewOutcome | undefined, row: number, cells: readonly SheetCell[], indexes: ColumnIndexes, owned: readonly OwnedFormat[], missing?: readonly ('email' | 'phone')[]): FormatOp[] {
  if (!outcome || isInconclusive(outcome)) return [];
  if (missing && outcome === 'profile_unavailable') {
    // Selected review: only the status cell, and only when neither the owner nor a formula uses it.
    const column = indexes.reviewStatus;
    const cell = column ? cells[column - 1] : undefined;
    return column && !cell?.formula && isWhite(cell?.background) ? [{ contactId, key: 'reviewStatus', row, column, action: 'apply', color: 'red' }] : [];
  }
  const mine = owned.filter((o) => o.contactId === contactId);
  const want = new Map<CrmColumnKey, FormatColor>();
  if (missing) {
    for (const key of missing) {
      const col = indexes[key];
      const cell = col ? cells[col - 1] : undefined;
      if (col && isEmptyCell(cell) && isWhite(cell?.background)) want.set(key, 'grey');
    }
  } else if (outcome === 'no_contact_info') {
    for (const key of CONTACT_INFO_FIELDS) {
      const col = indexes[key];
      // A formula showing blank is not missing contact info.
      if (col && isEmptyCell(cells[col - 1])) want.set(key, 'grey');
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
    if (missing && (o.color !== 'grey' || (o.key !== 'email' && o.key !== 'phone') || missing.includes(o.key))) continue;
    if (want.get(o.key) === o.color) continue;
    const column = indexes[o.key];
    if (!column) continue;
    ops.push({ contactId, key: o.key, row, column, action: 'clear', ...(o.previous && { restore: o.previous }) });
  }
  return ops;
}

/**
 * Clears for cells the connections import fills (#358): only a grey this
 * extension recorded for the contact in this row, which would still read as
 * "confirmed missing". `keys` are the row's identity keys, because the record
 * may use the contact's other key. `guardClears` keeps any cell the owner recoloured.
 */
export function planFilledClears(row: number, keys: readonly string[], filled: readonly CrmColumnKey[], indexes: ColumnIndexes, owned: readonly OwnedFormat[]): FormatOp[] {
  return owned.flatMap((o): FormatOp[] => {
    const column = indexes[o.key];
    if (o.color !== 'grey' || !column || !keys.includes(o.contactId) || !filled.includes(o.key)) return [];
    return [{ contactId: o.contactId, key: o.key, row, column, action: 'clear', ...(o.previous && { restore: o.previous }) }];
  });
}

/**
 * Sheets API `repeatCell` requests for the ops (background colour only).
 * The colour goes in `backgroundColorStyle.rgbColor` (current field, wins
 * when both are set) and in `backgroundColor` (deprecated fallback); a clear
 * sends neither, which resets both because both are in the fields mask.
 */
export function toSheetsRequests(ops: readonly FormatOp[], sheetId: number): object[] {
  return ops.map((op) => {
    const color = op.action === 'apply' ? COLORS[op.color!] : op.restore;
    return {
      repeatCell: {
        range: { sheetId, startRowIndex: op.row - 1, endRowIndex: op.row, startColumnIndex: op.column - 1, endColumnIndex: op.column },
        cell: { userEnteredFormat: color ? { backgroundColor: { ...color }, backgroundColorStyle: { rgbColor: { ...color } } } : {} },
        fields: BACKGROUND_FIELDS,
      },
    };
  });
}

/** The background a reader should report: `backgroundColorStyle.rgbColor` first, the deprecated `backgroundColor` as fallback. */
export function effectiveBackground(format: { backgroundColor?: Partial<Rgb>; backgroundColorStyle?: { rgbColor?: Partial<Rgb> } } | undefined): Rgb | undefined {
  const c = format?.backgroundColorStyle?.rgbColor ?? format?.backgroundColor;
  return c ? { red: c.red ?? 0, green: c.green ?? 0, blue: c.blue ?? 0 } : undefined;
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

/**
 * Ownership after the ops were applied and verified. Records the previous
 * colour on apply (`before`, by default the `previous` saved with the op) and
 * the worksheet the colour was set on.
 */
export function updateOwnership(owned: readonly OwnedFormat[], verified: readonly FormatOp[], before: (op: FormatOp) => Rgb | undefined = (op) => op.previous, sheetKey?: string): OwnedFormat[] {
  let next = [...owned];
  for (const op of verified) {
    const existing = next.find((o) => o.contactId === op.contactId && o.key === op.key);
    next = next.filter((o) => o !== existing);
    if (op.action === 'apply') {
      const prev = existing ? existing.previous : before(op);
      next.push({ contactId: op.contactId, key: op.key, color: op.color!, ...(prev && !isWhite(prev) && !Object.values(COLORS).some((c) => sameColor(c, prev)) && { previous: prev }), ...(sheetKey && { sheetKey }) });
    }
  }
  return next;
}

/** Whether a cell now shows what the op intended. */
export function formatApplied(op: FormatOp, cell: SheetCell | undefined): boolean {
  if (op.action === 'apply') return sameColor(cell?.background, COLORS[op.color!]);
  return op.restore ? sameColor(cell?.background, op.restore) : isWhite(cell?.background);
}
