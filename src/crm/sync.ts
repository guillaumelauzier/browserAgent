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
 * - pause/resume and a redacted audit trail (counts and outcomes only);
 * - every job and every formatting ownership record is bound to one worksheet
 *   (spreadsheet ID + sheet ID): a job previewed on one worksheet is never
 *   approved, run, resumed or reconciled against another.
 */
import { identityKeys, identityKeysDisagree } from './identity';
import { matchesSourceEvidence, nextProjectBatch, reportProjects, type Distribution, type ProjectAccess } from './distribution';
import { AgentError } from '../shared/types/results';
import { MAX_TABLE_COLS } from '../integrations/table/types';
import type { ColumnDrift } from '../jobs/columns';
import { formatApplied, guardClears, planFilledClears, planFormatting, toSheetsRequests, updateOwnership, type FormatOp, type OwnedFormat } from './formatting';
import { approvedChanges, diffRow, findRow, indexRows, rowFingerprint, rowIdentityKeys, sheetBindingKey, type FieldApproval, type FieldChange, type RowPlan } from './plan';
import { describeSchemaProblem, detectHeaderDrift, lastColumn, resolveSchema, type ColumnIndexes, type CrmSchema } from './schema';
import { classifyFailure, padCells, type CellValueWrite, type CrmSheetsTransport, type FailureKind, type RowSpan } from './transport';
import { isEmptyCell, type CrmColumnKey, type ReviewOutcome, type SheetCell } from './types';

export interface ContactProposal {
  selected?: { row: number; hash: string; missing: ('email' | 'phone')[]; basis: import('./capture').LawfulBasis };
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
  /** Connections import (#358): a filled cell loses the grey this extension gave it. Applies no colour. */
  clearFilled?: boolean;
}

const CLEAR_FAILED = 'The value was written, but the grey background could not be removed.';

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
  selected?: ContactProposal['selected'];
  outcome?: ReviewOutcome;
  /** Formatting the review result calls for, computed at preview (display only; recomputed at write time). */
  formatPreview: FormatOp[];
  clearFilled?: boolean;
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
  distribution?: Distribution;
  /** Verification data was removed by expiry or owner deletion for an unresolved write. */
  missingVerificationEvidence?: true;
  id: string;
  createdAt: number;
  updatedAt: number;
  status: SyncJobStatus;
  /**
   * Worksheet the job was previewed on (`sheetBindingKey` of spreadsheet ID +
   * sheet ID; never the ID itself). Absent on jobs stored before binding:
   * those are never approved or run, only reconciled.
   */
  sheetKey?: string;
  headerRow: number;
  headerSnapshot: string[];
  indexes: ColumnIndexes;
  lastCol: number;
  plans: JobPlan[];
  issues: { contactId: string; problem: 'duplicate' | 'missing_row' | 'identity_conflict' }[];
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
  projects?: ProjectAccess;
  repo: CrmJobRepo;
  transport: CrmSheetsTransport;
  now: () => number;
  newId: () => string;
  audit?: (e: CrmAuditEvent) => Promise<void>;
  /** Rows per batch (bounded, default 25, max 100). */
  batchRows?: number;
  /** Data rows read at preview and before new rows are added (default `MAX_DATA_ROWS`). */
  maxRows?: number;
  /**
   * The configured worksheet the transport points at. Jobs and formatting
   * ownership are bound to it; without it only the transport's sheet ID is
   * used (tests).
   */
  sheet?: { spreadsheetId: string; sheetId: number };
}

export const MAX_BATCH_ROWS = 100;

/**
 * Data rows the CRM reads below the header. The queue import, the preview and
 * the append check must all use it: a contact imported from a row the
 * preview does not read would look missing and be offered as a new row (#76).
 */
export const MAX_DATA_ROWS = 5_000;

const values = (cells: readonly SheetCell[]) => cells.map((c) => c.value);
const sameKeys = (a: readonly string[] | undefined, b: readonly string[]) => !!a && a.length === b.length && a.every((k) => b.includes(k));

/** Shown when a sync's job was deleted (Delete all CRM data, retention) while it ran: the run stops. */
export const JOB_DELETED = 'This sync was deleted while it ran. It stopped; nothing more was written.';

/**
 * Header drift reason for a CRM sync. Unlike a Data-tab job, a CRM sync
 * cannot be resumed past a column change (Resume re-checks the same header
 * snapshot): the remedy is a new preview.
 */
