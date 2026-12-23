/**
 * CORE-01 (#337): which status may follow which, and what a status needs.
 *
 * | From \ To  | what may follow |
 * | queued     | running, blocked, cancelled |
 * | running    | any but queued |
 * | blocked    | running, failed, partial, cancelled |
 * | executed   | verified, partial, failed (after a check); running (another attempt) |
 * | partial    | running, blocked, cancelled |
 * | failed     | running (another attempt), cancelled |
 * | uncertain  | verified, failed (evidence observed after the attempt) |
 * | cancelled, verified | nothing |
 */
import type { CheckRecord, EvidenceRecord, StepRecord, WorkStatus } from '../../shared/types/evidence';

export const NEXT_STATUSES: Readonly<Record<WorkStatus, readonly WorkStatus[]>> = {
  queued: ['running', 'blocked', 'cancelled'],
  running: ['blocked', 'executed', 'partial', 'failed', 'cancelled', 'verified', 'uncertain'],
  blocked: ['running', 'failed', 'partial', 'cancelled'],
  executed: ['verified', 'partial', 'failed', 'running'],
  partial: ['running', 'blocked', 'cancelled'],
  failed: ['running', 'cancelled'],
  uncertain: ['verified', 'failed'],
  cancelled: [],
  verified: [],
};

/** Why a step's checks do not make it verified; empty when they do. */
export function missingForVerified(step: Pick<StepRecord, 'checks' | 'attempts' | 'stepId'>, evidence: ReadonlyMap<string, EvidenceRecord>): string[] {
  const required = step.checks.filter((c) => c.required);
  if (!required.length) return ['it has no required check'];
  return required.flatMap((c) => {
    const why = checkGap(c, step, evidence);
    return why ? [`check "${c.checkId}" ${why}`] : [];
  });
}

function checkGap(c: CheckRecord, step: Pick<StepRecord, 'attempts' | 'stepId'>, evidence: ReadonlyMap<string, EvidenceRecord>): string | undefined {
  if (c.result !== 'passed') return c.result === 'failed' ? 'failed' : 'was not run';
  if (c.method === 'model_judgement') return 'rests on a model’s judgement only';
  // What was seen before the last attempt, or in another step, says nothing about its result.
  const since = step.attempts.at(-1)?.startedAt;
  if (since === undefined) return 'passed, but no attempt was made';
  const seen = c.evidence.map((id) => evidence.get(id)).filter((e) => e && e.stepId === step.stepId && e.observedAt >= since);
  return seen.length ? undefined : 'has no evidence from after the last attempt';
}

/** Whether a required check with evidence from after the last attempt shows that the step was not achieved. */
export function shownNotDone(step: Pick<StepRecord, 'checks' | 'attempts' | 'stepId'>, evidence: ReadonlyMap<string, EvidenceRecord>): boolean {
  return step.checks.some((c) => c.required && c.result === 'failed' && !checkGap({ ...c, result: 'passed' }, step, evidence));
}

export type Transition = { ok: true; step: StepRecord } | { ok: false; reason: string };

/** Moves a step to `to`, or says why not. The step is not changed in place. */
export function moveStep(step: StepRecord, to: WorkStatus, evidence: ReadonlyMap<string, EvidenceRecord>): Transition {
  const no = (reason: string): Transition => ({ ok: false, reason });
  if (!NEXT_STATUSES[step.status].includes(to)) return no(`A step that is ${step.status} cannot become ${to}.`);
  if (to === 'verified') {
    const missing = missingForVerified(step, evidence);
    if (missing.length) return no(`Not verified: ${missing.join('; ')}.`);
  }
  if (to === 'uncertain' && step.effect !== 'external' && step.idempotent) return no('Only an action that is not safe to repeat can be uncertain.');
  // Another attempt could do it twice: allowed only when the last one is known not to have happened.
  if (to === 'running' && step.attempts.length && !step.idempotent && step.attempts.at(-1)!.outcome !== 'not_performed') return no('The last attempt may have changed something, and the step is not safe to repeat.');
  if (step.status === 'uncertain' && to === 'failed' && !shownNotDone(step, evidence)) return no('An uncertain action is settled only by evidence from after the attempt.');
  return { ok: true, step: { ...step, status: to } };
}

/** The best status the steps allow for the run: it can never claim more than they show. */
export function runStatusOf(steps: readonly Pick<StepRecord, 'status' | 'required'>[]): WorkStatus {
  const has = (s: WorkStatus) => steps.some((x) => x.status === s);
  if (has('running')) return 'running';
  if (has('uncertain')) return 'uncertain';
  if (has('blocked')) return 'blocked';
  const required = steps.filter((s) => s.required);
  const all = (...of: WorkStatus[]) => required.length > 0 && required.every((s) => of.includes(s.status));
  if (all('verified')) return 'verified';
  if (all('verified', 'executed')) return 'executed';
  if (!steps.length || steps.every((s) => s.status === 'queued')) return 'queued';
  if (required.some((s) => s.status === 'verified' || s.status === 'executed' || s.status === 'partial')) return 'partial';
  if (has('failed')) return 'failed';
  if (has('cancelled')) return 'cancelled';
  return 'partial';
}
