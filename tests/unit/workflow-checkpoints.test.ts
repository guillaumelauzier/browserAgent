import { describe, expect, it } from 'vitest';
import { awaitUser, beginStep, continueAfterUser, finishStep, finishUncertain, inFlight, reconcileRun, resolveUncertain, resumeRun, settledSteps, stepKey, type RunUpdate } from '../../src/workflows/checkpoints';
import type { WorkflowCheckpoint, WorkflowRun } from '../../src/workflows/types';

const newRun = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 'run1',
  workflowId: 'lookup-orders',
  workflowVersion: 1,
  inputs: { orders: ['A-1', 'A-2'] },
  status: 'running',
  cursor: { stepPath: [] },
  startedAt: 1,
  updatedAt: 1,
  log: [],
  ...over,
});

/** Applies updates like a store would. */
class State {
  run: WorkflowRun;
  cps: WorkflowCheckpoint[] = [];
  constructor(run = newRun()) {
    this.run = run;
  }
  apply(u: RunUpdate) {
    this.run = u.run;
    this.cps.push(...u.checkpoints);
    return u;
  }
}

const open = { stepPath: ['open'], idempotent: true };
const pay = { stepPath: ['each', 'pay'], iterations: [1], idempotent: false };

describe('beginStep / finishStep', () => {
  it('records intent then outcome, advances the cursor and settles the step', () => {
    const s = new State();
    const b = s.apply(beginStep(s.run, s.cps, open, 10));
    expect(b.checkpoints[0]).toMatchObject({ id: 'run1:00000001', taskId: 'run1', state: 'intent', attempt: 1, idempotent: true });
    expect(s.run.cursor).toEqual({ stepPath: ['open'], iterations: [] });
    s.apply(finishStep(s.run, s.cps, open, { ok: true, output: { title: 'Orders' } }, 11));
    expect(s.cps.map((c) => c.state)).toEqual(['intent', 'completed']);
    expect(s.cps[1]!.output).toEqual({ title: 'Orders' });
    expect(settledSteps(s.cps)).toEqual(new Set([stepKey(open)]));
  });

  it('distinguishes loop iterations of the same step', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, { ...pay, iterations: [0] }, 1));
    s.apply(finishStep(s.run, s.cps, { ...pay, iterations: [0] }, { ok: true }, 2));
    expect(() => s.apply(beginStep(s.run, s.cps, pay, 3))).not.toThrow();
  });

  it('refuses re-running a completed step, overlapping steps, and steps of a paused run', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, open, 1));
    expect(() => beginStep(s.run, s.cps, pay, 2)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    s.apply(finishStep(s.run, s.cps, open, { ok: true }, 2));
    expect(() => beginStep(s.run, s.cps, open, 3)).toThrow(/never repeated/);
    expect(() => finishStep(s.run, s.cps, open, { ok: true }, 3)).toThrow(/not in progress/);
    expect(() => beginStep({ ...s.run, status: 'paused' }, s.cps, pay, 3)).toThrow(/paused/);
  });

  it('allows a new attempt after a failure and counts attempts', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, open, 1));
    s.apply(finishStep(s.run, s.cps, open, { ok: false, error: { code: 'TIMEOUT', message: 'slow' } }, 2));
    const again = s.apply(beginStep(s.run, s.cps, open, 3));
    expect(again.checkpoints[0]!.attempt).toBe(2);
    expect(s.run.log.at(-1)).toMatchObject({ level: 'warn', stepId: 'open' });
  });
});

