/**
 * Google Sheets CRM synchronization (#73, #76).
 *
 * preview → approve → run, with:
 * - header validation and drift detection before every batch (nothing is
 *   written when a mapped column moved, was renamed or disappeared);
 * - upsert by stable contact ID (CRM ID or normalized profile URL); rows that
 *   share an identity are reported as duplicates and never written;
 * - field-level approvals; non-empty owner values are replaced only with an
 *   explicit overwrite approval;
 * - conflict detection: a row whose content changed since the preview is
 *   skipped;
 * - write intent persisted before every write, RAW values, bounded batches,
 *   read-back verification;
 * - uncertain outcomes (timeout, network, 5xx) stop the run and are
 *   reconciled by reading back, never by resending;
 * - background formatting through the same intent/verify cycle;
 * - new rows for contacts not in the sheet (append): previewed, approved row
 *   by row, written below the last data row after re-reading the sheet, and
 *   matched by their identity marker (CRM ID / normalized profile URL) so an
 *   uncertain append is reconciled by reading back and never duplicated;
 * - pause/resume and a redacted audit trail (counts and outcomes only).
 */
import { AgentError } from '../shared/types/results';
import { MAX_TABLE_COLS } from '../integrations/table/types';
import { describeDrift } from '../jobs/columns';
import { formatApplied, guardClears, planFormatting, toSheetsRequests, updateOwnership, type FormatOp, type OwnedFormat } from './formatting';
import { identityKeys } from './identity';
import { approvedChanges, diffRow, findRow, indexRows, rowHash, type FieldApproval, type FieldChange, type RowPlan } from './plan';
import { describeSchemaProblem, detectHeaderDrift, lastColumn, resolveSchema, type ColumnIndexes, type CrmSchema } from './schema';
import { classifyFailure, padCells, type CellValueWrite, type CrmSheetsTransport, type FailureKind } from './transport';
import type { CrmColumnKey, ReviewOutcome, SheetCell } from './types';

export interface ContactProposal {
  contactId: string;
  /** Every identity key of the contact (see identity.ts). */
  keys: string[];
  /** Latest owner-recorded review outcome (drives formatting). */
  outcome?: ReviewOutcome;
  /** Proposed cell values; blank values are ignored. */
  values: Partial<Record<CrmColumnKey, string>>;
  /**
   * Values used only when the contact is not in the sheet and the owner
   * approves adding it as a new row: its identity (CRM ID, profile URL) and
   * name. Ignored for existing rows.
   */
  newRow?: Partial<Record<CrmColumnKey, string>>;
}

/** Columns that identify a new row; always written with an approved new row (the idempotency marker). */
export const IDENTITY_KEYS: readonly CrmColumnKey[] = ['crmId', 'profileUrl'];

/** A contact that is not in the sheet, offered as a new row (#76). */
export interface AppendPlan {
  contactId: string;
  /** Identity keys the new row will carry; used to find it again (never the row number). */
  keys: string[];
  /** Every proposed cell, all `fill` against an empty row. */
  changes: FieldChange[];
}

export interface JobPlan extends RowPlan {
  outcome?: ReviewOutcome;
  /** Formatting the review result calls for, computed at preview (display only; recomputed at write time). */
  formatPreview: FormatOp[];
}

export type RowResultKind = 'verified' | 'conflict' | 'not_applied' | 'failed' | 'uncertain' | 'skipped';

export interface RowResult {
  contactId: string;
  result: RowResultKind;
  detail?: string;
}

export interface WriteIntent {
  id: string;
  kind: 'values' | 'format' | 'append';
  status: 'pending' | 'verified' | 'partial' | 'failed' | 'uncertain' | 'reconciled';
  createdAt: number;
  /** For `append`: the row each new contact was written to and the identity keys that find it again. */
  rows: { contactId: string; row: number; keys?: string[]; cells: { col: number; key: CrmColumnKey; before: string; after: string }[] }[];
  formats?: FormatOp[];
  failure?: FailureKind;
}