export function describeCrmDrift(d: ColumnDrift): string {
  const parts = d.entries.map((e) => {
    const name = `"${e.header || `column ${e.expected}`}"`;
    if (e.kind === 'moved') return `${name} moved from column ${e.expected}${e.suggested ? ` to column ${e.suggested}` : ''}`;
    if (e.kind === 'renamed') return `${name} in column ${e.expected} is now "${e.found}"`;
    return `${name} is no longer in column ${e.expected}`;
  });
  return `The CRM worksheet's columns changed since this preview: ${parts.join('; ')}. Nothing was written. Check the column mapping, then Preview again.`;
}

export const WORKSHEET_CHANGED = 'The CRM worksheet changed since this preview; nothing was written. Preview again.';
const sameText = (a: string, b: string) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

/** Shown for a proposed change to a formula cell: formulas in mapped columns are never overwritten (#76). */
export const FORMULA_KEPT = 'A formula in a mapped column was kept: the CRM never overwrites formulas. Change the cell yourself if it should hold a value.';

/** The fewest contiguous spans covering `rows` (1-based, any order, duplicates allowed). */
export function rowSpans(rows: Iterable<number>): RowSpan[] {
  const sorted = [...new Set(rows)].sort((a, b) => a - b);
  const out: RowSpan[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r === last.to + 1) last.to = r;
    else out.push({ from: r, to: r });
  }
  return out;
}

/** Pause requests for running jobs, shared by every engine instance in this worker (also persisted on the job). */
const pauseFlags = new Set<string>();

export class CrmSyncEngine {
  constructor(private readonly d: SyncDeps) {}

  /** The worksheet this engine reads and writes (see `SyncJob.sheetKey`). */
  get sheetKey(): string {
    return sheetBindingKey(this.d.sheet?.spreadsheetId, this.d.sheet?.sheetId ?? this.d.transport.sheetId);
  }

  /**
   * Refuses a job bound to another worksheet. A job that can still be
   * approved or run is cancelled (preview again); one with an open write
   * intent is left as it is, to be reconciled on its own worksheet.
   */
  private async assertBound(job: SyncJob, purpose: 'write' | 'reconcile'): Promise<void> {
    if (job.sheetKey === this.sheetKey) return;
    // Jobs stored before binding: reading back is allowed, writing is not.
    if (purpose === 'reconcile' && !job.sheetKey) return;
    if (purpose === 'reconcile' || job.status === 'needs_reconciliation') {
      throw new AgentError('INVALID_STATE', 'This sync wrote to a different worksheet than the one configured now. Choose that worksheet again to reconcile it; nothing was read or written.', false);
    }
    if (job.status !== 'completed' && job.status !== 'cancelled') {
      job.status = 'cancelled';
      job.blockedReason = WORKSHEET_CHANGED;
      await this.save(job);
    }
    throw new AgentError('INVALID_STATE', WORKSHEET_CHANGED, false);
  }

  /** Ownership records of this worksheet, and the rest (kept untouched). */
  private async ownedHere(): Promise<{ mine: OwnedFormat[]; others: OwnedFormat[] }> {
    const all = await this.d.repo.getOwned();
    const key = this.sheetKey;
    return { mine: all.filter((o) => o.sheetKey === key), others: all.filter((o) => o.sheetKey !== key) };
  }

  private async putOwnedHere(others: readonly OwnedFormat[], mine: readonly OwnedFormat[]): Promise<void> {
    const key = this.sheetKey;
    await this.d.repo.putOwned([...others, ...mine.map((o) => ({ ...o, sheetKey: key }))]);
  }

  private get batchRows(): number {
    return Math.min(MAX_BATCH_ROWS, Math.max(1, Math.round(this.d.batchRows ?? 25)));
  }

  private async readHeader(headerRow: number, lastCol = MAX_TABLE_COLS): Promise<string[]> {
    const [row] = await this.d.transport.readRows(headerRow, headerRow, lastCol);
    return values(padCells(row, lastCol));
  }

  /**
   * Row-level read (#76/#5): only the given rows, in one request when the
   * transport can (`readRowSets`), else one `readRows` per contiguous span.
   * Returns the cells of each row read, padded to `lastCol`.
   */
  private async readRowsAt(rows: Iterable<number>, lastCol: number, extra: readonly RowSpan[] = []): Promise<{ at: (row: number) => SheetCell[]; extra: SheetCell[][][] }> {
    const spans = rowSpans(rows);
    const all = [...extra, ...spans];
    const t = this.d.transport;
    let read: SheetCell[][][];
    if (t.readRowSets) read = await t.readRowSets(all, lastCol);
    else {
      read = [];
      for (const s of all) read.push(await t.readRows(s.from, s.to, lastCol));
    }
    const byRow = new Map<number, SheetCell[]>();
    spans.forEach((s, i) => {
      const got = read[extra.length + i] ?? [];
      for (let r = s.from; r <= s.to; r++) byRow.set(r, padCells(got[r - s.from], lastCol));
    });
    return { at: (row) => byRow.get(row) ?? padCells(undefined, lastCol), extra: read.slice(0, extra.length) };
  }

