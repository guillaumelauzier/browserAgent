/**
 * Application statuses in a private Google Sheet (#364). The export owns one
 * worksheet in a spreadsheet the owner linked, with one row per application.
 * The owner sees every change first; the approval is bound to exactly those
 * changes. A write without a clear answer is settled by reading, never by
 * sending it again.
 */
import { classifyFailure, type CrmSheetsTransport, type CrmWorkbook } from '../../crm/transport';
import type { SheetCell } from '../../crm/types';
import { parseSpreadsheetUrl } from '../../integrations/table/a1';
import { AgentError } from '../../shared/types/results';
import type { KeyValueArea } from '../../storage/settings/SettingsStore';
import { EXPORT_HEADERS, sha256, type ExportRow } from './submission';

export const SHEET_TITLE = 'Applications';
export const SHEET_HEADERS = [...EXPORT_HEADERS, 'Application ID'] as const;
export const MAX_EXPORT_ROWS = 500;
const ID = SHEET_HEADERS.length - 1;
/** Columns and rows read: the owner may add their own columns and rows within them. */
const WIDTH = 26;
const LAST_ROW = 5_001;
/** A request without an answer may still arrive for this long. */
const LATE_WRITE_MS = 5 * 60_000;
const KEY = 'jobApplicationSheet';

export interface SheetChange {
  id: string;
  kind: 'add' | 'update';
  row: number;
  /** Employer and role, for the owner. */
  label: string;
  /** `edited`: someone changed this cell in the Sheet, and the export would replace it. */
  cells: { column: string; col: number; before: string; after: string; edited?: boolean }[];
}

export interface SheetPreview {
  /** What the approval names. */
  hash: string;
  spreadsheetTitle: string;
  /** The worksheet does not exist yet and is added first. */
  newWorksheet: boolean;
  changes: SheetChange[];
  unchanged: number;
  notes: string[];
}

export interface SheetLink {
  spreadsheetTitle: string;
}

export interface ExportResult {
  confirmed: number;
  total: number;
  /** Google did not answer clearly. The next preview finds out what arrived. */
  uncertain: boolean;
}

interface Stored {
  version: 1;
  spreadsheetId: string;
  title: string;
  /** Chosen before the worksheet exists: Google refuses a second one with the same ID. */
  sheetId: number;
  created: boolean;
  accountId: string;
  /** What this export wrote, by application and header: tells its own values from edits. */
  written: Record<string, Record<string, string>>;
  pending?: { at: number; changes: SheetChange[] };
}

export interface StatusSheetDeps {
  area: KeyValueArea;
  /** Title of a spreadsheet the account can open. */
  title(spreadsheetId: string): Promise<string>;
  workbook(spreadsheetId: string): Pick<CrmWorkbook, 'listSheets' | 'addSheet'>;
  transport(ref: { spreadsheetId: string; sheetId: number; sheetTitle: string }): Pick<CrmSheetsTransport, 'readRows' | 'writeValues' | 'ensureRows'>;
  /** Opaque ID of the connected Google account. */
  account(): Promise<string | undefined>;
  now?: () => number;
  newSheetId?: () => number;
}

const stop = (message: string): never => {
  throw new AgentError('INVALID_STATE', message, false);
};
const filled = (c: SheetCell | undefined) => !!c && (!!c.value.trim() || !!c.formula);

/** Checks rows at the boundary (panel input). */
export function parseRows(input: unknown): ExportRow[] {
  const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 5_000;
  if (!Array.isArray(input) || !input.length || input.length > MAX_EXPORT_ROWS) return stop(`Choose 1 to ${MAX_EXPORT_ROWS} applications.`);
  const rows = input.map((r: unknown): ExportRow => {
    const { id, cells } = (r ?? {}) as Partial<ExportRow>;
    if (!text(id) || !id.trim() || !Array.isArray(cells) || cells.length !== EXPORT_HEADERS.length || !cells.every(text)) return stop('These applications cannot be exported.');
    return { id, cells: [...cells] };
  });
  if (new Set(rows.map((r) => r.id)).size !== rows.length) stop('An application is listed twice.');
  return rows;
}

export class StatusSheet {
  private queue: Promise<unknown> = Promise.resolve();
  /** The account of a link being made, before it is stored. */
  private linking: string | undefined;

  constructor(private readonly d: StatusSheetDeps) {}

  private now = () => this.d.now?.() ?? Date.now();