export type SyncJobStatus = 'awaiting_approval' | 'ready' | 'running' | 'paused' | 'blocked' | 'needs_reconciliation' | 'completed' | 'cancelled';

export interface SyncJob {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: SyncJobStatus;
  headerRow: number;
  headerSnapshot: string[];
  indexes: ColumnIndexes;
  lastCol: number;
  plans: JobPlan[];
  issues: { contactId: string; problem: 'duplicate' | 'missing_row' }[];
  duplicates: number[][];
  approvals: FieldApproval[];
  approveFormatting: boolean;
  /** Plans [0, cursor) have been attempted. */
  cursor: number;
  /** Contacts not in the sheet, offered as new rows (absent on jobs stored before #76 append). */
  appends?: AppendPlan[];
  /** Contact IDs whose new row the owner approved. */
  approvedAppends?: string[];
  /** Appends [0, appendCursor) have been attempted. */
  appendCursor?: number;
  results: RowResult[];
  intents: WriteIntent[];
  pauseRequested?: boolean;
  blockedReason?: string;
}

export interface CrmJobRepo {
  getJob(id: string): Promise<SyncJob | undefined>;
  putJob(job: SyncJob): Promise<void>;
  getOwned(): Promise<OwnedFormat[]>;
  putOwned(list: OwnedFormat[]): Promise<void>;
}

/** Audit event: counts and outcomes only. No IDs, values, URLs or spreadsheet IDs. */
export interface CrmAuditEvent {
  kind: 'values' | 'format' | 'append' | 'worksheet' | 'reconcile' | 'blocked';
  rows: number;
  cells: number;
  outcome: 'verified' | 'partial' | 'failed' | 'uncertain' | 'blocked' | 'reconciled';
  failure?: FailureKind;
}

export interface SyncDeps {
  repo: CrmJobRepo;
  transport: CrmSheetsTransport;
  now: () => number;
  newId: () => string;
  audit?: (e: CrmAuditEvent) => Promise<void>;
  /** Rows per batch (bounded, default 25, max 100). */
  batchRows?: number;
  /** Data rows read at preview (default 2000). */
  maxRows?: number;
}

export const MAX_BATCH_ROWS = 100;

const values = (cells: readonly SheetCell[]) => cells.map((c) => c.value);
const sameText = (a: string, b: string) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

/** Pause requests for running jobs, shared by every engine instance in this worker (also persisted on the job). */
const pauseFlags = new Set<string>();

export class CrmSyncEngine {
  constructor(private readonly d: SyncDeps) {}

  private get batchRows(): number {
    return Math.min(MAX_BATCH_ROWS, Math.max(1, Math.round(this.d.batchRows ?? 25)));
  }

  private async readHeader(headerRow: number, lastCol = MAX_TABLE_COLS): Promise<string[]> {
    const [row] = await this.d.transport.readRows(headerRow, headerRow, lastCol);
    return values(padCells(row, lastCol));
  }

