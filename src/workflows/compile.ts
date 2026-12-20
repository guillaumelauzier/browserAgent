/**
 * PERF-12 (#174): compile a fully verified agent task into a reusable, parameterized workflow definition with
 * typed postconditions. The compiled plan IS a workflow definition: WorkflowRunner replays it, so there is one
 * replay engine, with its exactly-once checkpoints, budgets, allowed sites and domain profiles. Every replayed action
 * goes through the browser layer's security policy and approval gate again; nothing approved at compile time is
 * stored.
 *
 * Compiled only from a task that completed with every page-changing action verified on the page, no question to
 * the owner, no action of unknown outcome and nothing left out (point clicks, page-specific references). Anything
 * else is refused with the reasons, and "Save as workflow" (authoring.ts) remains for reviewing such tasks by hand.
 *
 * Checks come only from verified evidence (an independent oracle at replay, read from the DOM):
 *  - navigate / open tab → the tab is on that host;
 *  - type (not a password, code or payment field, not submitted with Enter) → the field holds the parameter's value;
 *  - check → the control's checked state;
 *  - a verified count step of the plan ("one Delete button appears") → the count after the action it follows.
 * Like any draft, the result is never published here: the owner reviews it and presses Publish.
 */
import { isVerifyOnlyStep, parsePostcondition, type Postcondition } from '../agent/orchestrator/clickVerify';
import type { AgentLogEntry, PlanStep, TaskRecord } from '../agent/types';
import { READ_ONLY_ACTION_TYPES } from '../agent/tools/browserTools';
import { validateWorkflowDefinition } from './schema';
import { buildDraft, type DraftSource, type WorkflowDraft } from './authoring';
import type { StepCheck, WorkflowStep } from './types';

export interface CompiledWorkflow extends WorkflowDraft {
  /** How many steps carry typed postconditions, and how many checks in all. */
  checked: { steps: number; checks: number };
}

export type CompileResult = { ok: true; compiled: CompiledWorkflow } | { ok: false; refused: string[] };

const isUserQuestion = (e: AgentLogEntry): boolean => e.kind === 'thought' && e.text.startsWith('Asking the user:');

/** Why a task cannot be compiled; empty when it can. */
export function compileRefusals(task: TaskRecord): string[] {
  const out: string[] = [];
  if (task.status !== 'completed') out.push(`The task ended as ${task.status}; only a completed task is compiled.`);
  if (task.recovery?.uncertain) out.push('An action of the task has an unknown outcome.');
  if (task.log.some(isUserQuestion)) out.push('The task asked the owner a question: a compiled workflow could not answer it.');
  let unverified = 0;
  let failed = 0;
  let unrepeatable = 0;
  for (const e of task.log) {
    // Results of browser actions only (evidence lines and refusals carry no action type).
    if (e.kind !== 'result' || !e.outcome || !e.actionType) continue;
    const type = e.actionType;
    if (!e.outcome.success) failed++;
    else if (READ_ONLY_ACTION_TYPES.has(type) || type === 'snapshot' || type === 'listTabs') continue;
    // A change with no replayable record: a click by screen position, a tab switch or close, an undescribable target.
    else if (!e.recorded) unrepeatable++;
    else if (e.outcome.verification !== 'verified') unverified++;
  }
  if (failed) out.push(`${failed} action(s) of the task failed before it completed.`);
  if (unverified) out.push(`${unverified} page-changing action(s) were not verified on the page.`);
  if (unrepeatable) out.push(`${unrepeatable} verified action(s) cannot be repeated by a workflow (a click by screen position, a tab switch or a tab closed).`);
  return out;
}

const toCheck = (p: Postcondition): StepCheck => ({ kind: 'element', target: { role: p.role, name: p.name }, ...(p.total ? { count: p.count } : { added: p.count }) });