describe('reconcileRun after a restart', () => {
  it('pauses a running run with no open step and is idempotent', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, open, 1));
    s.apply(finishStep(s.run, s.cps, open, { ok: true }, 2));
    const r = s.apply(reconcileRun(s.run, s.cps, 5));
    expect(r.checkpoints).toEqual([]);
    expect(s.run).toMatchObject({ status: 'paused', updatedAt: 5 });
    expect(s.run.pending).toBeUndefined();
    const again = reconcileRun(s.run, s.cps, 6);
    expect(again.changed).toBe(false);
    expect(again.run).toBe(s.run);
  });

  it('marks an interrupted idempotent step abandoned so resume repeats it', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, open, 1));
    s.apply(reconcileRun(s.run, s.cps, 5));
    expect(s.cps.at(-1)).toMatchObject({ state: 'abandoned', resolvedBy: 'restart' });
    expect(s.run.pending).toBeUndefined();
    s.run = resumeRun(s.run, 6);
    expect(s.run.status).toBe('running');
    expect(s.apply(beginStep(s.run, s.cps, open, 7)).checkpoints[0]!.attempt).toBe(2);
  });

  it('marks an interrupted non-idempotent step uncertain and blocks resume until a person decides', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, pay, 1));
    s.apply(reconcileRun(s.run, s.cps, 5));
    expect(s.cps.at(-1)).toMatchObject({ state: 'uncertain', stepPath: ['each', 'pay'], iterations: [1] });
    expect(s.run.pending).toMatchObject({ kind: 'uncertain_step', checkpointId: s.cps.at(-1)!.id });
    expect(inFlight(s.cps)).toEqual([]);
    expect(() => resumeRun(s.run, 6)).toThrow(/may or may not have happened/);
    expect(() => beginStep({ ...s.run, status: 'running' }, s.cps, pay, 6)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    // Reconciling again writes nothing new.
    expect(reconcileRun(s.run, s.cps, 7).changed).toBe(false);
  });

  it.each([
    ['mark_done', 'skipped', 'paused'],
    ['repeat', 'abandoned', 'paused'],
    ['stop', 'abandoned', 'stopped'],
  ] as const)('resolveUncertain(%s)', (decision, state, status) => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, pay, 1));
    s.apply(reconcileRun(s.run, s.cps, 5));
    s.apply(resolveUncertain(s.run, s.cps, decision, 6));
    expect(s.cps.at(-1)).toMatchObject({ state, resolvedBy: 'user' });
    expect(s.run.status).toBe(status);
    expect(s.run.pending).toBeUndefined();
    if (decision === 'mark_done') {
      s.run = resumeRun(s.run, 7);
      expect(() => beginStep(s.run, s.cps, pay, 8)).toThrow(/never repeated/);
    }
    if (decision === 'repeat') {
      s.run = resumeRun(s.run, 7);
      expect(s.apply(beginStep(s.run, s.cps, pay, 8)).checkpoints[0]!.attempt).toBe(2);
    }
    expect(() => resolveUncertain(s.run, s.cps, decision, 9)).toThrow(/Nothing is waiting/);
  });

  it('verify (PERF-12): the step is marked check-only, its baseline from the intent is kept, and its next start is a new attempt', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, { ...pay, baseline: { k: 2 } }, 1));
    expect(s.cps.at(-1)).toMatchObject({ state: 'intent', baseline: { k: 2 } });
    s.apply(reconcileRun(s.run, s.cps, 5));
    s.apply(resolveUncertain(s.run, s.cps, 'verify', 6));
    expect(s.cps.at(-1)).toMatchObject({ state: 'abandoned', resolvedBy: 'user', verifyOnly: true });
    expect(s.run.log.at(-1)!.message).toMatch(/check the page .* not repeated/);
    s.run = resumeRun(s.run, 7);
    const again = s.apply(beginStep(s.run, s.cps, { ...pay, idempotent: true }, 8)).checkpoints[0]!;
    expect(again).toMatchObject({ attempt: 2, idempotent: true });
    expect(again.baseline).toBeUndefined();
  });

  it('an empty baseline is not stored', () => {
    const s = new State();
    expect(s.apply(beginStep(s.run, s.cps, { ...pay, baseline: {} }, 1)).checkpoints[0]!.baseline).toBeUndefined();
  });

  it('refuses a stale decision', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, pay, 1));
    s.apply(reconcileRun(s.run, s.cps, 5));
    const stale = { ...s.run, pending: { ...s.run.pending!, checkpointId: 'run1:00000099' } };
    expect(() => resolveUncertain(stale, s.cps, 'mark_done', 6)).toThrow(/changed/);
  });

  it('leaves terminal statuses alone but still records a dangling intent', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, pay, 1));
    const r = reconcileRun({ ...s.run, status: 'stopped' }, s.cps, 5);
    expect(r.run.status).toBe('stopped');
    expect(r.run.pending).toBeUndefined();
    expect(r.checkpoints[0]!.state).toBe('uncertain');
  });
});

describe('finishUncertain / awaitUser (M5 engine)', () => {
  it('an unknown outcome pauses the run for a person, who settles it with the usual decisions', () => {
    const s = new State();
    s.apply(beginStep(s.run, s.cps, pay, 10));
    s.apply(finishUncertain(s.run, s.cps, pay, { code: 'TIMEOUT', message: 'slow' }, 'It may have happened.', 11));
    expect(s.run).toMatchObject({ status: 'paused', error: 'It may have happened.', pending: { kind: 'uncertain_step', stepPath: ['each', 'pay'], iterations: [1], checkpointId: s.cps.at(-1)!.id } });
    expect(s.cps.at(-1)).toMatchObject({ state: 'uncertain', error: { code: 'TIMEOUT' } });
    expect(() => resumeRun(s.run, 12)).toThrow(/It may have happened/);
    expect(() => continueAfterUser(s.run, s.cps, 12)).toThrow(/not waiting for you/);
    s.apply(resolveUncertain(s.run, s.cps, 'mark_done', 12));
    expect(settledSteps(s.cps).has(stepKey(pay))).toBe(true);
  });

  it('pauseForUser: waits, continues once, and asks again after a restart', () => {
    const s = new State();
    s.apply(awaitUser(s.run, s.cps, { stepPath: ['login'] }, 'Sign in', 10));
    expect(s.run).toMatchObject({ status: 'paused', pending: { kind: 'user_step', message: 'Sign in' } });
    expect(() => resolveUncertain(s.run, s.cps, 'mark_done', 11)).toThrow(/Nothing is waiting/);
    const restarted = new State(s.run);
    restarted.cps = [...s.cps];
    restarted.apply(reconcileRun(restarted.run, restarted.cps, 11));
    expect(restarted.run.pending).toBeUndefined();
    expect(restarted.cps.at(-1)?.state).toBe('abandoned');
    s.apply(continueAfterUser(s.run, s.cps, 12));
    expect(s.run.status).toBe('running');
    expect(s.run.pending).toBeUndefined();
    expect(settledSteps(s.cps).has('login#')).toBe(true);
    expect(() => continueAfterUser(s.run, s.cps, 13)).toThrow();
  });
});