  /**
   * Refuses a write outside what the preview mapped (#76 preservation):
   * only rows below the header row and only the mapped column of each key.
   * Unmapped columns, the header and frozen rows above it are never written.
   */
  private assertWritable(job: SyncJob, rows: WriteIntent['rows']): void {
    for (const r of rows) {
      for (const c of r.cells) {
        if (r.row <= job.headerRow || job.indexes[c.key] !== c.col) throw new AgentError('INVALID_STATE', 'A write outside the mapped columns or above the data rows was refused; nothing was written.', false);
      }
    }
  }

  /** Dry run: reads the sheet and builds the per-field diff. Writes nothing. */
  async preview(schema: CrmSchema, proposals: readonly ContactProposal[], distribution?: Distribution): Promise<SyncJob> {
    const header = await this.readHeader(schema.headerRow);
    const resolved = resolveSchema(schema, header);
    if (!resolved.ok) throw new AgentError('INVALID_STATE', `The sheet does not match the mapping: ${resolved.problems.map(describeSchemaProblem).join(' ')}`, false);
    const { indexes } = resolved;
    const lastCol = lastColumn(indexes);
    const first = schema.headerRow + 1;
    const rows = await this.d.transport.readRows(first, schema.headerRow + this.windowRows, lastCol);
    const index = indexRows(rows, indexes, first);
    const { mine: owned } = await this.ownedHere();
    const plans: JobPlan[] = [];
    const issues: SyncJob['issues'] = [];
    const appends: AppendPlan[] = [];
    const heldRoutes = new Map<string, string>();
    const sourceRoutes = new Map<string, Distribution['projects'][number]['routes']>();
    for (const project of distribution?.projects ?? []) {
      for (const route of project.routes) {
        const existing = sourceRoutes.get(route.contactId);
        if (existing) existing.push(route);
        else sourceRoutes.set(route.contactId, [route]);
      }
    }
    for (const p of proposals) {
      const hit = findRow(index, p.keys);
      if (p.selected && (!hit || hit === 'duplicate' || hit.row !== p.selected.row || rowFingerprint(hit.cells) !== p.selected.hash))
        throw new AgentError('INVALID_STATE', 'Selected rows changed during review. Import and select again.', false);
      if (hit === 'duplicate') {
        heldRoutes.set(p.contactId, 'The source contact could not be matched by its approved identifiers.');
        issues.push({ contactId: p.contactId, problem: 'duplicate' });
        continue;
      }
      if (!hit) {
        heldRoutes.set(p.contactId, 'The source contact could not be matched by its approved identifiers.');
        issues.push({ contactId: p.contactId, problem: 'missing_row' });
        const plan = appendPlan(p, indexes);
        if (plan) appends.push(plan);
        continue;
      }
      if (identityKeysDisagree(p.keys, hit.keys)) {
        heldRoutes.set(p.contactId, 'The source contact could not be matched by its approved identifiers.');
        issues.push({ contactId: p.contactId, problem: 'identity_conflict' });
        continue;
      }
      const routes = sourceRoutes.get(p.contactId) ?? [];
      if (routes.some((route) => route.source !== hit.row || !matchesSourceEvidence(route, hit.cells, indexes))) {
        heldRoutes.set(p.contactId, 'The source profile or classification evidence changed. Import again before routing this contact.');
        continue;
      }
      for (const route of routes) {
        route.sourceKeys = hit.keys;
        route.greys = route.greys?.filter((key) => isEmptyCell(hit.cells[(indexes[key] ?? 0) - 1]));
      }
      const cells = padCells(hit.cells, lastCol);
      const changes = diffRow(cells, indexes, p.values);
      if (p.selected && changes.some(c => c.kind === 'overwrite' || (c.kind === 'fill' && !isEmptyCell(cells[c.column - 1]))))
        throw new AgentError('INVALID_STATE', 'A selected row has conflicting values. Review row ' + hit.row + ' before retrying.', false);
      const keys = rowIdentityKeys(cells, indexes);
      const formatPreview = p.clearFilled
        ? planFilledClears(hit.row, keys, changes.filter((c) => c.kind === 'fill').map((c) => c.key), indexes, owned)
        : planFormatting(p.contactId, p.outcome, hit.row, cells, indexes, owned, p.selected?.missing);
      if (!changes.some((c) => c.kind !== 'unchanged') && !formatPreview.length) continue;
      plans.push({ contactId: p.contactId, row: hit.row, rowHash: rowFingerprint(cells), keys, changes, formatPreview, ...(p.clearFilled && { clearFilled: true }), ...(p.selected && { selected: p.selected }), ...(p.outcome && { outcome: p.outcome }) });
    }
    plans.sort((a, b) => a.row - b.row);
    const now = this.d.now();
    const job: SyncJob = {
      id: this.d.newId(),
      createdAt: now,
      updatedAt: now,
      status: 'awaiting_approval',
      ...(distribution && { distribution: {
        ...distribution,
        projects: distribution.projects.map((project) => ({
          ...project, routes: project.routes.filter((route) => !heldRoutes.has(route.contactId)),
          withheld: [...(project.withheld ?? []), ...project.routes.filter((route) => heldRoutes.has(route.contactId)).map((route) =>
            ({ contactId: route.contactId, source: route.source, kind: 'conflict' as const, detail: heldRoutes.get(route.contactId)! }))],
        })),
      } }),
      sheetKey: this.sheetKey,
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
    await this.assertBound(job, 'write');
    if (job.distribution) {
      const routed = new Set(job.distribution.projects.flatMap(p => p.routes.map(r => r.contactId)));
      for (const p of job.plans) {
        if (!routed.has(p.contactId)) continue;
        const chosen = approvedChanges(p, approvals);
        if (p.changes.some((c) => (c.key === 'email' || c.key === 'phone') && c.kind !== 'unchanged' && !chosen.includes(c))) {
          throw new AgentError('INVALID_STATE', 'Approve the matched contact changes or preview without project distribution.', false);
        }
      }
    }
    job.approvals = approvals.map((a) => ({ contactId: a.contactId, key: a.key, approved: a.approved === true, ...(a.allowOverwrite === true && { allowOverwrite: true }) }));
    job.approveFormatting = opts.formatting === true;
    const offered = new Set((job.appends ?? []).map((a) => a.contactId));
    job.approvedAppends = [...new Set(opts.append ?? [])].filter((id) => offered.has(id));
    job.status = 'ready';
    return this.save(job);
  }

  async cancel(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.distribution?.state === 'pending') throw new AgentError('INVALID_STATE', 'Check the project write before discarding.', false);
    if (job.intents.some((intent) => intent.status === 'pending' || intent.status === 'uncertain')) {
      throw new AgentError('INVALID_STATE', 'Check the sheet (reconcile) before discarding this sync.', false);
    }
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

  /**
   * Asks a run in this worker to pause before its next batch, without
   * touching the stored job (a run saves its own copy between batches).
   */
  static requestPause(jobId: string): void {
    pauseFlags.add(jobId);
  }

  async resume(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    if (job.status === 'needs_reconciliation' || job.intents.some((intent) => intent.status === 'pending' || intent.status === 'uncertain')) throw new AgentError('INVALID_STATE', 'Reconcile the uncertain write first.', false);
    if (job.missingVerificationEvidence) throw new AgentError('INVALID_STATE', 'Inspect the worksheet history, then discard and preview again.', false);
    if (job.status !== 'paused' && job.status !== 'blocked' && job.status !== 'ready') throw new AgentError('INVALID_STATE', `Cannot resume a ${job.status} sync.`, false);
    await this.assertBound(job, 'write');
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
    await this.assertBound(job, 'write');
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
    if (job.distribution) {
      job = await this.mustGet(jobId);
      if (pauseNow(job) || await this.headerChanged(job)) return this.save(job);
      return this.distribute(job, false);
    }
    job.status = 'completed';
    return this.save(job);
  }

  private async distribute(job: SyncJob, reconcile: boolean): Promise<SyncJob> {
    const plan = job.distribution!;
    const access = this.d.projects!;
    try {
      if (!reconcile) {
        const routed = new Set(plan.projects.flatMap((p) => p.routes.map((r) => r.contactId)));
        if (plan.state !== 'preview' || job.results.some((r) => routed.has(r.contactId) && r.result !== 'verified' && r.result !== 'skipped')) {
          throw new AgentError('INVALID_STATE', 'A routed contact has an unverified source result.', false);
        }
        const sent = new Set<string>();
        for (;;) {
          const requests = await nextProjectBatch(access, this.d.transport, job, sent);
          if (!requests.length) break;
          if (plan.state === 'preview') {
            plan.state = 'pending';
            await this.save(job);
          }
          await access.commit(requests);
        }
      }
      plan.report = await reportProjects(access, this.d.transport.sheetId, job);
      if (reconcile && job.missingVerificationEvidence) {
        throw new AgentError('INVALID_STATE', 'Local evidence for part of this write was deleted. Inspect the worksheet history before any new write.', false);
      }
      const open = plan.report.filter((r) => r.verified !== r.expected);
      if (open.length) throw new AgentError('INVALID_STATE', open.map((r) => `${r.title}: ${r.verified} of ${r.expected} confirmed`).join('; '), false);
      plan.state = 'verified';
      job.status = 'completed';
      delete job.blockedReason;
    } catch (e) {
      const denied = classifyFailure(e).kind === 'permission_denied';
      if (plan.state === 'pending' && (!reconcile || !(e instanceof AgentError && e.code === 'INVALID_STATE'))) {
        job.status = 'needs_reconciliation';
        job.blockedReason = denied
          ? 'Google denied access to the project worksheets. Restore access, then check the sheet before proceeding.'
          : 'Project write unconfirmed. Check the sheet before proceeding.';
      } else {
        plan.state = 'conflict';
        job.status = 'blocked';
        const why = e instanceof AgentError && e.code === 'INVALID_STATE' ? ` (${e.message.replace(/\.? Refresh the preview\.$/, '')})` : '';
        job.blockedReason = denied
          ? 'Google denied access to the project worksheets. Restore access and create a new preview.'
          : `Project check failed${why}. Inspect the source and project sheets, then discard and preview again.`;
      }
    }
    return this.save(job);
  }

  private get windowRows(): number {
    return this.d.maxRows ?? MAX_DATA_ROWS;
  }

  /** Re-reads the header row; returns true (job blocked) on drift or read failure. */
  private async headerChanged(job: SyncJob): Promise<boolean> {
    let header: string[];
    try {
      header = await this.readHeader(job.headerRow, job.lastCol);
    } catch (e) {
      return this.blockOnRead(job, e);
    }
    return this.drifted(job, header);
  }

  /** Blocks the job (returns true) when the header row read now drifted from the preview's snapshot. */
  private async drifted(job: SyncJob, header: string[]): Promise<boolean> {
    const drift = detectHeaderDrift(job.indexes, job.headerSnapshot, header);
    if (!drift) return false;
    job.status = 'blocked';
    job.blockedReason = describeCrmDrift(drift);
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
    this.assertWritable(job, rowsAppended);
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
      if (hit === 'duplicate' || (hit && identityKeysDisagree(r.keys ?? [], hit.keys))) {
        this.result(job, r.contactId, 'conflict', 'Contact identifiers disagree in the sheet after appending; check the row.');
      }
      else if (hit) {
        const cells = padCells(hit.cells, job.lastCol);
        if (r.cells.every((c) => sameText(cells[c.col - 1]?.value ?? '', c.after))) {
          ok++;
          this.result(job, r.contactId, 'verified', `Added as row ${hit.row}.`);
        } else this.result(job, r.contactId, 'conflict', 'The new row reads back with different values.');
      } else {
        const target = padCells(read[r.row - first], job.lastCol);
        if (target.every((c) => isEmptyCell(c))) this.result(job, r.contactId, 'not_applied', 'The row was not added; approve again in a new preview to retry.');
        else this.result(job, r.contactId, 'conflict', 'The target row holds something else; nothing was overwritten.');
      }
    }
    return ok;
  }

