/**
 * Workflow checkpoints and restart reconciliation (issue #19). Pure rules;
 * storage is in ./WorkflowRunRepository.ts.
 *
 * Invariants:
 *  - intent before effect: a step's `intent` checkpoint is persisted before
 *    its side effect starts, and its outcome after;
 *  - at most one step of a run is in flight;
 *  - a step whose latest record is `completed` or `skipped` is never run again
 *    (resume skips it);
 *  - after a restart, a step with an intent and no outcome is either safe to
 *    repeat (declared idempotent) or `uncertain`, which pauses the run until a
 *    person decides. Nothing is re-executed silently;
 *  - reconciliation is idempotent: running it twice changes nothing more.
 */
import { AgentError } from '../shared/types/results';
import type { WorkflowCheckpoint, WorkflowCheckpointState, WorkflowRun } from './types';

export const MAX_RUN_LOG_ENTRIES = 300;
const TERMINAL: readonly WorkflowRun['status'][] = ['completed', 'failed', 'stopped'];
const SETTLED: readonly WorkflowCheckpointState[] = ['completed', 'skipped'];

export interface StepRef {
  stepPath: readonly string[];
  /** Index of each enclosing forEach, outermost first ([] outside loops). */
  iterations?: readonly number[];
}

export const stepKey = (s: StepRef): string => `${s.stepPath.join('/')}#${(s.iterations ?? []).join('.')}`;
export const checkpointId = (runId: string, seq: number): string => `${runId}:${String(seq).padStart(8, '0')}`;

export function isTerminal(run: WorkflowRun): boolean {
  return TERMINAL.includes(run.status);
}

/** Latest checkpoint per step, in sequence order. */
export function latestByStep(cps: readonly WorkflowCheckpoint[]): Map<string, WorkflowCheckpoint> {
  const m = new Map<string, WorkflowCheckpoint>();
  for (const cp of [...cps].sort((a, b) => a.seq - b.seq)) m.set(stepKey(cp), cp);
  return m;
}

/** Steps that must not run again: their latest record says they happened (or were skipped by a person). */
export function settledSteps(cps: readonly WorkflowCheckpoint[]): Set<string> {
  const out = new Set<string>();
  for (const [k, cp] of latestByStep(cps)) if (SETTLED.includes(cp.state)) out.add(k);
  return out;
}

export function inFlight(cps: readonly WorkflowCheckpoint[]): WorkflowCheckpoint[] {
  return [...latestByStep(cps).values()].filter((cp) => cp.state === 'intent');
}

function nextSeq(cps: readonly WorkflowCheckpoint[]): number {
  return cps.reduce((m, c) => Math.max(m, c.seq), 0) + 1;
}

function record(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], from: StepRef & { idempotent: boolean; attempt: number }, state: WorkflowCheckpointState, now: number, extra: Partial<WorkflowCheckpoint> = {}): WorkflowCheckpoint {
  const seq = nextSeq(cps);
  return {
    id: checkpointId(run.id, seq),
    taskId: run.id,
    kind: 'workflow-step',
    runId: run.id,
    seq,
    stepPath: [...from.stepPath],
    iterations: [...(from.iterations ?? [])],
    attempt: from.attempt,
    state,
    idempotent: from.idempotent,
    at: now,
    ...extra,
  };
}

function log(run: WorkflowRun, now: number, stepId: string, level: 'info' | 'warn' | 'error', message: string): void {
  run.log.push({ at: now, stepId, level, message });
  if (run.log.length > MAX_RUN_LOG_ENTRIES) run.log.splice(0, run.log.length - MAX_RUN_LOG_ENTRIES);
}

const lastId = (s: StepRef): string => s.stepPath[s.stepPath.length - 1] ?? '';

/** Changes to persist together, in one transaction. */
export interface RunUpdate {
  run: WorkflowRun;
  checkpoints: WorkflowCheckpoint[];
}

/**
 * Records the intent to run a step. Must be persisted before the step's side
 * effect starts. Refuses a step that already happened, a second step while one
 * is in flight, and any step while the run is not running or awaits a person.
 */
