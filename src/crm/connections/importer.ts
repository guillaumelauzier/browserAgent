/**
 * The connections import (#358): check → preview → approve → write.
 *
 * Checking happens in memory only. Approved rows are staged locally and go to
 * the worksheet in jobs of the existing verified sync (sync.ts): fresh
 * preview, header check, persisted intent, bounded batch, read-back. A job
 * may only write what the owner approved in the import preview; anything that
 * changed in the worksheet since then is left alone and reported.
 *
 * No page is opened, no model is called and no contact enters the review
 * queue, so an import cannot authorize or widen a selected-profile review.
 */
import { AgentError } from '../../shared/types/results';
import { LAWFUL_BASES, type ContactCapture, type LawfulBasis } from '../capture';
import { identityKeys } from '../identity';
import { indexRows, rowIdentityKeys, sheetBindingKey, type FieldApproval, type IndexedRow } from '../plan';
import { redactCrmError } from '../redact';
import { describeSchemaProblem, lastColumn, resolveSchema } from '../schema';
import type { CrmService } from '../service';
import type { CrmState } from '../store';
import { CrmSyncEngine, IDENTITY_KEYS, MAX_BATCH_ROWS, MAX_DATA_ROWS, type CrmJobRepo, type SyncJob } from '../sync';
import type { CrmSheetsTransport } from '../transport';
import { isEmptyCell, type SheetCell } from '../types';
import { IMPORT_FIELDS, ROWS_PER_BATCH, type ImportRow } from './exportFile';
import { ConnectionsStore, type ImportRecord, type RowOutcome, type SourceDate } from './importStore';
import { Reconciler, type ImportSummary, type StagedRow, type WrittenBefore } from './reconcile';
import { hashKeys } from './suppression';

/** Most rows of one file, and most data rows a worksheet may hold after an import. */
export const MAX_IMPORT_ROWS = 20_000;
/** Contacts handed to one sync job: the size of the record saved around each batch. */
export const JOB_ROWS = 500;
const MAX_NOT_WRITTEN = 50;
const MAX_QUESTIONS_SHOWN = 50;
/** Rows the owner may add to the worksheet during an import before it stops and asks for a new preview. */
const SPARE_ROWS = 500;

export interface ImportStart {
  sourceDate: SourceDate;
  basis: LawfulBasis;
  /** The owner confirms they are authorized to process these details. */
  confirmed: boolean;
}

export interface ImportPreview {
  id: string;
  summary: ImportSummary;
  sourceDate: SourceDate;
  /** False when the new rows would not fit in the rows an import can read back. */
  fits: boolean;
  /** The worksheet will hold more rows than the review queue and the ordinary sync read. */
  beyondQueue: boolean;
}

export interface ImportView {
  record: Omit<ImportRecord, 'chunk' | 'sheetKey' | 'schema'>;
  active: boolean;
  /** Rows of `approved` whose outcome is known. */
  done: number;
  questions: { rows: Pick<StagedRow, 'line' | 'name' | 'reason' | 'rowHint' | 'canAdd'>[]; total: number };
}

interface Session {
  id: string;
  generation: number;
  start: ImportStart;
  sheetKey: string;
  schema: string;
  reconciler: Reconciler;
  excluded: Set<string>;
  skipped: Set<string>;
  written: Map<string, WrittenBefore>;
  secret?: string;
  /** Data rows down to the last one with content. */
  sheetRows: number;
  batches: number;
  rows: number;
  receiving?: true;
  preview?: ImportPreview;
}

export interface ConnectionsImportDeps {
  service: CrmService;
  store: ConnectionsStore;
  now?: () => number;
  newId: () => string;
}

const invalid = (message: string) => new AgentError('INVALID_STATE', message, false);

/** Long reads in the size the CRM already uses for one request. */
function inPieces(t: CrmSheetsTransport): CrmSheetsTransport {
  return {
    ...t,
    readRows: async (from, to, lastCol) => {
      const out: SheetCell[][] = [];
      for (let a = from; a <= to; a += MAX_DATA_ROWS) {
        const rows = await t.readRows(a, Math.min(to, a + MAX_DATA_ROWS - 1), lastCol);
        for (const [i, r] of rows.entries()) out[a - from + i] = r;
      }
      // A transport may return fewer rows than asked for; no holes in between.
      for (let i = 0; i < out.length; i++) out[i] ??= [];
      return out;
    },
  };
}

