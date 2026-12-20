/** Pure helpers over a definition's step tree, shared by the runner and the panel (PERF-12). */
import type { WorkflowStep } from './types';

/** The step a run's `stepPath` names (ids from the top level down through if/forEach bodies). */
export function stepAtPath(steps: readonly WorkflowStep[], path: readonly string[]): WorkflowStep | undefined {
  let list: readonly WorkflowStep[] = steps;
  let found: WorkflowStep | undefined;
  for (const id of path) {
    found = list.find((s) => s.id === id);
    if (!found) return undefined;
    list = found.type === 'if' ? [...found.then, ...(found.else ?? [])] : found.type === 'forEach' ? found.body : [];
  }
  return found;
}