  /** Returns true when the run must stop (job status already set). */
  private async runBatch(job: SyncJob, batch: JobPlan[]): Promise<boolean> {
    const t = this.d.transport;
    // One row-level read: the header row (drift check) and only this batch's target rows.
    let current: (row: number) => SheetCell[];
    try {
      const read = await this.readRowsAt(batch.map((p) => p.row), job.lastCol, [{ from: job.headerRow, to: job.headerRow }]);
      if (await this.drifted(job, values(padCells(read.extra[0]?.[0], job.lastCol)))) return true;
      current = read.at;
    } catch (e) {
      return this.blockOnRead(job, e);
    }
    const valueRows: WriteIntent['rows'] = [];
    const formatCandidates: JobPlan[] = [];
    for (const plan of batch) {
      const cells = current(plan.row);
      const wroteBefore = plan.changes.some((c) => c.applied);
      if (!this.sameRow(job, plan, cells)) {
        this.result(job, plan.contactId, 'conflict', wroteBefore ? 'The row changed after our verified write; formatting was not applied.' : 'The row changed since the preview; nothing was written to it.');
        continue;
      }
      const changes: FieldChange[] = approvedChanges(plan, job.approvals);
      if (changes.length) valueRows.push({ contactId: plan.contactId, row: plan.row, cells: changes.map((c) => ({ col: c.column, key: c.key, before: c.before, after: c.after })) });
      // Filled cells only: without an approved fill (now or before a refused format request) there is nothing to clear.
      const formats = job.approveFormatting && plan.formatPreview.length > 0 && (!plan.clearFilled || changes.length > 0 || wroteBefore);
      if (formats) formatCandidates.push(plan);
      if (!changes.length && !formats) {
        // A formula change is never written (#76): say so instead of "no approved change".
        if (plan.changes.some((c) => c.formula && !c.applied)) this.result(job, plan.contactId, 'conflict', FORMULA_KEPT);
        else this.result(job, plan.contactId, 'skipped', 'No approved change.');
      }
    }

    let readBack = current;
    if (valueRows.length) {
      this.assertWritable(job, valueRows);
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
        // Row-level read-back: every written row (every written cell is compared) and the rows about to be formatted.
        readBack = (await this.readRowsAt([...valueRows.map((r) => r.row), ...formatCandidates.map((p) => p.row)], job.lastCol)).at;
      } catch {
        intent.status = 'uncertain';
        job.status = 'needs_reconciliation';
        await this.audit({ kind: 'values', rows: valueRows.length, cells: writes.length, outcome: 'uncertain', failure: 'uncertain' });
        return true;
      }
      const ok = this.verifyValues(job, valueRows, readBack);
      intent.status = ok === valueRows.length ? 'verified' : 'partial';
      // Verified rows now read as we wrote them: remember that, so a batch
      // re-run after a later failure (e.g. formatting refused) neither writes
      // them again nor mistakes our own write for a concurrent edit.
      for (const r of valueRows) {
        if (job.results.find((x) => x.contactId === r.contactId)?.result !== 'verified') continue;
        const plan = batch.find((p) => p.contactId === r.contactId)!;
        const written = new Set(r.cells.map((c) => c.key));
        plan.changes = plan.changes.map((c) => (written.has(c.key) ? { ...c, applied: true } : c));
        plan.rowHash = rowFingerprint(readBack(r.row));
        if (IDENTITY_KEYS.some((k) => written.has(k))) plan.keys = rowIdentityKeys(readBack(r.row), job.indexes);
      }
      await this.audit({ kind: 'values', rows: valueRows.length, cells: writes.length, outcome: intent.status === 'verified' ? 'verified' : 'partial' });
    }

