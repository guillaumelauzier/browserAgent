/**
 * The CRM's view of one worksheet (#76). Tests use an in-memory fake; the
 * extension uses the existing authorized SheetsClient (RAW value writes,
 * redirect-free, timeouts). No other network access.
 */
import type { GridCell, GridRangesResult, SheetInfo, SheetsClient } from '../integrations/google-sheets/SheetsClient';
import { columnLetter, quoteSheet } from '../integrations/table/a1';
import { AgentError } from '../shared/types/results';
import { pickProfileLink } from './profileUrl';
import type { SheetCell } from './types';

export interface CrmSheetRef {
  spreadsheetId: string;
  sheetId: number;
  sheetTitle: string;
}

/** A run of rows, 1-based and inclusive. */
export interface RowSpan {
  from: number;
  to: number;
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
  /**
   * Several row spans of the bound worksheet in one read (#76/#5 row-level
   * reads): `result[i]` holds the rows of `spans[i]`, each padded to
   * `lastCol` cells. Optional: without it the engine calls `readRows` once
   * per span. An implementation must refuse (NOT_FOUND) when the worksheet it
   * read is not the bound sheetId.
   */
  readRowSets?(spans: readonly RowSpan[], lastCol: number): Promise<SheetCell[][][]>;
  /** Literal (RAW) values; never interpreted as formulas. */
  writeValues(cells: readonly CellValueWrite[]): Promise<void>;
  /** spreadsheets:batchUpdate requests (background colour only). */
  format(requests: readonly object[]): Promise<void>;
  /**
   * Makes sure the grid has at least `lastRow` rows before new rows are
   * written below the data (adds empty rows only; never touches values).
   */
  ensureRows?(lastRow: number): Promise<void>;
}

/** Spreadsheet-level operations for creating a CRM worksheet (#76). */
export interface CrmWorkbook {
  /** Only for verified numeric sheet targets, in a single atomic request. */
  commitProjects?(requests: object[]): Promise<void>;
  listSheets(): Promise<{ sheetId: number; title: string; rowCount?: number }[]>;
  /**
   * One atomic spreadsheets:batchUpdate: `addSheet` with the given ID and
   * title, plus the header row as literal strings. Google applies both or
   * neither; it fails (and changes nothing) when the title or ID is taken.
   */
  addSheet(sheet: { sheetId: number; title: string; headerRow: number; headers: readonly string[] }): Promise<void>;
}

/** The batchUpdate requests behind `CrmWorkbook.addSheet` (string values: never evaluated as formulas). */
export function addSheetRequests(sheet: { sheetId: number; title: string; headerRow: number; headers: readonly string[] }): object[] {
  return [
    { addSheet: { properties: { sheetId: sheet.sheetId, title: sheet.title, gridProperties: { rowCount: Math.max(1000, sheet.headerRow + 1), columnCount: Math.max(26, sheet.headers.length) } } } },
    {
      updateCells: {
        start: { sheetId: sheet.sheetId, rowIndex: sheet.headerRow - 1, columnIndex: 0 },
        rows: [{ values: sheet.headers.map((h) => ({ userEnteredValue: { stringValue: h } })) }],
        fields: 'userEnteredValue',
      },
    },
  ];
}

export function sheetsClientWorkbook(client: SheetsClient, spreadsheetId: string): CrmWorkbook {
  return {
    commitProjects: requests => client.batchUpdateSpreadsheet(spreadsheetId, requests),
    async listSheets() {
      return (await client.getSpreadsheet(spreadsheetId)).sheets.map((s) => ({ sheetId: s.sheetId, title: s.title, ...(s.rowCount > 0 && { rowCount: s.rowCount }) }));
    },
    addSheet: (sheet) => client.batchUpdateSpreadsheet(spreadsheetId, addSheetRequests(sheet)),
  };
}

export const padCells = (row: readonly SheetCell[] | undefined, n: number): SheetCell[] => Array.from({ length: n }, (_, i) => row?.[i] ?? { value: '' });

/** A grid cell as the CRM sees it: the profile link chosen among the cell's links. */
function toSheetCell(g: GridCell): SheetCell {
  const link = pickProfileLink(g.links) ?? g.link;
  const cell: SheetCell = { value: g.value };
  if (link) cell.link = link;
  if (g.formula) cell.formula = true;
  if (g.background) cell.background = g.background;
  return cell;
}

/**
 * The CRM transport over the authorized SheetsClient (#76).
 *
 * - Ranges are addressed by the worksheet's *current* title, resolved from
 *   its sheetId, so a worksheet the owner renamed keeps working.
 * - Reads are clamped to the worksheet's grid (gridProperties): Google
 *   rejects ranges past the last row or column; cells outside the grid are
 *   returned empty.
 */
