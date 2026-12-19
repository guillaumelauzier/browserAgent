/**
 * Creating a new CRM worksheet (#76).
 *
 * The owner chooses between an existing worksheet and a new one. A new one is
 * added with one atomic spreadsheets:batchUpdate (`addSheet` + the mapped
 * header row as literal strings), with a sheet ID chosen here and recorded in
 * a write intent before the request. That ID makes the request idempotent to
 * check: after an uncertain answer (timeout, 5xx) or a restart the
 * spreadsheet is read and the sheet is found by ID — never requested twice.
 * A title that is already taken is refused; nothing is overwritten.
 */
import { AgentError } from '../shared/types/results';
import { resolveSchema, type CrmSchema } from './schema';
import { classifyFailure, padCells, type CrmSheetRef, type CrmSheetsTransport, type CrmWorkbook, type FailureKind } from './transport';
import { CRM_COLUMN_KEYS } from './types';

export interface WorksheetIntent {
  id: string;
  createdAt: number;
  spreadsheetId: string;
  sheetId: number;
  title: string;
  headerRow: number;
  headers: string[];
  /** `not_created`: confirmed absent after an uncertain request. */
  status: 'pending' | 'verified' | 'failed' | 'uncertain' | 'not_created' | 'mismatch';
  failure?: FailureKind;
}

export interface WorksheetDeps {
  workbook: CrmWorkbook;
  transport: (ref: CrmSheetRef) => CrmSheetsTransport;
  now: () => number;
  newId: () => string;
  /** Persists the intent (called before the request and after every change). */
  save: (intent: WorksheetIntent) => Promise<void>;
}

export const MAX_SHEET_TITLE = 100;

/** Trimmed title, or a reason it cannot be used. */
export function validateSheetTitle(raw: string): { ok: true; title: string } | { ok: false; reason: string } {
  const title = (raw ?? '').trim().replace(/\s+/g, ' ');
  if (!title) return { ok: false, reason: 'Enter a name for the new worksheet.' };
  if (title.length > MAX_SHEET_TITLE) return { ok: false, reason: `Worksheet names are limited to ${MAX_SHEET_TITLE} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(title)) return { ok: false, reason: 'The worksheet name contains control characters.' };
  return { ok: true, title };
}

/** Header row for a new worksheet: every mapped header, in the module's column order. */
export function schemaHeaders(schema: CrmSchema): string[] {
  return CRM_COLUMN_KEYS.flatMap((k) => {
    const h = schema.columns[k]?.trim();
    return h ? [h] : [];
  });
}

/** Deterministic positive sheet ID from the intent ID, avoiding IDs in use. */
export function pickSheetId(seed: string, taken: ReadonlySet<number>): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let id = ((h >>> 0) % 2_000_000_000) + 1;
  while (taken.has(id)) id = (id % 2_000_000_000) + 1;
  return id;
}

const UNCONFIRMED = 'Google did not confirm the new worksheet and the spreadsheet could not be checked. Try again later: the spreadsheet is checked first and no second worksheet is created.';

const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Checks an open intent against the spreadsheet (read only). Updates and
 * returns the intent; throws when the spreadsheet cannot be read (the intent
 * stays open).
 */
export async function reconcileWorksheet(intent: WorksheetIntent, d: WorksheetDeps, schema: CrmSchema): Promise<WorksheetIntent> {
  const sheets = await d.workbook.listSheets();
  const found = sheets.find((s) => s.sheetId === intent.sheetId);
  if (!found) {
    intent.status = 'not_created';
    await d.save(intent);
    return intent;
  }
  const t = d.transport({ spreadsheetId: intent.spreadsheetId, sheetId: found.sheetId, sheetTitle: found.title });
  const [row] = await t.readRows(intent.headerRow, intent.headerRow, intent.headers.length);
  const header = padCells(row, intent.headers.length).map((c) => c.value);
  const matches = intent.headers.every((h, i) => header[i] === h) && resolveSchema(schema, header).ok;
  intent.title = found.title;
  intent.status = matches ? 'verified' : 'mismatch';
  await d.save(intent);
  return intent;
}

/**
 * Creates the worksheet with the mapped header row and verifies it by
 * reading it back. Returns the verified intent; throws with a plain reason
 * otherwise (the intent records what happened).
 */
export async function createWorksheet(input: { spreadsheetId: string; title: string; schema: CrmSchema }, d: WorksheetDeps): Promise<WorksheetIntent> {
  const v = validateSheetTitle(input.title);
  if (!v.ok) throw new AgentError('INVALID_ACTION', v.reason, false);
  const headers = schemaHeaders(input.schema);
  if (!resolveSchema(input.schema, headers).ok) throw new AgentError('INVALID_ACTION', 'Fix the column mapping before creating a worksheet.', false);
  const sheets = await d.workbook.listSheets();
  const clash = sheets.find((s) => sameTitle(s.title, v.title));
  if (clash) throw new AgentError('INVALID_STATE', `A worksheet named "${clash.title}" already exists. Choose it as an existing worksheet, or pick another name; nothing was changed.`, false);
  const id = d.newId();
  const intent: WorksheetIntent = {
    id,
    createdAt: d.now(),
    spreadsheetId: input.spreadsheetId,
    sheetId: pickSheetId(id, new Set(sheets.map((s) => s.sheetId))),
    title: v.title,
    headerRow: input.schema.headerRow,
    headers,
    status: 'pending',
  };
  await d.save(intent); // persisted before the request
  try {
    await d.workbook.addSheet({ sheetId: intent.sheetId, title: intent.title, headerRow: intent.headerRow, headers });
  } catch (e) {
    const f = classifyFailure(e);
    intent.failure = f.kind;
    if (f.definite) {
      intent.status = 'failed';
      await d.save(intent);
      throw new AgentError('DATA_SOURCE_ERROR', f.kind === 'permission_denied' ? 'Google denied creating a worksheet in this spreadsheet. Nothing was changed.' : `Google refused to create the worksheet (${f.kind}). Nothing was changed.`, false);
    }
    intent.status = 'uncertain';
    await d.save(intent);
  }
  // Read back (also after an uncertain answer: reading is safe). Never resend.
  try {
    await reconcileWorksheet(intent, d, input.schema);
  } catch {
    intent.status = 'uncertain';
    await d.save(intent);
    throw new AgentError('DATA_SOURCE_ERROR', UNCONFIRMED, true);
  }
  if (intent.status === 'not_created') throw new AgentError('DATA_SOURCE_ERROR', 'The worksheet was not created. Nothing was changed; you can try again.', true);
  if (intent.status === 'mismatch') throw new AgentError('INVALID_STATE', 'The new worksheet exists but its header row did not read back as expected. Check it before syncing.', false);
  return intent;
}
