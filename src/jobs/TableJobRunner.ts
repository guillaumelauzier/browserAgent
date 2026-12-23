import type { BrowserAction } from '../shared/types/actions';
import { AgentError, type ActionResult } from '../shared/types/results';
import type { AuditEntry } from '../shared/types/messages';
import type { Settings } from '../shared/types/settings';
import { createLogger } from '../shared/logging/logger';
import { newId } from '../shared/util/id';
import { normalizeNavigableUrl } from '../shared/util/url';
import { isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import type { Plan, TaskRecord, TaskSpec } from '../agent/types';
import { outlinePlan } from '../agent/planner/TaskPlanner';
import { detectHeaderRow, variableNames } from '../integrations/table/header';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS, describeSource, pad, type CellWrite, type TableSource, type TableSourceRef } from '../integrations/table/types';
import { compileRow } from '../workflows/compileRow';
import { withinDomains } from '../workflows/inputs';
import type { WorkflowCheckpoint, WorkflowDefinition, WorkflowRun } from '../workflows/types';
import type { JobRepository } from './JobRepository';
import { applyRemap, describeDrift, detectColumnDrift, jobBindings, type ColumnRemap } from './columns';
import {
  STATUS_HEADER,
  fillTemplate,
  inputColumns,
  isLinkedInUrl,
  isProcessedStatus,
  outputColumns,
  planOutputs,
  rowInputs,
  rowStatusText,
  selectRows,
  templateVariables,
} from './rows';
import { ACTIVE_JOB_STATUSES, type JobConfig, type JobPreview, type JobRecord, type ManualEntry, type SourceInspection } from './types';

const log = createLogger('jobs');

const VAR = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const MAX_CONSECUTIVE_ERRORS = 3;
/** Rows whose steps may be compiled per job: after that the agent does the remaining rows. */
const MAX_COMPILE_ATTEMPTS = 3;
/**
 * Why a repeated step did not run that mean "the page is not the one the steps were made for": the agent may take the
 * row. A refusal by the policy or by the owner is never one of them.
 */
const PAGE_MISMATCH: ReadonlySet<string> = new Set(['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET', 'TARGET_NOT_INTERACTABLE', 'TARGET_OCCLUDED', 'STALE_REF', 'UNVERIFIED']);

/** A step that must not be repeated has run, or may have: the row can only be settled by the owner. */
const actedOnce = (cps: readonly WorkflowCheckpoint[]): boolean => cps.some((c) => !c.idempotent && ['completed', 'uncertain', 'skipped', 'abandoned'].includes(c.state));

/** The orchestrator surface the runner needs (kept narrow for tests). */
export interface JobTaskPort {
  prepareTemplate(input: { instruction: string; inputs: string[]; outputs: string[]; tabId?: number; signal?: AbortSignal }): Promise<{ spec: TaskSpec; plan: Plan }>;
  startPrepared(input: { instruction: string; spec: TaskSpec; plan: Plan; variables: Record<string, unknown>; tabId?: number; jobId: string; rowLabel: string }): Promise<TaskRecord>;
  get(id: string): Promise<TaskRecord>;
  pause(id: string): Promise<TaskRecord>;
  resume(id: string): Promise<TaskRecord>;
  stop(id: string): Promise<TaskRecord>;
  busy(): boolean;
}

/** The workflow runner surface that repeats a compiled row (PERF-12). */
export interface JobRowPort {
  startRow(input: { id: string; jobId: string; definition: WorkflowDefinition; inputs: Record<string, unknown>; tabId: number }): Promise<WorkflowRun>;
  get(id: string): Promise<{ run: WorkflowRun; checkpoints: WorkflowCheckpoint[] }>;
  pause(id: string): Promise<WorkflowRun>;
  resume(id: string): Promise<WorkflowRun>;
  stop(id: string): Promise<WorkflowRun>;
  remove(id: string): Promise<void>;
}

export interface JobRunnerDeps {
  repo: JobRepository;
  openSource: (ref: TableSourceRef) => Promise<TableSource>;
  tasks: JobTaskPort;
  executeAction: (action: BrowserAction) => Promise<ActionResult>;
  /** Repeats compiled rows (PERF-12). Absent: every row goes to the agent. */
  rows?: JobRowPort;
  /** Address of a tab, to check it is on the compiled steps' site before a row is repeated. */
  tabUrl?: (tabId: number) => Promise<string | undefined>;
  getSettings: () => Promise<Settings>;
  audit: (entry: AuditEntry) => Promise<void>;
  emit: (job: JobRecord) => void;
  now?: () => number;
}

/**
 * Runs an instruction (agent mode) or a manual review (manual mode) for each
 * row of a table, writing results back into the row.
 *
 * Guarantees:
 * - the job record is the local checkpoint: saved after every row transition;
 * - progress is also visible in the table (status column), so a later run
 *   skips handled rows;
 * - output cells that already hold a value are never replaced unless the job
 *   was configured to overwrite;
 * - every write is read back and compared before the row counts as done;
 * - before writing, the header row is re-read and compared with the job's
 *   column snapshot; if a used column was inserted, moved, renamed or removed
 *   the job pauses without writing until the user confirms a new mapping;
 * - LinkedIn rows are always manual and never automated (owner decision
 *   2026-12-19, docs/SECURITY.md): the runner does not navigate, open, focus
 *   or script a tab for them. The row waits with a link the user clicks
 *   themselves, then the user types the values;
 * - after an interruption the job is paused, never resumed by itself;
 * - with `repeatSteps` (PERF-12, opt-in), a row the agent finished with every
 *   action verified is compiled and the other rows repeat its steps through
 *   the workflow runner: same policy and approvals per action, exactly-once
 *   checkpoints, no model. A page that does not match goes back to the agent
 *   only while nothing unrepeatable was done; otherwise the owner decides.
 */
