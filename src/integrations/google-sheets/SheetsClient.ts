import { AgentError } from '../../shared/types/results';
import { isRedirect } from '../../security/credentials';
import { createLogger } from '../../shared/logging/logger';
import { SCOPES } from './GoogleAuth';
import { diagnoseSheetsError, type SheetsDiagnosticKind } from './oauthVerification';
import { columnLetter, quoteSheet, rowRange } from '../table/a1';
import { MAX_TABLE_COLS, pad, type CellWrite, type TableSource, type TableSourceRef } from '../table/types';
import { InFlightReads } from './inFlightReads';
import { integrationStatusClass, recordIntegrationCall, startIntegrationCall, statusFromError, type IntegrationCallSink, type IntegrationCallTracker } from '../integrationCallMetrics';
import type { IntegrationApi, IntegrationOp } from '../../agent/types';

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
  /** The worksheet named by the `gid` of the pasted link, when it exists (preselect it). */
  linkedSheetId?: number;
}

/** One cell with its text, hyperlink target(s) and background (0..1 RGB). */
export interface GridCell {
  value: string;
  /** The first link target of the cell (see `links`). */
  link?: string;
  /**
   * Every link target of a cell with more than one, in order: the cell
   * hyperlink, rich-text runs, smart chips, then a cell-wide text-format
   * link. Google leaves `hyperlink` empty when a cell holds several links (#76).
   */
  links?: string[];
  background?: { red: number; green: number; blue: number };
  /** The cell holds a formula (it may display blank). */
  formula?: boolean;
}

/** Result of `SheetsClient.getGridRanges`: the worksheet the ranges resolved to, and each range's rows. */
export interface GridRangesResult {
  /** sheetId of the worksheet Google read (absent when the reply named none). */
  sheetId?: number;
  title?: string;
  rowCount: number;
  columnCount: number;
  /** One entry per requested range, in request order. `startRow` is 0-based, as Google sends it. */
  ranges: { startRow?: number; rows: GridCell[][] }[];
}

export interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

export const GOOGLE_ENDPOINTS = { sheets: 'https://sheets.googleapis.com/v4', drive: 'https://www.googleapis.com/drive/v3' };

const RETRY = new Set([429, 500, 502, 503, 504]);
/** A Retry-After longer than this is reported to the owner instead of waited out. */
const MAX_RETRY_WAIT_MS = 30_000;

export interface SheetsClientOptions {
  timeoutMs?: number;
  /** Retries of idempotent reads (GET) on network errors, 429 and 5xx. Default 3. */
  retries?: number;
  /**
   * Retries of writes (POST). Defaults to `retries`. The CRM sets 0: an
   * uncertain write is reconciled by reading back, never resent (#76).
   */
  writeRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Receives one numbers-only record per call (default: the in-memory integration call ring). */
  metrics?: IntegrationCallSink;
}

/**
 * Google Sheets REST v4 (and Drive v3 for listing). Every request has a
 * timeout. 429/5xx are retried with backoff (honouring a short Retry-After);
 * a 401 drops the cached token and retries once. Values are written with
 * valueInputOption=RAW so text from web pages is never evaluated as a
 * formula. Errors carry a stable, redacted diagnostic in `details.kind`;
 * Google's free text never reaches the message (#76).
 */
export class SheetsClient {
  /** Identical reads in flight share one request; writes never do (#174 Google perf PR-1). */
  private readonly inFlight = new InFlightReads();

  constructor(
    private readonly auth: TokenSource,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    private readonly endpoints = GOOGLE_ENDPOINTS,
    private readonly opts: SheetsClientOptions = {},
  ) {}

  private async token(scopes: string[]): Promise<string> {
    try {
      return await this.auth.getToken(scopes, false);
    } catch (e) {
      if (e instanceof AgentError && e.code === 'AUTH_REQUIRED') throw new AgentError(e.code, e.message, e.retryable, { ...e.details, kind: 'not_signed_in' satisfies SheetsDiagnosticKind });
      throw e;
    }
  }

