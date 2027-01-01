/**
 * Runtime validation of workflow definitions (issue #18).
 *
 * Definitions come from storage, imports or a model, so nothing about their
 * shape is trusted. `validateWorkflowDefinition` checks every field against
 * the contracts in ./types.ts and returns all problems with a JSON path, or a
 * normalised copy that is safe to store and run. Validation is deterministic
 * and runs before anything is persisted or executed; it never relaxes the
 * global security policy (approvals, blocked actions and domain settings are
 * still applied to each action at run time).
 */
import { INSPECT_PARTS, type ActionType } from '../shared/types/actions';
import type { ErrorCode } from '../shared/types/results';
import { domainMatches, isRestrictedUrl, normalizeNavigableUrl } from '../shared/util/url';
import { WORKFLOW_SCHEMA_VERSION, WORKFLOW_SCHEMA_VERSIONS_READ, type WorkflowDefinition, type WorkflowParameter, type WorkflowStep } from './types';

export const WORKFLOW_LIMITS = {
  maxSteps: 500,
  maxDepth: 8,
  maxParameters: 50,
  maxCompletionCriteria: 20,
  maxAllowedDomains: 50,
  maxBudgetActions: 10_000,
  maxBudgetPages: 1_000,
  maxBudgetMinutes: 24 * 60,
  maxRetryAttempts: 10,
  maxBackoffMs: 10 * 60_000,
  maxActionTimeoutMs: 5 * 60_000,
  maxVersion: 1_000_000,
  idLength: 64,
  nameLength: 120,
  descriptionLength: 2_000,
  textLength: 4_000,
  maxStepChecks: 10,
  maxCheckCount: 1_000,
} as const;

export interface WorkflowValidationError {
  /** JSON path, e.g. `steps[2].then[0].action.url`. */
  path: string;
  message: string;
}

export type WorkflowValidationResult = { ok: true; definition: WorkflowDefinition } | { ok: false; errors: WorkflowValidationError[] };

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEMPLATE_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\}\}/g;
const PARAM_TYPES = ['string', 'number', 'boolean', 'url', 'spreadsheet', 'column'] as const;
const SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right', 'top', 'bottom'];
/** Error codes a retry rule may list (exported for the form editor). */
export const RETRYABLE_CODES: readonly ErrorCode[] = ['TIMEOUT', 'NAVIGATION_FAILED', 'CONTENT_SCRIPT_UNAVAILABLE', 'TARGET_NOT_FOUND', 'TARGET_NOT_INTERACTABLE', 'TARGET_OCCLUDED', 'STALE_REF', 'MODEL_ERROR', 'DATA_SOURCE_ERROR', 'INTERNAL'];

type Obj = Record<string, unknown>;

class Collector {
  readonly errors: WorkflowValidationError[] = [];
  add(path: string, message: string): void {
    if (this.errors.length < 200) this.errors.push({ path, message });
  }
}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function strictKeys(c: Collector, path: string, o: Obj, allowed: readonly string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) c.add(path ? `${path}.${k}` : k, 'Unknown field.');
}

function str(c: Collector, path: string, v: unknown, opts: { max: number; required?: boolean; allowEmpty?: boolean }): v is string {
  if (v === undefined && !opts.required) return false;
  if (typeof v !== 'string') {
    c.add(path, 'Must be a string.');
    return false;
  }
  if (!opts.allowEmpty && !v.trim()) {
    c.add(path, 'Must not be empty.');
    return false;
  }
  if (v.length > opts.max) {
    c.add(path, `Must be at most ${opts.max} characters.`);
    return false;
  }
  return true;
}

function bool(c: Collector, path: string, v: unknown, required = false): void {
  if (v === undefined && !required) return;
  if (typeof v !== 'boolean') c.add(path, 'Must be true or false.');
}

function intIn(c: Collector, path: string, v: unknown, min: number, max: number, required = false): void {
  if (v === undefined && !required) return;
  if (!isInt(v) || v < min || v > max) c.add(path, `Must be an integer from ${min} to ${max}.`);
}

/** Names in scope for `{{name}}` templates: parameters plus enclosing forEach variables. */
type Scope = ReadonlySet<string>;