/** A step for the job log: the action and its target, with `{{variable}}` marks instead of values. */
function describeStep(a: BrowserAction): string {
  const t = 'target' in a ? a.target : undefined;
  const on = t ? ` “${t.name ?? t.label ?? t.placeholder ?? t.text ?? t.role ?? ''}”` : '';
  if (a.type === 'type') return `type ${a.text} into${on}${a.pressEnter ? ' and press Enter' : ''}`;
  if (a.type === 'select') return `select ${a.value} in${on}`;
  if (a.type === 'navigate') return `open ${a.url}`;
  return `${a.type}${on}`;
}

export class TableJobRunner {
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly preparing = new Map<string, AbortController>();
  private readonly lastTaskStatus = new Map<string, string>();
  private readonly pendingWork = new Set<Promise<unknown>>();

  constructor(private readonly d: JobRunnerDeps) {
    this.now = d.now ?? Date.now;
  }

  /* ------------------------------------------------------------ */
  /* Sources                                                        */
  /* ------------------------------------------------------------ */

  async inspect(ref: TableSourceRef): Promise<SourceInspection> {
    const source = await this.d.openSource(ref);
    const rows = await source.readAll(MAX_TABLE_ROWS);
    const headerRow = detectHeaderRow(rows);
    const width = Math.min(MAX_TABLE_COLS, Math.max(1, ...rows.slice(0, 50).map((r) => r.length)));
    const headers = pad(rows[headerRow - 1], width).map((h) => h.trim());
    return { rows: rows.slice(0, 30).map((r) => pad(r, width)), headerRow, headers, variables: variableNames(headers), rowCount: rows.length };
  }

  async preview(cfg: JobConfig): Promise<JobPreview> {
    const source = await this.d.openSource(cfg.source);
    const rows = await source.readAll(MAX_TABLE_ROWS);
    const headers = this.validate(cfg, rows);
    const statusCol = this.resolveStatusColumn(cfg, headers).col;
    const sel = selectRows(rows, cfg, statusCol);
    return {
      headers,
      total: sel.total,
      toProcess: sel.queue.length,
      processedBefore: sel.processedBefore.length,
      duplicates: sel.duplicates,
      empty: sel.empty.length,
      linkedin: sel.queue.filter((r) => this.linkedInUrl(cfg, rows[r - 1] ?? []) !== undefined).length,
      sample: sel.queue.slice(0, 5).map((r) => ({ row: r, inputs: rowInputs(cfg.columns, rows[r - 1] ?? []) })),
    };
  }

  /* ------------------------------------------------------------ */
  /* Lifecycle                                                      */
  /* ------------------------------------------------------------ */

  async create(cfg: JobConfig): Promise<JobRecord> {
    const active = (await this.d.repo.list(50)).find((j) => ACTIVE_JOB_STATUSES.includes(j.status));
    if (active) throw new AgentError('INVALID_STATE', `The job "${active.name}" is still active. Stop or finish it first.`);
    if (cfg.mode === 'agent') {
      const settings = await this.d.getSettings();
      if (!settings.privacy.allowExternalModelText) throw new AgentError('CONSENT_REQUIRED', 'Allow sending page content to your model provider (Settings → Privacy) to run the agent on rows.');
      if (this.d.tasks.busy()) throw new AgentError('INVALID_STATE', 'An agent task is running. Finish or stop it first.');
    }
    const source = await this.d.openSource(cfg.source);
    const rows = await source.readAll(MAX_TABLE_ROWS);
    const headers = this.validate(cfg, rows);
    const status = this.resolveStatusColumn(cfg, headers);
    const sel = selectRows(rows, cfg, status.col);
    if (!sel.queue.length && !sel.duplicates.length) throw new AgentError('INVALID_ACTION', 'No rows to process: every row is empty or already handled.');
    const usedCols = [...cfg.columns.map((c) => c.index), status.col, cfg.urlColumn ?? 0, cfg.dedupeColumn ?? 0];
    const t = this.now();
    const job: JobRecord = {
      id: newId('job_'),
      name: describeSource(source.ref),
      config: { ...structuredClone(cfg), statusColumn: status.col },
      headers: status.isNew ? [...headers, ...Array(Math.max(0, status.col - headers.length - 1)).fill(''), STATUS_HEADER] : headers,
      lastCol: Math.max(...usedCols, headers.length),
      status: cfg.mode === 'agent' ? 'preparing' : 'running',
      queue: sel.queue,
      cursor: 0,
      rows: Object.fromEntries([
        ...sel.queue.map((r) => [r, { outcome: 'pending' as const }]),
        ...sel.duplicates.map((d) => [d.row, { outcome: 'skipped' as const, note: `duplicate of row ${d.of}` }]),
      ]),
      stats: { total: sel.queue.length, done: 0, review: 0, errors: 0, skipped: 0, duplicates: sel.duplicates.length, processedBefore: sel.processedBefore.length },
      consecutiveErrors: 0,
      log: [{ at: t, text: `Job created: ${sel.queue.length} row(s) to process, ${sel.processedBefore.length} already handled, ${sel.duplicates.length} duplicate(s).` }],
      createdAt: t,
      updatedAt: t,
    };
    await this.save(job);
    if (job.status === 'preparing') this.track(this.prepare(job.id));
    else this.track(this.withJob(job.id, (j) => this.beginRunning(j)));
    return job;
  }

  async approvePlan(id: string, approved: boolean): Promise<JobRecord> {
    return this.withJob(id, async (job) => {
      if (job.status !== 'awaiting_plan_approval') throw new AgentError('INVALID_STATE', 'This job is not waiting for plan approval.');
      if (!approved) {
        job.status = 'stopped';
        this.addLog(job, 'Plan rejected; job stopped. Nothing was written.');
        return;
      }
      this.addLog(job, 'Plan approved.');
      await this.beginRunning(job);
    });
  }

