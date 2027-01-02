/**
 * #538: which steps of a plan need which. A step that gets stuck then holds up only the steps that need it.
 *
 * The plan has to say so: a step without `needs` depends on every step before it, which is how plans always ran. A step
 * can only name steps before it, so there are no cycles. One tab, one step at a time: nothing runs in parallel here.
 */
import type { PlanStep, TaskRecord } from '../types';

/** The ids of the steps that `step` needs, straight from the plan. */
export function needsOf(steps: readonly PlanStep[], step: PlanStep): string[] {
  const before = steps.slice(0, steps.indexOf(step)).map((s) => s.id);
  return 'needs' in step && step.needs ? step.needs.filter((id) => before.includes(id)) : before;
}

/** Keeps `needs` only when every name is a step before it. Anything else means "needs all before": the safe reading. */
export function checkedNeeds(raw: unknown, before: readonly string[]): string[] | undefined {
  if (!Array.isArray(raw) || !before.length) return undefined;
  return raw.every((x): x is string => typeof x === 'string' && before.includes(x)) ? [...new Set(raw)] : undefined;
}

/** The steps that can start now: not done, not set aside, and everything they need is done. */
export function readySteps(task: Pick<TaskRecord, 'plan' | 'completed' | 'setAside'>): PlanStep[] {
  const steps = task.plan?.steps ?? [];
  return steps.filter((s) => !task.completed.includes(s.id) && !task.setAside?.[s.id] && needsOf(steps, s).every((id) => task.completed.includes(id)));
}

/** Whether a stuck step can wait because another one does not need it. */
export function othersCanGoOn(task: Pick<TaskRecord, 'plan' | 'completed' | 'setAside'>, key: string): boolean {
  return readySteps(task).some((s) => s.id !== key);
}
