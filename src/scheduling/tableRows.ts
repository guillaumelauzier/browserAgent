/**
 * Table rows in batches (issue #347). Every row keeps its own identity and
 * its own outcome: a row that moved is not written, and a row counts as
 * written only when a later read shows its values. The caller holds the
 * approval for the write and runs it as one sensitive action.
 */
import { AgentError } from '../shared/types/results';
import { describeDrift, detectColumnDrift, type ColumnBinding } from '../jobs/columns';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS, pad, type RowRead, type TableSource } from '../integrations/table/types';

/**
 * Several rows in the order asked, in one request where the source can do it.
 * A 400 (one row outside the sheet fails all) falls back to one read per row,
 * so each row fails or succeeds as it would alone.
 */
export async function readRows(source: TableSource, rows: readonly RowRead[]): Promise<string[][]> {
  if (source.readRows && rows.length > 1) {
    try {
      return await source.readRows(rows);
    } catch (e) {
      if (!(e instanceof AgentError) || e.details?.['status'] !== 400) throw e;
    }
  }
  const out: string[][] = [];
  for (const r of rows) out.push(await source.readRow(r.row, r.lastCol));
  return out;
}

export interface Cell {
  col: number;
  value: string;
}

export interface RowWrite {
  row: number;
  /** Cells that show it is still the row the plan was made for, such as its key column. Not among `cells`. */
  identity: readonly Cell[];
  cells: readonly Cell[];
}

export interface TableLayout {
  headerRow: number;
  /** Headers when the plan was approved, and the columns it uses. */
  headers: string[];
  bindings: ColumnBinding[];
}

export type RowResult =
  /** The table holds the values. `sent: false`: it already did, and nothing was written. */
  | { row: number; state: 'written'; sent: boolean }
  /** Not written: another record is in this row now. */
  | { row: number; state: 'moved' }
  /** Not written: a cell already holds something else. */
  | { row: number; state: 'occupied'; cols: number[] }
  /** Sent, or possibly sent, and not confirmed. Look at the table before anything is sent again. */
  | { row: number; state: 'uncertain'; reason: string };

const at = (cells: readonly string[], c: Cell): string => cells[c.col - 1] ?? '';
const widthOf = (w: RowWrite): number => Math.max(...[...w.identity, ...w.cells].map((c) => c.col));

function check(rows: readonly RowWrite[]): void {
  const bad = (why: string): never => {
    throw new AgentError('INVALID_ACTION', why, false);
  };
  // One call is one approved batch. A larger one is refused, not split.
  if (rows.length > MAX_TABLE_ROWS) bad(`At most ${MAX_TABLE_ROWS} rows can be written at a time.`);
  if (new Set(rows.map((r) => r.row)).size !== rows.length) bad('A row is in the batch twice.');
  for (const r of rows) {
    if (!Number.isInteger(r.row) || r.row < 1 || r.row > MAX_TABLE_ROWS) bad(`Row ${r.row} is outside the table.`);
    if (!r.identity.some((c) => c.value.trim())) bad(`Row ${r.row} has nothing that identifies it.`);
    const cols = [...r.identity, ...r.cells].map((c) => c.col);
    if (!r.cells.length || new Set(cols).size !== cols.length || cols.some((c) => !Number.isInteger(c) || c < 1 || c > MAX_TABLE_COLS)) bad(`Row ${r.row} has invalid columns.`);
  }
}

/** Which rows of a batch hold their values now. Read-only: use it to reconcile a batch whose outcome is unknown. */
export async function confirmRows(source: TableSource, rows: readonly RowWrite[]): Promise<boolean[]> {
  const now = await readRows(source, rows.map((r) => ({ row: r.row, lastCol: widthOf(r) })));
  return rows.map((r, i) => [...r.identity, ...r.cells].every((c) => at(now[i]!, c) === c.value));
}

/**
 * Writes a batch in one request between two batched reads. The first read
 * checks the columns and every row; cells that hold something are kept. A
 * failed request is never repeated: the read-back tells what arrived.
 * `allowed` is asked before the first read and before the write. The read-back
 * is always made, because it only tells what already happened.
 */
export async function writeRows(source: TableSource, layout: TableLayout, rows: readonly RowWrite[], allowed: () => Promise<boolean>): Promise<RowResult[]> {
  check(rows);
  if (!rows.length) return [];
  const ask = async () => {
    if (!(await allowed().catch(() => false))) throw new AgentError('PERMISSION_REQUIRED', 'The authorization for this table was withdrawn. Nothing was written.', false);
  };
  await ask();
  const [header, ...before] = await readRows(source, [{ row: layout.headerRow, lastCol: MAX_TABLE_COLS }, ...rows.map((r) => ({ row: r.row, lastCol: widthOf(r) }))]);
  const drift = detectColumnDrift(layout.headers, layout.bindings, header!, { lastCol: layout.headers.length });
  if (drift) throw new AgentError('COLUMNS_CHANGED', describeDrift(drift), false, { entries: drift.entries.length });

  const results = new Map<number, RowResult>();
  const send: RowWrite[] = [];
  rows.forEach((r, i) => {
    const now = pad(before[i], MAX_TABLE_COLS);
    const taken = r.cells.filter((c) => at(now, c).trim() && at(now, c) !== c.value).map((c) => c.col);
    if (r.identity.some((c) => at(now, c) !== c.value)) results.set(r.row, { row: r.row, state: 'moved' });
    else if (taken.length) results.set(r.row, { row: r.row, state: 'occupied', cols: taken });
    else if (r.cells.every((c) => at(now, c) === c.value)) results.set(r.row, { row: r.row, state: 'written', sent: false });
    else send.push(r);
  });
  if (send.length) {
    await ask();
    let failure: string | undefined;
    try {
      await source.write(send.flatMap((r) => r.cells.map((c) => ({ row: r.row, col: c.col, value: c.value }))));
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    const landed = await confirmRows(source, send).catch(() => undefined);
    send.forEach((r, i) =>
      results.set(r.row, landed?.[i] ? { row: r.row, state: 'written', sent: true } : { row: r.row, state: 'uncertain', reason: failure ?? (landed ? 'The table does not show the written values.' : 'The table could not be read back.') }),
    );
  }
  return rows.map((r) => results.get(r.row)!);
}
