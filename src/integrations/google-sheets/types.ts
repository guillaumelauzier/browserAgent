/** Milestone 3 contracts — Google Sheets via REST API + chrome.identity. Interfaces only. */

export interface SpreadsheetRef { spreadsheetId: string; title: string }
export interface SheetRef { sheetId: number; title: string; rowCount: number; columnCount: number }

/** Maps task variables to sheet columns (by header text or A1 column letter). */
export interface ColumnMapping {
  read: Record<string, string>;
  write: Record<string, string>;
  /** Column used to record per-row progress (e.g. "Status"). */
  statusColumn?: string;
  /** Column whose value identifies a row, for duplicate detection. */
  keyColumn?: string;
}

export interface SheetRow {
  /** 1-based row number in the sheet. */
  rowNumber: number;
  values: Record<string, string>;
}

export interface CellUpdate {
  rowNumber: number;
  column: string;
  value: string;
  /** Never overwrite a non-empty cell unless explicitly allowed. */
  overwrite?: boolean;
}

export interface SheetsAuth {
  getToken(interactive: boolean): Promise<string>;
  revoke(): Promise<void>;
}

export interface SheetsClient {
  listSpreadsheets(query?: string): Promise<SpreadsheetRef[]>;
  listSheets(spreadsheetId: string): Promise<SheetRef[]>;
  readHeader(spreadsheetId: string, sheet: string): Promise<string[]>;
  readRows(spreadsheetId: string, sheet: string, opts?: { fromRow?: number; limit?: number }): Promise<SheetRow[]>;
  /** Batch update; returns cells skipped because they were non-empty. */
  update(spreadsheetId: string, sheet: string, updates: CellUpdate[]): Promise<{ written: number; skipped: CellUpdate[] }>;
}