  /** Dry run: reads the sheet and builds the per-field diff. Writes nothing. */
  async preview(schema: CrmSchema, proposals: readonly ContactProposal[]): Promise<SyncJob> {
    const header = await this.readHeader(schema.headerRow);
    const resolved = resolveSchema(schema, header);
    if (!resolved.ok) throw new AgentError('INVALID_STATE', `The sheet does not match the mapping: ${resolved.problems.map(describeSchemaProblem).join(' ')}`, false);
    const { indexes } = resolved;
    const lastCol = lastColumn(indexes);
    const first = schema.headerRow + 1;
    const rows = await this.d.transport.readRows(first, schema.headerRow + (this.d.maxRows ?? 2_000), lastCol);
    const index = indexRows(rows, indexes, first);
    const owned = await this.d.repo.getOwned();
    const plans: JobPlan[] = [];
    const issues: SyncJob['issues'] = [];
    const appends: AppendPlan[] = [];
    for (const p of proposals) {
      const hit = findRow(index, p.keys);
      if (hit === 'duplicate') {
        issues.push({ contactId: p.contactId, problem: 'duplicate' });
        continue;
      }
      if (!hit) {
        issues.push({ contactId: p.contactId, problem: 'missing_row' });
        const plan = appendPlan(p, indexes);
        if (plan) appends.push(plan);
        continue;
      }
      const cells = padCells(hit.cells, lastCol);
      const changes = diffRow(values(cells), indexes, p.values);
      const formatPreview = planFormatting(p.contactId, p.outcome, hit.row, cells, indexes, owned);
      if (!changes.some((c) => c.kind !== 'unchanged') && !formatPreview.length) continue;
      plans.push({ contactId: p.contactId, row: hit.row, rowHash: rowHash(values(cells)), changes, formatPreview, ...(p.outcome && { outcome: p.outcome }) });
    }
    plans.sort((a, b) => a.row - b.row);
    const now = this.d.now();
    const job: SyncJob = {
      id: this.d.newId(),
      createdAt: now,
      updatedAt: now,
      status: 'awaiting_approval',
      headerRow: schema.headerRow,
      headerSnapshot: header.slice(0, lastCol),
      indexes,
      lastCol,
      plans,
      issues,
      duplicates: index.duplicates,
      approvals: [],
      approveFormatting: false,
      cursor: 0,
      appends,
      approvedAppends: [],
      appendCursor: 0,
      results: [],
      intents: [],
    };
    await this.d.repo.putJob(job);
    return job;
  }