  async pause(id: string): Promise<JobRecord> {
    return this.withJob(id, async (job) => {
      if (job.status === 'preparing') throw new AgentError('INVALID_STATE', 'The job is still planning. Stop it instead.');
      if (!ACTIVE_JOB_STATUSES.includes(job.status)) throw new AgentError('INVALID_STATE', `Cannot pause a job that is ${job.status}.`);
      job.status = 'paused';
      this.addLog(job, 'Paused.');
      const taskId = job.current?.taskId;
      if (taskId) {
        const task = await this.d.tasks.get(taskId).catch(() => undefined);
        if (task && ['running', 'interpreting', 'planning'].includes(task.status)) await this.d.tasks.pause(taskId);
      }
      const runId = job.current?.runId;
      if (runId) {
        const run = await this.rowRun(runId);
        if (run?.run.status === 'running') await this.d.rows!.pause(runId).catch(() => undefined);
      }
    });
  }

  async resume(id: string): Promise<JobRecord> {
    return this.withJob(id, async (job) => {
      if (job.status !== 'paused') throw new AgentError('INVALID_STATE', `Cannot resume a job that is ${job.status}.`);
      const other = (await this.d.repo.list(50)).find((j) => j.id !== id && ACTIVE_JOB_STATUSES.includes(j.status));
      if (other) throw new AgentError('INVALID_STATE', `The job "${other.name}" is active. Stop it first.`);
      delete job.error;
      job.consecutiveErrors = 0;
      if (job.config.mode === 'agent' && !job.plan) {
        job.status = 'preparing';
        this.addLog(job, 'Planning again.');
        this.track(this.prepare(job.id));
        return;
      }
      this.addLog(job, 'Resumed.');
      if (job.setupPending) {
        await this.beginRunning(job);
        return;
      }
      const cur = job.current;
      if (cur?.manual) {
        if (cur.manualValues) {
          // Values typed before a column change was detected: write them now, under the confirmed mapping.
          job.status = 'running';
          await this.finishRow(job, cur.row, cur.manualValues, true);
          if (job.status === 'running') await this.advance(job);
          return;
        }
        job.status = 'awaiting_user';
        return;
      }
      if (cur?.runId) {
        const view = await this.rowRun(cur.runId);
        if (view) {
          job.status = 'running';
          // Paused with nothing for the owner to settle: continue at the same step.
          if (view.run.status === 'paused' && !view.run.pending) await this.d.rows!.resume(cur.runId);
          else if (view.run.status !== 'running') await this.settleRun(job, view);
          if (job.status === 'running' && !job.current) await this.advance(job);
          return;
        }
        // The run was never started (the id is saved first): nothing happened on the page, so start the row again.
        delete job.current;
      }
      if (cur?.taskId) {
        const task = await this.d.tasks.get(cur.taskId).catch(() => undefined);
        if (task) {
          if (task.status === 'paused') {
            job.status = 'running';
            const resumed = await this.d.tasks.resume(task.id);
            if (resumed.status === 'awaiting_user') job.status = 'awaiting_user';
            return;
          }
          if (['running', 'interpreting', 'planning'].includes(task.status)) {
            job.status = 'running';
            return;
          }
          if (task.status === 'awaiting_user' || task.status === 'awaiting_plan_approval') {
            job.status = 'awaiting_user';
            return;
          }
          // The task finished while the job was paused or the worker restarted: settle it now.
          job.status = 'running';
          await this.settleTask(job, task);
          if (job.status === 'running') await this.advance(job);
          return;
        }
        // Task record is gone: retry the row.
        delete job.current;
      }
      job.status = 'running';
      await this.advance(job);
    });
  }

  async stop(id: string): Promise<JobRecord> {
    this.preparing.get(id)?.abort();
    return this.withJob(id, async (job) => {
      if (!ACTIVE_JOB_STATUSES.includes(job.status) && job.status !== 'paused') return;
      job.status = 'stopped';
      this.addLog(job, 'Stopped by user.');
      const cur = job.current;
      if (cur) {
        // Save first so the task's "stopped" event is recognised as part of stopping the job.
        await this.save(job);
        if (cur.taskId) {
          const task = await this.d.tasks.get(cur.taskId).catch(() => undefined);
          if (task && !['completed', 'failed', 'stopped', 'safety_violation'].includes(task.status)) await this.d.tasks.stop(cur.taskId);
        }
        if (cur.runId) await this.d.rows?.stop(cur.runId).catch(() => undefined);
        job.rows[cur.row] = { outcome: 'pending', note: 'job stopped' };
        await this.writeStatus(job, cur.row, 'stopped').catch(() => undefined);
        delete job.current;
      }
    });
  }

  /** Values the user typed for a manual row, or skip it. */
  async submitManual(id: string, input: { values?: Record<string, string>; skip?: boolean }): Promise<JobRecord> {
    return this.withJob(id, async (job) => {
      const m = job.current?.manual;
      if (job.status !== 'awaiting_user' || !m) throw new AgentError('INVALID_STATE', 'This job is not waiting for manual input.');
      job.status = 'running';
      if (input.skip) {
        try {
          await this.writeStatus(job, m.row, 'skipped: by user');
        } catch (e) {
          job.status = 'awaiting_user';
          if (e instanceof AgentError && e.code === 'COLUMNS_CHANGED') this.pauseWithError(job, e);
          throw e;
        }
        job.rows[m.row] = { outcome: 'skipped', note: 'skipped by user', at: this.now() };
        job.stats.skipped++;
        this.addLog(job, 'Skipped by user.', m.row);
        this.nextRow(job);
      } else {
        const allowed = new Set(outputColumns(job.config.columns).map((c) => c.variable));
        const values: Record<string, string> = {};
        for (const [k, v] of Object.entries(input.values ?? {})) {
          if (!allowed.has(k) || typeof v !== 'string') continue;
          if (v.length > 5_000) throw new AgentError('INVALID_ACTION', `The value for ${k} is too long (max 5000 characters).`);
          if (v.trim()) values[k] = v.trim();
        }
        await this.finishRow(job, m.row, values, true);
      }
      if (job.status === 'running') await this.advance(job);
    });
  }