export function beginStep(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], step: StepRef & { idempotent: boolean; baseline?: Record<string, number> }, now: number): RunUpdate {
  if (run.status !== 'running') throw new AgentError('INVALID_STATE', `Run ${run.id} is ${run.status}; steps can only start while it is running.`, false);
  if (run.pending) throw new AgentError('INVALID_STATE', 'This run is waiting for a person to resolve an uncertain step.', false);
  const open = inFlight(cps);
  if (open.length) throw new AgentError('INVALID_STATE', `Step ${stepKey(open[0]!)} is still in progress.`, false);
  const key = stepKey(step);
  const prev = latestByStep(cps).get(key);
  if (prev && SETTLED.includes(prev.state)) throw new AgentError('INVALID_STATE', `Step ${key} already ran; it is never repeated.`, false);
  if (prev && prev.state === 'uncertain') throw new AgentError('INVALID_STATE', `Step ${key} has an unresolved outcome.`, false);
  const attempts = cps.filter((c) => stepKey(c) === key && c.state === 'intent').length;
  const { baseline, ...ref } = step;
  const cp = record(run, cps, { ...ref, attempt: attempts + 1 }, 'intent', now, baseline && Object.keys(baseline).length ? { baseline: { ...baseline } } : {});
  const next: WorkflowRun = { ...run, log: [...run.log], cursor: { stepPath: [...step.stepPath], iterations: [...(step.iterations ?? [])] }, updatedAt: now };
  return { run: next, checkpoints: [cp] };
}

/** Records a step's outcome. Only the step currently in flight can finish. */
export function finishStep(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], step: StepRef, outcome: { ok: true; output?: unknown } | { ok: false; error: { code: string; message: string } }, now: number): RunUpdate {
  const intent = latestByStep(cps).get(stepKey(step));
  if (!intent || intent.state !== 'intent') throw new AgentError('INVALID_STATE', `Step ${stepKey(step)} is not in progress.`, false);
  const extra: Partial<WorkflowCheckpoint> = outcome.ok ? (outcome.output === undefined ? {} : { output: structuredClone(outcome.output) }) : { error: { ...outcome.error } };
  const cp = record(run, cps, intent, outcome.ok ? 'completed' : 'failed', now, extra);
  const next: WorkflowRun = { ...run, log: [...run.log], updatedAt: now };
  if (!outcome.ok) log(next, now, lastId(step), 'warn', `Step failed: ${outcome.error.message}`);
  return { run: next, checkpoints: [cp] };
}

/**
 * Records that a step's side effect may or may not have happened (a timeout
 * after dispatch, an unverified change, an agent step that ended early). The
 * run pauses with `pending` set, and only a person can settle it.
 */
export function finishUncertain(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], step: StepRef, error: { code: string; message: string }, message: string, now: number): RunUpdate {
  const intent = latestByStep(cps).get(stepKey(step));
  if (!intent || intent.state !== 'intent') throw new AgentError('INVALID_STATE', `Step ${stepKey(step)} is not in progress.`, false);
  const cp = record(run, cps, intent, 'uncertain', now, { error: { ...error } });
  const next: WorkflowRun = { ...run, log: [...run.log], status: 'paused', updatedAt: now, error: message };
  next.pending = { kind: 'uncertain_step', stepPath: [...intent.stepPath], iterations: [...intent.iterations], checkpointId: cp.id, message };
  log(next, now, lastId(step), 'warn', message);
  return { run: next, checkpoints: [cp] };
}

/** A `pauseForUser` step: its intent is recorded and the run waits for the person to continue. */
export function awaitUser(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], step: StepRef, message: string, now: number): RunUpdate {
  const begun = beginStep(run, cps, { ...step, idempotent: true }, now);
  const intent = begun.checkpoints[0]!;
  const next: WorkflowRun = { ...begun.run, status: 'paused' };
  next.pending = { kind: 'user_step', stepPath: [...intent.stepPath], iterations: [...intent.iterations], checkpointId: intent.id, message };
  log(next, now, lastId(step), 'info', `Waiting for you: ${message}`);
  return { run: next, checkpoints: begun.checkpoints };
}

/** The person finished a `pauseForUser` step: it is completed and the run continues. */
export function continueAfterUser(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], now: number): RunUpdate {
  const p = run.pending;
  if (!p || p.kind !== 'user_step') throw new AgentError('INVALID_STATE', 'This run is not waiting for you to continue.', false);
  const latest = latestByStep(cps).get(stepKey(p));
  if (!latest || latest.id !== p.checkpointId || latest.state !== 'intent') throw new AgentError('INVALID_STATE', 'The step changed since the run paused.', false);
  const cp = record(run, cps, latest, 'completed', now, { resolvedBy: 'user' });
  const next: WorkflowRun = { ...run, log: [...run.log], status: 'running', updatedAt: now };
  delete next.pending;
  delete next.error;
  log(next, now, lastId(p), 'info', 'You continued the run.');
  return { run: next, checkpoints: [cp] };
}