  /**
   * One logical request, reported as one IntegrationCallRecord (numbers and
   * enums only). A GET identical to one in flight (same URL and token) joins
   * it instead of being sent again; each caller gets its own copy. A write
   * is never shared, and reads begun before it are not shared with reads after.
   */
  private async request<T>(url: string, init: { method?: string; body?: unknown } = {}, scopes: string[] = [SCOPES.sheets], op: IntegrationOp = 'values', api: IntegrationApi = 'sheets'): Promise<T> {
    const method = init.method ?? 'GET';
    const sink = this.opts.metrics ?? recordIntegrationCall;
    if (method !== 'GET') {
      this.inFlight.writeStarted();
      return this.tracked<T>(url, init, scopes, startIntegrationCall(api, op, sink));
    }
    const generation = this.inFlight.generation;
    let token: string;
    try {
      token = await this.token(scopes);
    } catch (e) {
      startIntegrationCall(api, op, sink).end(statusFromError(e));
      throw e;
    }
    const joined = startIntegrationCall(api, op, sink);
    const info = { shared: false };
    try {
      const value = await this.inFlight.run('GET', url, token, () => this.tracked<T>(url, init, scopes, startIntegrationCall(api, op, sink), token), info, generation);
      if (info.shared) joined.end('ok', { shared: true });
      return value;
    } catch (e) {
      if (info.shared) joined.end(statusFromError(e), { shared: true });
      throw e;
    }
  }

  private async tracked<T>(url: string, init: { method?: string; body?: unknown }, scopes: string[], call: IntegrationCallTracker, firstToken?: string): Promise<T> {
    try {
      const value = await this.attempts<T>(url, init, scopes, call, firstToken);
      call.end('ok');
      return value;
    } catch (e) {
      call.end(statusFromError(e));
      throw e;
    }
  }