function templates(c: Collector, path: string, text: string, scope: Scope): number {
  let n = 0;
  for (const m of text.matchAll(TEMPLATE_RE)) {
    n++;
    if (!scope.has(m[1]!)) c.add(path, `Unknown template variable "${m[1]}".`);
  }
  const stripped = text.replace(TEMPLATE_RE, '');
  if (stripped.includes('{{') || stripped.includes('}}')) c.add(path, 'Malformed template: use {{name}}.');
  return n;
}

function text(c: Collector, path: string, v: unknown, scope: Scope, opts: { max?: number; required?: boolean } = {}): void {
  if (str(c, path, v, { max: opts.max ?? WORKFLOW_LIMITS.textLength, required: opts.required ?? true })) templates(c, path, v, scope);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const TARGET_FIELDS = ['role', 'name', 'text', 'label', 'placeholder', 'selector'] as const;

function target(c: Collector, path: string, v: unknown, scope: Scope, required: boolean): void {
  if (v === undefined && !required) return;
  if (!isObj(v)) {
    c.add(path, 'Must be an element description.');
    return;
  }
  if ('ref' in v) c.add(`${path}.ref`, 'Snapshot refs are only valid for one page load; describe the element by role, name, text or label.');
  strictKeys(c, path, v, [...TARGET_FIELDS, 'ref', 'exact', 'nth']);
  let any = false;
  for (const f of TARGET_FIELDS) {
    if (v[f] === undefined) continue;
    any = true;
    text(c, `${path}.${f}`, v[f], scope, { max: 500 });
  }
  if (!any) c.add(path, 'Describe the element with at least one of role, name, text, label, placeholder or selector.');
  bool(c, `${path}.exact`, v.exact);
  intIn(c, `${path}.nth`, v.nth, 0, 1_000);
}

function url(c: Collector, path: string, v: unknown, scope: Scope, allowedDomains: readonly string[] | undefined): void {
  if (!str(c, path, v, { max: 2_048, required: true })) return;
  const n = templates(c, path, v, scope);
  let host: string | undefined;
  if (n === 0) {
    const normalized = normalizeNavigableUrl(v);
    if (!normalized || isRestrictedUrl(normalized)) {
      c.add(path, 'Must be an http(s) address the extension may open.');
      return;
    }
    host = new URL(normalized).hostname;
  } else {
    // A literal host before any template can still be checked now; a templated host is checked at run time.
    const m = /^https?:\/\/([^/{}?#:]+)(?=[/:?#]|$)/i.exec(v);
    host = m?.[1];
    if (!m && !/^\{\{/.test(v.trim())) c.add(path, 'A templated address must start with http(s):// or with a template.');
  }
  if (host && allowedDomains?.length && !allowedDomains.some((d) => domainMatches(host!, d))) {
    c.add(path, `Host "${host}" is not in this workflow's allowedDomains.`);
  }
}

function waitCondition(c: Collector, path: string, v: unknown, scope: Scope): void {
  if (!isObj(v)) {
    c.add(path, 'Must be a wait condition.');
    return;
  }
  switch (v.kind) {
    case 'selector':
      strictKeys(c, path, v, ['kind', 'selector', 'state']);
      text(c, `${path}.selector`, v.selector, scope, { max: 500 });
      if (v.state !== undefined && !['attached', 'visible', 'detached'].includes(v.state as string)) c.add(`${path}.state`, 'Must be attached, visible or detached.');
      return;
    case 'text':
      strictKeys(c, path, v, ['kind', 'text']);
      text(c, `${path}.text`, v.text, scope, { max: 500 });
      return;
    case 'urlIncludes':
      strictKeys(c, path, v, ['kind', 'value']);
      text(c, `${path}.value`, v.value, scope, { max: 2_048 });
      return;
    case 'loadComplete':
      strictKeys(c, path, v, ['kind']);
      return;
    case 'idle':
      strictKeys(c, path, v, ['kind', 'quietMs']);
      intIn(c, `${path}.quietMs`, v.quietMs, 0, 60_000);
      return;
    default:
      c.add(`${path}.kind`, 'Must be selector, text, urlIncludes, loadComplete or idle.');
  }
}

type ActionCheck = (c: Collector, path: string, a: Obj, scope: Scope, domains: readonly string[] | undefined) => readonly string[];

/** Keyed by every ActionType, so adding an action type without a validator fails typecheck. */
const ACTIONS: Record<ActionType, ActionCheck> = {
  navigate: (c, p, a, s, d) => (url(c, `${p}.url`, a.url, s, d), ['url']),
  openTab: (c, p, a, s, d) => (url(c, `${p}.url`, a.url, s, d), bool(c, `${p}.active`, a.active), ['url', 'active']),
  back: () => [],
  forward: () => [],
  reload: () => [],
  closeTab: () => [],
  switchTab: () => [],
  listTabs: () => [],
  snapshot: (c, p, a) => (bool(c, `${p}.viewportOnly`, a.viewportOnly), intIn(c, `${p}.maxElements`, a.maxElements, 1, 1_000), ['viewportOnly', 'maxElements']),
  click: (c, p, a, s) => (target(c, `${p}.target`, a.target, s, true), ['target']),
  // A point is only meaningful against the screenshot it was chosen in (M4 phase 4.2): never stored in a workflow.
  clickAt: (c, p) => (c.add(`${p}.type`, 'clickAt cannot be stored in a workflow: point clicks are chosen from a live screenshot by the agent and approved one by one.'), []),
  type: (c, p, a, s) => {
    target(c, `${p}.target`, a.target, s, true);
    if (str(c, `${p}.text`, a.text, { max: WORKFLOW_LIMITS.textLength, required: true, allowEmpty: true })) templates(c, `${p}.text`, a.text as string, s);
    bool(c, `${p}.clear`, a.clear);
    bool(c, `${p}.pressEnter`, a.pressEnter);
    return ['target', 'text', 'clear', 'pressEnter'];
  },
  pressKey: (c, p, a, s) => (str(c, `${p}.key`, a.key, { max: 40, required: true }), target(c, `${p}.target`, a.target, s, false), ['key', 'target']),
  scroll: (c, p, a, s) => {
    if (a.direction !== undefined && !SCROLL_DIRECTIONS.includes(a.direction as string)) c.add(`${p}.direction`, `Must be one of ${SCROLL_DIRECTIONS.join(', ')}.`);
    intIn(c, `${p}.amount`, a.amount, 1, 100_000);
    target(c, `${p}.target`, a.target, s, false);
    return ['direction', 'amount', 'target'];
  },
  select: (c, p, a, s) => (target(c, `${p}.target`, a.target, s, true), text(c, `${p}.value`, a.value, s, { max: 500 }), ['target', 'value']),
  check: (c, p, a, s) => (target(c, `${p}.target`, a.target, s, true), bool(c, `${p}.checked`, a.checked, true), ['target', 'checked']),
  extractText: (c, p, a, s) => (target(c, `${p}.target`, a.target, s, false), intIn(c, `${p}.maxLength`, a.maxLength, 1, 100_000), ['target', 'maxLength']),
  inspectPage: (c, p, a) => {
    if (a.include !== undefined && (!Array.isArray(a.include) || a.include.some((x) => !(INSPECT_PARTS as readonly unknown[]).includes(x)))) c.add(`${p}.include`, `Must be a list of ${INSPECT_PARTS.join(', ')}.`);
    intIn(c, `${p}.maxLinks`, a.maxLinks, 0, 200);
    intIn(c, `${p}.maxTextLength`, a.maxTextLength, 1, 100_000);
    return ['include', 'maxLinks', 'maxTextLength'];
  },
  waitFor: (c, p, a, s) => (waitCondition(c, `${p}.condition`, a.condition, s), ['condition']),
  screenshot: (c, p, a) => {
    if (a.format !== undefined && a.format !== 'png' && a.format !== 'jpeg') c.add(`${p}.format`, 'Must be png or jpeg.');
    intIn(c, `${p}.quality`, a.quality, 1, 100);
    return ['format', 'quality'];
  },
};

const CHECK_KINDS = ['url', 'title', 'element'] as const;

/** Typed step checks (PERF-12): `added` (a change since the action) is only meaningful after it. */
function checks(c: Collector, path: string, v: unknown, scope: Scope, post: boolean): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.length === 0) {
    c.add(path, 'Must be a non-empty list of checks (leave the field out for none).');
    return;
  }
  if (v.length > WORKFLOW_LIMITS.maxStepChecks) c.add(path, `At most ${WORKFLOW_LIMITS.maxStepChecks} checks.`);
  v.forEach((x, i) => {
    const at = `${path}[${i}]`;
    if (!isObj(x) || !CHECK_KINDS.includes(x.kind as (typeof CHECK_KINDS)[number])) {
      c.add(`${at}.kind`, `Must be one of ${CHECK_KINDS.join(', ')}.`);
      return;
    }
    switch (x.kind) {
      case 'url':
        strictKeys(c, at, x, ['kind', 'equals', 'host']);
        if (x.equals === undefined && x.host === undefined) c.add(at, 'Give the address (equals) or the host.');
        if (x.equals !== undefined) text(c, `${at}.equals`, x.equals, scope, { max: 2_048 });
        if (x.host !== undefined) text(c, `${at}.host`, x.host, scope, { max: 253 });
        return;
      case 'title':
        strictKeys(c, at, x, ['kind', 'contains']);
        text(c, `${at}.contains`, x.contains, scope, { max: 500 });
        return;
      case 'element': {
        strictKeys(c, at, x, ['kind', 'target', 'count', 'added', 'absent', 'value', 'checked', 'expanded', 'disabled']);
        target(c, `${at}.target`, x.target, scope, true);
        intIn(c, `${at}.count`, x.count, 0, WORKFLOW_LIMITS.maxCheckCount);
        intIn(c, `${at}.added`, x.added, 0, WORKFLOW_LIMITS.maxCheckCount);
        if (x.added !== undefined && !post) c.add(`${at}.added`, 'A change since the action can only be checked after it (in expect).');
        bool(c, `${at}.absent`, x.absent);
        if (x.value !== undefined) text(c, `${at}.value`, x.value, scope, { max: WORKFLOW_LIMITS.textLength });
        bool(c, `${at}.checked`, x.checked);
        bool(c, `${at}.expanded`, x.expanded);
        bool(c, `${at}.disabled`, x.disabled);
        const counting = [x.count, x.added, x.absent].filter((y) => y !== undefined).length;
        const state = [x.value, x.checked, x.expanded, x.disabled].some((y) => y !== undefined);
        if (counting > 1) c.add(at, 'Use only one of count, added and absent.');
        if (counting && state) c.add(at, 'A state (value, checked, expanded, disabled) applies to one element: do not combine it with count, added or absent.');
        return;
      }
    }
  });
}

function action(c: Collector, path: string, v: unknown, scope: Scope, domains: readonly string[] | undefined): void {
  if (!isObj(v)) {
    c.add(path, 'Must be a browser action.');
    return;
  }
  const check = typeof v.type === 'string' && Object.hasOwn(ACTIONS, v.type) ? ACTIONS[v.type as ActionType] : undefined;
  if (!check) {
    c.add(`${path}.type`, 'Unknown action type.');
    return;
  }
  // Tab ids are not stable across runs or browser restarts; workflows act on the run's own tab.
  if ('tabId' in v) c.add(`${path}.tabId`, 'Workflows may not name a tab id.');
  intIn(c, `${path}.timeoutMs`, v.timeoutMs, 1, WORKFLOW_LIMITS.maxActionTimeoutMs);
  const fields = check(c, path, v, scope, domains);
  strictKeys(c, path, v, ['type', 'tabId', 'timeoutMs', ...fields]);
}

function retry(c: Collector, path: string, v: unknown, repeatable: boolean): void {
  if (v === undefined) return;
  if (!isObj(v)) {
    c.add(path, 'Must be a retry rule.');
    return;
  }
  strictKeys(c, path, v, ['maxAttempts', 'backoffMs', 'retryOn']);
  intIn(c, `${path}.maxAttempts`, v.maxAttempts, 1, WORKFLOW_LIMITS.maxRetryAttempts, true);
  intIn(c, `${path}.backoffMs`, v.backoffMs, 0, WORKFLOW_LIMITS.maxBackoffMs, true);
  if (!Array.isArray(v.retryOn) || v.retryOn.length === 0) c.add(`${path}.retryOn`, 'List the error codes that may be retried.');
  else
    v.retryOn.forEach((code, i) => {
      if (!RETRYABLE_CODES.includes(code as ErrorCode)) c.add(`${path}.retryOn[${i}]`, `"${String(code)}" may not be retried (approval, policy, consent and permission outcomes never are).`);
    });
  if (!repeatable && isInt(v.maxAttempts) && v.maxAttempts > 1) {
    c.add(`${path}.maxAttempts`, 'Only steps declared idempotent may be retried automatically; a non-idempotent step needs a person to confirm its outcome.');
  }
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

interface StepContext {
  c: Collector;
  ids: Set<string>;
  count: number;
  domains: readonly string[] | undefined;
  params: ReadonlySet<string>;
}

function steps(ctx: StepContext, path: string, v: unknown, scope: Scope, depth: number): void {
  const { c } = ctx;
  if (!Array.isArray(v) || v.length === 0) {
    c.add(path, 'Must be a non-empty list of steps.');
    return;
  }
  if (depth > WORKFLOW_LIMITS.maxDepth) {
    c.add(path, `Steps may be nested at most ${WORKFLOW_LIMITS.maxDepth} deep.`);
    return;
  }
  v.forEach((s, i) => step(ctx, `${path}[${i}]`, s, scope, depth));
}

function step(ctx: StepContext, path: string, v: unknown, scope: Scope, depth: number): void {
  const { c } = ctx;
  if (++ctx.count === WORKFLOW_LIMITS.maxSteps + 1) c.add(path, `A workflow may have at most ${WORKFLOW_LIMITS.maxSteps} steps.`);
  if (!isObj(v)) {
    c.add(path, 'Must be a step.');
    return;
  }
  if (typeof v.id !== 'string' || !ID_RE.test(v.id) || v.id.length > WORKFLOW_LIMITS.idLength) c.add(`${path}.id`, 'Must be letters, digits, "-" or "_" (max 64).');
  else if (ctx.ids.has(v.id)) c.add(`${path}.id`, `Duplicate step id "${v.id}".`);
  else ctx.ids.add(v.id);

  switch (v.type) {
    case 'action':
      strictKeys(c, path, v, ['id', 'type', 'action', 'idempotent', 'retry', 'checkpoint', 'require', 'expect']);
      checks(c, `${path}.require`, v.require, scope, false);
      checks(c, `${path}.expect`, v.expect, scope, true);
      action(c, `${path}.action`, v.action, scope, ctx.domains);
      bool(c, `${path}.idempotent`, v.idempotent, true);
      retry(c, `${path}.retry`, v.retry, v.idempotent === true);
      bool(c, `${path}.checkpoint`, v.checkpoint);
      return;
    case 'agent':
      strictKeys(c, path, v, ['id', 'type', 'instruction', 'retry', 'checkpoint']);
      text(c, `${path}.instruction`, v.instruction, scope);
      // An agent step can take any action, so it is never treated as idempotent.
      retry(c, `${path}.retry`, v.retry, false);
      bool(c, `${path}.checkpoint`, v.checkpoint);
      return;
    case 'if':
      strictKeys(c, path, v, ['id', 'type', 'condition', 'then', 'else']);
      text(c, `${path}.condition`, v.condition, scope, { max: 500 });
      steps(ctx, `${path}.then`, v.then, scope, depth + 1);
      if (v.else !== undefined) steps(ctx, `${path}.else`, v.else, scope, depth + 1);
      return;
    case 'forEach': {
      strictKeys(c, path, v, ['id', 'type', 'items', 'as', 'body']);
      if (typeof v.items !== 'string' || !ctx.params.has(v.items.trim())) c.add(`${path}.items`, 'Must name a declared parameter.');
      let inner = scope;
      if (typeof v.as !== 'string' || !IDENT_RE.test(v.as)) c.add(`${path}.as`, 'Must be an identifier.');
      else if (scope.has(v.as)) c.add(`${path}.as`, `"${v.as}" shadows a parameter or an outer loop variable.`);
      else inner = new Set([...scope, v.as]);
      steps(ctx, `${path}.body`, v.body, inner, depth + 1);
      return;
    }
    case 'pauseForUser':
      strictKeys(c, path, v, ['id', 'type', 'message']);
      text(c, `${path}.message`, v.message, scope, { max: 1_000 });
      return;
    default:
      c.add(`${path}.type`, 'Must be action, agent, if, forEach or pauseForUser.');
  }
}

// ---------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------

function defaultMatches(type: WorkflowParameter['type'], v: unknown): boolean {
  switch (type) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'url':
      return typeof v === 'string' && !!normalizeNavigableUrl(v) && !isRestrictedUrl(normalizeNavigableUrl(v)!);
    default:
      return typeof v === 'string';
  }
}

function parameters(c: Collector, v: unknown): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(v)) {
    c.add('parameters', 'Must be a list (use [] for none).');
    return names;
  }
  if (v.length > WORKFLOW_LIMITS.maxParameters) c.add('parameters', `At most ${WORKFLOW_LIMITS.maxParameters} parameters.`);
  v.forEach((p, i) => {
    const path = `parameters[${i}]`;
    if (!isObj(p)) {
      c.add(path, 'Must be a parameter.');
      return;
    }
    strictKeys(c, path, p, ['name', 'type', 'required', 'description', 'default']);
    if (typeof p.name !== 'string' || !IDENT_RE.test(p.name) || p.name.length > WORKFLOW_LIMITS.idLength) c.add(`${path}.name`, 'Must be an identifier.');
    else if (names.has(p.name)) c.add(`${path}.name`, `Duplicate parameter "${p.name}".`);
    else names.add(p.name);
    if (!PARAM_TYPES.includes(p.type as WorkflowParameter['type'])) c.add(`${path}.type`, `Must be one of ${PARAM_TYPES.join(', ')}.`);
    else if (p.default !== undefined && !defaultMatches(p.type as WorkflowParameter['type'], p.default)) c.add(`${path}.default`, `Does not match type ${String(p.type)}.`);
    bool(c, `${path}.required`, p.required, true);
    str(c, `${path}.description`, p.description, { max: 500 });
  });
  return names;
}

function domainList(c: Collector, v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0) {
    c.add('allowedDomains', 'Must be a non-empty list of domains, or omitted.');
    return undefined;
  }
  if (v.length > WORKFLOW_LIMITS.maxAllowedDomains) c.add('allowedDomains', `At most ${WORKFLOW_LIMITS.maxAllowedDomains} domains.`);
  const ok: string[] = [];
  v.forEach((d, i) => {
    // Bare hostnames or "*.host" only: no schemes, paths, ports or a lone wildcard.
    if (typeof d !== 'string' || !/^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(d.trim()) || d.trim().length > 253) c.add(`allowedDomains[${i}]`, 'Must be a hostname such as example.com or *.example.com.');
    else ok.push(d.trim().toLowerCase());
  });
  return ok;
}

