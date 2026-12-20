/**
 * "Save as workflow" (M5 phase 5.3, issue #4).
 *
 * Builds a DRAFT workflow definition from a finished agent task: the task's
 * successful actions, in order, as action steps. Nothing is published here:
 * the draft goes to the Workflows page's editor, and the person reviews it
 * and presses Publish, which validates it again like any other definition.
 *
 *  - Targets are the described form the orchestrator recorded (role and
 *    accessible name of the element the controller resolved), never snapshot
 *    refs, which are only valid for one page load.
 *  - Typed values were never recorded: each typed field becomes a required
 *    string parameter (`text_1`, `text_2`, …; the same field typed twice
 *    shares one parameter).
 *  - Observation and tab-switching actions, point clicks and failed actions
 *    are left out. `allowedDomains` lists the hosts the actions ran on and
 *    opened; a modest budget is suggested from what the task used.
 */
import { MAX_LOG_ENTRIES } from '../agent/orchestrator/TaskRepository';
import { isIdempotent } from '../agent/tools/browserTools';
import { TERMINAL_STATUSES, type AgentLogEntry, type RecordedAction, type TaskRecord } from '../agent/types';
import type { BrowserAction, ElementTarget } from '../shared/types/actions';
import { AgentError } from '../shared/types/results';
import { validateWorkflowDefinition, WORKFLOW_LIMITS, type WorkflowValidationError } from './schema';
import type { WorkflowDefinition, WorkflowParameter, WorkflowStep } from './types';

export interface WorkflowDraft {
  /** The draft definition; never published by this module. */
  definition: WorkflowDefinition;
  /** What the person should know before publishing (left-out actions, start page, …). */
  notes: string[];
  /** Validation problems of the draft as built; empty when it would publish as is. */
  problems: WorkflowValidationError[];
}

const PAGE_LOADS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'openTab', 'back', 'forward', 'reload']);

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'task'
  );
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

const targetLabel = (t: ElementTarget): string => [t.role, t.name ?? t.label ?? t.placeholder ?? t.text ?? t.selector].filter(Boolean).map((x) => `${x}`).join(' ') || 'a field';

/** No string inside `v` holds template braces (they would be read as templates). */
const noBraces = (v: unknown): boolean => {
  if (typeof v === 'string') return !v.includes('{{') && !v.includes('}}');
  if (Array.isArray(v)) return v.every(noBraces);
  if (v && typeof v === 'object') return Object.values(v).every(noBraces);
  return true;
};

/** The task's recorded actions, oldest first. */
export function recordedActions(task: Pick<TaskRecord, 'log'>): RecordedAction[] {
  return task.log.filter((e) => e.kind === 'result' && e.recorded).map((e) => e.recorded!);
}

/** Where a draft step came from: the task's log entry (its plan step key and verification) and the typed-text parameter. */
export interface DraftSource {
  stepId: string;
  entry: AgentLogEntry;
  parameter?: string;
}

/**
 * A draft definition from a finished task. `existingIds` are the workflow ids
 * already in the library; the draft gets an id none of them use.
 */
export function draftFromTask(task: TaskRecord, existingIds: ReadonlySet<string> = new Set(), now: number = Date.now()): WorkflowDraft {
  const { sources: _s, skipped: _k, ...draft } = buildDraft(task, existingIds, now);
  return draft;
}

