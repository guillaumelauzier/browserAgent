import { AgentError } from '../../shared/types/results';
import { isRedirect } from '../../security/credentials';
import { createLogger } from '../../shared/logging/logger';
import { SCOPES } from './GoogleAuth';
import { columnLetter, quoteSheet, rowRange } from '../table/a1';
import { MAX_TABLE_COLS, pad, type CellWrite, type TableSource, type TableSourceRef } from '../table/types';

const log = createLogger('sheets');

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface TokenSource {
  getToken(scopes: string[], interactive?: boolean): Promise<string>;
  invalidate(token: string): Promise<void>;
}

export interface SheetInfo {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
}

export interface SpreadsheetInfo {
  spreadsheetId: string;
  title: string;
  sheets: SheetInfo[];
}

/** One cell with its text, hyperlink target and background (0..1 RGB). */
export interface GridCell {
  value: string;
  link?: string;
  background?: { red: number; green: number; blue: number };
  /** The cell holds a formula (it may display blank). */
  formula?: boolean;
}

export interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

export const GOOGLE_ENDPOINTS = { sheets: 'https://sheets.googleapis.com/v4', drive: 'https://www.googleapis.com/drive/v3' };

const RETRY = new Set([429, 500, 502, 503, 504]);

/**
 * Google Sheets REST v4 (and Drive v3 for listing). Every request has a
 * timeout. 429/5xx are retried with backoff; a 401 drops the cached token
 * and retries once. Values are written with valueInputOption=RAW so text
 * from web pages is never evaluated as a formula.
 */
export class SheetsClient {
  constructor(
    private readonly auth: TokenSource,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    private readonly endpoints = GOOGLE_ENDPOINTS,
    private readonly opts: { timeoutMs?: number; retries?: number; sleep?: (ms: number) => Promise<void> } = {},
  ) {}

