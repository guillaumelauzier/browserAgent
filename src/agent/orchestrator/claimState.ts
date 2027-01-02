/** #538: what the orchestrator keeps while it checks the claims of one step, and the small rules around it. */
import type { BrowserAction } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';
import { sameEffect, type ElementLookup, type RecoveryLedger } from '../recovery/RecoverySupervisor';
import { SINGLE_STEP_CRITERION } from '../planner/TaskPlanner';
import { READ_ONLY_ACTION_TYPES } from '../tools/browserTools';
import type { StepDecision, TaskRecord } from '../types';
import type { ReviewedCriterion } from '../verification/StepReviewer';

/** Second readings per task. Past it, what code cannot settle goes to the owner. */
export const MAX_REVIEWS_PER_TASK = 6;
const MAX_DECISIONS = 100;
const MAX_CRITERIA = 6;

export interface StepClaims {
  /** The page was read before the step's first change; `before` is absent when that read failed. */
  beforeRead: boolean;
  before?: string | undefined;
  rejected: number;
  /** Number of results when a claim was last rejected: unchanged means that nothing was done about it. */
  resultsAtReject?: number;
  reviewed?: { sig: string; out: ReviewedCriterion[] };
}

export const startClaims = (): StepClaims => ({ beforeRead: false, rejected: 0 });

export function recordDecision(task: TaskRecord, d: StepDecision): void {
  task.decisions = [...(task.decisions ?? []), { ...d, reason: d.reason.slice(0, 400) }].slice(-MAX_DECISIONS);
}

/**
 * Whether the plan ends with this step and the task is more than one action the browser can confirm by itself.
 * Rows of a table job and workflow steps have their own checks of the result.
 */
export function closesTask(task: TaskRecord, key: string): boolean {
  const steps = task.plan?.steps ?? [];
  const ends = steps.some((s) => s.id === key) && steps.every((s) => s.id === key || task.completed.includes(s.id));
  return ends && !task.jobId && !task.workflowRunId && !!task.spec && !task.spec.successCriteria.includes(SINGLE_STEP_CRITERION);
}

/** The step itself; for the last step of the plan also the goal and what the plan says must be true at the end. */
export function reviewCriteria(task: TaskRecord, key: string, description: string): string[] {
  const end = closesTask(task, key) ? [`The goal is reached: ${task.spec!.goal}`, ...task.spec!.successCriteria] : [];
  return [`This is done: ${description}`, ...end.slice(0, MAX_CRITERIA)];
}

/** Identical actions in a row that changed nothing before the step stops. */
const MAX_WITHOUT_EFFECT = 3;
export function goesNowhere(results: readonly ActionResult[]): boolean {
  const last = results.slice(-MAX_WITHOUT_EFFECT);
  const key = (r: ActionResult) => JSON.stringify(r.action);
  return last.length === MAX_WITHOUT_EFFECT && last.every((r) => r.success && r.verification.status === 'no_observable_change' && !READ_ONLY_ACTION_TYPES.has(r.action.type) && key(r) === key(last[0]!));
}

/** What is known besides the page now: results, the owner's words, kept values. Claims of the model are left out. */
export function seenSoFar(task: TaskRecord, results: readonly ActionResult[]): string {
  const of = (r: ActionResult) => [r.target?.name, r.target?.text, ...r.verification.evidence, 'text' in r.action ? r.action.text : '', 'value' in r.action ? String(r.action.value) : '', r.result === undefined ? '' : JSON.stringify(r.result)].filter(Boolean).join('\n');
  const kept = Object.entries(task.variables).filter(([k]) => !k.startsWith('__') || k === '__last_read').map(([, v]) => (typeof v === 'string' ? v : JSON.stringify(v)));
  const log = task.log.filter((e) => e.kind === 'result' || e.kind === 'user' || e.kind === 'action').map((e) => e.text);
  return [task.instruction, ...results.map(of), ...kept, ...log].join('\n');
}

/** "done", "yes, it is done", "it happened": nothing more. Anything else is guidance for the model. */
export const isConfirmation = (answer: string): boolean => /^\s*(?:yes[,.!\s]*)?(?:(?:it(?:'s| is| was)|that(?:'s| is))\s+)?(?:done|yes|ok(?:ay)?|correct|confirmed|finished|complete[d]?|it (?:has )?(?:already )?happened|fertig|ja|oui|c'est fait|fait|sí|hecho)[.!\s]*$/i.test(answer.replace(/\u2019/g, "'"));

/** The same action again in the step where the owner confirmed that it already happened. */
export function happenedRefusal(ledger: RecoveryLedger, key: string, action: BrowserAction, lookup: ElementLookup | undefined): { code: 'POLICY_BLOCKED'; message: string } | undefined {
  const h = ledger.happened;
  if (!h || h.stepKey !== key || !sameEffect(h.action, h.target, action, lookup)) return undefined;
  return { code: 'POLICY_BLOCKED', message: `The owner confirmed that "${h.summary}" already happened, so it is not done again. Read the page; if the step is finished, call step_done.` };
}