  /**
   * Records the owner's approvals. `append` lists the contacts whose new row
   * may be added; within an approved new row the identity columns are always
   * written and every other field needs its own field approval.
   */
  async approve(jobId: string, approvals: readonly FieldApproval[], opts: { formatting: boolean; append?: readonly string[] }): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.status !== 'awaiting_approval') throw new AgentError('INVALID_STATE', 'This sync is not waiting for approval.', false);
    job.approvals = approvals.map((a) => ({ contactId: a.contactId, key: a.key, approved: a.approved === true, ...(a.allowOverwrite === true && { allowOverwrite: true }) }));
    job.approveFormatting = opts.formatting === true;
    const offered = new Set((job.appends ?? []).map((a) => a.contactId));
    job.approvedAppends = [...new Set(opts.append ?? [])].filter((id) => offered.has(id));
    job.status = 'ready';
    return this.save(job);
  }

  async cancel(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.status === 'running') throw new AgentError('INVALID_STATE', 'Pause the sync first.', false);
    job.status = 'cancelled';
    return this.save(job);
  }

  /** Takes effect between batches. */
  async pause(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.status === 'running') {
      job.pauseRequested = true;
      pauseFlags.add(jobId);
    } else if (job.status === 'ready') job.status = 'paused';
    return this.save(job);
  }

  async resume(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.status === 'needs_reconciliation') throw new AgentError('INVALID_STATE', 'Reconcile the uncertain write first.', false);
    if (job.status !== 'paused' && job.status !== 'blocked' && job.status !== 'ready') throw new AgentError('INVALID_STATE', `Cannot resume a ${job.status} sync.`, false);
    delete job.pauseRequested;
    pauseFlags.delete(jobId);
    delete job.blockedReason;
    job.status = 'ready';
    await this.save(job);
    return this.run(jobId);
  }

  async run(jobId: string): Promise<SyncJob> {
    let job = await this.mustGet(jobId);
    if (job.status !== 'ready') throw new AgentError('INVALID_STATE', `Cannot run a ${job.status} sync.`, false);
    job.status = 'running';
    await this.save(job);
    const pauseNow = (j: SyncJob) => {
      if (!j.pauseRequested && !pauseFlags.has(jobId)) return false;
      pauseFlags.delete(jobId);
      delete j.pauseRequested;
      j.status = 'paused';
      return true;
    };
    while (job.cursor < job.plans.length) {
      job = await this.mustGet(jobId);
      if (pauseNow(job)) return this.save(job);
      const batch = job.plans.slice(job.cursor, job.cursor + this.batchRows);
      const stop = await this.runBatch(job, batch);
      if (stop) return this.save(job);
      job.cursor += batch.length;
      await this.save(job);
    }
    // New rows come after every update, so appended rows never shift a planned row.
    while ((job.appendCursor ?? 0) < (job.appends ?? []).length) {
      job = await this.mustGet(jobId);
      if (pauseNow(job)) return this.save(job);
      const start = job.appendCursor ?? 0;
      const batch = (job.appends ?? []).slice(start, start + this.batchRows);
      const stop = await this.runAppendBatch(job, batch);
      if (stop) return this.save(job);
      job.appendCursor = start + batch.length;
      await this.save(job);
    }
    job.status = 'completed';
    return this.save(job);
  }

  private get windowRows(): number {
    return this.d.maxRows ?? 2_000;
  }

  /** Re-reads the header row; returns true (job blocked) on drift or read failure. */
  private async headerChanged(job: SyncJob): Promise<boolean> {
    let header: string[];
    try {
      header = await this.readHeader(job.headerRow, job.lastCol);
    } catch (e) {
      return this.blockOnRead(job, e);
    }
    const drift = detectHeaderDrift(job.indexes, job.headerSnapshot, header);
    if (!drift) return false;
    job.status = 'blocked';
    job.blockedReason = describeDrift(drift);
    await this.audit({ kind: 'blocked', rows: 0, cells: 0, outcome: 'blocked' });
    return true;
  }

  /**
   * Adds approved new rows (#76). Before writing: header drift check, a fresh
   * read of every data row (a contact that is now in the sheet is never added
   * again) and placement below the last data row read now. The intent, with
   * each row's identity keys, is persisted before the RAW write; the rows are
   * then found again by identity and verified.
   */
  private async runAppendBatch(job: SyncJob, batch: AppendPlan[]): Promise<boolean> {
    const approved = new Set(job.approvedAppends ?? []);
    for (const p of batch) if (!approved.has(p.contactId)) this.result(job, p.contactId, 'skipped', 'New row not approved.');
    const todo = batch.filter((p) => approved.has(p.contactId));
    if (!todo.length) return false;
    if (await this.headerChanged(job)) return true;
    const t = this.d.transport;
    const first = job.headerRow + 1;
    const end = job.headerRow + this.windowRows;
    let rows: SheetCell[][];
    try {
      rows = await t.readRows(first, end, job.lastCol);
    } catch (e) {
      return this.blockOnRead(job, e);
    }
    const index = indexRows(rows, job.indexes, first);
    const rowsAppended: WriteIntent['rows'] = [];
    let next = index.lastDataRow + 1;
    for (const p of todo) {
      if (findRow(index, p.keys)) {
        this.result(job, p.contactId, 'skipped', 'Already in the sheet; not added again.');
        continue;
      }
      if (next > end) {
        job.status = 'blocked';
        job.blockedReason = `The sheet has more rows than the CRM reads (${this.windowRows}); new rows were not added.`;
        await this.audit({ kind: 'blocked', rows: 0, cells: 0, outcome: 'blocked' });
        return true;
      }
      const cells = p.changes.filter((c) => IDENTITY_KEYS.includes(c.key) || job.approvals.some((a) => a.contactId === p.contactId && a.key === c.key && a.approved));
      rowsAppended.push({ contactId: p.contactId, row: next++, keys: p.keys, cells: cells.map((c) => ({ col: c.column, key: c.key, before: '', after: c.after })) });
    }
    if (!rowsAppended.length) return false;
    const lastRow = rowsAppended[rowsAppended.length - 1]!.row;
    if (t.ensureRows) {
      try {
        await t.ensureRows(lastRow);
      } catch (e) {
        const f = classifyFailure(e);
        job.status = 'blocked';
        job.blockedReason = f.kind === 'permission_denied' ? 'Google denied write access to this sheet. Nothing was written.' : 'Could not make room for the new rows. No values were written.';
        await this.audit({ kind: 'blocked', rows: 0, cells: 0, outcome: 'blocked', failure: f.kind });
        return true;
      }
    }
    const intent: WriteIntent = { id: this.d.newId(), kind: 'append', status: 'pending', createdAt: this.d.now(), rows: rowsAppended };
    job.intents.push(intent);
    await this.save(job); // intent (with identity markers) persisted before the write
    const writes: CellValueWrite[] = rowsAppended.flatMap((r) => r.cells.map((c) => ({ row: r.row, col: c.col, value: c.after })));
    try {
      await t.writeValues(writes);
    } catch (e) {
      const f = classifyFailure(e);
      intent.failure = f.kind;
      if (f.definite) {
        intent.status = 'failed';
        for (const r of rowsAppended) this.result(job, r.contactId, 'failed', f.kind);
        job.status = 'blocked';
        job.blockedReason = f.kind === 'permission_denied' ? 'Google denied write access to this sheet. No rows were added.' : `Adding rows was refused (${f.kind}). No rows were added.`;
      } else {
        intent.status = 'uncertain';
        for (const r of rowsAppended) this.result(job, r.contactId, 'uncertain', 'Outcome unknown; reconcile before continuing (nothing is resent).');
        job.status = 'needs_reconciliation';
      }
      await this.audit({ kind: 'append', rows: rowsAppended.length, cells: writes.length, outcome: f.definite ? 'failed' : 'uncertain', failure: f.kind });
      return true;
    }
    let after: SheetCell[][];
    try {
      after = await t.readRows(first, end, job.lastCol);
    } catch {
      intent.status = 'uncertain';
      job.status = 'needs_reconciliation';
      await this.audit({ kind: 'append', rows: rowsAppended.length, cells: writes.length, outcome: 'uncertain', failure: 'uncertain' });
      return true;
    }
    const ok = this.verifyAppends(job, rowsAppended, after, first);
    intent.status = ok === rowsAppended.length ? 'verified' : 'partial';
    await this.audit({ kind: 'append', rows: rowsAppended.length, cells: writes.length, outcome: intent.status === 'verified' ? 'verified' : 'partial' });
    return false;
  }

  /**
   * Finds each new row again by its identity keys (not its row number) and
   * checks its values. Returns the verified count.
   */
  private verifyAppends(job: SyncJob, rows: WriteIntent['rows'], read: SheetCell[][], first: number): number {
    const index = indexRows(read, job.indexes, first);
    let ok = 0;
    for (const r of rows) {
      const hit = findRow(index, r.keys ?? []);
      if (hit === 'duplicate') this.result(job, r.contactId, 'conflict', 'More than one row now carries this contact; check the sheet.');
      else if (hit) {
        const cells = padCells(hit.cells, job.lastCol);
        if (r.cells.every((c) => sameText(cells[c.col - 1]?.value ?? '', c.after))) {
          ok++;
          this.result(job, r.contactId, 'verified', `Added as row ${hit.row}.`);
        } else this.result(job, r.contactId, 'conflict', 'The new row reads back with different values.');
      } else {
        const target = padCells(read[r.row - first], job.lastCol);
        if (target.every((c) => !c.value.trim())) this.result(job, r.contactId, 'not_applied', 'The row was not added; approve again in a new preview to retry.');
        else this.result(job, r.contactId, 'conflict', 'The target row holds something else; nothing was overwritten.');
      }
    }
    return ok;
  }

  /** Returns true when the run must stop (job status already set). */
  private async runBatch(job: SyncJob, batch: JobPlan[]): Promise<boolean> {
    const t = this.d.transport;
    if (await this.headerChanged(job)) return true;
    const from = batch[0]!.row;
    const to = batch[batch.length - 1]!.row;
    let current: SheetCell[][];
    try {
      current = await t.readRows(from, to, job.lastCol);
    } catch (e) {
      return this.blockOnRead(job, e);
    }
    const at = (rows: SheetCell[][], row: number) => padCells(rows[row - from], job.lastCol);
    const valueRows: WriteIntent['rows'] = [];
    const formatCandidates: JobPlan[] = [];
    for (const plan of batch) {
      const cells = at(current, plan.row);
      if (rowHash(values(cells)) !== plan.rowHash) {
        this.result(job, plan.contactId, 'conflict', 'The row changed since the preview; nothing was written to it.');
        continue;
      }
      const changes: FieldChange[] = approvedChanges(plan, job.approvals);
      if (changes.length) valueRows.push({ contactId: plan.contactId, row: plan.row, cells: changes.map((c) => ({ col: c.column, key: c.key, before: c.before, after: c.after })) });
      if (job.approveFormatting && plan.formatPreview.length) formatCandidates.push(plan);
      if (!changes.length && !(job.approveFormatting && plan.formatPreview.length)) this.result(job, plan.contactId, 'skipped', 'No approved change.');
    }

    let readBack = current;
    if (valueRows.length) {
      const intent: WriteIntent = { id: this.d.newId(), kind: 'values', status: 'pending', createdAt: this.d.now(), rows: valueRows };
      job.intents.push(intent);
      await this.save(job); // intent persisted before the write
      const writes: CellValueWrite[] = valueRows.flatMap((r) => r.cells.map((c) => ({ row: r.row, col: c.col, value: c.after })));
      try {
        await t.writeValues(writes);
      } catch (e) {
        const f = classifyFailure(e);
        intent.failure = f.kind;
        if (f.definite) {
          intent.status = 'failed';
          for (const r of valueRows) this.result(job, r.contactId, 'failed', f.kind);
          job.status = 'blocked';
          job.blockedReason = f.kind === 'permission_denied' ? 'Google denied write access to this sheet. Nothing was written.' : `The write was refused (${f.kind}). Nothing was written.`;
        } else {
          intent.status = 'uncertain';
          for (const r of valueRows) this.result(job, r.contactId, 'uncertain', 'Write outcome unknown; reconcile before continuing.');
          job.status = 'needs_reconciliation';
        }
        await this.audit({ kind: 'values', rows: valueRows.length, cells: writes.length, outcome: f.definite ? 'failed' : 'uncertain', failure: f.kind });
        return true;
      }
      try {
        readBack = await t.readRows(from, to, job.lastCol);
      } catch {
        intent.status = 'uncertain';
        job.status = 'needs_reconciliation';
        await this.audit({ kind: 'values', rows: valueRows.length, cells: writes.length, outcome: 'uncertain', failure: 'uncertain' });
        return true;
      }
      const ok = this.verifyValues(job, valueRows, (row) => at(readBack, row));
      intent.status = ok === valueRows.length ? 'verified' : 'partial';
      await this.audit({ kind: 'values', rows: valueRows.length, cells: writes.length, outcome: intent.status === 'verified' ? 'verified' : 'partial' });
    }

    const verifiedOrUntouched = (id: string) => {
      const r = job.results.find((x) => x.contactId === id);
      return !r || r.result === 'verified';
    };
    const formatPlans = formatCandidates.filter((p) => verifiedOrUntouched(p.contactId));
    if (formatPlans.length) {
      const owned = await this.d.repo.getOwned();
      const planned = formatPlans.flatMap((p) => planFormatting(p.contactId, p.outcome, p.row, at(readBack, p.row), job.indexes, owned));
      const { ops, forget } = guardClears(planned, owned, (row) => at(readBack, row));
      let nextOwned = owned.filter((o) => !forget.includes(o));
      if (ops.length) {
        const intent: WriteIntent = { id: this.d.newId(), kind: 'format', status: 'pending', createdAt: this.d.now(), rows: [], formats: ops };
        job.intents.push(intent);
        await this.save(job);
        try {
          await t.format(toSheetsRequests(ops, t.sheetId));
        } catch (e) {
          const f = classifyFailure(e);
          intent.failure = f.kind;
          intent.status = f.definite ? 'failed' : 'uncertain';
          job.status = f.definite ? 'blocked' : 'needs_reconciliation';
          if (f.definite) job.blockedReason = `Formatting was refused (${f.kind}); values written so far are verified.`;
          await this.d.repo.putOwned(nextOwned);
          await this.audit({ kind: 'format', rows: formatPlans.length, cells: ops.length, outcome: f.definite ? 'failed' : 'uncertain', failure: f.kind });
          return true;
        }
        let after: SheetCell[][];
        try {
          after = await t.readRows(from, to, job.lastCol);
        } catch {
          intent.status = 'uncertain';
          job.status = 'needs_reconciliation';
          await this.d.repo.putOwned(nextOwned);
          return true;
        }
        const applied = ops.filter((op) => formatApplied(op, at(after, op.row)[op.column - 1]));
        nextOwned = updateOwnership(nextOwned, applied, (op) => at(readBack, op.row)[op.column - 1]?.background);
        intent.status = applied.length === ops.length ? 'verified' : 'partial';
        for (const p of formatPlans) {
          const mineOk = ops.filter((o) => o.contactId === p.contactId).every((o) => applied.includes(o));
          if (!mineOk) this.result(job, p.contactId, 'not_applied', 'Formatting did not read back as expected.');
          else if (!job.results.some((r) => r.contactId === p.contactId)) this.result(job, p.contactId, 'verified');
        }
        await this.audit({ kind: 'format', rows: formatPlans.length, cells: ops.length, outcome: intent.status === 'verified' ? 'verified' : 'partial' });
      } else {
        for (const p of formatPlans) if (!job.results.some((r) => r.contactId === p.contactId)) this.result(job, p.contactId, 'verified');
      }
      await this.d.repo.putOwned(nextOwned);
    }
    return false;
  }

  /** Marks each row verified / not applied / conflict from what is in the sheet now. Returns the verified count. */
  private verifyValues(job: SyncJob, rows: WriteIntent['rows'], cellsOf: (row: number) => SheetCell[]): number {
    let ok = 0;
    for (const r of rows) {
      const cells = cellsOf(r.row);
      const now = (col: number) => cells[col - 1]?.value ?? '';
      if (r.cells.every((c) => sameText(now(c.col), c.after))) {
        ok++;
        this.result(job, r.contactId, 'verified');
      } else if (r.cells.every((c) => sameText(now(c.col), c.before))) this.result(job, r.contactId, 'not_applied', 'The sheet still shows the old values; approve again in a new preview to retry.');
      else this.result(job, r.contactId, 'conflict', 'The sheet shows values neither we nor the preview expected.');
    }
    return ok;
  }

  /**
   * Resolves uncertain or interrupted writes by reading the sheet. Never
   * resends: rows found unchanged are reported as not applied and need a new
   * preview and approval.
   */
  async reconcile(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    const open = job.intents.filter((i) => i.status === 'pending' || i.status === 'uncertain');
    let owned = await this.d.repo.getOwned();
    const first = job.headerRow + 1;
    for (const intent of open) {
      if (intent.kind === 'append') {
        const read = await this.d.transport.readRows(first, job.headerRow + this.windowRows, job.lastCol);
        this.verifyAppends(job, intent.rows, read, first);
        intent.status = 'reconciled';
        await this.audit({ kind: 'reconcile', rows: intent.rows.length, cells: intent.rows.reduce((n, r) => n + r.cells.length, 0), outcome: 'reconciled' });
        continue;
      }
      const rows = intent.kind === 'values' ? intent.rows.map((r) => r.row) : (intent.formats ?? []).map((f) => f.row);
      if (!rows.length) {
        intent.status = 'reconciled';
        continue;
      }
      const from = Math.min(...rows);
      const to = Math.max(...rows);
      const current = await this.d.transport.readRows(from, to, job.lastCol);
      const at = (row: number) => padCells(current[row - from], job.lastCol);
      if (intent.kind === 'values') this.verifyValues(job, intent.rows, at);
      else {
        const applied = (intent.formats ?? []).filter((op) => formatApplied(op, at(op.row)[op.column - 1]));
        // The colour before our write is unknown here: restore to default on a later clear.
        owned = updateOwnership(owned, applied, () => undefined);
        for (const op of intent.formats ?? []) if (!applied.includes(op)) this.result(job, op.contactId, 'not_applied', 'Formatting was not applied.');
      }
      intent.status = 'reconciled';
      await this.audit({ kind: 'reconcile', rows: rows.length, cells: intent.kind === 'values' ? intent.rows.reduce((n, r) => n + r.cells.length, 0) : rows.length, outcome: 'reconciled' });
    }
    await this.d.repo.putOwned(owned);
    if (job.status === 'needs_reconciliation' || job.status === 'running') {
      // The interrupted batch is done (verified, not applied or conflict); the next run starts after it.
      const updates = open.filter((i) => i.kind !== 'append');
      const lastRow = Math.max(0, ...updates.flatMap((i) => (i.kind === 'values' ? i.rows.map((r) => r.row) : (i.formats ?? []).map((f) => f.row))));
      while (job.cursor < job.plans.length && job.plans[job.cursor]!.row <= lastRow) job.cursor++;
      const appends = job.appends ?? [];
      const appended = new Set(open.filter((i) => i.kind === 'append').flatMap((i) => i.rows.map((r) => r.contactId)));
      if (appended.size) {
        // Appends only run once every update was attempted.
        job.cursor = job.plans.length;
        const lastIdx = Math.max(...appends.map((a, i) => (appended.has(a.contactId) ? i : -1)));
        job.appendCursor = Math.max(job.appendCursor ?? 0, lastIdx + 1);
      }
      job.status = job.cursor < job.plans.length || (job.appendCursor ?? 0) < appends.length ? 'paused' : 'completed';
    }
    return this.save(job);
  }

  /** After a restart: a job that was running is never resumed on its own. */
  static recover(job: SyncJob): SyncJob {
    if (job.status !== 'running') return job;
    const open = job.intents.some((i) => i.status === 'pending' || i.status === 'uncertain');
    return { ...job, status: open ? 'needs_reconciliation' : 'paused' };
  }

  private async blockOnRead(job: SyncJob, e: unknown): Promise<boolean> {
    const f = classifyFailure(e);
    job.status = 'blocked';
    job.blockedReason = f.kind === 'permission_denied' ? 'Google denied access to this sheet. Nothing was written.' : 'Could not read the sheet before writing. Nothing was written.';
    await this.audit({ kind: 'blocked', rows: 0, cells: 0, outcome: 'blocked', failure: f.kind });
    return true;
  }

  private result(job: SyncJob, contactId: string, result: RowResultKind, detail?: string): void {
    job.results = job.results.filter((r) => r.contactId !== contactId);
    job.results.push({ contactId, result, ...(detail && { detail }) });
  }

  private async audit(e: CrmAuditEvent): Promise<void> {
    await this.d.audit?.(e).catch(() => undefined);
  }

  private async mustGet(id: string): Promise<SyncJob> {
    const j = await this.d.repo.getJob(id);
    if (!j) throw new AgentError('NOT_FOUND', 'Sync not found.', false);
    return j;
  }

  private async save(job: SyncJob): Promise<SyncJob> {
    job.updatedAt = this.d.now();
    await this.d.repo.putJob(job);
    return job;
  }
}

/**
 * New-row plan for a contact the sheet does not have, or undefined when the
 * row could not be found again afterwards (no mapped identity column carries
 * one of the contact's keys). Blank values are left out; nothing is guessed.
 */
export function appendPlan(p: ContactProposal, indexes: ColumnIndexes): AppendPlan | undefined {
  const merged: Partial<Record<CrmColumnKey, string>> = { ...p.newRow, ...p.values };
  for (const k of IDENTITY_KEYS) if (p.newRow?.[k]) merged[k] = p.newRow[k];
  const changes = diffRow([], indexes, merged);
  const value = (k: CrmColumnKey) => changes.find((c) => c.key === k)?.after;
  const marker = identityKeys(value('crmId'), value('profileUrl'));
  if (!marker.length || !marker.every((k) => p.keys.includes(k))) return undefined;
  return { contactId: p.contactId, keys: marker, changes };
}