export function sheetsClientTransport(client: SheetsClient, ref: CrmSheetRef): CrmSheetsTransport {
  let known: SheetInfo | undefined;
  const gone = () => new AgentError('NOT_FOUND', 'The CRM worksheet no longer exists in this spreadsheet. Choose the worksheet again.', false, { status: 404, kind: 'not_found' });
  const resolve = async (): Promise<SheetInfo> => {
    const sheet = (await client.getSpreadsheet(ref.spreadsheetId)).sheets.find((s) => s.sheetId === ref.sheetId);
    if (!sheet) throw gone();
    known = sheet;
    return sheet;
  };
  const write = (title: string, cells: readonly CellValueWrite[]) =>
    client.batchUpdate(
      ref.spreadsheetId,
      cells.map((c) => ({ range: `${quoteSheet(title)}!${columnLetter(c.col)}${c.row}`, values: [[c.value]] })),
    );
  /**
   * One getGridRanges call for the spans, addressed by `title`. Spans past a
   * known grid size are not requested (they read empty). Returns undefined
   * when Google answered for another worksheet than the bound sheetId.
   */
  const readSets = async (title: string, spans: readonly RowSpan[], lastCol: number, grid: { rowCount: number; columnCount: number } | undefined): Promise<SheetCell[][][] | undefined> => {
    const maxRow = grid && grid.rowCount > 0 ? grid.rowCount : Infinity;
    const maxCol = grid && grid.columnCount > 0 ? Math.min(lastCol, grid.columnCount) : lastCol;
    const asked = spans.map((s) => ({ s, to: Math.min(s.to, maxRow) })).filter((x) => x.s.from <= x.to && maxCol >= 1);
    let res: GridRangesResult | undefined;
    if (asked.length) {
      res = await client.getGridRanges(ref.spreadsheetId, asked.map((x) => `${quoteSheet(title)}!A${x.s.from}:${columnLetter(maxCol)}${x.to}`));
      if (res.sheetId !== ref.sheetId) return undefined;
      known = { sheetId: ref.sheetId, title: res.title ?? title, index: known?.index ?? 0, rowCount: res.rowCount, columnCount: res.columnCount };
    }
    return spans.map((s) => {
      const i = asked.findIndex((x) => x.s === s);
      const got = i >= 0 ? res?.ranges[i] : undefined;
      const offset = got?.startRow !== undefined ? got.startRow - (s.from - 1) : 0;
      return Array.from({ length: Math.max(0, s.to - s.from + 1) }, (_, r) => padCells(got?.rows[r - offset]?.map(toSheetCell), lastCol));
    });
  };
  return {
    sheetId: ref.sheetId,
    /**
     * Row-level reads (#76/#5): one request for every span, addressed by the
     * last known title (the configured one at first, so no metadata call is
     * needed). The reply names the worksheet it read: anything but the bound
     * sheetId (a deleted tab replaced by one with the same title), or a
     * refused range (renamed tab, rows or columns deleted since the
     * preview), is followed by one metadata lookup by sheetId and one retry
     * clamped to the grid; a missing sheetId is refused as not found.
     */
    async readRowSets(spans, lastCol) {
      if (!spans.length) return [];
      const stale = known && spans.some((s) => s.to > known!.rowCount);
      if (!stale) {
        try {
          const first = await readSets(known?.title ?? ref.sheetTitle, spans, lastCol, known);
          if (first) return first;
        } catch (e) {
          if (!(e instanceof AgentError) || e.details?.status !== 400) throw e;
        }
      }
      const sheet = await resolve();
      const again = await readSets(sheet.title, spans, lastCol, sheet);
      if (!again) throw gone();
      return again;
    },
    async readRows(fromRow, toRow, lastCol) {
      const n = toRow - fromRow + 1;
      const sheet = await resolve();
      // rowCount/columnCount 0 means Google sent no grid size: do not clamp.
      const maxRow = sheet.rowCount > 0 ? Math.min(toRow, sheet.rowCount) : toRow;
      const maxCol = sheet.columnCount > 0 ? Math.min(lastCol, sheet.columnCount) : lastCol;
      if (n <= 0 || fromRow > maxRow || maxCol < 1) return Array.from({ length: Math.max(0, n) }, () => padCells(undefined, lastCol));
      const grid = await client.getGridData(ref.spreadsheetId, `${quoteSheet(sheet.title)}!A${fromRow}:${columnLetter(maxCol)}${maxRow}`);
      return Array.from({ length: n }, (_, i) => padCells(grid[i]?.map(toSheetCell), lastCol));
    },
    async writeValues(cells) {
      if (!cells.length) return;
      const title = (known ?? (await resolve())).title;
      try {
        await write(title, cells);
      } catch (e) {
        // A 400 is a refusal (values:batchUpdate is all-or-nothing), so writing again
        // is safe, but only when the cause is a rename we can now follow.
        if (!(e instanceof AgentError) || e.details?.status !== 400 || e.details?.kind === 'protected_range') throw e;
        const current = await resolve();
        if (current.title === title) throw e;
        await write(current.title, cells);
      }
    },
    format: (requests) => client.batchUpdateSpreadsheet(ref.spreadsheetId, [...requests]),
    async ensureRows(lastRow) {
      const sheet = await resolve();
      if (sheet.rowCount >= lastRow) return;
      await client.batchUpdateSpreadsheet(ref.spreadsheetId, [{ appendDimension: { sheetId: ref.sheetId, dimension: 'ROWS', length: lastRow - sheet.rowCount } }]);
      known = { ...sheet, rowCount: lastRow };
    },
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
  const diag = e instanceof AgentError ? e.details?.kind : undefined;
  if (e instanceof AgentError && e.code === 'AUTH_REQUIRED') return { kind: 'auth_required', definite: true };
  // The client's diagnostic (SheetsClient, #76) first: a protected range or a disabled API is a refusal
  // whatever the status, and a 403 quota or rate limit means "wait", not "no access".
  if (status >= 400 && status < 500) {
    if (diag === 'protected_range' || diag === 'permission_denied' || diag === 'api_disabled') return { kind: 'permission_denied', definite: true };
    if (diag === 'quota' || diag === 'rate_limit') return { kind: 'rate_limited', definite: true };
  }
  if (status === 403) return { kind: 'permission_denied', definite: true };
  if (status === 429) return { kind: 'rate_limited', definite: true };
  if (status === 404) return { kind: 'not_found', definite: true };
  if (status >= 400 && status < 500) return { kind: 'rejected', definite: true };
  return { kind: 'uncertain', definite: false };
}
