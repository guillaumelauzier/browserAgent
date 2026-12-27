/**
 * Validation of journey definitions and their translation into workflow steps. Actions, checks and templates are
 * validated by the workflow schema itself; only what a journey adds is checked here. Nothing here loosens a policy:
 * scope, domain rules and approvals apply to each action when it runs.
 */
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { ResolvedElement } from '../../shared/types/results';
import { scrubSecrets } from '../../security/credentials';
import { classifyAction } from '../../security/policy/SecurityPolicy';
import { validateWorkflowDefinition } from '../../workflows/schema';
import type { StepCheck, WorkflowDefinition, WorkflowStep } from '../../workflows/types';
import type { QaScopeAction } from '../types';
import { JOURNEY_ACTIONS, JOURNEY_CONDITIONS, JOURNEY_SCHEMA_VERSION, type CanvasCheck, type JourneyCheck, type JourneyDefinition, type JourneyStep, type NeverCheck, type TextCheck } from './types';

/** Clicks further apart than this do not count as quick: a site may have answered by then. Usual are 10 to 20 ms. */
const QUICK_GAP = 100;
export const JOURNEY_LIMITS = { maxSteps: 100, maxTeardownSteps: 20, maxChecks: 10, minBudgetMs: 100, maxStepBudgetMs: 5 * 60_000, maxBudgetMs: 30 * 60_000, defaultStepBudgetMs: 10_000, maxRecoveries: 5, defaultRecoveries: 2, maxQuickClicks: 3, maxHoldMs: 10_000, defaultHoldMs: 1_000, quickGapMs: QUICK_GAP } as const;
export const BUILT_IN = ['baseUrl', 'runId'] as const;

export interface JourneyProblem {
  path: string;
  message: string;
}
export type JourneyValidation = { ok: true; definition: JourneyDefinition } | { ok: false; problems: JourneyProblem[] };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAVIGATION = new Set<BrowserAction['type']>(['navigate', 'reload', 'back', 'forward']);
const NEEDS_EXPECT = new Set<BrowserAction['type']>(['navigate', 'reload', 'back', 'forward', 'click', 'pressKey']);
/** Words of a control that stores data. The policy's own list covers sending, paying and deleting. */
const STORES = /\b(save|update|upload|import|rename)\b/i;
const CLAIMS_STORED = /\b(saved|submitted|published|stored)\b/i;
const EMAIL = /[A-Z0-9._%+-]+@([A-Z0-9.-]+)/gi;
const TEST_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;

export function mutates(step: Pick<JourneyStep, 'action' | 'effect'>): boolean {
  if (step.effect) return step.effect === 'mutates';
  const a = step.action;
  return a.type === 'click' || a.type === 'pressKey' || a.type === 'select' || a.type === 'check' || (a.type === 'type' && a.pressEnter === true);
}

/** What the scope is asked before the step's action. A step that may change data needs both answers. */
export function scopeActions(step: Pick<JourneyStep, 'action' | 'effect'>): QaScopeAction[] {
  const base: QaScopeAction = NAVIGATION.has(step.action.type) ? 'navigate' : 'interact';
  return mutates(step) ? [base, 'mutate'] : [base];
}

/** Why a click or key may not be declared `view`: the same judgement the security policy makes about the control. */
function consequential(action: BrowserAction): string | undefined {
  if (action.type !== 'click' && action.type !== 'pressKey' && action.type !== 'check' && action.type !== 'select') return action.type === 'type' && action.pressEnter ? 'Enter may submit a form' : undefined;
  const t: ElementTarget = action.target ?? {};
  const name = t.name ?? t.text ?? t.label ?? t.placeholder ?? '';
  const target = { ref: '', role: t.role ?? 'button', name, tag: '', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 0, height: 0 } } satisfies ResolvedElement;
  const d = classifyAction(action, { url: 'https://example.test/', initiator: 'workflow', mode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: [] }, ...(action.type !== 'pressKey' && { target }) });
  if (d.level !== 'low') return d.reasons.join(' ');
  return STORES.test(name) ? 'its name says it stores data' : undefined;
}

const asStepChecks = (checks: readonly JourneyCheck[]): StepCheck[] => checks.filter((c): c is StepCheck => !isTextCheck(c) && !isCanvasCheck(c));

/** One workflow action step. Repeating it without asking is safe only for a step that sets a state and changes no data. */
export function compileStep(step: JourneyStep, expect?: StepCheck[]): Extract<WorkflowStep, { type: 'action' }> {
  const idempotent = !mutates(step) && step.action.type !== 'click' && step.action.type !== 'pressKey' && step.action.type !== 'back' && step.action.type !== 'forward' && !(step.action.type === 'type' && step.action.clear === false);
  return { id: step.id, type: 'action', action: step.action, idempotent, ...(expect?.length && { expect }) };
}