const capturedByKey = (s: CrmState) => {
  const items = new Map(s.queue.map((q) => [q.id, q]));
  return new Map(s.captures.flatMap((c: ContactCapture) => {
    const q = items.get(c.contactId);
    return [...new Set([c.contactId, ...identityKeys(q?.crmId, q?.profileUrl)])].map((k) => [k, c.fields] as const);
  }));
};

const skippedKeys = (s: CrmState) => new Set(s.queue.filter((q) => q.status === 'skipped').flatMap((q) => [q.id, ...identityKeys(q.crmId, q.profileUrl)]));

/** A row from the panel, limited to what the import reads. */
function checkRow(r: ImportRow): ImportRow {
  if (!r || !Number.isInteger(r.line) || r.line < 1 || typeof r.values !== 'object' || !r.values) throw new AgentError('INVALID_ACTION', 'Unexpected import row.', false);
  const values: ImportRow['values'] = {};
  for (const f of IMPORT_FIELDS) if (typeof r.values[f] === 'string') values[f] = r.values[f];
  return { line: r.line, values, ...(r.problem && { problem: r.problem }) };
}

export class ConnectionsImport {
  private readonly now: () => number;
  private session?: Session;
  /** The write loop of this worker, while it runs. */
  private loop?: Promise<void>;
  private pauseWanted = false;
  private jobId?: string;

  constructor(private readonly d: ConnectionsImportDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Reads the worksheet and opens a check. Nothing is stored. */
  async begin(start: ImportStart): Promise<{ id: string }> {
    if (start.confirmed !== true || !LAWFUL_BASES.includes(start.basis)) throw new AgentError('INVALID_ACTION', 'Choose the processing basis and confirm you are authorized to process these details.', false);
    const { date, origin } = start.sourceDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || (origin !== 'owner' && origin !== 'file')) throw new AgentError('INVALID_ACTION', 'Enter the date of the export.', false);
    this.d.service.assertIdle('import a connections export');
    await this.assertReplaceable();
    delete this.session;
    const { state, transport, schema, sheetKey } = await this.sheet();
    const [header] = await transport.readRows(schema.headerRow, schema.headerRow, 52);
    const resolved = resolveSchema(schema, (header ?? []).map((c) => c.value));
    if (!resolved.ok) throw invalid(resolved.problems.map(describeSchemaProblem).join(' '));
    const { indexes } = resolved;
    const first = schema.headerRow + 1;
    // One row more than an import can handle, to notice a worksheet that is too long.
    const cells = await transport.readRows(first, schema.headerRow + MAX_IMPORT_ROWS + 1, lastColumn(indexes));
    const index = indexRows(cells, indexes, first);
    const sheetRows = index.lastDataRow - schema.headerRow;
    if (sheetRows > MAX_IMPORT_ROWS) throw invalid(`The worksheet has more than ${MAX_IMPORT_ROWS.toLocaleString('en')} rows, so an import could not tell which contacts are already there.`);
    const rows: IndexedRow[] = [];
    cells.forEach((c, i) => {
      if (c.some((x) => !isEmptyCell(x))) rows.push({ row: first + i, keys: rowIdentityKeys(c, indexes), values: [], cells: c });
    });
    this.session = {
      id: this.d.newId(),
      generation: this.d.store.generation,
      start: { sourceDate: { date, origin }, basis: start.basis, confirmed: true },
      sheetKey,
      schema: JSON.stringify(schema),
      reconciler: new Reconciler({ index, rows, indexes, source: `connections export ${date}`, captured: capturedByKey(state) }),
      excluded: new Set(state.suppressed?.hashes),
      skipped: skippedKeys(state),
      written: await this.d.store.writtenBefore(sheetKey),
      ...(state.suppressed && { secret: state.suppressed.key }),
      sheetRows,
      batches: 0,
      rows: 0,
    };
    return { id: this.session.id };
  }