function budget(c: Collector, v: unknown): void {
  if (v === undefined) return;
  if (!isObj(v)) {
    c.add('budget', 'Must be an object with maxActions, maxPages and/or maxMinutes.');
    return;
  }
  strictKeys(c, 'budget', v, ['maxActions', 'maxPages', 'maxMinutes']);
  if (v.maxActions === undefined && v.maxPages === undefined && v.maxMinutes === undefined) c.add('budget', 'Set at least one of maxActions, maxPages or maxMinutes, or omit the budget.');
  intIn(c, 'budget.maxActions', v.maxActions, 1, WORKFLOW_LIMITS.maxBudgetActions);
  intIn(c, 'budget.maxPages', v.maxPages, 1, WORKFLOW_LIMITS.maxBudgetPages);
  intIn(c, 'budget.maxMinutes', v.maxMinutes, 1, WORKFLOW_LIMITS.maxBudgetMinutes);
}

const PROFILE_MODES = ['read_only', 'approve_changes'] as const;

function domainProfiles(c: Collector, v: unknown): { domain: string; mode: (typeof PROFILE_MODES)[number] }[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0) {
    c.add('domainProfiles', 'Must be a non-empty list of profiles, or omitted.');
    return undefined;
  }
  if (v.length > WORKFLOW_LIMITS.maxAllowedDomains) c.add('domainProfiles', `At most ${WORKFLOW_LIMITS.maxAllowedDomains} profiles.`);
  const out: { domain: string; mode: (typeof PROFILE_MODES)[number] }[] = [];
  const seen = new Set<string>();
  v.forEach((p, i) => {
    const path = `domainProfiles[${i}]`;
    if (!isObj(p)) {
      c.add(path, 'Must be { domain, mode }.');
      return;
    }
    strictKeys(c, path, p, ['domain', 'mode']);
    const d = typeof p.domain === 'string' ? p.domain.trim().toLowerCase() : '';
    if (!d || !/^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+$/.test(d) || d.length > 253) c.add(`${path}.domain`, 'Must be a hostname such as example.com or *.example.com.');
    else if (seen.has(d)) c.add(`${path}.domain`, `Duplicate profile for "${d}".`);
    else seen.add(d);
    if (!PROFILE_MODES.includes(p.mode as (typeof PROFILE_MODES)[number])) c.add(`${path}.mode`, `Must be one of ${PROFILE_MODES.join(', ')}.`);
    else if (d) out.push({ domain: d, mode: p.mode as (typeof PROFILE_MODES)[number] });
  });
  return out;
}

