/**
 * Writes the approved part of a plan (#369): intent first, literal values, then
 * a read-back. After an unclear answer it reads the sheet to find out what
 * happened and never sends again by itself.
 */
import { classifyFailure, type CrmSheetsTransport } from '../../crm/transport';
import { sha256Hex } from '../../research/sources';
import { findColumns, indexByKey, type HeaderProblem, type RowChange, type SheetBinding, type SheetPlan, type SheetSnapshot, type Written } from './plan';
import type { ManagedColumn } from './views';

export const SHEET_LIMITS = { rows: 5_000, readRows: 500, batchRows: 50,
  /** A request without an answer may still arrive for this long. */
  lateWriteMs: 5 * 60_000 } as const;

export interface Approval {
  binding: SheetBinding;
  /** Fingerprint of the plan the person saw. */
  planHash: string;
  /** The changes they approved. */
  changeIds: string[];
}

/** What is about to be written. Saved before the request leaves. */
export interface WriteIntent {
  id: string;
  createdAt: number;
  binding: SheetBinding;
  headerRow: number;
  changes: RowChange[];
}

export interface ApplyPorts {
  transport: Pick<CrmSheetsTransport, 'sheetId' | 'readRows' | 'readRowSets' | 'writeValues' | 'ensureRows'> & { gridRows?(): Promise<number> };
  /** The spreadsheet the transport is bound to. */
  spreadsheetId: string;
  /** Hashed id of the account in use now. */
  accountId(): Promise<string | undefined>;
  pendingIntent(): Promise<WriteIntent | undefined>;
  saveIntent(i: WriteIntent): Promise<void>;
  /** Removes the intent and stores what was confirmed, in one step. */
  settleIntent(id: string, written: Written, rekeyed: { from: string; to: string }[]): Promise<void>;
  newId(): string;
  now(): number;
  signal?: AbortSignal;
}

export type ChangeResult =
  /** Read back as approved. */
  | 'verified'
  /** The sheet still has the old values, and the write can no longer arrive. */
  | 'not_applied'
  /** The row or cell is no longer what the person saw. Nothing was written to it. */
  | 'changed_since_preview'
  /** Not known yet, written in part, or something else is there now. */
  | 'uncertain'
  | 'not_attempted';

export type ApplyResult =
  | { ok: true; results: Record<string, ChangeResult>; stopped?: 'write_failed' | 'read_back_failed' | 'cancelled' | 'account_changed' }
  | { ok: false; error: 'wrong_destination' | 'wrong_account' | 'plan_changed' | 'unknown_change' | 'pending_intent' | 'too_many_rows' }
  | { ok: false; error: 'header_changed'; header: HeaderProblem[] };

export const planHash = (plan: SheetPlan): Promise<string> => sha256Hex(JSON.stringify([plan.binding, plan.headerRow, plan.changes]));

const sameBinding = (a: SheetBinding, b: SheetBinding): boolean => a.accountId === b.accountId && a.spreadsheetId === b.spreadsheetId && a.sheetId === b.sheetId && a.view === b.view;

/** Reads the whole table, or undefined when it is larger than allowed: a part would make known rows look new. */
export async function readSheet(t: ApplyPorts['transport'], headerRow: number, lastCol: number): Promise<SheetSnapshot | undefined> {
  const last = t.gridRows ? await t.gridRows() : headerRow + SHEET_LIMITS.rows + 1;
  if (!Number.isSafeInteger(last) || last < headerRow || (t.gridRows && last - headerRow > SHEET_LIMITS.rows)) return undefined;
  const spans = [{ from: headerRow, to: headerRow }];
  for (let from = headerRow + 1; from <= last; from += SHEET_LIMITS.readRows) spans.push({ from, to: Math.min(last, from + SHEET_LIMITS.readRows - 1) });
  const chunks = t.readRowSets ? await t.readRowSets(spans, lastCol) : await Promise.all(spans.map(({ from, to }) => t.readRows(from, to, lastCol)));
  if (chunks.length !== spans.length || chunks.some((chunk, index) => chunk.length !== spans[index]!.to - spans[index]!.from + 1)) return undefined;
  const [head, ...data] = chunks;
  const rows = data.flat();
  while (rows.length && !rows.at(-1)!.some((c) => c.value.trim() || c.formula)) rows.pop();
  if (rows.length > SHEET_LIMITS.rows) return undefined;
  return { headerRow, header: head![0]!.map((c) => c.formula ? '' : c.value), rows };
}