  /** One batch of rows from the file. `batch` counts from 0, so a lost or repeated message is noticed. */
  async rows(id: string, batch: number, rows: readonly ImportRow[]): Promise<{ rows: number }> {
    const s = this.checking(id);
    if (batch !== s.batches || !Array.isArray(rows) || rows.length > ROWS_PER_BATCH) {
      delete this.session;
      throw invalid('The file was not read in order. Check it again; nothing was stored.');
    }
    if (s.preview || s.receiving) throw invalid('Finish the current check or start a new import before adding rows.');
    s.batches++;
    if (s.rows + rows.length > MAX_IMPORT_ROWS) {
      delete this.session;
      throw invalid(`The file has more than ${MAX_IMPORT_ROWS.toLocaleString('en')} rows. Split it and import the parts one after the other.`);
    }
    s.rows += rows.length;
    const checked = rows.map(checkRow);
    const keys = checked.map((r) => identityKeys(r.values.crmId, r.values.profileUrl));
    // Hashing is only needed once something was excluded, deleted or imported before.
    s.receiving = true;
    let hashes: string[];
    try {
      hashes = s.secret && (s.excluded.size || s.written.size) ? await hashKeys(s.secret, keys.flat()) : [];
      this.checking(id);
    } finally {
      delete s.receiving;
    }
    let at = 0;
    checked.forEach((r, i) => {
      const mine = hashes.slice(at, (at += keys[i]!.length));
      const written = mine.map((h) => s.written.get(h)).find(Boolean);
      s.reconciler.add(r, { excluded: mine.some((h) => s.excluded.has(h)) || keys[i]!.some((k) => s.skipped.has(k)), ...(written && { written }) });
    });
    return { rows: s.rows };
  }

  finish(id: string, rowsRead: number): ImportPreview {
    const s = this.checking(id);
    if (s.receiving) throw invalid('The last batch is still being checked. Finish again once it has been received.');
    const summary = s.reconciler.finish(rowsRead);
    const after = s.sheetRows + summary.counts.new;
    s.preview = { id, summary, sourceDate: s.start.sourceDate, fits: after <= MAX_IMPORT_ROWS, beyondQueue: after > MAX_DATA_ROWS };
    return s.preview;
  }

  /** Drops a check or preview that was not approved. */
  drop(id: string): void {
    if (this.session?.id === id) delete this.session;
  }

  /**
   * The owner approves the preview: all new rows, all blank-cell fills, or
   * both. Only then are rows stored, and writing starts in the background.
   */
  async approve(id: string, what: { newRows: boolean; fills: boolean }): Promise<ImportView> {
    const s = this.checking(id);
    if (!s.preview) throw invalid('Finish checking the file first.');
    if (what.newRows === true && !s.preview.fits) throw invalid(`The worksheet would hold more than ${MAX_IMPORT_ROWS.toLocaleString('en')} rows. Import fewer contacts or use a new worksheet.`);
    this.d.service.assertIdle('start the import');
    await this.assertReplaceable();
    const { sheetKey, schema } = await this.sheet();
    if (sheetKey !== s.sheetKey || JSON.stringify(schema) !== s.schema) throw invalid('The CRM worksheet or its mapping changed since this preview. Check the file again; nothing was written.');
    const rows = s.reconciler.staged.filter((r) => r.disposition === 'ambiguous' || (r.disposition === 'new' ? what.newRows === true : what.fills === true));
    const approved = rows.filter((r) => r.disposition !== 'ambiguous').length;
    if (!rows.length) throw new AgentError('INVALID_ACTION', 'Choose what to write first.', false);
    const { samples: _samples, ...summary } = s.preview.summary;
    const now = this.now();
    const questions = rows.length - approved;
    await this.d.store.stage(
      {
        id,
        createdAt: now,
        updatedAt: now,
        status: approved ? 'paused' : 'completed',
        sheetKey,
        schema: s.schema,
        windowRows: Math.min(MAX_IMPORT_ROWS, Math.ceil((s.sheetRows + approved + questions + SPARE_ROWS) / MAX_DATA_ROWS) * MAX_DATA_ROWS),
        sourceDate: s.start.sourceDate,
        basis: s.start.basis,
        summary,
        approved,
        results: {},
        notWritten: [],
        chunk: [],
      },
      rows,
    );
    delete this.session;
    if (approved) this.start();
    return (await this.status())!;
  }

