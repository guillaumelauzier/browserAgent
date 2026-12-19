/**
 * Persistence for workflow runs and their checkpoints (issue #19), in the
 * existing `checkpoints` object store (no schema migration): the run record is
 * stored as `run:${runId}` and each checkpoint as `${runId}:${seq}`, all with
 * `taskId = runId` so the store's `taskId` index returns a run's records.
 *
 * A run and the checkpoints written with it are committed in one transaction,
 * and checkpoints are added (never overwritten), so a restart sees either the
 * state before an update or the state after it.
 */
import { STORES, requestToPromise, transactionDone } from '../storage/indexeddb/db';
import { AgentError } from '../shared/types/results';
import { beginStep, finishStep, inFlight, isTerminal, reconcileRun, resolveUncertain, resumeRun, type RunUpdate, type StepRef, type UncertainDecision } from './checkpoints';
import type { StoredWorkflowRun, WorkflowCheckpoint, WorkflowRun } from './types';

export const runRecordId = (runId: string): string => `run:${runId}`;

export interface WorkflowRunRepository {
  getRun(runId: string): Promise<WorkflowRun | undefined>;
  listRuns(): Promise<WorkflowRun[]>;
  /** Checkpoints of a run, ascending by seq. */
  checkpoints(runId: string): Promise<WorkflowCheckpoint[]>;
  /** Saves the run and appends checkpoints atomically. Fails if a checkpoint id already exists. */
  commit(update: RunUpdate): Promise<void>;
  deleteRun(runId: string): Promise<void>;
}

function isRunRecord(v: unknown): v is StoredWorkflowRun {
  return typeof v === 'object' && v !== null && (v as StoredWorkflowRun).kind === 'workflow-run';
}
function isCheckpoint(v: unknown): v is WorkflowCheckpoint {
  return typeof v === 'object' && v !== null && (v as WorkflowCheckpoint).kind === 'workflow-step';
}

function checkUpdate(u: RunUpdate): void {
  for (const cp of u.checkpoints) {
    if (cp.runId !== u.run.id || cp.taskId !== u.run.id) throw new AgentError('INTERNAL', `Checkpoint ${cp.id} does not belong to run ${u.run.id}.`, false);
  }
}

const runRecord = (run: WorkflowRun): StoredWorkflowRun => ({ id: runRecordId(run.id), taskId: run.id, kind: 'workflow-run', run });

export class IndexedDbWorkflowRunRepository implements WorkflowRunRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}

  private async byRun(runId: string): Promise<unknown[]> {
    const db = await this.getDb();
    const idx = db.transaction(STORES.checkpoints, 'readonly').objectStore(STORES.checkpoints).index('taskId');
    return (await requestToPromise(idx.getAll(runId))) as unknown[];
  }

  async getRun(runId: string): Promise<WorkflowRun | undefined> {
    const db = await this.getDb();
    const rec = await requestToPromise(db.transaction(STORES.checkpoints, 'readonly').objectStore(STORES.checkpoints).get(runRecordId(runId)));
    return isRunRecord(rec) ? rec.run : undefined;
  }

  async listRuns(): Promise<WorkflowRun[]> {
    const db = await this.getDb();
    const range = IDBKeyRange.bound('run:', 'run:\uffff');
    const rows = (await requestToPromise(db.transaction(STORES.checkpoints, 'readonly').objectStore(STORES.checkpoints).getAll(range))) as unknown[];
    return rows.filter(isRunRecord).map((r) => r.run).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async checkpoints(runId: string): Promise<WorkflowCheckpoint[]> {
    return (await this.byRun(runId)).filter(isCheckpoint).sort((a, b) => a.seq - b.seq);
  }

  async commit(update: RunUpdate): Promise<void> {
    checkUpdate(update);
    const db = await this.getDb();
    const tx = db.transaction(STORES.checkpoints, 'readwrite');
    const store = tx.objectStore(STORES.checkpoints);
    store.put(structuredClone(runRecord(update.run)));
    // add: an existing checkpoint id aborts the whole transaction, run record included.
    for (const cp of update.checkpoints) store.add(structuredClone(cp));
    await transactionDone(tx);
  }

  async deleteRun(runId: string): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(STORES.checkpoints, 'readwrite');
    const store = tx.objectStore(STORES.checkpoints);
    const keys = await requestToPromise(store.index('taskId').getAllKeys(runId));
    for (const k of keys) store.delete(k);
    await transactionDone(tx);
  }
}