export async function applyPlan(plan: SheetPlan, approval: Approval, lastCol: number, p: ApplyPorts): Promise<ApplyResult> {
  const { binding } = plan;
  if (!sameBinding(binding, approval.binding) || p.transport.sheetId !== binding.sheetId || p.spreadsheetId !== binding.spreadsheetId) return { ok: false, error: 'wrong_destination' };
  if ((await planHash(plan)) !== approval.planHash) return { ok: false, error: 'plan_changed' };
  const approved = plan.changes.filter((c) => approval.changeIds.includes(c.id));
  if (approved.length !== new Set(approval.changeIds).size) return { ok: false, error: 'unknown_change' };
  // An earlier write may have happened: find out first (`reconcile`).
  if (await p.pendingIntent()) return { ok: false, error: 'pending_intent' };
  if ((await p.accountId()) !== binding.accountId) return { ok: false, error: 'wrong_account' };

  const results: Record<string, ChangeResult> = Object.fromEntries(approved.map((c) => [c.id, 'not_attempted']));
  for (let i = 0; i < approved.length; i += SHEET_LIMITS.batchRows) {
    if (p.signal?.aborted) return { ok: true, results, stopped: 'cancelled' };
    if (i > 0 && (await p.accountId()) !== binding.accountId) return { ok: true, results, stopped: 'account_changed' };
    const batch = approved.slice(i, i + SHEET_LIMITS.batchRows);
    // Fresh rows for each batch: the owner may sort or edit the sheet meanwhile.
    const sheet = await readSheet(p.transport, plan.headerRow, lastCol);
    if (!sheet) return { ok: false, error: 'too_many_rows' };
    const cols = findColumns(binding.view, sheet.header);
    if (!cols.ok) return { ok: false, error: 'header_changed', header: cols.header };
    const index = indexByKey(sheet.rows, cols.at.key);

    const cells: { row: number; col: number; value: string }[] = [];
    const writing: RowChange[] = [];
    let next = plan.headerRow + 1 + sheet.rows.length;
    for (const c of batch) {
      const at = locate(c, index);
      const row = at === undefined ? undefined : sheet.rows[at]!;
      const fits = c.kind === 'add' ? !index.has(c.key) : !!row && !row[cols.at.key - 1]?.formula && (c.newKey === c.key || !index.has(c.newKey)) && c.changes.every((x) => row[cols.at[x.column] - 1]?.value === x.before && !row[cols.at[x.column] - 1]?.formula);
      if (!fits) {
        results[c.id] = 'changed_since_preview';
        continue;
      }
      const target = c.kind === 'add' ? next++ : plan.headerRow + 1 + at!;
      cells.push(...c.changes.map((x) => ({ row: target, col: cols.at[x.column], value: x.after })));
      writing.push(c);
    }
    if (!writing.length) continue;
    if (next - 1 - plan.headerRow > SHEET_LIMITS.rows) return { ok: false, error: 'too_many_rows' };

    const intent: WriteIntent = { id: p.newId(), createdAt: p.now(), binding, headerRow: plan.headerRow, changes: writing };
    await p.saveIntent(intent);
    let failed = false;
    let final = true;
    try {
      await p.transport.ensureRows?.(next - 1);
      await p.transport.writeValues(cells);
    } catch (e) {
      failed = true;
      final = classifyFailure(e).definite;
    }
    try {
      Object.assign(results, await settle(intent, final, lastCol, p));
    } catch {
      // The intent stays, so the next run has to reconcile before it writes.
      for (const c of writing) results[c.id] = 'uncertain';
      return { ok: true, results, stopped: 'read_back_failed' };
    }
    if (failed) return { ok: true, results, stopped: 'write_failed' };
  }
  return { ok: true, results };
}