  private async attempts<T>(url: string, init: { method?: string; body?: unknown }, scopes: string[], call: IntegrationCallTracker, firstToken?: string): Promise<T> {
    const method = init.method ?? 'GET';
    const readRetries = this.opts.retries ?? 3;
    const retries = method === 'GET' ? readRetries : (this.opts.writeRetries ?? readRetries);
    const sleep = this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) call.retry();
      const token = attempt === 0 && firstToken !== undefined ? firstToken : await this.token(scopes);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 20_000);
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(init.body !== undefined && { 'content-type': 'application/json' }) },
          ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
          signal: ctrl.signal,
          // The token is for Google's API host only: never follow a redirect with it (#26).
          redirect: 'manual',
        });
      } catch (e) {
        if (attempt < retries) {
          await call.wait(sleep, backoff(attempt));
          continue;
        }
        const kind: SheetsDiagnosticKind = 'unavailable';
        throw new AgentError(ctrl.signal.aborted ? 'TIMEOUT' : 'DATA_SOURCE_ERROR', ctrl.signal.aborted ? 'Google Sheets did not respond in time.' : 'Cannot reach Google. Check the connection and try again.', true, { kind });
      } finally {
        clearTimeout(timer);
      }
      if (isRedirect(res)) {
        call.end('redirect');
        throw new AgentError('DATA_SOURCE_ERROR', 'Google answered with a redirect; it was not followed and the sign-in was not sent elsewhere.', false);
      }
      if (res.ok) return (await res.json()) as T;
      if (res.status === 401 && !authRetried) {
        authRetried = true;
        await this.auth.invalidate(token);
        continue;
      }
      if (res.status === 429) call.rateLimited();
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), (this.opts.now ?? Date.now)());
      if (RETRY.has(res.status) && attempt < retries && (retryAfterMs === undefined || retryAfterMs <= MAX_RETRY_WAIT_MS)) {
        await call.wait(sleep, retryAfterMs ?? backoff(attempt));
        continue;
      }
      const retryAfterSec = retryAfterMs === undefined ? undefined : Math.ceil(retryAfterMs / 1000);
      const diag = diagnoseSheetsError(res.status, await errorBody(res), retryAfterSec);
      log.warn('google api error', { status: res.status, kind: diag.kind });
      if (diag.kind === 'rate_limit' || diag.kind === 'quota') call.rateLimited();
      call.end(diag.kind === 'rate_limit' || diag.kind === 'quota' ? 'rate_limited' : integrationStatusClass(res.status));
      const details = { status: res.status, kind: diag.kind, ...(diag.reason && { reason: diag.reason }), ...(retryAfterSec !== undefined && { retryAfterSec }) };
      if (diag.kind === 'auth_revoked' || diag.kind === 'scope_insufficient') throw new AgentError('AUTH_REQUIRED', diag.message, true, details);
      if (diag.kind === 'not_found') throw new AgentError('NOT_FOUND', diag.message, false, details);
      const transient = RETRY.has(res.status) || diag.kind === 'rate_limit' || diag.kind === 'quota';
      throw new AgentError('DATA_SOURCE_ERROR', diag.message, transient, details);
    }
  }

  /** Spreadsheet metadata. `gid` (from a pasted link) sets `linkedSheetId` when that worksheet exists. */
  async getSpreadsheet(spreadsheetId: string, opts: { gid?: number } = {}): Promise<SpreadsheetInfo> {
    const fields = 'spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))';
    type Raw = { spreadsheetId: string; properties?: { title?: string }; sheets?: { properties?: { sheetId?: number; title?: string; index?: number; gridProperties?: { rowCount?: number; columnCount?: number } } }[] };
    const r = await this.request<Raw>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=${encodeURIComponent(fields)}`, {}, undefined, 'meta');
    const sheets = (r.sheets ?? []).map((s, i) => ({
        sheetId: s.properties?.sheetId ?? 0,
        title: s.properties?.title ?? `Sheet${i + 1}`,
        index: s.properties?.index ?? i,
        rowCount: s.properties?.gridProperties?.rowCount ?? 0,
        columnCount: s.properties?.gridProperties?.columnCount ?? 0,
      }));
    const linked = opts.gid !== undefined && sheets.some((s) => s.sheetId === opts.gid);
    return { spreadsheetId: r.spreadsheetId, title: r.properties?.title ?? 'Untitled spreadsheet', sheets, ...(linked && { linkedSheetId: opts.gid }) };
  }

  async getValues(spreadsheetId: string, range: string): Promise<string[][]> {
    const r = await this.request<{ values?: unknown[][] }>(
      `${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE`,
      {},
      undefined,
      'values',
    );
    return (r.values ?? []).map((row) => row.map((v) => (v === null || v === undefined ? '' : String(v))));
  }

  async batchUpdate(spreadsheetId: string, data: { range: string; values: string[][] }[]): Promise<{ updatedCells: number }> {
    const r = await this.request<{ totalUpdatedCells?: number }>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
      method: 'POST',
      body: { valueInputOption: 'RAW', data },
    }, undefined, 'write');
    return { updatedCells: r.totalUpdatedCells ?? 0 };
  }

  /**
   * Cells of one range with their displayed text, link targets (link
   * cells, HYPERLINK formulas, rich-text links, smart chips), whether they
   * hold a formula, and background colour (CRM review queue and
   * formatting, #71/#76). Read-only. The range must lie inside the grid.
   */
  async getGridData(spreadsheetId: string, range: string): Promise<GridCell[][]> {
    const fields =
      'sheets.data(startRow,rowData.values(formattedValue,hyperlink,textFormatRuns.format.link.uri,chipRuns.chip.richLinkProperties.uri,userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle.rgbColor,userEnteredFormat.textFormat.link.uri,userEnteredValue.formulaValue))';
    type Rgb = { red?: number; green?: number; blue?: number };
    type RawCell = {
      formattedValue?: string;
      hyperlink?: string;
      userEnteredValue?: { formulaValue?: string };
      textFormatRuns?: { format?: { link?: { uri?: string } } }[];
      chipRuns?: { chip?: { richLinkProperties?: { uri?: string } } }[];
      userEnteredFormat?: { backgroundColor?: Rgb; backgroundColorStyle?: { rgbColor?: Rgb }; textFormat?: { link?: { uri?: string } } };
    };
    type Raw = { sheets?: { data?: { rowData?: { values?: RawCell[] }[] }[] }[] };
    const p = new URLSearchParams({ ranges: range, includeGridData: 'true', fields });
    const r = await this.request<Raw>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}?${p.toString()}`, {}, undefined, 'grid');
    const rows = r.sheets?.[0]?.data?.[0]?.rowData ?? [];
    return rows.map((row) =>
      (row.values ?? []).map((c): GridCell => {
        const links = [
          ...new Set(
            [
              c.hyperlink,
              ...(c.textFormatRuns ?? []).map((t) => t.format?.link?.uri),
              ...(c.chipRuns ?? []).map((t) => t.chip?.richLinkProperties?.uri),
              c.userEnteredFormat?.textFormat?.link?.uri,
              // Last resort: the API left `hyperlink` empty for a =HYPERLINK("url", "label") formula.
              c.hyperlink ? undefined : hyperlinkFormulaUrl(c.userEnteredValue?.formulaValue),
            ].filter(
              (u): u is string => typeof u === 'string' && u.length > 0,
            ),
          ),
        ];
        // backgroundColorStyle supersedes the deprecated backgroundColor when both are set.
        const bg = c.userEnteredFormat?.backgroundColorStyle?.rgbColor ?? c.userEnteredFormat?.backgroundColor;
        return {
          value: c.formattedValue ?? '',
          ...(links.length > 0 && { link: links[0] }),
          ...(links.length > 1 && { links }),
          ...(bg && { background: { red: bg.red ?? 0, green: bg.green ?? 0, blue: bg.blue ?? 0 } }),
          ...(c.userEnteredValue?.formulaValue !== undefined && { formula: true }),
        };
      }),
    );
  }

  /**
   * Several ranges of ONE worksheet in a single read-only request (CRM
   * row-level reads, #76/#5): the header row and only the target rows, or
   * only the rows just written. The response also carries the worksheet's
   * sheetId, title and grid size, so the caller can check that the title it
   * addressed still names the worksheet it is bound to (a deleted tab
   * replaced by another with the same title has a different sheetId).
   * `ranges[i]` of the result holds the rows of `ranges[i]`, relative to its
   * first row; rows Google omits (trailing empties) are absent.
   */
  async getGridRanges(spreadsheetId: string, ranges: readonly string[]): Promise<GridRangesResult> {
    const fields = `sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),data(startRow,rowData.values(${GRID_CELL_FIELDS})))`;
    const p = new URLSearchParams({ includeGridData: 'true', fields });
    for (const range of ranges) p.append('ranges', range);
    type Raw = { sheets?: { properties?: { sheetId?: number; title?: string; gridProperties?: { rowCount?: number; columnCount?: number } }; data?: { startRow?: number; rowData?: { values?: RawGridCell[] }[] }[] }[] };
    const r = await this.request<Raw>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}?${p.toString()}`, {}, undefined, 'grid');
    const sheets = r.sheets ?? [];
    // Every range names the same worksheet, so Google answers with one sheet; more than one means the ranges did not.
    const sheet = sheets.length === 1 ? sheets[0] : undefined;
    const props = sheet?.properties;
    return {
      ...(props?.sheetId !== undefined && { sheetId: props.sheetId }),
      ...(props?.title !== undefined && { title: props.title }),
      rowCount: props?.gridProperties?.rowCount ?? 0,
      columnCount: props?.gridProperties?.columnCount ?? 0,
      ranges: ranges.map((_, i) => {
        const d = sheet?.data?.[i];
        return { ...(d?.startRow !== undefined && { startRow: d.startRow }), rows: (d?.rowData ?? []).map((row) => (row.values ?? []).map(parseGridCell)) };
      }),
    };
  }

  /** spreadsheets:batchUpdate with structural/format requests (CRM background formatting, #76). */
  async batchUpdateSpreadsheet(spreadsheetId: string, requests: object[]): Promise<void> {
    if (!requests.length) return;
    await this.request<unknown>(`${this.endpoints.sheets}/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { method: 'POST', body: { requests } }, undefined, 'format');
  }

  /** Lists spreadsheets by name (needs the Drive metadata scope). */
  async listSpreadsheets(query = ''): Promise<DriveFile[]> {
    let q = "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false";
    const name = query.trim().slice(0, 100);
    if (name) q += ` and name contains '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const p = new URLSearchParams({ q, orderBy: 'modifiedTime desc', pageSize: '50', fields: 'files(id,name,modifiedTime)' });
    const r = await this.request<{ files?: DriveFile[] }>(`${this.endpoints.drive}/files?${p.toString()}`, {}, [SCOPES.driveMetadata], 'list', 'drive');
    return r.files ?? [];
  }
}

/** Cell fields of `getGridRanges` (the same as `getGridData`: text, links, chips, background, formula marker). */
const GRID_CELL_FIELDS =
  'formattedValue,hyperlink,textFormatRuns.format.link.uri,chipRuns.chip.richLinkProperties.uri,userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle.rgbColor,userEnteredFormat.textFormat.link.uri,userEnteredValue.formulaValue';

type RawRgb = { red?: number; green?: number; blue?: number };
interface RawGridCell {
  formattedValue?: string;
  hyperlink?: string;
  userEnteredValue?: { formulaValue?: string };
  textFormatRuns?: { format?: { link?: { uri?: string } } }[];
  chipRuns?: { chip?: { richLinkProperties?: { uri?: string } } }[];
  userEnteredFormat?: { backgroundColor?: RawRgb; backgroundColorStyle?: { rgbColor?: RawRgb }; textFormat?: { link?: { uri?: string } } };
}

/** One grid cell of `getGridRanges`, parsed exactly as `getGridData` parses it (tested to agree). */
function parseGridCell(c: RawGridCell): GridCell {
  const links = [
    ...new Set(
      [
        c.hyperlink,
        ...(c.textFormatRuns ?? []).map((t) => t.format?.link?.uri),
        ...(c.chipRuns ?? []).map((t) => t.chip?.richLinkProperties?.uri),
        c.userEnteredFormat?.textFormat?.link?.uri,
        // Last resort: the API left `hyperlink` empty for a =HYPERLINK("url", "label") formula.
        c.hyperlink ? undefined : hyperlinkFormulaUrl(c.userEnteredValue?.formulaValue),
      ].filter((u): u is string => typeof u === 'string' && u.length > 0),
    ),
  ];
  // backgroundColorStyle supersedes the deprecated backgroundColor when both are set.
  const bg = c.userEnteredFormat?.backgroundColorStyle?.rgbColor ?? c.userEnteredFormat?.backgroundColor;
  return {
    value: c.formattedValue ?? '',
    ...(links.length > 0 && { link: links[0] }),
    ...(links.length > 1 && { links }),
    ...(bg && { background: { red: bg.red ?? 0, green: bg.green ?? 0, blue: bg.blue ?? 0 } }),
    ...(c.userEnteredValue?.formulaValue !== undefined && { formula: true }),
  };
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8_000);
}

/** The parsed JSON error body (classification only; its free text is never shown or logged). */
async function errorBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Retry-After as milliseconds: delay-seconds or an HTTP date. Undefined when absent or unparsable. */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  const h = header?.trim();
  if (!h) return undefined;
  if (/^\d+$/.test(h)) return Number(h) * 1000;
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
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

/**
 * The link target of a `=HYPERLINK("url", "label")` formula, when its first
 * argument is a literal http(s) URL (#76). A computed first argument (a cell
 * reference, a concatenation) is not evaluated: undefined. Accepts either
 * argument separator (`,` or `;`, by locale) and `""` escapes. The formula
 * text itself never becomes a cell value.
 */
export function hyperlinkFormulaUrl(formula: string | undefined): string | undefined {
  if (!formula) return undefined;
  const m = /^\s*=\s*HYPERLINK\s*\(\s*"((?:[^"]|"")*)"\s*(?:[,;][\s\S]*)?\)\s*$/i.exec(formula);
  if (!m) return undefined;
  const url = m[1]!.replace(/""/g, '"').trim();
  return /^https?:\/\/\S+$/i.test(url) ? url : undefined;
}