  /**
   * Confirms a new column mapping after drift: `remap` moves bindings
   * (`var:<variable>`, `status`, `url`, `dedupe`) to new columns. Roles and
   * variables never change. The job stays paused; Resume checks the headers
   * again before any write.
   */
  async remapColumns(id: string, remap: ColumnRemap): Promise<JobRecord> {
    return this.withJob(id, async (job) => {
      if (job.status !== 'paused') throw new AgentError('INVALID_STATE', 'Pause the job before changing its columns.');
      const keys = new Set(jobBindings(job).map((b) => b.key));
      for (const [k, v] of Object.entries(remap)) {
        if (!keys.has(k)) throw new AgentError('INVALID_ACTION', `Unknown column binding "${k}".`);
        if (!Number.isInteger(v) || v < 1 || v > MAX_TABLE_COLS) throw new AgentError('INVALID_ACTION', `Invalid column ${v}.`);
      }
      const source = await this.d.openSource(job.config.source);
      const current = (await source.readRow(job.config.headerRow, MAX_TABLE_COLS)).map((h) => h.trim());
      const next = applyRemap(job, remap, current);
      const written = [...next.columns.filter((c) => c.role !== 'ignore').map((c) => c.index), next.statusColumn];
      if (new Set(written).size !== written.length) throw new AgentError('INVALID_ACTION', 'Two input, output or status bindings point at the same column.');
      const width = Math.max(...current.map((h, i) => (h ? i + 1 : 0)), 1);
      job.config = { ...job.config, ...next };
      job.headers = Array.from({ length: Math.max(width, next.statusColumn) }, (_, i) => current[i] ?? '');
      // A status column whose header is not written yet expects the header the job will write.
      if (!job.headers[next.statusColumn - 1]) job.headers[next.statusColumn - 1] = STATUS_HEADER;
      job.lastCol = Math.max(...written, next.urlColumn ?? 0, next.dedupeColumn ?? 0, job.headers.length);
      delete job.columnDrift;
      delete job.error;
      const moved = Object.entries(remap).map(([k, v]) => `${k.replace(/^var:/, '')} → column ${v}`);
      this.addLog(job, `Column mapping confirmed${moved.length ? `: ${moved.join(', ')}` : ' (unchanged)'}. Press Resume to continue.`);
    });
  }

  async get(id: string): Promise<JobRecord> {
    const j = await this.d.repo.get(id);
    if (!j) throw new AgentError('NOT_FOUND', `Job ${id} not found.`);
    return j;
  }

  list(limit?: number): Promise<JobRecord[]> {
    return this.d.repo.list(limit);
  }

  async remove(id: string): Promise<void> {
    const j = await this.get(id);
    if (ACTIVE_JOB_STATUSES.includes(j.status)) throw new AgentError('INVALID_STATE', 'Stop the job before deleting it.');
    await this.d.repo.delete(id);
  }

  /** Worker start: active jobs become paused (never resumed automatically). */
  async recover(): Promise<string[]> {
    const ids: string[] = [];
    for (const job of await this.d.repo.list(50)) {
      const interrupted = job.status === 'running' || job.status === 'preparing' || (job.status === 'awaiting_user' && !!job.current?.taskId);
      if (!interrupted) continue;
      job.status = 'paused';
      job.error = 'Interrupted: the browser restarted the extension’s background worker. Press Resume to continue.';
      this.addLog(job, job.error);
      await this.save(job);
      ids.push(job.id);
    }
    return ids;
  }

  /** Called for every saved task state (see ExecutionOrchestrator.onUpdate). */
  onTaskUpdate(task: TaskRecord): void {
    if (!task.jobId) return;
    if (this.lastTaskStatus.get(task.id) === task.status) return;
    this.lastTaskStatus.set(task.id, task.status);
    this.track(
      this.withJob(task.jobId, async (job) => {
        if (job.current?.taskId !== task.id || job.status === 'stopped') return;
        await this.settleTask(job, task);
        if (job.status === 'running' && !job.current) await this.advance(job);
      }).catch((e: unknown) => log.error('task update handling failed', { error: String(e) })),
    );
  }

  /** Called when a workflow run stops running (see WorkflowRunner.onEnd). */
  onRunEnd(run: WorkflowRun): void {
    if (!run.jobId) return;
    this.track(
      this.withJob(run.jobId, async (job) => {
        if (job.current?.runId !== run.id || job.status === 'stopped') return;
        const view = await this.rowRun(run.id);
        if (!view || view.run.status === 'running') return; // continued in the meantime
        await this.settleRun(job, view);
        if (job.status === 'running' && !job.current) await this.advance(job);
      }).catch((e: unknown) => log.error('row run handling failed', { error: String(e) })),
    );
  }

  /** For tests: waits until all queued work has finished. */
  async idle(): Promise<void> {
    while (this.pendingWork.size) await Promise.allSettled([...this.pendingWork]);
  }

  /* ------------------------------------------------------------ */
  /* Internals                                                      */
  /* ------------------------------------------------------------ */

  private track<T>(p: Promise<T>): void {
    const tracked = p.catch((e: unknown) => log.error('job work failed', { error: String(e) }));
    this.pendingWork.add(tracked);
    void tracked.finally(() => this.pendingWork.delete(tracked));
  }