/** After an interruption: reads what the last write did, sends nothing. `undefined` when there was none. */
export async function reconcile(lastCol: number, p: ApplyPorts): Promise<{ ok: true; results: Record<string, ChangeResult> } | { ok: false; error: 'wrong_destination' | 'wrong_account' } | undefined> {
  const intent = await p.pendingIntent();
  if (!intent) return undefined;
  if (p.transport.sheetId !== intent.binding.sheetId || p.spreadsheetId !== intent.binding.spreadsheetId) return { ok: false, error: 'wrong_destination' };
  if ((await p.accountId()) !== intent.binding.accountId) return { ok: false, error: 'wrong_account' };
  return { ok: true, results: await settle(intent, p.now() - intent.createdAt >= SHEET_LIMITS.lateWriteMs, lastCol, p) };
}

const locate = (c: { key: string }, index: Map<string, number[]>): number | undefined => {
  const hits = index.get(c.key);
  return hits?.length === 1 ? hits[0] : undefined;
};

/** `final`: the write has arrived or never will. Before that, the intent stays and blocks new writes. */
async function settle(intent: WriteIntent, final: boolean, lastCol: number, p: ApplyPorts): Promise<Record<string, ChangeResult>> {
  const sheet = await readSheet(p.transport, intent.headerRow, lastCol);
  const cols = sheet && findColumns(intent.binding.view, sheet.header);
  if (!sheet || !cols?.ok) throw new Error('The sheet cannot be read back.');
  const index = indexByKey(sheet.rows, cols.at.key);
  const results: Record<string, ChangeResult> = {};
  const written: Written = {};
  for (const c of intent.changes) {
    const keys = [...new Set([c.newKey, c.key])].filter((k) => index.has(k));
    const at = keys.length === 1 ? locate({ key: keys[0]! }, index) : undefined;
    const value = (x: ManagedColumn) => sheet.rows[at!]![cols.at[x] - 1]?.value ?? '';
    if (at === undefined) results[c.id] = c.kind === 'add' && !keys.length ? 'not_applied' : 'uncertain';
    else if (!sheet.rows[at]![cols.at.key - 1]?.formula && c.changes.every((x) => !sheet.rows[at!]![cols.at[x.column] - 1]?.formula && value(x.column) === x.after)) {
      results[c.id] = 'verified';
      written[c.newKey] = Object.fromEntries(c.changes.map((x) => [x.column, x.after]));
    } else results[c.id] = c.kind !== 'add' && c.changes.every((x) => value(x.column) === x.before) ? 'not_applied' : 'uncertain';
  }
  if (!final && Object.values(results).some((r) => r !== 'verified')) return Object.fromEntries(Object.entries(results).map(([id, r]) => [id, r === 'not_applied' ? 'uncertain' : r]));
  const rekeyed = intent.changes.filter((c) => c.kind === 'rekey' && results[c.id] === 'verified').map((c) => ({ from: c.key, to: c.newKey }));
  await p.settleIntent(intent.id, written, rekeyed);
  return results;
}

/** Adds confirmed cells to what was known. A row that got its registration keeps its history under the new key. */
export function mergeWritten(known: Written, added: Written, rekeyed: readonly { from: string; to: string }[] = []): Written {
  const next = structuredClone(known);
  for (const { from, to } of rekeyed) {
    if (!next[from]) continue;
    next[to] = { ...next[from], ...next[to] };
    delete next[from];
  }
  for (const [k, cells] of Object.entries(added)) next[k] = { ...next[k], ...cells };
  return next;
}

