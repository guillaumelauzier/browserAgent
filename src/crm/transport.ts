/**
 * The CRM's view of one worksheet (#76). Tests use an in-memory fake; the
 * extension uses the existing authorized SheetsClient (RAW value writes,
 * redirect-free, timeouts). No other network access.
 */
import type { SheetsClient } from '../integrations/google-sheets/SheetsClient';
import { columnLetter, quoteSheet } from '../integrations/table/a1';
import { AgentError } from '../shared/types/results';
import type { SheetCell } from './types';

export interface CrmSheetRef {
  spreadsheetId: string;
  sheetId: number;
  sheetTitle: string;
}

export interface CellValueWrite {
  row: number;
  col: number;
  value: string;
}

export interface CrmSheetsTransport {
  readonly sheetId: number;
  /** Rows `fromRow..toRow` (1-based, inclusive), each padded to `lastCol` cells. */
  readRows(fromRow: number, toRow: number, lastCol: number): Promise<SheetCell[][]>;
  /** Literal (RAW) values; never interpreted as formulas. */
  writeValues(cells: readonly CellValueWrite[]): Promise<void>;
  /** spreadsheets:batchUpdate requests (background colour only). */
  format(requests: readonly object[]): Promise<void>;
}

export const padCells = (row: readonly SheetCell[] | undefined, n: number): SheetCell[] => Array.from({ length: n }, (_, i) => row?.[i] ?? { value: '' });

export function sheetsClientTransport(client: SheetsClient, ref: CrmSheetRef): CrmSheetsTransport {
  const range = (a: number, b: number, lastCol: number) => `${quoteSheet(ref.sheetTitle)}!A${a}:${columnLetter(lastCol)}${b}`;
  return {
    sheetId: ref.sheetId,
    async readRows(fromRow, toRow, lastCol) {
      const grid = await client.getGridData(ref.spreadsheetId, range(fromRow, toRow, lastCol));
      return Array.from({ length: toRow - fromRow + 1 }, (_, i) => padCells(grid[i], lastCol));
    },
    async writeValues(cells) {
      if (!cells.length) return;
      await client.batchUpdate(
        ref.spreadsheetId,
        cells.map((c) => ({ range: `${quoteSheet(ref.sheetTitle)}!${columnLetter(c.col)}${c.row}`, values: [[c.value]] })),
      );
    },
    format: (requests) => client.batchUpdateSpreadsheet(ref.spreadsheetId, [...requests]),
  };
}

export type FailureKind = 'permission_denied' | 'rate_limited' | 'not_found' | 'auth_required' | 'rejected' | 'uncertain';

/**
 * Whether a failed write definitely did not apply. A Google error response
 * (4xx) means the request was refused; a timeout, network error or 5xx may
 * have applied and must be reconciled by reading back, never retried blindly.
 */
export function classifyFailure(e: unknown): { kind: FailureKind; definite: boolean } {
  const status = e instanceof AgentError ? Number(e.details?.status) : NaN;
  if (e instanceof AgentError && e.code === 'AUTH_REQUIRED') return { kind: 'auth_required', definite: true };
  if (status === 403) return { kind: 'permission_denied', definite: true };
  if (status === 429) return { kind: 'rate_limited', definite: true };
  if (status === 404) return { kind: 'not_found', definite: true };
  if (status >= 400 && status < 500) return { kind: 'rejected', definite: true };
  return { kind: 'uncertain', definite: false };
}