/** The draft and, for the compiler (PERF-12), each step's source and how many actions were left out. */
export function buildDraft(task: TaskRecord, existingIds: ReadonlySet<string>, now: number): WorkflowDraft & { sources: DraftSource[]; skipped: number } {
  if (!TERMINAL_STATUSES.includes(task.status)) throw new AgentError('INVALID_STATE', 'Only a finished task can be saved as a workflow. Wait for it to end, or stop it.', false);
  const entries = task.log.filter((e) => e.kind === 'result' && e.recorded);
  const recorded = entries.map((e) => e.recorded!);
  if (!recorded.length) throw new AgentError('INVALID_STATE', 'This task has no successful actions that a workflow could repeat (tasks from before this version did not record them).', false);

  const notes: string[] = [];
  if (task.status !== 'completed') notes.push(`The task ended as ${task.status}: the draft holds only the actions that succeeded before that.`);
  if (task.log.length >= MAX_LOG_ENTRIES) notes.push(`The task's log keeps its last ${MAX_LOG_ENTRIES} entries, so its earliest actions may be missing from the draft.`);

  const parameters: WorkflowParameter[] = [];
  const paramFor = new Map<string, string>();
  const hosts = new Set<string>();
  const steps: WorkflowStep[] = [];
  const sources: DraftSource[] = [];
  let pages = 0;
  let skipped = 0;
  const maxSteps = WORKFLOW_LIMITS.maxSteps;

  for (const [i, r] of recorded.entries()) {
    let parameter: string | undefined;
    if (steps.length >= maxSteps) {
      notes.push(`Only the first ${maxSteps} actions were kept (a workflow holds at most ${maxSteps} steps).`);
      break;
    }
    let action = structuredClone(r.action);
    if (!noBraces(action)) {
      skipped++;
      continue;
    }
    if (action.type === 'navigate' || action.type === 'openTab') {
      const h = hostOf(action.url);
      if (!h) {
        skipped++;
        continue;
      }
      hosts.add(h);
    }
    if (r.host) hosts.add(r.host.toLowerCase());
    if (action.type === 'type') {
      const key = JSON.stringify(action.target);
      let name = paramFor.get(key);
      if (!name) {
        if (parameters.length >= WORKFLOW_LIMITS.maxParameters) {
          skipped++;
          continue;
        }
        name = `text_${parameters.length + 1}`;
        paramFor.set(key, name);
        parameters.push({
          name,
          type: 'string',
          required: true,
          description: clip(`Text to type into ${targetLabel(action.target)}.${r.sensitive ? ' A sensitive field: the value was never saved.' : ''}`, 500),
        });
      }
      action = { ...action, text: `{{${name}}}` };
      parameter = name;
    }
    if (PAGE_LOADS.has(action.type)) pages++;
    const id = `s${steps.length + 1}`;
    steps.push({ id, type: 'action', action, idempotent: isIdempotent(action) });
    sources.push({ stepId: id, entry: entries[i]!, ...(parameter && { parameter }) });
  }
  if (skipped) notes.push(`${skipped} action(s) were left out: they could not be described without page-specific references or template braces.`);
  if (!steps.length) throw new AgentError('INVALID_STATE', 'None of this task\'s actions can be repeated by a workflow.', false);
  const first = steps[0]!;
  if (first.type === 'action' && first.action.type !== 'navigate' && first.action.type !== 'openTab') {
    notes.push('The draft starts on whatever page is open when a run starts: open the page the task began on first, or add a navigate step.');
  }
  if (parameters.length) notes.push(`Typed values were not saved: the draft asks for them as parameters (${parameters.map((p) => p.name).join(', ')}).`);
  notes.push('Review every step before publishing: a draft repeats the task\'s actions as they were, without the model.');

  const base = `from-task-${slug(task.instruction)}`.slice(0, WORKFLOW_LIMITS.idLength - 6).replace(/-+$/, '');
  let id = base;
  for (let n = 2; existingIds.has(id); n++) id = `${base}-${n}`;

  const criteria = (task.spec?.successCriteria ?? []).filter((c) => c.trim() && c.length <= 500 && noBraces(c)).slice(0, WORKFLOW_LIMITS.maxCompletionCriteria);
  const definition: WorkflowDefinition = {
    id,
    name: clip(`Draft: ${task.instruction.replace(/\s+/g, ' ').trim()}`, WORKFLOW_LIMITS.nameLength),
    description: clip(`Saved from an agent task on ${new Date(now).toISOString().slice(0, 10)}. Review before publishing.`, WORKFLOW_LIMITS.descriptionLength),
    version: 1,
    parameters,
    steps,
    completionCriteria: criteria.length ? criteria : ['Every step completed.'],
    ...(hosts.size && hosts.size <= WORKFLOW_LIMITS.maxAllowedDomains && { allowedDomains: [...hosts].sort() }),
    budget: { maxActions: Math.min(WORKFLOW_LIMITS.maxBudgetActions, steps.length * 2 + 5), maxPages: Math.min(WORKFLOW_LIMITS.maxBudgetPages, pages * 2 + 2) },
  };
  const v = validateWorkflowDefinition(definition);
  return { definition, notes, problems: v.ok ? [] : v.errors, sources, skipped };
}