    const verifiedOrUntouched = (id: string) => {
      const r = job.results.find((x) => x.contactId === id);
      return !r || r.result === 'verified';
    };
    const formatPlans = formatCandidates.filter((p) => {
      if (!verifiedOrUntouched(p.contactId)) return false;
      // Identity re-checked on the latest read, right before the format request.
      if (!p.keys || sameKeys(p.keys, rowIdentityKeys(readBack(p.row), job.indexes))) return true;
      this.result(job, p.contactId, 'conflict', 'The row no longer carries this contact; formatting was not applied.');
      return false;
    });
    if (formatPlans.length) {
      const { mine: owned, others } = await this.ownedHere();
      const planned = formatPlans.flatMap(p => {
        const cells = readBack(p.row);
        if (p.clearFilled) return planFilledClears(p.row, p.keys ?? [], p.changes.filter((c) => c.applied).map((c) => c.key), job.indexes, owned);
        const ops = planFormatting(p.contactId, p.outcome, p.row, cells, job.indexes, owned, p.selected?.missing);
        // A skipped field fill must leave its existing missing-data marker intact.
        return p.selected ? ops.filter(op => op.action !== 'clear' || !!cells[op.column - 1]?.value.trim()) : ops;
      });
      const { ops: guarded, forget } = guardClears(planned, owned, readBack);
      // The colour before ours is saved with the intent (kept even if the write is settled by reconcile).
      const ops = guarded.map((op) => {
        const bg = op.action === 'apply' ? readBack(op.row)[op.column - 1]?.background : undefined;
        return bg ? { ...op, previous: bg } : op;
      });
      let nextOwned = owned.filter((o) => !forget.includes(o));
      if (ops.length) {
        const intent: WriteIntent = { id: this.d.newId(), kind: 'format', status: 'pending', createdAt: this.d.now(), rows: [], formats: ops };
        job.intents.push(intent);
        await this.save(job);
        try {
          if (ops.some((op) => op.row <= job.headerRow || job.indexes[op.key] !== op.column)) throw new AgentError('INVALID_STATE', 'Formatting outside the mapped columns or above the data rows was refused.', false);
          await t.format(toSheetsRequests(ops, t.sheetId));
        } catch (e) {
          const f = classifyFailure(e);
          intent.failure = f.kind;
          intent.status = f.definite ? 'failed' : 'uncertain';
          job.status = f.definite ? 'blocked' : 'needs_reconciliation';
          if (f.definite) job.blockedReason = `Formatting was refused (${f.kind}); values written so far are verified.`;
          await this.putOwnedHere(others, nextOwned);
          await this.audit({ kind: 'format', rows: formatPlans.length, cells: ops.length, outcome: f.definite ? 'failed' : 'uncertain', failure: f.kind });
          return true;
        }
        let after: (row: number) => SheetCell[];
        try {
          // Row-level read-back of the formatted rows only.
          after = (await this.readRowsAt(ops.map((op) => op.row), job.lastCol)).at;
        } catch {
          intent.status = 'uncertain';
          job.status = 'needs_reconciliation';
          await this.putOwnedHere(others, nextOwned);
          return true;
        }
        const applied = ops.filter((op) => this.verifiedFormat(job, op, after(op.row)));
        nextOwned = updateOwnership(nextOwned, applied);
        intent.status = applied.length === ops.length ? 'verified' : 'partial';
        for (const p of formatPlans) {
          // By row: a cleared colour may be recorded under the contact's other key.
          const mineOk = ops.filter((o) => o.row === p.row).every((o) => applied.includes(o));
          // The import's values are verified by now; a colour that stayed does not undo that.
          if (!mineOk && p.clearFilled) this.result(job, p.contactId, 'verified', CLEAR_FAILED);
          else if (!mineOk) this.result(job, p.contactId, 'not_applied', 'Formatting did not read back as expected.');
          else if (!job.results.some((r) => r.contactId === p.contactId)) this.result(job, p.contactId, 'verified');
        }
        await this.audit({ kind: 'format', rows: formatPlans.length, cells: ops.length, outcome: intent.status === 'verified' ? 'verified' : 'partial' });
      } else {
        for (const p of formatPlans) if (!job.results.some((r) => r.contactId === p.contactId)) this.result(job, p.contactId, 'verified');
      }
      await this.putOwnedHere(others, nextOwned);
    }
    return false;
  }

  /** Whether a row is still the one the plan was computed against: same fingerprint (links and formulas included) and same identity. */
  private sameRow(job: SyncJob, plan: JobPlan, cells: SheetCell[]): boolean {
    if (rowFingerprint(cells) !== plan.rowHash) return false;
    return !plan.keys || sameKeys(plan.keys, rowIdentityKeys(cells, job.indexes));
  }

  /** Marks each row verified / not applied / conflict from what is in the sheet now. Returns the verified count. */
  private verifyValues(job: SyncJob, rows: WriteIntent['rows'], cellsOf: (row: number) => SheetCell[]): number {
    let ok = 0;
    const plans = new Map(job.plans.map((plan) => [plan.contactId, plan]));
    for (const r of rows) {
      const cells = cellsOf(r.row);
      const now = (col: number) => cells[col - 1]?.value ?? '';
      const before = plans.get(r.contactId)?.keys;
      const current = rowIdentityKeys(cells, job.indexes);
      const identities = r.cells.filter((c) => IDENTITY_KEYS.includes(c.key));
      let after = before;
      if (before && identities.length) {
        after = [...before];
        for (const c of identities) {
          const key = c.key === 'crmId' ? 'crm:' : 'li:';
          const next = c.key === 'crmId' ? identityKeys(c.after, undefined) : identityKeys(undefined, c.after);
          after = [...after.filter((v) => !v.startsWith(key)), ...next];
        }
      }
      if ((!after || sameKeys(after, current)) && r.cells.every((c) => !cells[c.col - 1]?.formula && sameText(now(c.col), c.after))) {
        ok++;
        this.result(job, r.contactId, 'verified');
      } else if ((!before || sameKeys(before, current)) && r.cells.every((c) => !cells[c.col - 1]?.formula && sameText(now(c.col), c.before))) {
        this.result(job, r.contactId, 'not_applied', 'The sheet still shows the old values; approve again in a new preview to retry.');
      }
      else this.result(job, r.contactId, 'conflict', 'The sheet shows values neither we nor the preview expected.');
    }
    return ok;
  }

  private verifiedFormat(job: SyncJob, op: FormatOp, cells: SheetCell[]): boolean {
    const plan = job.plans.find((p) => p.row === op.row);
    return !!plan?.keys && sameKeys(plan.keys, rowIdentityKeys(cells, job.indexes)) && formatApplied(op, cells[op.column - 1]);
  }

  /**
   * Resolves uncertain or interrupted writes by reading the sheet. Never
   * resends: rows found unchanged are reported as not applied and need a new
   * preview and approval.
   */
  async reconcile(jobId: string): Promise<SyncJob> {
    const job = await this.mustGet(jobId);
    await this.assertBound(job, 'reconcile');
    if (job.distribution?.state === 'pending') return this.distribute(job, true);
    const open = job.intents.filter((i) => i.status === 'pending' || i.status === 'uncertain');
    const header = { from: job.headerRow, to: job.headerRow };
    const assertHeader = (row: SheetCell[] | undefined) => {
      if (detectHeaderDrift(job.indexes, job.headerSnapshot, values(padCells(row, job.lastCol)))) {
        throw new AgentError('INVALID_STATE', 'The columns changed after this write. Restore the approved header order before checking the sheet.', false);
      }
    };
    const { mine, others } = await this.ownedHere();
    let owned = mine;
    const first = job.headerRow + 1;
    for (const intent of open) {
      if (intent.kind === 'append') {
        const { extra: [headerRows, dataRows] } = await this.readRowsAt([], job.lastCol, [header, { from: first, to: job.headerRow + this.windowRows }]);
        assertHeader(headerRows?.[0]);
        this.verifyAppends(job, intent.rows, dataRows ?? [], first);
        intent.status = 'reconciled';
        await this.audit({ kind: 'reconcile', rows: intent.rows.length, cells: intent.rows.reduce((n, r) => n + r.cells.length, 0), outcome: 'reconciled' });
        continue;
      }
      const rows = intent.kind === 'values' ? intent.rows.map((r) => r.row) : (intent.formats ?? []).map((f) => f.row);
      if (!rows.length) {
        intent.status = 'reconciled';
        continue;
      }
      const { at, extra: [headerRows] } = await this.readRowsAt(rows, job.lastCol, [header]);
      assertHeader(headerRows?.[0]);
      if (intent.kind === 'values') this.verifyValues(job, intent.rows, at);
      else {
        const applied = (intent.formats ?? []).filter((op) => this.verifiedFormat(job, op, at(op.row)));
        // The colour before our write was saved with the intent (op.previous).
        owned = updateOwnership(owned, applied);
        for (const op of intent.formats ?? []) {
          if (applied.includes(op)) continue;
          const plan = job.plans.find((p) => p.row === op.row);
          if (plan?.clearFilled) this.result(job, plan.contactId, 'verified', CLEAR_FAILED);
          else this.result(job, op.contactId, 'not_applied', 'Formatting was not applied.');
        }
      }
      intent.status = 'reconciled';
      await this.audit({ kind: 'reconcile', rows: rows.length, cells: intent.kind === 'values' ? intent.rows.reduce((n, r) => n + r.cells.length, 0) : rows.length, outcome: 'reconciled' });
    }
    await this.putOwnedHere(others, owned);
    if (job.missingVerificationEvidence) {
      job.status = 'blocked';
      job.blockedReason = 'Local evidence for part of this write was deleted. Inspect the worksheet history, then discard and preview again.';
      return this.save(job);
    }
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
      job.status = job.distribution || job.cursor < job.plans.length || (job.appendCursor ?? 0) < appends.length ? 'paused' : 'completed';
    }
    return this.save(job);
  }

  /** After a restart: a job that was running is never resumed on its own. */
  static recover(job: SyncJob): SyncJob {
    if (job.status !== 'running') return job;
    const open = job.distribution?.state === 'pending' || job.intents.some((i) => i.status === 'pending' || i.status === 'uncertain');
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

  /**
   * Saves a job that exists. A job that disappeared (deleted while it ran) is
   * never stored again: the run stops before any further write (#76, P3).
   */
  private async save(job: SyncJob): Promise<SyncJob> {
    if (!(await this.d.repo.getJob(job.id))) throw new AgentError('INVALID_STATE', JOB_DELETED, false);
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
