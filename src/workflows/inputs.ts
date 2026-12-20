/**
 * Run inputs and template rendering for the workflow engine (M5 phase 5.1).
 *
 * Inputs come from the person starting a run. They are checked against the
 * definition's parameters before anything runs. Templates (`{{name}}`) are
 * filled with plain text only: a value can never add fields to an action,
 * change its type or turn into another template.
 */
import type { BrowserAction } from '../shared/types/actions';
import { AgentError } from '../shared/types/results';
import { domainMatches, isRestrictedUrl, normalizeNavigableUrl } from '../shared/util/url';
import type { StepCheck, WorkflowDefinition, WorkflowParameter } from './types';

export const RUN_LIMITS = {
  /** Items one forEach may iterate over. */
  maxItems: 500,
  /** Characters in one input value. */
  maxValueLength: 10_000,
  /** Step starts per run (all iterations), so a run always ends. */
  maxStepRuns: 2_000,
  /** Characters of a step's output kept in its checkpoint (extracted text). */
  maxOutputLength: 4_000,
} as const;

export interface InputProblem {
  name: string;
  message: string;
}

export type InputCheck = { ok: true; values: Record<string, unknown> } | { ok: false; problems: InputProblem[] };

function coerce(p: WorkflowParameter, raw: unknown): { value: unknown } | { error: string } {
  switch (p.type) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      return Number.isFinite(n) ? { value: n } : { error: 'Must be a number.' };
    }
    case 'boolean':
      if (typeof raw === 'boolean') return { value: raw };
      if (raw === 'true' || raw === 'false') return { value: raw === 'true' };
      return { error: 'Must be true or false.' };
    case 'url': {
      const u = typeof raw === 'string' ? normalizeNavigableUrl(raw) : null;
      return u && !isRestrictedUrl(u) ? { value: u } : { error: 'Must be an http(s) address the extension may open.' };
    }
    default:
      if (typeof raw === 'string') return raw.length > RUN_LIMITS.maxValueLength ? { error: `At most ${RUN_LIMITS.maxValueLength} characters.` } : { value: raw };
      if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) return raw.length > RUN_LIMITS.maxItems ? { error: `At most ${RUN_LIMITS.maxItems} items.` } : { value: [...raw] };
      return { error: 'Must be text.' };
  }
}

/** Checks a run's inputs: required values present, types right, defaults applied, no unknown names. */
export function checkInputs(def: WorkflowDefinition, raw: Record<string, unknown>): InputCheck {
  const problems: InputProblem[] = [];
  const values: Record<string, unknown> = {};
  const known = new Set(def.parameters.map((p) => p.name));
  for (const k of Object.keys(raw)) if (!known.has(k)) problems.push({ name: k, message: 'Not a parameter of this workflow.' });
  for (const p of def.parameters) {
    const given = raw[p.name];
    const missing = given === undefined || given === null || (typeof given === 'string' && given.trim() === '');
    if (missing) {
      if (p.default !== undefined) values[p.name] = p.default;
      else if (p.required) problems.push({ name: p.name, message: 'Required.' });
      continue;
    }
    const r = coerce(p, given);
    if ('error' in r) problems.push({ name: p.name, message: r.error });
    else values[p.name] = r.value;
  }
  return problems.length ? { ok: false, problems } : { ok: true, values };
}

/** The items of a forEach: a list input as given, or a text input split into non-empty lines. */
export function itemsOf(value: unknown): string[] {
  const list = Array.isArray(value) ? value.map((x) => String(x)) : typeof value === 'string' ? value.split(/\r?\n/) : value === undefined ? [] : [String(value)];
  const items = list.map((s) => s.trim()).filter(Boolean);
  if (items.length > RUN_LIMITS.maxItems) throw new AgentError('BUDGET_EXCEEDED', `A loop may go over at most ${RUN_LIMITS.maxItems} items (got ${items.length}).`, false);
  return items;
}

const TEMPLATE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\}\}/g;

function lookup(vars: Record<string, unknown>, name: string, path: string): string {
  if (!Object.hasOwn(vars, name)) throw new AgentError('INVALID_ACTION', `Template variable "${name}" has no value.`, false);
  let v: unknown = vars[name];
  for (const key of path.split('.').filter(Boolean)) v = v !== null && typeof v === 'object' && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

/** Fills `{{name}}` templates in one pass: substituted text is never scanned again. */
export function renderText(text: string, vars: Record<string, unknown>): string {
  return text.replace(TEMPLATE, (_m, name: string, path: string) => lookup(vars, name, path));
}

/** A copy of the action with every string field rendered. Field names and the action type are never templated. */
export function renderAction(action: BrowserAction, vars: Record<string, unknown>): BrowserAction {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return key === 'type' ? v : renderText(v, vars);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  const out = walk(action) as BrowserAction;
  if (out.type === 'navigate' || out.type === 'openTab') {
    const u = normalizeNavigableUrl(out.url);
    if (!u || isRestrictedUrl(u)) throw new AgentError('INVALID_ACTION', `"${out.url}" is not an address the extension may open.`, false);
    out.url = u;
  }
  return out;
}

/** Copies of typed step checks (PERF-12) with every string field rendered; `kind` is never templated. */
export function renderChecks(checks: readonly StepCheck[], vars: Record<string, unknown>): StepCheck[] {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return key === 'kind' ? v : renderText(v, vars);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return checks.map((c) => walk(c) as StepCheck);
}

/** Whether a URL's host is within the workflow's allowedDomains (always true when none are set). */
export function withinDomains(url: string | undefined, domains: readonly string[] | undefined): boolean {
  if (!domains?.length) return true;
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return domains.some((d) => domainMatches(host, d));
}

/** Plain-JSON copy of a step output, clipped so checkpoints stay small. */
export function clipOutput(v: unknown): unknown {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return v.length > RUN_LIMITS.maxOutputLength ? `${v.slice(0, RUN_LIMITS.maxOutputLength)}…` : v;
  const s = JSON.stringify(v);
  if (s === undefined) return undefined;
  return s.length > RUN_LIMITS.maxOutputLength ? `${s.slice(0, RUN_LIMITS.maxOutputLength)}…` : (JSON.parse(s) as unknown);
}
