/**
 * A table the agent can iterate over and write results into: a Google Sheets
 * worksheet or a locally stored table (imported from CSV). Rows and columns
 * are 1-based, as in spreadsheets.
 */
export type TableSourceRef =
  | { kind: 'sheets'; spreadsheetId: string; spreadsheetTitle: string; sheetId: number; sheetTitle: string }
  | { kind: 'local'; tableId: string; name: string };

export interface CellWrite {
  row: number;
  col: number;
  value: string;
}

/** One row to read, padded with '' to `lastCol` cells. */
export interface RowRead {
  row: number;
  lastCol: number;
}

export interface TableSource {
  readonly ref: TableSourceRef;
  /** The used range from row 1, at most `maxRows` rows. Ragged rows are allowed. */
  readAll(maxRows: number): Promise<string[][]>;
  /** One row, padded with '' to `lastCol` cells. */
  readRow(row: number, lastCol: number): Promise<string[]>;
  /** Several rows in as few requests as possible, in the order asked. Optional: `readRow` gives the same rows one by one. */
  readRows?(rows: readonly RowRead[]): Promise<string[][]>;
  /** Writes literal values (never interpreted as formulas). */
  write(cells: CellWrite[]): Promise<void>;
}

/** Locally stored table (CSV import). */
export interface LocalTableRecord {
  id: string;
  name: string;
  rows: string[][];
  createdAt: number;
  updatedAt: number;
}

export const MAX_TABLE_ROWS = 5_000;
export const MAX_TABLE_COLS = 52;

export function describeSource(ref: TableSourceRef): string {
  return ref.kind === 'sheets' ? `${ref.spreadsheetTitle} › ${ref.sheetTitle}` : `${ref.name} (local)`;
}

export const pad = (row: string[] | undefined, n: number): string[] => Array.from({ length: n }, (_, i) => row?.[i] ?? '');