export class MemoryWorkflowRunRepository implements WorkflowRunRepository {
  readonly rows = new Map<string, StoredWorkflowRun | WorkflowCheckpoint>();

  async getRun(runId: string) {
    const r = this.rows.get(runRecordId(runId));
    return isRunRecord(r) ? structuredClone(r.run) : undefined;
  }
  async listRuns() {
    return [...this.rows.values()].filter(isRunRecord).map((r) => structuredClone(r.run)).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async checkpoints(runId: string) {
    return [...this.rows.values()].filter(isCheckpoint).filter((c) => c.runId === runId).sort((a, b) => a.seq - b.seq).map((c) => structuredClone(c));
  }
  async commit(update: RunUpdate) {
    checkUpdate(update);
    for (const cp of update.checkpoints) if (this.rows.has(cp.id)) throw new Error(`Checkpoint ${cp.id} already exists`);
    this.rows.set(runRecordId(update.run.id), structuredClone(runRecord(update.run)));
    for (const cp of update.checkpoints) this.rows.set(cp.id, structuredClone(cp));
  }
  async deleteRun(runId: string) {
    for (const [k, v] of this.rows) if (v.taskId === runId) this.rows.delete(k);
  }
}

/**
 * Applies the checkpoint rules against storage. A workflow engine calls
 * `begin` (and awaits it) before a step's side effect and `finish` after it,
 * and `reconcileAll` once when the service worker starts.
 *
 * Each call reads, decides and commits. Checkpoint ids are derived from the
 * next sequence number and added (never put), so two contexts racing on the
 * same run produce the same id and the second commit fails as a whole: the
 * check acts as optimistic concurrency control.
 */
export class WorkflowRunLedger {
  constructor(
    private readonly repo: WorkflowRunRepository,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(runId: string): Promise<{ run: WorkflowRun; cps: WorkflowCheckpoint[] }> {
    const run = await this.repo.getRun(runId);
    if (!run) throw new AgentError('NOT_FOUND', `Workflow run ${runId} not found.`, false);
    return { run, cps: await this.repo.checkpoints(runId) };
  }

  private async apply(u: RunUpdate): Promise<WorkflowRun> {
    await this.repo.commit(u);
    return u.run;
  }

  async create(run: WorkflowRun): Promise<WorkflowRun> {
    if (await this.repo.getRun(run.id)) throw new AgentError('INVALID_STATE', `Workflow run ${run.id} already exists.`, false);
    return this.apply({ run, checkpoints: [] });
  }

  async begin(runId: string, step: StepRef & { idempotent: boolean }): Promise<WorkflowRun> {
    const { run, cps } = await this.load(runId);
    return this.apply(beginStep(run, cps, step, this.now()));
  }

  async finish(runId: string, step: StepRef, outcome: Parameters<typeof finishStep>[3]): Promise<WorkflowRun> {
    const { run, cps } = await this.load(runId);
    return this.apply(finishStep(run, cps, step, outcome, this.now()));
  }

  async resolve(runId: string, decision: UncertainDecision): Promise<WorkflowRun> {
    const { run, cps } = await this.load(runId);
    return this.apply(resolveUncertain(run, cps, decision, this.now()));
  }

  async resume(runId: string): Promise<WorkflowRun> {
    const { run } = await this.load(runId);
    return this.apply({ run: resumeRun(run, this.now()), checkpoints: [] });
  }

  /** Service-worker start: reconciles every run that is not finished. Returns the ids that changed. */
  async reconcileAll(): Promise<string[]> {
    const changed: string[] = [];
    for (const run of await this.repo.listRuns()) {
      const cps = await this.repo.checkpoints(run.id);
      // Terminal runs are only touched if they somehow still hold an open intent.
      if (isTerminal(run) && inFlight(cps).length === 0) continue;
      const r = reconcileRun(run, cps, this.now());
      if (!r.changed) continue;
      await this.repo.commit(r);
      changed.push(run.id);
    }
    return changed;
  }
}