  private async request<T>(url: string, init: { method?: string; body?: unknown } = {}, scopes: string[] = [SCOPES.sheets]): Promise<T> {
    const retries = this.opts.retries ?? 3;
    const sleep = this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.getToken(scopes, false);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 20_000);
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: init.method ?? 'GET',
          headers: { authorization: `Bearer ${token}`, ...(init.body !== undefined && { 'content-type': 'application/json' }) },
          ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
          signal: ctrl.signal,
          // The token is for Google's API host only: never follow a redirect with it (#26).
          redirect: 'manual',
        });
      } catch (e) {
        if (attempt < retries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new AgentError(ctrl.signal.aborted ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', ctrl.signal.aborted ? 'Google Sheets did not respond in time.' : `Cannot reach Google: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        clearTimeout(timer);
      }
      if (isRedirect(res)) throw new AgentError('DATA_SOURCE_ERROR', 'Google answered with a redirect; it was not followed and the sign-in was not sent elsewhere.', false);
      if (res.ok) return (await res.json()) as T;
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        await this.auth.invalidate(token);
        continue;
      }
      if (RETRY.has(res.status) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : backoff(attempt));
        continue;
      }
      const message = await errorMessage(res);
      log.warn('google api error', { status: res.status });
      if (res.status === 401) throw new AgentError('AUTH_REQUIRED', 'Google rejected the sign-in. Reconnect Google (Data tab).', true);
      if (res.status === 403) throw new AgentError('DATA_SOURCE_ERROR', `Google denied access: ${message}`, false, { status: 403 });
      if (res.status === 404) throw new AgentError('NOT_FOUND', 'Spreadsheet not found, or you do not have access to it.', false, { status: 404 });
      throw new AgentError('DATA_SOURCE_ERROR', `Google Sheets error ${res.status}: ${message}`, RETRY.has(res.status), { status: res.status });
    }
  }

  async getSpreadsheet(spreadsheetId: string): Promise<SpreadsheetInfo> {
    const fields = 'spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))';
    type Raw = { spreadsheetId: string; properties?: { title?: string }; sheets?: { properties?: { sheetId?: number; title?: string; index?: number; gridProperties?: { rowCount?: number; columnCount?: number } } }[] };
    const r = await this.request<Raw>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=${encodeURIComponent(fields)}`);
    return {
      spreadsheetId: r.spreadsheetId,
      title: r.properties?.title ?? 'Untitled spreadsheet',
      sheets: (r.sheets ?? []).map((s, i) => ({
        sheetId: s.properties?.sheetId ?? 0,
        title: s.properties?.title ?? `Sheet${i + 1}`,
        index: s.properties?.index ?? i,
        rowCount: s.properties?.gridProperties?.rowCount ?? 0,
        columnCount: s.properties?.gridProperties?.columnCount ?? 0,
      })),
    };
  }

  async getValues(spreadsheetId: string, range: string): Promise<string[][]> {
    const r = await this.request<{ values?: unknown[][] }>(
      `${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`,
    );
    return (r.values ?? []).map((row) => row.map((v) => (v === null || v === undefined ? '' : String(v))));
  }

  async batchUpdate(spreadsheetId: string, data: { range: string; values: string[][] }[]): Promise<{ updatedCells: number }> {
    const r = await this.request<{ totalUpdatedCells?: number }>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
      method: 'POST',
      body: { valueInputOption: 'RAW', data },
    });
    return { updatedCells: r.totalUpdatedCells ?? 0 };
  }

  /**
   * Cells of one range with their displayed text, hyperlink target (link
   * cells, HYPERLINK formulas and rich-text links) and background colour
   * (CRM review queue and formatting, #71/#76). Read-only.
   */
  async getGridData(spreadsheetId: string, range: string): Promise<GridCell[][]> {
    const fields = 'sheets.data(startRow,rowData.values(formattedValue,hyperlink,textFormatRuns.format.link.uri,userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle.rgbColor,userEnteredValue.formulaValue))';
    type RawCell = { formattedValue?: string; hyperlink?: string; textFormatRuns?: { format?: { link?: { uri?: string } } }[]; userEnteredFormat?: { backgroundColor?: { red?: number; green?: number; blue?: number }; backgroundColorStyle?: { rgbColor?: { red?: number; green?: number; blue?: number } } }; userEnteredValue?: { formulaValue?: string } };
    type Raw = { sheets?: { data?: { rowData?: { values?: RawCell[] }[] }[] }[] };
    const p = new URLSearchParams({ ranges: range, includeGridData: 'true', fields });
    const r = await this.request<Raw>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}?${p.toString()}`);
    const rows = r.sheets?.[0]?.data?.[0]?.rowData ?? [];
    return rows.map((row) =>
      (row.values ?? []).map((c): GridCell => {
        const link = c.hyperlink ?? c.textFormatRuns?.find((t) => t.format?.link?.uri)?.format?.link?.uri;
        // The current style field wins over the deprecated one, as in Google Sheets.
        const bg = c.userEnteredFormat?.backgroundColorStyle?.rgbColor ?? c.userEnteredFormat?.backgroundColor;
        return {
          value: c.formattedValue ?? '',
          ...(link && { link }),
          ...(bg && { background: { red: bg.red ?? 0, green: bg.green ?? 0, blue: bg.blue ?? 0 } }),
          ...(c.userEnteredValue?.formulaValue !== undefined && { formula: true }),
        };
      }),
    );
  }

  /** spreadsheets:batchUpdate with structural/format requests (CRM background formatting, #76). */
  async batchUpdateSpreadsheet(spreadsheetId: string, requests: object[]): Promise<void> {
    if (!requests.length) return;
    await this.request<unknown>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { method: 'POST', body: { requests } });
  }

  /** Lists spreadsheets by name (needs the Drive metadata scope). */
  async listSpreadsheets(query = ''): Promise<DriveFile[]> {
    let q = "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false";
    const name = query.trim().slice(0, 100);
    if (name) q += ` and name contains '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const p = new URLSearchParams({ q, orderBy: 'modifiedTime desc', pageSize: '50', fields: 'files(id,name,modifiedTime)' });
    const r = await this.request<{ files?: DriveFile[] }>(`${this.endpoints.drive}/files?${p.toString()}`, {}, [SCOPES.driveMetadata]);
    return r.files ?? [];
  }
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: { message?: string } };
    if (j.error?.message) return j.error.message.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300) || res.statusText;
}

/** A worksheet as a TableSource. Re-resolves the sheet title by id if the sheet was renamed. */
export class GoogleSheetTable implements TableSource {
  ref: Extract<TableSourceRef, { kind: 'sheets' }>;
  constructor(
    private readonly client: SheetsClient,
    ref: Extract<TableSourceRef, { kind: 'sheets' }>,
  ) {
    this.ref = { ...ref };
  }

  private async withTitle<T>(fn: (title: string) => Promise<T>): Promise<T> {
    try {
      return await fn(this.ref.sheetTitle);
    } catch (e) {
      if (!(e instanceof AgentError) || e.details?.status !== 400) throw e;
      const info = await this.client.getSpreadsheet(this.ref.spreadsheetId);
      const sheet = info.sheets.find((s) => s.sheetId === this.ref.sheetId);
      if (!sheet) throw new AgentError('NOT_FOUND', `The worksheet "${this.ref.sheetTitle}" no longer exists.`);
      if (sheet.title === this.ref.sheetTitle) throw e;
      this.ref.sheetTitle = sheet.title;
      return fn(sheet.title);
    }
  }

  readAll(maxRows: number): Promise<string[][]> {
    return this.withTitle((t) => this.client.getValues(this.ref.spreadsheetId, `${quoteSheet(t)}!A1:${columnLetter(MAX_TABLE_COLS)}${maxRows}`));
  }

  async readRow(row: number, lastCol: number): Promise<string[]> {
    const v = await this.withTitle((t) => this.client.getValues(this.ref.spreadsheetId, rowRange(t, row, lastCol)));
    return pad(v[0], lastCol);
  }

  async write(cells: CellWrite[]): Promise<void> {
    if (!cells.length) return;
    await this.withTitle((t) =>
      this.client.batchUpdate(
        this.ref.spreadsheetId,
        cells.map((c) => ({ range: `${quoteSheet(t)}!${columnLetter(c.col)}${c.row}`, values: [[c.value]] })),
      ),
    );
  }
}