export interface Reconciliation extends RunUpdate {
  /** Whether anything changed (false when the run was already consistent). */
  changed: boolean;
}

/**
 * Called once per run when the service worker starts. A run that was running
 * is paused (never restarted on its own). Each unresolved intent becomes
 * `abandoned` when the step is idempotent (resume repeats it) or `uncertain`
 * otherwise, which sets `pending` so only a person can continue.
 */
export function reconcileRun(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], now: number): Reconciliation {
  const next: WorkflowRun = { ...run, log: [...run.log] };
  const written: WorkflowCheckpoint[] = [];
  let changed = false;
  // A pauseForUser step simply asks again on resume.
  if (next.pending?.kind === 'user_step') {
    delete next.pending;
    changed = true;
  }
  for (const intent of inFlight(cps)) {
    const all = [...cps, ...written];
    if (intent.idempotent) {
      written.push(record(run, all, intent, 'abandoned', now, { resolvedBy: 'restart' }));
      log(next, now, lastId(intent), 'info', 'Interrupted while running; the step is idempotent and will run again on resume.');
    } else {
      const cp = record(run, all, intent, 'uncertain', now, { resolvedBy: 'restart' });
      written.push(cp);
      log(next, now, lastId(intent), 'warn', 'Interrupted while running; it may or may not have happened.');
      // The first uncertain step blocks the run; with the one-in-flight rule there is at most one.
      if (!next.pending && !isTerminal(next)) {
        next.pending = {
          kind: 'uncertain_step',
          stepPath: [...intent.stepPath],
          iterations: [...intent.iterations],
          checkpointId: cp.id,
          message: `Step "${lastId(intent)}" was in progress when the browser restarted the extension, so it may or may not have happened. Check the page, then mark it done, repeat it, or stop the run.`,
        };
      }
    }
    changed = true;
  }
  if (next.status === 'running' || next.status === 'queued') {
    next.status = 'paused';
    next.error = 'Interrupted: the browser restarted the extension’s background worker. Press Resume to continue.';
    changed = true;
  }
  if (changed) next.updatedAt = now;
  return { run: changed ? next : run, checkpoints: written, changed };
}

/**
 * mark_done: it happened, never repeat it. repeat: run it again. stop: end the run. verify (PERF-12): read the page for
 * the step's expected result instead of repeating it; met settles the step as done, unmet asks again. Only for a step
 * with postconditions (the runner checks).
 */
export type UncertainDecision = 'mark_done' | 'repeat' | 'stop' | 'verify';

/** A person's decision about an uncertain step. Clears `pending`; the run stays paused until resumed. */
export function resolveUncertain(run: WorkflowRun, cps: readonly WorkflowCheckpoint[], decision: UncertainDecision, now: number): RunUpdate {
  const p = run.pending;
  if (!p || p.kind !== 'uncertain_step') throw new AgentError('INVALID_STATE', 'Nothing is waiting for a decision.', false);
  const latest = latestByStep(cps).get(stepKey(p));
  if (!latest || latest.id !== p.checkpointId || latest.state !== 'uncertain') {
    throw new AgentError('INVALID_STATE', 'The uncertain step changed since the question was asked.', false);
  }
  const next: WorkflowRun = { ...run, log: [...run.log], updatedAt: now };
  delete next.pending;
  const state: WorkflowCheckpointState = decision === 'mark_done' ? 'skipped' : 'abandoned';
  const cp = record(run, cps, latest, state, now, { resolvedBy: 'user', ...(decision === 'verify' && { verifyOnly: true as const }) });
  if (decision === 'stop') {
    next.status = 'stopped';
    log(next, now, lastId(p), 'info', 'Stopped by the user after an uncertain step.');
  } else {
    log(
      next,
      now,
      lastId(p),
      'info',
      decision === 'mark_done'
        ? 'The user confirmed the step already happened; it will not run again.'
        : decision === 'verify'
          ? "The user chose to check the page for the step's expected result; the step is not repeated."
          : 'The user chose to run the step again.',
    );
  }
  return { run: next, checkpoints: [cp] };
}

/** Resumes a paused run. Refused while a person still has to decide about an uncertain step. */
export function resumeRun(run: WorkflowRun, now: number): WorkflowRun {
  if (run.pending) throw new AgentError('INVALID_STATE', run.pending.message, false);
  if (run.status !== 'paused') throw new AgentError('INVALID_STATE', `Run ${run.id} is ${run.status}, not paused.`, false);
  const next: WorkflowRun = { ...run, log: [...run.log], status: 'running', updatedAt: now };
  delete next.error;
  return next;
}