  async status(): Promise<ImportView | null> {
    if (!this.loop) await this.settleInterrupted();
    const record = await this.d.store.current();
    if (!record) return null;
    const { chunk: _c, sheetKey: _k, schema: _s, ...rest } = record;
    const q = await this.d.store.questions(MAX_QUESTIONS_SHOWN);
    return {
      record: rest,
      active: !!this.loop,
      done: Object.values(record.results).reduce((a, b) => a + b, 0),
      questions: { total: q.total, rows: q.rows.map((r) => ({ line: r.line, name: r.name, ...(r.reason && { reason: r.reason }), ...(r.rowHint && { rowHint: r.rowHint }), ...(r.canAdd && { canAdd: true }) })) },
    };
  }

  /** Takes effect between batches. */
  async pause(): Promise<ImportView | null> {
    if (this.loop) {
      this.pauseWanted = true;
      if (this.jobId) CrmSyncEngine.requestPause(this.jobId);
    }
    return this.status();
  }

  async resume(): Promise<ImportView | null> {
    const record = await this.idle();
    if (record.status === 'needs_reconciliation') throw invalid('Check the sheet first: the last write is unconfirmed.');
    if (record.status !== 'paused' && record.status !== 'blocked') throw invalid(`Cannot resume a ${record.status} import.`);
    this.d.service.assertIdle('resume the import');
    this.start();
    return this.status();
  }

  /** Settles an unconfirmed write by reading the worksheet. Never sends it again. */
  async reconcile(): Promise<ImportView | null> {
    const record = await this.idle();
    if (record.status !== 'needs_reconciliation') throw invalid('There is no unconfirmed write to check.');
    await this.d.service.exclusive(record.id, 'check the import', async () => {
      const job = await this.d.store.openJob();
      const after = job && (await (await this.engine(record, false)).reconcile(job.id));
      record.status = 'paused';
      delete record.blockedReason;
      if (after?.status === 'completed') {
        await this.settle(record, after);
        if (!(await this.d.store.next(1)).length) record.status = 'completed';
      }
      await this.save(record);
    });
    return this.status();
  }

  /** Stops for good. Rows already written stay in the worksheet; everything still staged is deleted. */
  async cancel(): Promise<ImportView | null> {
    const record = await this.idle();
    if (await this.d.store.hasOpenWrite()) throw invalid('Check the sheet first: the last write is unconfirmed.');
    const job = await this.d.store.openJob();
    if (job) await this.settle(record, job);
    await this.d.store.discard(this.now());
    return this.status();
  }

  /** The owner's answer to a question. An added contact is written on the next Resume. */
  async answer(line: number, add: boolean): Promise<ImportView | null> {
    const record = await this.idle();
    if (record.status === 'cancelled') throw invalid('This import was cancelled.');
    if (add) {
      record.approved++;
      if (record.status === 'completed') record.status = 'paused';
    }
    record.updatedAt = this.now();
    await this.d.store.answer(line, add, record).catch((e: unknown) => Promise.reject(e instanceof AgentError ? e : invalid(e instanceof Error ? e.message : String(e))));
    return this.status();
  }

  /** Resolves when the current write loop ends (tests and the benchmark). */
  async settled(): Promise<void> {
    await this.loop;
  }

  private checking(id: string): Session {
    const s = this.session;
    if (!s || s.id !== id || s.generation !== this.d.store.generation) throw invalid('This check is no longer open. Check the file again; nothing was stored.');
    return s;
  }

  private async idle(): Promise<ImportRecord> {
    if (this.loop) throw invalid('The import is running. Pause it first.');
    await this.settleInterrupted();
    const record = await this.d.store.current();
    if (!record) throw new AgentError('NOT_FOUND', 'There is no import.', false);
    return record;
  }

  private async assertReplaceable(): Promise<void> {
    if (this.loop) throw invalid('An import is running. Pause and cancel it first.');
    await this.settleInterrupted();
    const status = (await this.d.store.current())?.status;
    if (status && status !== 'completed' && status !== 'cancelled') throw invalid('An earlier import is not finished. Resume or cancel it first.');
  }