  /** One operation at a time: a preview never reads between a write and its record. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<Stored | undefined> {
    const s = (await this.d.area.get(KEY))[KEY] as Stored | null | undefined;
    if (s && s.version !== 1) stop('The Sheet link was stored by another version. Link the spreadsheet again.');
    return s ?? undefined;
  }

  private save(s: Stored | null): Promise<void> {
    return this.d.area.set({ [KEY]: s });
  }

  /** The account every request must run as. */
  async accountId(): Promise<string | undefined> {
    return this.linking ?? (await this.load())?.accountId;
  }

  async view(): Promise<SheetLink | null> {
    const s = await this.load();
    return s ? { spreadsheetTitle: s.title } : null;
  }

  /** Remembers the spreadsheet. Only reads it: the worksheet is added with the first approved export. */
  link(url: string): Promise<SheetLink> {
    return this.serial(async () => {
      const id = parseSpreadsheetUrl(url)?.spreadsheetId ?? stop('Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
      const accountId = (await this.d.account()) ?? stop('Your Google account could not be checked. Connect Google again.');
      this.linking = accountId;
      try {
        const title = await this.d.title(id);
        const sheets = await this.d.workbook(id).listSheets();
        const fresh = this.d.newSheetId ?? (() => crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1);
        let sheetId = fresh();
        while (!sheetId || sheets.some((s) => s.sheetId === sheetId)) sheetId = fresh();
        await this.save({ version: 1, spreadsheetId: id, title, sheetId, created: false, accountId, written: {} });
        return { spreadsheetTitle: title };
      } finally {
        this.linking = undefined;
      }
    });
  }

  /** Forgets the spreadsheet. The Sheet itself stays as it is. */
  unlink(): Promise<void> {
    return this.serial(() => this.save(null));
  }

  preview(rows: readonly ExportRow[]): Promise<SheetPreview> {
    return this.serial(async () => (await this.compare(rows)).preview);
  }

  /** Writes exactly the changes of the preview the owner approved. */
  apply(rows: readonly ExportRow[], approved: string): Promise<ExportResult> {
    return this.serial(async () => {
      const { stored: s, preview } = await this.compare(rows);
      if (preview.hash !== approved) stop('The Sheet or your applications changed since you looked. Compare again.');
      const { changes } = preview;
      if (!changes.length) return { confirmed: 0, total: 0, uncertain: false };
      if (preview.newWorksheet) await this.create(s);
      const t = this.open(s);
      await t.ensureRows?.(Math.max(...changes.map((c) => c.row)));
      // Stored before the request leaves: after an interruption the next run reads first.
      s.pending = { at: this.now(), changes };
      await this.save(s);
      let unclear = false;
      try {
        await t.writeValues(changes.flatMap((c) => c.cells.map((x) => ({ row: c.row, col: x.col, value: x.after }))));
      } catch (e) {
        if (classifyFailure(e).definite) {
          delete s.pending;
          await this.save(s);
          throw e;
        }
        unclear = true;
      }
      let arrived: SheetChange[];
      try {
        arrived = this.arrived(changes, await this.read(s));
      } catch {
        return { confirmed: 0, total: changes.length, uncertain: true };
      }
      if (unclear && arrived.length < changes.length) return { confirmed: arrived.length, total: changes.length, uncertain: true };
      await this.settle(s, arrived);
      return { confirmed: arrived.length, total: changes.length, uncertain: false };
    });
  }

  private open(s: Stored) {
    return this.d.transport({ spreadsheetId: s.spreadsheetId, sheetId: s.sheetId, sheetTitle: SHEET_TITLE });
  }

  private async create(s: Stored): Promise<void> {
    const book = this.d.workbook(s.spreadsheetId);
    try {
      await book.addSheet({ sheetId: s.sheetId, title: SHEET_TITLE, headerRow: 1, headers: SHEET_HEADERS });
    } catch (e) {
      // It may have been added without an answer. Trying again is safe: the ID is taken then.
      if (classifyFailure(e).definite || !(await book.listSheets()).some((x) => x.sheetId === s.sheetId)) throw e;
    }
    s.created = true;
    await this.save(s);
  }

  private async read(s: Stored): Promise<{ at: number[]; rows: SheetCell[][] }> {
    const [header = [], ...rows] = await this.open(s).readRows(1, LAST_ROW + 1, WIDTH);
    if (rows[LAST_ROW - 1]?.some(filled)) stop(`The worksheet has more than ${LAST_ROW} rows.`);
    const names = header.map((c) => c.value.trim().toLowerCase());
    const at = SHEET_HEADERS.map((h) => {
      const hits = names.flatMap((n, i) => (n === h.toLowerCase() ? [i + 1] : []));
      return hits.length === 1 ? hits[0]! : stop(`Row 1 of the worksheet needs exactly one “${h}” header. Restore it, then compare again.`);
    });
    while (rows.length && !rows[rows.length - 1]!.some(filled)) rows.pop();
    return { at, rows };
  }

  private rowsOf(id: string, { at, rows }: { at: number[]; rows: SheetCell[][] }): number[] {
    return rows.flatMap((r, i) => (r[at[ID]! - 1]?.value.trim() === id ? [i] : []));
  }

  private arrived(changes: readonly SheetChange[], sheet: { at: number[]; rows: SheetCell[][] }): SheetChange[] {
    return changes.filter((c) => {
      const hits = this.rowsOf(c.id, sheet);
      return hits.length === 1 && c.cells.every((x) => sheet.rows[hits[0]!]![sheet.at[SHEET_HEADERS.indexOf(x.column as (typeof SHEET_HEADERS)[number])]! - 1]?.value.trim() === x.after.trim());
    });
  }

  private async settle(s: Stored, arrived: readonly SheetChange[]): Promise<void> {
    for (const c of arrived) s.written[c.id] = { ...s.written[c.id], ...Object.fromEntries(c.cells.map((x) => [x.column, x.after])) };
    delete s.pending;
    await this.save(s);
  }

  private async compare(rows: readonly ExportRow[]): Promise<{ stored: Stored; preview: SheetPreview }> {
    const s = (await this.load()) ?? stop('Link a spreadsheet first.');
    if ((await this.d.account()) !== s.accountId) stop('Another Google account is connected, or none. Connect the account you linked the spreadsheet with.');
    const sheets = await this.d.workbook(s.spreadsheetId).listSheets();
    const exists = sheets.some((x) => x.sheetId === s.sheetId);
    if (!exists && s.created) stop('The worksheet was deleted. Link the spreadsheet again to start a new one.');
    if (!exists && sheets.some((x) => x.title.trim().toLowerCase() === SHEET_TITLE.toLowerCase())) stop(`The spreadsheet already has a worksheet named “${SHEET_TITLE}” that this export did not make. Rename it, or link another spreadsheet.`);
    const sheet = exists ? await this.read(s) : { at: SHEET_HEADERS.map((_, i) => i + 1), rows: [] };
    if (s.pending) {
      const arrived = this.arrived(s.pending.changes, sheet);
      if (arrived.length < s.pending.changes.length && this.now() - s.pending.at < LATE_WRITE_MS) stop('Google has not answered the last export clearly, and it may still arrive. Compare again in five minutes.');
      await this.settle(s, arrived);
    }

    const changes: SheetChange[] = [];
    const notes: string[] = [];
    let unchanged = 0;
    let next = sheet.rows.length + 2;
    for (const { id, cells } of rows) {
      const label = `${cells[1]} · ${cells[0]}`;
      const values = [...cells, id];
      const hits = this.rowsOf(id, sheet);
      if (hits.length > 1) {
        notes.push(`${label}: the Sheet has ${hits.length} rows with this Application ID. Delete the extra ones; nothing is changed.`);
        continue;
      }
      const row = hits.length ? sheet.rows[hits[0]!]! : undefined;
      const change: SheetChange = { id, kind: row ? 'update' : 'add', row: row ? hits[0]! + 2 : next, label, cells: [] };
      for (const [i, after] of values.entries()) {
        const column = SHEET_HEADERS[i]!;
        const cell = row?.[sheet.at[i]! - 1];
        const before = cell?.value ?? '';
        // An empty new value never clears a cell.
        if (!after.trim() || before.trim() === after.trim()) continue;
        if (cell?.formula) notes.push(`${label}: “${column}” holds a formula and is not changed.`);
        else change.cells.push({ column, col: sheet.at[i]!, before, after, ...(before.trim() && before !== s.written[id]?.[column] && { edited: true }) });
      }
      if (!change.cells.length) unchanged++;
      else {
        if (!row) next++;
        changes.push(change);
      }
    }
    if (next - 1 > LAST_ROW) stop(`The worksheet has no room below row ${LAST_ROW}.`);
    const hash = await sha256(JSON.stringify([s.spreadsheetId, s.sheetId, exists, changes]));
    return { stored: s, preview: { hash, spreadsheetTitle: s.title, newWorksheet: !exists, changes, unchanged, notes } };
  }
}