  /** Serialises all work on one job; loads it, runs fn, saves it. */
  private withJob(id: string, fn: (job: JobRecord) => Promise<void>): Promise<JobRecord> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(async () => {
      const job = await this.get(id);
      try {
        await fn(job);
      } finally {
        await this.save(job);
      }
      return job;
    });
    const settled = run.catch(() => undefined);
    this.locks.set(id, settled);
    void settled.finally(() => {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    });
    return run;
  }

  private async prepare(id: string): Promise<void> {
    const ctrl = new AbortController();
    this.preparing.set(id, ctrl);
    try {
      const job = await this.get(id);
      const tpl = await this.d.tasks.prepareTemplate({
        instruction: job.config.instruction,
        inputs: inputColumns(job.config.columns).map((c) => c.variable),
        outputs: outputColumns(job.config.columns).map((c) => c.variable),
        ...(job.config.tabId !== undefined && { tabId: job.config.tabId }),
        signal: ctrl.signal,
      });
      const settings = await this.d.getSettings();
      await this.withJob(id, async (j) => {
        if (j.status !== 'preparing') return;
        j.spec = tpl.spec;
        j.plan = tpl.plan;
        this.addLog(j, `Plan for every row:\n${outlinePlan(tpl.plan.steps)}`);
        if (settings.executionMode === 'autonomous') await this.beginRunning(j);
        else j.status = 'awaiting_plan_approval';
      });
    } catch (e) {
      await this.withJob(id, async (j) => {
        if (j.status !== 'preparing') return;
        const msg = e instanceof Error ? e.message : String(e);
        j.status = e instanceof AgentError && ['MODEL_ERROR', 'PROVIDER_NOT_CONFIGURED'].includes(e.code) ? 'paused' : 'failed';
        j.error = `Planning failed: ${msg}`;
        this.addLog(j, j.error);
      });
    } finally {
      this.preparing.delete(id);
    }
  }

  private async beginRunning(job: JobRecord): Promise<void> {
    job.status = 'running';
    const source = await this.d.openSource(job.config.source);
    const writes: CellWrite[] = [];
    const statusCol = job.config.statusColumn;
    try {
      const headerRow = await this.checkColumns(job, source, true);
      if (!(headerRow[statusCol - 1] ?? '').trim()) writes.push({ row: job.config.headerRow, col: statusCol, value: STATUS_HEADER });
      for (const [row, st] of Object.entries(job.rows)) {
        if (st.outcome === 'skipped' && st.note?.startsWith('duplicate')) writes.push({ row: Number(row), col: statusCol, value: `skipped: ${st.note}` });
      }
      if (writes.length) await this.writeCells(job, source, writes, 'status', true);
      delete job.setupPending;
    } catch (e) {
      job.setupPending = true;
      this.pauseWithError(job, e);
      return;
    }
    await this.advance(job);
  }

  /** Starts the next row. Returns when the row is waiting for a task or the user, or the job ended. */
  private async advance(job: JobRecord): Promise<void> {
    let source: TableSource;
    try {
      source = await this.d.openSource(job.config.source);
    } catch (e) {
      this.pauseWithError(job, e);
      return;
    }
    while (job.status === 'running' && !job.current) {
      if (job.cursor >= job.queue.length) {
        job.status = 'completed';
        const s = job.stats;
        this.addLog(job, `Finished: ${s.done} done, ${s.review} need review, ${s.errors} failed, ${s.skipped} skipped, ${s.duplicates} duplicate(s).`);
        return;
      }
      const row = job.queue[job.cursor]!;
      let values: string[];
      try {
        // Inputs are read by column index, so the mapping is confirmed with the row as well as before writing.
        values = await this.checkedRow(job, source, row);
      } catch (e) {
        this.pauseWithError(job, e);
        return;
      }
      const cfg = job.config;
      if (!cfg.reprocess && isProcessedStatus(values[cfg.statusColumn - 1] ?? '')) {
        job.rows[row] = { outcome: 'skipped', note: 'already handled (status changed since the job started)', at: this.now() };
        job.stats.skipped++;
        this.nextRow(job);
        continue;
      }
      const inputs = rowInputs(cfg.columns, values);
      const linkedIn = this.linkedInUrl(cfg, values);
      try {
        await this.writeStatus(job, row, 'processing', source, true);
      } catch (e) {
        this.pauseWithError(job, e);
        return;
      }
      job.rows[row] = { outcome: 'running', at: this.now() };

      if (cfg.mode === 'manual' || linkedIn !== undefined) {
        await this.openManual(job, row, values, inputs, linkedIn);
        return;
      }
      if (await this.repeatRow(job, row, inputs)) return;
      await this.startAgent(job, row, inputs);
      return;
    }
  }

  /** Hands a row to the agent with the job's approved plan. */
  private async startAgent(job: JobRecord, row: number, given?: Record<string, string>): Promise<void> {
    const cfg = job.config;
    const label = `Row ${row}`;
    try {
      const inputs = given ?? rowInputs(cfg.columns, await (await this.d.openSource(cfg.source)).readRow(row, job.lastCol));
      const task = await this.d.tasks.startPrepared({
        instruction: `${fillTemplate(cfg.instruction, Object.fromEntries(Object.keys(inputs).map((k) => [k, `{{${k}}}`])))} (${label})`,
        spec: job.spec!,
        plan: job.plan!,
        variables: { ...inputs, row_number: row },
        ...(cfg.tabId !== undefined && { tabId: cfg.tabId }),
        jobId: job.id,
        rowLabel: label,
      });
      job.current = { row, taskId: task.id };
      job.rows[row] = { outcome: 'running', taskId: task.id, at: this.now() };
      this.addLog(job, 'Agent started.', row);
    } catch (e) {
      job.rows[row] = { outcome: 'pending' };
      await this.writeStatus(job, row, '').catch(() => undefined);
      this.pauseWithError(job, e);
    }
  }

  private async openManual(job: JobRecord, row: number, values: string[], inputs: Record<string, string>, linkedIn: string | undefined): Promise<void> {
    const cfg = job.config;
    const rawUrl = linkedIn ?? (cfg.urlColumn ? values[cfg.urlColumn - 1] : undefined);
    const url = rawUrl ? normalizeNavigableUrl(rawUrl) ?? undefined : undefined;
    // Manual-only (LinkedIn) is decided on the URL that would be opened, whatever column it came from.
    const manualOnly = linkedIn !== undefined || isManualOnlyDomain(url);
    const entry: ManualEntry = {
      row,
      reason: manualOnly ? 'linkedin' : 'manual_mode',
      inputs: inputColumns(cfg.columns).map((c) => ({ header: c.header, value: inputs[c.variable] ?? '' })),
      fields: outputColumns(cfg.columns).map((c) => ({ variable: c.variable, header: c.header, current: values[c.index - 1] ?? '' })),
    };
    if (url) {
      entry.url = url;
      if (!manualOnly) {
        // Opening a non-LinkedIn page is the only automated step; reading it is left to the user.
        const res = await this.d.executeAction({ type: 'navigate', url, ...(cfg.tabId !== undefined && { tabId: cfg.tabId }) });
        if (!res.success) entry.openError = res.error?.message ?? 'Could not open the page.';
      }
      // LinkedIn: no navigation, tab or script. The side panel shows `url` as a link the user clicks themselves.
    }
    job.current = { row, manual: entry };
    job.status = 'awaiting_user';
    this.addLog(job, manualOnly ? 'LinkedIn row: not opened automatically (manual-only). Open the profile link yourself, then enter the values.' : 'Waiting for you to enter the values.', row);
  }

  /** Applies a task's final state to the job (row result, or mirrored waiting/paused state). */
  private async settleTask(job: JobRecord, task: TaskRecord): Promise<void> {
    const row = job.current?.row;
    if (row === undefined) return;
    switch (task.status) {
      case 'completed':
        this.compile(job, row, task);
        await this.finishRow(job, row, task.variables, false);
        break;
      case 'failed':
      case 'safety_violation':
        await this.failRow(job, row, task.error ?? 'The agent failed.');
        break;
      case 'stopped':
        job.rows[row] = { outcome: 'pending', taskId: task.id, note: 'task stopped by user' };
        await this.writeStatus(job, row, 'stopped').catch(() => undefined);
        this.addLog(job, 'The row’s task was stopped. Resume the job to continue with the next row, or stop the job.', row);
        this.nextRow(job);
        job.status = 'paused';
        break;
      case 'paused':
        if (job.status !== 'paused') {
          job.status = 'paused';
          job.error = task.error ?? 'The row’s task is paused.';
        }
        break;
      case 'awaiting_user':
      case 'awaiting_plan_approval':
        job.status = 'awaiting_user';
        break;
      default:
        if (job.status === 'awaiting_user') job.status = 'running';
    }
  }

  /* ---------------- Repeating a compiled row (PERF-12) ---------------- */

  private async rowRun(id: string): Promise<{ run: WorkflowRun; checkpoints: WorkflowCheckpoint[] } | undefined> {
    return this.d.rows?.get(id).catch(() => undefined);
  }

  /** Compiles the row the agent just finished, when the owner opted in. Never fails the row. */
  private compile(job: JobRecord, row: number, task: TaskRecord): void {
    const cfg = job.config;
    if (!cfg.repeatSteps || !this.d.rows || job.compiled || (job.compileAttempts ?? 0) >= MAX_COMPILE_ATTEMPTS) return;
    job.compileAttempts = (job.compileAttempts ?? 0) + 1;
    const refuse = (why: string) => {
      const more = job.compileAttempts! < MAX_COMPILE_ATTEMPTS;
      this.addLog(job, `Steps not repeated: ${why} ${more ? 'The agent does the next row.' : 'The agent does the remaining rows.'}`, row);
    };
    if (outputColumns(cfg.columns).length) {
      job.compileAttempts = MAX_COMPILE_ATTEMPTS;
      return refuse('output columns need the agent to read the page.');
    }
    if (cfg.tabId === undefined) return refuse('the job has no fixed tab.');
    const inputs = Object.fromEntries(inputColumns(cfg.columns).map((c) => [c.variable, String(task.variables[c.variable] ?? '')]));
    try {
      const r = compileRow(task, { instruction: cfg.instruction, used: templateVariables(cfg.instruction), inputs }, this.now());
      if (!r.ok) return refuse(r.refused);
      job.compiled = r.compiled;
      this.addLog(job, `The other rows repeat these ${r.compiled.definition.steps.length} step(s) without the AI: ${r.compiled.definition.steps.map((s) => (s.type === 'action' ? describeStep(s.action) : s.id)).join('; ')}. Approvals still apply.`, row);
    } catch (e) {
      refuse(e instanceof Error ? e.message : String(e));
    }
  }

  /** Starts the compiled steps for a row. False: the agent takes the row. */
  private async repeatRow(job: JobRecord, row: number, inputs: Record<string, string>): Promise<boolean> {
    const c = job.compiled;
    const tabId = job.config.tabId;
    if (!c || !this.d.rows || tabId === undefined) return false;
    if (c.variables.some((v) => !inputs[v]?.trim())) return false; // a blank value: what to do with it is not in the steps
    if (!withinDomains(await this.d.tabUrl?.(tabId).catch(() => undefined), c.definition.allowedDomains)) return false;
    const id = newId('wfr_');
    // Saved before anything runs, so a restart finds the run (or its absence) and never does the row twice.
    job.current = { row, runId: id };
    await this.save(job);
    try {
      await this.d.rows.startRow({ id, jobId: job.id, definition: c.definition, inputs: Object.fromEntries(c.variables.map((v) => [v, inputs[v]!])), tabId });
      this.addLog(job, 'Repeating the steps without the AI.', row);
    } catch (e) {
      delete job.current;
      job.rows[row] = { outcome: 'pending' };
      await this.writeStatus(job, row, '').catch(() => undefined);
      this.pauseWithError(job, e);
    }
    return true;
  }

  private async settleRun(job: JobRecord, view: { run: WorkflowRun; checkpoints: WorkflowCheckpoint[] }): Promise<void> {
    const { run, checkpoints } = view;
    const row = job.current!.row;
    if (run.status === 'completed') {
      if (job.status === 'awaiting_user') job.status = 'running';
      delete job.error;
      await this.finishRow(job, row, {}, false);
      if (!job.current) {
        if (job.rows[row]) job.rows[row]!.repeated = true;
        await this.d.rows!.remove(run.id).catch(() => undefined); // the row's values are not kept twice
      }
      return;
    }
    if (run.status === 'stopped') {
      job.rows[row] = { outcome: 'pending', note: 'steps stopped by user' };
      await this.writeStatus(job, row, 'stopped').catch(() => undefined);
      this.addLog(job, 'The row’s steps were stopped. Resume the job to continue with the next row, or stop the job.', row);
      this.nextRow(job);
      job.status = 'paused';
      return;
    }
    if (run.status === 'failed') {
      delete job.compiled;
      await this.failRow(job, row, run.error ?? 'The repeated steps failed.');
      return;
    }
    if (run.pending) {
      job.status = 'awaiting_user';
      job.error = `Row ${row}: ${run.pending.message} Decide in the Workflows tab.`;
      this.addLog(job, run.pending.message, row);
      return;
    }
    if (job.status === 'paused') return; // paused by the owner
    const last = checkpoints.at(-1);
    const why = last?.state === 'failed' ? last.error?.code : undefined;
    if (why && PAGE_MISMATCH.has(why) && !actedOnce(checkpoints)) {
      this.addLog(job, `The page does not match the saved steps (${run.error ?? why}) Nothing that cannot be repeated was done, so the agent takes this row.`, row);
      delete job.compiled;
      delete job.current;
      await this.d.rows!.stop(run.id).catch(() => undefined);
      await this.d.rows!.remove(run.id).catch(() => undefined);
      await this.startAgent(job, row);
      return;
    }
    job.status = 'paused';
    job.error = `Row ${row}: ${run.error ?? 'The repeated steps are paused.'}`;
    this.addLog(job, job.error, row);
  }

  private async finishRow(job: JobRecord, row: number, values: Record<string, unknown>, manual: boolean): Promise<void> {
    try {
      const source = await this.d.openSource(job.config.source);
      const before = await this.checkedRow(job, source, row);
      const plan = planOutputs(job.config.columns, values, before, job.config.overwrite);
      const writes = plan.writes.map((w) => ({ row, col: w.col, value: w.value }));
      if (writes.length) {
        await this.writeCells(job, source, writes, 'outputs', true);
        // Read back: the row only counts as done if the table really holds the values.
        const after = await source.readRow(row, job.lastCol);
        const wrong = plan.writes.filter((w) => (after[w.col - 1] ?? '') !== w.value).map((w) => w.header);
        if (wrong.length) throw new AgentError('DATA_SOURCE_ERROR', `Written values could not be confirmed for ${wrong.join(', ')}.`);
      }
      const st = rowStatusText(plan, manual);
      await this.writeStatus(job, row, st.text, source, true);
      if (job.current?.manualValues) delete job.current.manualValues;
      job.rows[row] = { outcome: st.outcome === 'review' ? 'review' : manual ? 'manual' : 'done', ...(job.current?.taskId && { taskId: job.current.taskId }), note: st.text, at: this.now() };
      if (st.outcome === 'review') job.stats.review++;
      else job.stats.done++;
      job.consecutiveErrors = 0;
      this.addLog(job, `${st.text}${writes.length ? ` (${writes.length} cell(s) written and verified)` : ''}.`, row);
      this.nextRow(job);
    } catch (e) {
      if (e instanceof AgentError && (e.code === 'AUTH_REQUIRED' || e.code === 'COLUMNS_CHANGED')) {
        // Keep the row current so Resume writes the results once Google is reconnected or the columns are confirmed.
        if (manual && job.current?.manual) job.current.manualValues = values as Record<string, string>;
        this.pauseWithError(job, e);
        return;
      }
      await this.failRow(job, row, e instanceof Error ? e.message : String(e));
    }
  }

  private async failRow(job: JobRecord, row: number, message: string): Promise<void> {
    await this.writeStatus(job, row, `error: ${message.slice(0, 200)}`).catch(() => undefined);
    job.rows[row] = { outcome: 'error', ...(job.current?.taskId && { taskId: job.current.taskId }), note: message.slice(0, 500), at: this.now() };
    job.stats.errors++;
    job.consecutiveErrors++;
    this.addLog(job, `Failed: ${message}`, row);
    this.nextRow(job);
    if (job.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      job.status = 'paused';
      job.error = `${MAX_CONSECUTIVE_ERRORS} rows in a row failed (last: ${message.slice(0, 200)}). Check the setup, then Resume.`;
      this.addLog(job, job.error);
    }
  }

  private nextRow(job: JobRecord): void {
    delete job.current;
    job.cursor++;
  }

  private pauseWithError(job: JobRecord, e: unknown): void {
    job.status = 'paused';
    job.error = e instanceof Error ? e.message : String(e);
    this.addLog(job, `Paused: ${job.error}`);
  }

  private async writeStatus(job: JobRecord, row: number, text: string, source?: TableSource, verified = false): Promise<void> {
    const s = source ?? (await this.d.openSource(job.config.source));
    await this.writeCells(job, s, [{ row, col: job.config.statusColumn, value: text }], 'status', verified);
  }

  /**
   * Re-reads the header row and compares it with the job's column snapshot.
   * Throws COLUMNS_CHANGED (and records `job.columnDrift`) when a used column
   * moved, was renamed or disappeared. Returns the current header row.
   */
  private async checkColumns(job: JobRecord, source: TableSource, allowBlankStatus = false): Promise<string[]> {
    return this.checkHeader(job, await source.readRow(job.config.headerRow, MAX_TABLE_COLS), allowBlankStatus);
  }

  /** One row, after the columns are checked: in one request with the header row where the source can do that. */
  private async checkedRow(job: JobRecord, source: TableSource, row: number): Promise<string[]> {
    try {
      const both = await source.readRows?.([{ row: job.config.headerRow, lastCol: MAX_TABLE_COLS }, { row, lastCol: job.lastCol }]);
      if (both) {
        this.checkHeader(job, both[0]!);
        return both[1]!;
      }
    } catch (e) {
      // A row outside the sheet makes the whole request fail (400): read them one by one, so the columns are still checked first.
      if (!(e instanceof AgentError) || e.details?.status !== 400) throw e;
    }
    await this.checkColumns(job, source);
    return source.readRow(row, job.lastCol);
  }

  private checkHeader(job: JobRecord, current: string[], allowBlankStatus = false): string[] {
    const drift = detectColumnDrift(job.headers, jobBindings(job), current, { lastCol: job.lastCol, allowBlankStatus, now: this.now() });
    if (!drift) {
      delete job.columnDrift;
      return current;
    }
    job.columnDrift = drift;
    throw new AgentError('COLUMNS_CHANGED', describeDrift(drift), false, { entries: drift.entries.length });
  }

  /**
   * Every write is audited (location and size, never the values). Unless the
   * caller has just checked them (`verified`), the columns are checked first.
   */
  private async writeCells(job: JobRecord, source: TableSource, cells: CellWrite[], kind: 'status' | 'outputs', verified = false): Promise<void> {
    const entry: AuditEntry = {
      timestamp: this.now(),
      executionId: newId('exec_'),
      initiator: 'workflow',
      actionType: 'tableWrite',
      action: { job: job.id, source: describeSource(source.ref), kind, cells: cells.length, rows: [...new Set(cells.map((c) => c.row))].slice(0, 20) },
      ...(source.ref.kind === 'sheets' && { origin: 'https://docs.google.com' }),
      risk: 'low',
      outcome: 'success',
      targetSummary: `${kind === 'status' ? 'Status' : 'Results'} → ${describeSource(source.ref)}`,
    };
    try {
      if (!verified) await this.checkColumns(job, source);
      await source.write(cells);
    } catch (e) {
      entry.outcome = e instanceof AgentError && e.code === 'COLUMNS_CHANGED' ? 'blocked' : 'failure';
      entry.errorCode = e instanceof AgentError ? e.code : 'INTERNAL';
      await this.d.audit(entry).catch(() => undefined);
      throw e;
    }
    await this.d.audit(entry).catch(() => undefined);
  }

  private linkedInUrl(cfg: JobConfig, values: string[]): string | undefined {
    if (cfg.urlColumn && isLinkedInUrl(values[cfg.urlColumn - 1] ?? '')) return values[cfg.urlColumn - 1]!.trim();
    // A scheme-less page cell (`linkedin.com/in/…`) would be opened as https: it is LinkedIn too.
    if (cfg.urlColumn && isManualOnlyDomain(normalizeNavigableUrl(values[cfg.urlColumn - 1] ?? '') ?? undefined)) return values[cfg.urlColumn - 1]!.trim();
    for (const c of inputColumns(cfg.columns)) {
      const v = values[c.index - 1] ?? '';
      if (isLinkedInUrl(v)) return v.trim();
    }
    return undefined;
  }

  private resolveStatusColumn(cfg: JobConfig, headers: string[]): { col: number; isNew: boolean } {
    if (cfg.statusColumn !== 'new') return { col: cfg.statusColumn, isNew: false };
    const existing = headers.findIndex((h) => h.trim().toLowerCase() === STATUS_HEADER.toLowerCase());
    if (existing >= 0) return { col: existing + 1, isNew: false };
    const used = Math.max(headers.length, ...cfg.columns.map((c) => c.index));
    if (used + 1 > MAX_TABLE_COLS) throw new AgentError('INVALID_ACTION', 'No room for a status column; choose an existing column.');
    return { col: used + 1, isNew: true };
  }

  /** Validates the configuration against the table; returns its headers. */
  private validate(cfg: JobConfig, rows: string[][]): string[] {
    if (!Number.isInteger(cfg.headerRow) || cfg.headerRow < 1 || cfg.headerRow > rows.length) throw new AgentError('INVALID_ACTION', 'The header row is outside the table.');
    const width = Math.min(MAX_TABLE_COLS, Math.max(...rows.slice(0, 200).map((r) => r.length), 1));
    const headers = pad(rows[cfg.headerRow - 1], width).map((h) => h.trim());
    const inputs = inputColumns(cfg.columns);
    const outputs = outputColumns(cfg.columns);
    if (!inputs.length) throw new AgentError('INVALID_ACTION', 'Choose at least one input column.');
    if (cfg.mode === 'manual' && !outputs.length) throw new AgentError('INVALID_ACTION', 'Manual review needs at least one output column to fill in.');
    const names = new Set<string>();
    const cols = new Set<number>();
    for (const c of [...inputs, ...outputs]) {
      if (!Number.isInteger(c.index) || c.index < 1 || c.index > MAX_TABLE_COLS) throw new AgentError('INVALID_ACTION', `Invalid column ${c.index}.`);
      if (!VAR.test(c.variable)) throw new AgentError('INVALID_ACTION', `"${c.variable}" is not a valid variable name (letters, digits, underscores).`);
      if (names.has(c.variable)) throw new AgentError('INVALID_ACTION', `Variable "${c.variable}" is used twice.`);
      if (cols.has(c.index)) throw new AgentError('INVALID_ACTION', `Column ${c.index} has two roles.`);
      if (c.variable === 'row_number') throw new AgentError('INVALID_ACTION', '"row_number" is reserved.');
      names.add(c.variable);
      cols.add(c.index);
    }
    if (typeof cfg.statusColumn === 'number') {
      if (!Number.isInteger(cfg.statusColumn) || cfg.statusColumn < 1 || cfg.statusColumn > MAX_TABLE_COLS) throw new AgentError('INVALID_ACTION', 'Invalid status column.');
      if (cols.has(cfg.statusColumn)) throw new AgentError('INVALID_ACTION', 'The status column cannot also be an input or output column.');
    }
    if (cfg.mode === 'agent') {
      const instr = cfg.instruction.trim();
      if (!instr) throw new AgentError('INVALID_ACTION', 'Write the instruction to run for each row.');
      if (instr.length > 4_000) throw new AgentError('INVALID_ACTION', 'The instruction is too long (max 4000 characters).');
      const unknown = templateVariables(instr).filter((v) => !inputs.some((c) => c.variable === v));
      if (unknown.length) throw new AgentError('INVALID_ACTION', `{{${unknown[0]}}} is not an input column.`);
    }
    if (cfg.maxRows !== undefined && (!Number.isInteger(cfg.maxRows) || cfg.maxRows < 1)) throw new AgentError('INVALID_ACTION', 'Max rows must be a positive number.');
    return headers;
  }

  private addLog(job: JobRecord, text: string, row?: number): void {
    job.log.push({ at: this.now(), text, ...(row !== undefined && { row }) });
  }

  private async save(job: JobRecord): Promise<void> {
    job.updatedAt = this.now();
    await this.d.repo.put(job);
    this.d.emit(structuredClone(job));
  }
}