  private async sheet() {
    const { state, transport, colours, audit } = await this.d.service.importSession();
    const sheet = state.config.sheet!;
    return { state, audit, colours, sheet, schema: state.config.schema, transport: inPieces(transport), sheetKey: sheetBindingKey(sheet.spreadsheetId, sheet.sheetId) };
  }

  /** `writes: false` for reading back only: a mapping changed meanwhile does not matter to it. */
  private async engine(record: ImportRecord, writes = true): Promise<CrmSyncEngine> {
    const { audit, colours, sheet, schema, transport, sheetKey } = await this.sheet();
    if (sheetKey !== record.sheetKey) throw invalid('This import belongs to another worksheet. Choose that worksheet again, or cancel the import.');
    if (writes && JSON.stringify(schema) !== record.schema) throw invalid('The column mapping changed since this import was approved. Cancel it and choose the file again.');
    const { store } = this.d;
    const repo: CrmJobRepo = { getJob: (id) => store.getJob(id), putJob: (j) => store.putJob(j), getOwned: () => colours.getOwned(), putOwned: (l) => colours.putOwned(l) };
    return new CrmSyncEngine({ repo, transport, now: this.now, newId: this.d.newId, batchRows: MAX_BATCH_ROWS, maxRows: record.windowRows, audit, sheet: { spreadsheetId: sheet.spreadsheetId, sheetId: sheet.sheetId } });
  }

  private async save(record: ImportRecord): Promise<void> {
    record.updatedAt = this.now();
    await this.d.store.save(record);
  }

  private start(): void {
    this.pauseWanted = false;
    const loop = this.run().finally(() => {
      delete this.loop;
      delete this.jobId;
    });
    this.loop = loop;
  }

  private async run(): Promise<void> {
    const record = await this.d.store.current();
    if (!record) return;
    try {
      await this.d.service.exclusive(record.id, 'start the import', () => this.writeAll(record));
    } catch (e) {
      // Storage or an unexpected error: settled like after a restart, never left "running".
      record.status = 'blocked';
      record.blockedReason = redactCrmError(e).message;
      await this.recoverJob(record).catch(() => undefined);
      await this.save(record).catch(() => undefined);
    }
  }

  private async writeAll(record: ImportRecord): Promise<void> {
    const engine = await this.engine(record);
    record.status = 'running';
    delete record.blockedReason;
    await this.save(record);
    for (;;) {
      let job = await this.d.store.openJob();
      if (job?.status === 'awaiting_approval') {
        // Interrupted before it was approved: nothing was written, so it is planned again.
        await this.d.store.deleteJob(job.id);
        job = undefined;
      }
      if (!job) {
        if (this.pauseWanted) return this.stop(record, 'paused');
        const rows = await this.d.store.next(JOB_ROWS);
        if (!rows.length) return this.stop(record, 'completed');
        record.chunk = rows.map((r) => r.line);
        await this.save(record);
        const planned = await engine.preview(JSON.parse(record.schema), rows.map((r) => ({ contactId: r.contactId, keys: r.keys, values: r.values, clearFilled: true })));
        const { approvals, append } = approvalsFor(planned, await this.notSkipped(rows));
        job = await engine.approve(planned.id, approvals, { formatting: true, append });
      }
      this.jobId = job.id;
      if (this.pauseWanted) return this.stop(record, 'paused');
      if (job.status === 'ready') job = await engine.run(job.id);
      else if (job.status === 'paused' || job.status === 'blocked') job = await engine.resume(job.id);
      delete this.jobId;
      if (job.status !== 'completed' && job.status !== 'cancelled') return this.stop(record, job.status === 'needs_reconciliation' || job.status === 'blocked' ? job.status : 'paused', job.blockedReason);
      await this.settle(record, job);
    }
  }

  /** Without contacts the owner skipped after approving the import. */
  private async notSkipped(rows: StagedRow[]): Promise<StagedRow[]> {
    const skipped = skippedKeys((await this.d.service.importSession()).state);
    return rows.filter((r) => !r.keys.some((k) => skipped.has(k)));
  }