export function validateWorkflowDefinition(raw: unknown): WorkflowValidationResult {
  const c = new Collector();
  if (!isObj(raw)) return { ok: false, errors: [{ path: '', message: 'A workflow definition must be an object.' }] };
  strictKeys(c, '', raw, ['schemaVersion', 'id', 'name', 'description', 'version', 'parameters', 'steps', 'completionCriteria', 'allowedDomains', 'budget', 'domainProfiles']);
  if (raw.schemaVersion !== undefined && !WORKFLOW_SCHEMA_VERSIONS_READ.includes(raw.schemaVersion as number)) {
    c.add('schemaVersion', `Format ${String(raw.schemaVersion)} is not supported by this version of the extension (supports ${WORKFLOW_SCHEMA_VERSIONS_READ.join(' and ')}).`);
    return { ok: false, errors: c.errors };
  }
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id) || raw.id.length > WORKFLOW_LIMITS.idLength) c.add('id', 'Must be letters, digits, "-" or "_" (max 64).');
  str(c, 'name', raw.name, { max: WORKFLOW_LIMITS.nameLength, required: true });
  str(c, 'description', raw.description, { max: WORKFLOW_LIMITS.descriptionLength, required: true, allowEmpty: true });
  intIn(c, 'version', raw.version, 1, WORKFLOW_LIMITS.maxVersion, true);
  const params = parameters(c, raw.parameters);
  const domains = domainList(c, raw.allowedDomains);
  budget(c, raw.budget);
  const profiles = domainProfiles(c, raw.domainProfiles);
  steps({ c, ids: new Set(), count: 0, domains, params }, 'steps', raw.steps, params, 1);
  if (!Array.isArray(raw.completionCriteria)) c.add('completionCriteria', 'Must be a list (use [] for none).');
  else {
    if (raw.completionCriteria.length > WORKFLOW_LIMITS.maxCompletionCriteria) c.add('completionCriteria', `At most ${WORKFLOW_LIMITS.maxCompletionCriteria} criteria.`);
    raw.completionCriteria.forEach((x, i) => text(c, `completionCriteria[${i}]`, x, params, { max: 500 }));
  }
  if (c.errors.length) return { ok: false, errors: c.errors };
  // Plain JSON copy: drops prototypes and anything non-serialisable; fills the format version.
  const definition = JSON.parse(JSON.stringify(raw)) as WorkflowDefinition;
  definition.schemaVersion = WORKFLOW_SCHEMA_VERSION;
  if (domains) definition.allowedDomains = domains;
  if (profiles) definition.domainProfiles = profiles;
  return { ok: true, definition };
}

/** Deterministic JSON with sorted keys, used to compare definition content. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Walks every step depth-first with its path of ids, e.g. for cursor checks. */
export function* walkSteps(list: readonly WorkflowStep[], prefix: readonly string[] = []): Generator<{ step: WorkflowStep; path: string[] }> {
  for (const s of list) {
    const path = [...prefix, s.id];
    yield { step: s, path };
    if (s.type === 'if') {
      yield* walkSteps(s.then, path);
      if (s.else) yield* walkSteps(s.else, path);
    } else if (s.type === 'forEach') yield* walkSteps(s.body, path);
  }
}