export function compileWorkflow(id: string, steps: WorkflowStep[], allowedDomains: string[]): WorkflowDefinition {
  return { id: `qa-${id}`.slice(0, 64), name: 'QA journey', description: '', version: 1, parameters: [], steps, completionCriteria: [], allowedDomains };
}

export const neverAsAbsent = (c: NeverCheck): JourneyCheck => ({ ...c, absent: true });

/** Why a value does not look like test data, or undefined. */
function notTestData(v: string): string | undefined {
  if (scrubSecrets(v) !== v) return 'looks like a credential';
  for (const m of v.matchAll(EMAIL)) if (!TEST_DOMAIN.test(m[1]!)) return 'contains an e-mail address outside the reserved test domains (example.com, *.test)';
  for (const m of v.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) if (luhn(m[0].replace(/\D/g, ''))) return 'looks like a payment card number';
  return undefined;
}
function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

export function validateJourney(raw: unknown): JourneyValidation {
  const problems: JourneyProblem[] = [];
  const add = (path: string, message: string): void => void problems.push({ path, message });
  const keys = (path: string, o: Obj, allowed: readonly string[]): void => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) add(path ? `${path}.${k}` : k, 'Unknown field.');
  };
  const int = (path: string, v: unknown, min: number, max: number, required = false): void => {
    if (v === undefined && !required) return;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) add(path, `Must be an integer from ${min} to ${max}.`);
  };
  const text = (path: string, v: unknown, max: number): v is string => {
    if (typeof v === 'string' && v.trim() && v.length <= max) return true;
    add(path, `Must be text of at most ${max} characters.`);
    return false;
  };
  if (!isObj(raw)) return { ok: false, problems: [{ path: '', message: 'A journey must be an object.' }] };
  if (raw.schemaVersion !== JOURNEY_SCHEMA_VERSION) return { ok: false, problems: [{ path: 'schemaVersion', message: `Format ${String(raw.schemaVersion)} is not supported (this build reads ${JOURNEY_SCHEMA_VERSION}).` }] };
  keys('', raw, ['schemaVersion', 'id', 'name', 'version', 'goal', 'role', 'start', 'preconditions', 'data', 'steps', 'never', 'budgetMs', 'teardown', 'resettable']);

  // Every action and check is collected as a workflow step, so the workflow schema judges all of them in one pass.
  const flow: WorkflowStep[] = [];
  const at: string[] = [];
  const params = new Set<string>(BUILT_IN);
  const viaWorkflow = (path: string, action: unknown, expect: unknown[]): void => {
    at.push(path);
    flow.push({ id: `s${flow.length}`, type: 'action', action: action as BrowserAction, idempotent: false, ...(expect.length && { expect: expect as StepCheck[] }) });
  };
  /** Text and canvas checks are validated as title checks (same templates), the others as they are. */
  const checks = (path: string, v: unknown, required = false, action: unknown = { type: 'reload' }): JourneyCheck[] => {
    if (v === undefined && !required) return [];
    if (!Array.isArray(v) || !v.length || v.length > JOURNEY_LIMITS.maxChecks) {
      add(path, `Must be a list of 1 to ${JOURNEY_LIMITS.maxChecks} checks.`);
      return [];
    }
    const converted = v.map((c: unknown, i) => {
      if (isObj(c) && c.kind === 'text') {
        keys(`${path}[${i}]`, c, ['kind', 'contains', 'absent', 'count']);
        int(`${path}[${i}].count`, c.count, 0, 1_000);
        if (c.absent !== undefined && c.absent !== true) add(`${path}[${i}].absent`, 'Must be true, or left out.');
        if (c.absent && c.count !== undefined) add(`${path}[${i}]`, 'Use only one of count and absent.');
        return { kind: 'title', contains: c.contains };
      }
      if (isObj(c) && c.kind === 'canvas') {
        keys(`${path}[${i}]`, c, ['kind', 'context', 'name', 'blank']);
        if (c.context !== '2d' && c.context !== 'webgl') add(`${path}[${i}].context`, 'Must be "2d" or "webgl": how the site draws on it.');
        if (c.blank !== undefined && c.blank !== true) add(`${path}[${i}].blank`, 'Must be true, or left out.');
        if (c.name !== undefined) text(`${path}[${i}].name`, c.name, 200);
        return { kind: 'title', contains: typeof c.name === 'string' && c.name ? c.name : 'canvas' };
      }
      // The snapshot does not know selectors, positions or exact case: such a check would never match, and its negation always hold.
      if (isObj(c) && isObj(c.target)) for (const f of ['selector', 'nth', 'exact']) if (c.target[f] !== undefined) add(`${path}[${i}].target.${f}`, 'A check finds elements by role and name only.');
      return c;
    });
    viaWorkflow(path, action, converted);
    return v as JourneyCheck[];
  };

  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(raw.id)) add('id', 'Must be letters, digits, "-" or "_" (max 60).');
  text('name', raw.name, 120);
  int('version', raw.version, 1, 1_000_000, true);
  int('budgetMs', raw.budgetMs, JOURNEY_LIMITS.minBudgetMs, JOURNEY_LIMITS.maxBudgetMs, true);
  if (raw.resettable !== undefined && typeof raw.resettable !== 'boolean') add('resettable', 'Must be true or false.');
  if (raw.data !== undefined) {
    if (!isObj(raw.data)) add('data', 'Must be an object of names and texts.');
    else
      for (const [k, v] of Object.entries(raw.data)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || (BUILT_IN as readonly string[]).includes(k)) add(`data.${k}`, 'Must be an identifier other than baseUrl and runId.');
        else params.add(k);
        if (typeof v !== 'string' || !v || v.length > 1_000) add(`data.${k}`, 'Must be text of 1 to 1000 characters.');
        else if (/\{\{|\}\}/.test(v)) add(`data.${k}`, 'A value may not contain a template.');
      }
  }
  viaWorkflow('start', { type: 'navigate', url: raw.start }, []);
  const pre = checks('preconditions', raw.preconditions);
  if (raw.role !== undefined && text('role', raw.role, 80) && !pre.length) add('role', 'Add a precondition that shows the role on the page (for example the test user name).');

  const ids = new Set<string>();
  const steps = (path: string, v: unknown, max: number): JourneyStep[] => {
    if (!Array.isArray(v) || !v.length || v.length > max) {
      add(path, `Must be a list of 1 to ${max} steps.`);
      return [];
    }
    const out: JourneyStep[] = [];
    v.forEach((s: unknown, i) => {
      const p = `${path}[${i}]`;
      if (!isObj(s)) return add(p, 'Must be a step.');
      keys(p, s, ['id', 'title', 'action', 'effect', 'expect', 'quickAfter', 'holdMs', 'during', 'budgetMs', 'maxRecoveries', 'covers']);
      if (typeof s.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(s.id)) add(`${p}.id`, 'Must be letters, digits, "-" or "_" (max 60).');
      else if (ids.has(s.id) || ['start', 'preconditions', 'goal', 'read-back'].includes(s.id)) add(`${p}.id`, `"${s.id}" is already used.`);
      else ids.add(s.id);
      if (s.title !== undefined && text(`${p}.title`, s.title, 200)) viaWorkflow(`${p}.title`, { type: 'reload' }, [{ kind: 'title', contains: s.title }]);
      int(`${p}.budgetMs`, s.budgetMs, JOURNEY_LIMITS.minBudgetMs, JOURNEY_LIMITS.maxStepBudgetMs);
      int(`${p}.maxRecoveries`, s.maxRecoveries, 0, JOURNEY_LIMITS.maxRecoveries);
      if (s.covers !== undefined && (!Array.isArray(s.covers) || s.covers.some((c) => !(JOURNEY_CONDITIONS as readonly unknown[]).includes(c)))) add(`${p}.covers`, `Must be a list of ${JOURNEY_CONDITIONS.join(', ')}.`);
      if (s.effect !== undefined && s.effect !== 'view' && s.effect !== 'mutates') add(`${p}.effect`, 'Must be view or mutates.');
      if (!isObj(s.action) || !(JOURNEY_ACTIONS as readonly unknown[]).includes(s.action.type)) return add(`${p}.action.type`, `Must be one of ${JOURNEY_ACTIONS.join(', ')}.`);
      const step = s as unknown as JourneyStep;
      viaWorkflow(`${p}.action`, s.action, []);
      checks(`${p}.expect`, s.expect, NEEDS_EXPECT.has(step.action.type));
      checks(`${p}.during`, s.during);
      int(`${p}.holdMs`, s.holdMs, 0, JOURNEY_LIMITS.maxHoldMs);
      if (s.holdMs !== undefined && s.expect === undefined) add(`${p}.holdMs`, 'Needs an expected state to hold.');
      if (s.quickAfter !== undefined) {
        if (!Array.isArray(s.quickAfter) || !s.quickAfter.length || s.quickAfter.length > JOURNEY_LIMITS.maxQuickClicks) add(`${p}.quickAfter`, `Must be a list of 1 to ${JOURNEY_LIMITS.maxQuickClicks} controls.`);
        else if (step.action.type !== 'click' || step.effect !== 'view') add(`${p}.quickAfter`, 'Only for a click declared "view": quick clicks may not change data.');
        else
          s.quickAfter.forEach((target: unknown, n) => {
            const q = `${p}.quickAfter[${n}]`;
            if (!isObj(target)) return add(q, 'Must be a control, for example { "role": "button", "name": "Next" }.');
            const click = { type: 'click', target } as BrowserAction;
            viaWorkflow(q, click, []);
            const why = consequential(click);
            if (why) add(q, `This control may change data, so it cannot be clicked quickly: ${why}`);
          });
      }
      if (step.effect === 'view') {
        const why = consequential(step.action);
        if (why) add(`${p}.effect`, `This step may change data, so it cannot be declared "view": ${why}`);
      }
      out.push(step);
    });
    return out;
  };
  const list = steps('steps', raw.steps, JOURNEY_LIMITS.maxSteps);
  if (raw.teardown !== undefined) {
    const t = steps('teardown', raw.teardown, JOURNEY_LIMITS.maxTeardownSteps);
    // After a failure the tab can be anywhere: never act on a page the teardown did not open itself.
    if (t.length && t[0]!.action.type !== 'navigate') add('teardown[0].action.type', 'A teardown starts with navigate.');
  }
  if (raw.resettable && raw.teardown === undefined) add('resettable', 'Only a journey with a teardown can be reset.');
  if (raw.never !== undefined) {
    if (!Array.isArray(raw.never)) add('never', 'Must be a list.');
    else {
      raw.never.forEach((c: unknown, i) => isObj(c) && keys(`never[${i}]`, c, c.kind === 'text' ? ['kind', 'contains'] : ['kind', 'target']));
      if (raw.never.some((c: unknown) => !isObj(c) || (c.kind !== 'text' && c.kind !== 'element'))) add('never', 'Each entry is a text or an element.');
      else checks('never', raw.never);
    }
  }

  if (!isObj(raw.goal)) add('goal', 'Must be an object.');
  else {
    const goal = raw.goal;
    keys('goal', goal, ['description', 'checks', 'budgetMs', 'readBack']);
    text('goal.description', goal.description, 500);
    int('goal.budgetMs', goal.budgetMs, JOURNEY_LIMITS.minBudgetMs, JOURNEY_LIMITS.maxStepBudgetMs);
    const end = checks('goal.checks', goal.checks);
    if (goal.readBack !== undefined) {
      const rb = goal.readBack;
      if (!isObj(rb)) add('goal.readBack', 'Must be an object.');
      else {
        keys('goal.readBack', rb, ['via', 'checks']);
        if (isObj(rb.via)) {
          keys('goal.readBack.via', rb.via, ['url']);
          viaWorkflow('goal.readBack.via', { type: 'navigate', url: rb.via.url }, []);
        } else if (rb.via !== 'reload') add('goal.readBack.via', 'Must be "reload" or { "url": … }.');
        checks('goal.readBack.checks', rb.checks);
        if (!end.length) add('goal.readBack', 'A read-back needs goal checks.');
        for (const c of ((rb.checks ?? end) as JourneyCheck[]) || []) if (isObj(c) && 'added' in c && c.added !== undefined) add('goal.readBack', 'Use count: "added" has no meaning after a new page load.');
      }
    } else if (end.length) {
      const changing = list.find((s) => mutates(s));
      if (changing) add('goal.readBack', `Step "${changing.id}" may change data: verify the result with a read-back after a reload or on a second page (or declare the step "view" if it changes nothing).`);
      else if (CLAIMS_STORED.test(JSON.stringify([goal, list.map((s) => s.expect ?? [])]))) add('goal.readBack', 'The journey says something was saved or sent: verify it with a read-back.');
    }
    for (const c of end) if (isObj(c) && 'added' in c && c.added !== undefined) add('goal.checks', 'Use count: "added" compares with the moment before one step.');
  }

  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      const why = notTestData(v);
      if (why) add(path, `Use test data only: this ${why}.`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(raw, '');

  const checked = validateWorkflowDefinition({ ...compileWorkflow('check', flow, []), allowedDomains: undefined, parameters: [...params].map((name) => ({ name, type: 'string', required: true })) });
  if (!checked.ok) for (const e of checked.errors) add(e.path.replace(/^steps\[(\d+)\](\.(expect|action))?/, (_m, i: string) => at[Number(i)] ?? ''), e.message);
  if (problems.length) return { ok: false, problems };
  return { ok: true, definition: JSON.parse(JSON.stringify(raw)) as JourneyDefinition };
}

export const isTextCheck = (c: JourneyCheck): c is TextCheck => c.kind === 'text';
export const isCanvasCheck = (c: JourneyCheck): c is CanvasCheck => c.kind === 'canvas';
export { asStepChecks };