/** A count the plan step verified ("Verify that one Delete button appears", or the compiled verify primitive). */
function planPostcondition(step: PlanStep): Postcondition | undefined {
  if (step.kind !== 'subgoal') return undefined;
  const p = step.primitive;
  if (p?.kind === 'verify' && p.check.kind === 'count') return p.check.post;
  if (p) return undefined;
  const post = parsePostcondition(step.description);
  // A step that clicks and verifies in one ("Click Add exactly once and verify one Delete appears") also counts.
  return post && (isVerifyOnlyStep(step.description) || /\b(verify|check|confirm|ensure)\b/i.test(step.description)) ? post : undefined;
}

/** Checks from one step's own verified action. */
function actionChecks(step: Extract<WorkflowStep, { type: 'action' }>, src: DraftSource): StepCheck[] {
  const a = step.action;
  switch (a.type) {
    case 'navigate':
    case 'openTab': {
      try {
        return [{ kind: 'url', host: new URL(a.url).hostname.toLowerCase() }];
      } catch {
        return [];
      }
    }
    case 'type':
      if (src.entry.recorded?.sensitive || a.pressEnter || !src.parameter) return [];
      return [{ kind: 'element', target: a.target, value: `{{${src.parameter}}}` }];
    case 'check':
      return [{ kind: 'element', target: a.target, checked: a.checked }];
    default:
      return [];
  }
}

export function compileTask(task: TaskRecord, existingIds: ReadonlySet<string> = new Set(), now: number = Date.now()): CompileResult {
  const refused = compileRefusals(task);
  if (refused.length) return { ok: false, refused };
  const draft = buildDraft(task, existingIds, now);
  if (draft.skipped) return { ok: false, refused: [`${draft.skipped} action(s) could not be described without page-specific references.`] };
  const def = structuredClone(draft.definition);
  const byId = new Map(def.steps.map((s) => [s.id, s]));
  const add = (stepId: string, checks: StepCheck[]): void => {
    const s = byId.get(stepId);
    if (s?.type !== 'action' || !checks.length) return;
    s.expect = [...(s.expect ?? []), ...checks];
  };
  for (const src of draft.sources) {
    const s = byId.get(src.stepId);
    if (s?.type === 'action') add(src.stepId, actionChecks(s, src));
  }
  // A plan step's verified count belongs to the last action at or before that step.
  const order = (task.plan?.steps ?? []).map((s) => s.id);
  for (const [i, step] of (task.plan?.steps ?? []).entries()) {
    const post = planPostcondition(step);
    if (!post || !task.completed.includes(step.id)) continue;
    const upTo = new Set(order.slice(0, i + 1));
    const last = [...draft.sources].reverse().find((src) => src.entry.stepKey !== undefined && upTo.has(src.entry.stepKey));
    if (last) add(last.stepId, [toCheck(post)]);
  }
  const notes = draft.notes.filter((n) => !n.startsWith('Review every step'));
  const checkedSteps = def.steps.filter((s) => s.type === 'action' && s.expect?.length);
  const checks = checkedSteps.reduce((n, s) => n + (s.type === 'action' ? (s.expect?.length ?? 0) : 0), 0);
  def.description = `Compiled from a verified agent task (${new Date(now).toISOString().slice(0, 10)}): every step replays without the model and is checked on the page. Review before publishing.`.slice(0, 2_000);
  notes.push(
    `Compiled from a completed task whose ${def.steps.length} action(s) were all verified. ${checkedSteps.length} step(s) carry ${checks} check(s) read from the page after the action; a step whose check fails stops the run (or waits for you, when repeating it could do something twice).`,
    'Every replayed action is checked again against your current settings, allowed sites and approvals. Nothing approved during the original task is reused.',
    'Review every step before publishing.',
  );
  const v = validateWorkflowDefinition(def);
  return { ok: true, compiled: { definition: def, notes, problems: v.ok ? [] : v.errors, checked: { steps: checkedSteps.length, checks } } };
}