  private async stop(record: ImportRecord, status: ImportRecord['status'], reason?: string): Promise<void> {
    record.status = status;
    if (reason) record.blockedReason = reason;
    await this.save(record);
  }

  /** Counts a job's outcomes once and forgets its rows. Rows it never reached stay staged. */
  private async settle(record: ImportRecord, job: SyncJob): Promise<void> {
    const rows = await this.d.store.rowsAt(record.chunk);
    const results = new Map(job.results.map((r) => [r.contactId, r]));
    const wrote = new Map<string, Set<ImportWrite>>();
    for (const i of job.intents) for (const r of i.rows) wrote.set(r.contactId, new Set([...(wrote.get(r.contactId) ?? []), ...r.cells.map((c) => c.key)]));
    const done: StagedRow[] = [];
    const remember: { keys: string[]; fields: ImportWrite[] }[] = [];
    for (const row of rows) {
      const r = results.get(row.contactId);
      if (!r && job.status !== 'completed') continue;
      done.push(row);
      const conflict = !r && job.issues.some((i) => i.contactId === row.contactId && i.problem === 'duplicate');
      const outcome: RowOutcome = r ? (r.result === 'verified' ? 'written' : r.result) : conflict ? 'conflict' : 'skipped';
      record.results[outcome] = (record.results[outcome] ?? 0) + 1;
      if (outcome === 'written') remember.push({ keys: row.keys, fields: [...(wrote.get(row.contactId) ?? [])] });
      else if (record.notWritten.length < MAX_NOT_WRITTEN) {
        const detail = r?.detail ?? (conflict ? 'More than one worksheet row carries this contact.' : 'The worksheet changed since the preview, or you skipped this contact; nothing was written.');
        record.notWritten.push({ line: row.line, result: outcome, detail });
      }
    }
    record.updatedAt = this.now();
    const secret = remember.length ? await this.d.service.hashSecret() : '';
    const hashes = await hashKeys(secret, remember.flatMap((m) => m.keys));
    const fields = remember.flatMap((m) => m.keys.map(() => m.fields));
    await this.d.store.settle(record, done.map((r) => r.line), job.id, hashes.map((hash, i) => ({ hash, fields: fields[i]! })));
  }

  /** After a worker restart: an import that was running is never continued on its own. */
  private async settleInterrupted(): Promise<void> {
    const record = await this.d.store.current();
    // Read again after the await: a resume may have started meanwhile.
    if (record?.status !== 'running' || this.loop) return;
    record.status = 'paused';
    await this.recoverJob(record);
    await this.save(record);
  }

  private async recoverJob(record: ImportRecord): Promise<void> {
    const job = await this.d.store.openJob();
    if (!job) return;
    const settled = CrmSyncEngine.recover(job);
    if (settled !== job) await this.d.store.putJob(settled);
    if (settled.status === 'needs_reconciliation') record.status = 'needs_reconciliation';
  }
}

type ImportWrite = keyof StagedRow['values'];

/**
 * Field approvals for one job, derived from what the owner approved in the
 * import preview: a new contact only as a new row, an existing one only in
 * the blank cells shown there. Everything else the fresh plan proposes stays
 * unapproved.
 */
export function approvalsFor(job: Pick<SyncJob, 'plans' | 'appends'>, rows: readonly StagedRow[]): { approvals: FieldApproval[]; append: string[] } {
  const byId = new Map(rows.map((r) => [r.contactId, r]));
  const approvals: FieldApproval[] = [];
  const append: string[] = [];
  for (const p of job.plans) {
    if (byId.get(p.contactId)?.disposition !== 'update') continue;
    for (const c of p.changes) if (c.kind === 'fill' && !c.formula) approvals.push({ contactId: p.contactId, key: c.key, approved: true });
  }
  for (const a of job.appends ?? []) {
    if (byId.get(a.contactId)?.disposition !== 'new') continue;
    append.push(a.contactId);
    for (const c of a.changes) if (!IDENTITY_KEYS.includes(c.key)) approvals.push({ contactId: a.contactId, key: c.key, approved: true });
  }
  return { approvals, append };
}
