/**
 * PERF-12 (#174), table-job opt-in: compile one table row that the agent finished into steps the other rows repeat
 * without the model. Built on `compileTask` (fully verified tasks only) and replayed by `WorkflowRunner`; this module
 * only binds typed text and opened addresses to the row's columns and refuses anything that could differ from row to row.
 *
 * Refused (the agent then does the next row as before):
 *  - a row value the instruction uses that was not typed, selected or opened as it stands: the agent used it in a way that a
 *    repeated step would not;
 *  - typed text that is not exactly one column's value, and any other step field that holds a row value;
 *  - a plan or instruction with a condition, loop or question;
 *  - a last page change whose result cannot be checked on the page: a rejected form must never count as done;
 *  - a navigation the owner would be asked about, a manual-only site (LinkedIn), or a new tab.
 */
import type { AgentLogEntry, TaskRecord } from '../agent/types';
import { READ_ONLY_ACTION_TYPES } from '../agent/tools/browserTools';
import { sameDestination } from '../agent/orchestrator/planAdvance';
import { hostsNamedIn, navigationScopeReason, webHost } from '../security/policy/navigationScope';
import { isManualOnlyDomain } from '../security/policy/SecurityPolicy';
import { isRestrictedUrl, normalizeNavigableUrl } from '../shared/util/url';
import { compileTask } from './compile';
import { withinDomains } from './inputs';
import { validateWorkflowDefinition } from './schema';
import type { WorkflowDefinition, WorkflowStep } from './types';

export interface CompiledRow {
  definition: WorkflowDefinition;
  /** Row inputs the steps use; a row where one is blank goes to the agent. */
  variables: string[];
}

export type CompileRowResult = { ok: true; compiled: CompiledRow } | { ok: false; refused: string };

export interface RowSource {
  /** The owner's instruction with its `{{variable}}` marks. */
  instruction: string;
  /** Variables the instruction uses. */
  used: readonly string[];
  /** The row's input values. */
  inputs: Record<string, string>;
}

type ActionStep = Extract<WorkflowStep, { type: 'action' }>;

/** Wording that makes a step depend on the row. The owner is also told to use the option only when every row needs the same steps. */
const CONDITIONAL = /\b(if|unless|when|whenever|whether|otherwise|depending|except|skip|matching|matches|appropriate|relevant|suitable|best)\b/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether `text` holds `value` as a whole word (so "US" is not found in "Submit status"). */
function holds(text: string, value: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(value.trim())}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  return v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
}

const isTemplate = (s: string) => /^\{\{[A-Za-z_][A-Za-z0-9_]*\}\}$/.test(s);

/** A path segment that looks like an id (a number, or a long code): it is different for every row. */
const hasIdSegment = (url: URL) => url.pathname.split('/').some((s) => /^\d+$/.test(s) || (s.length >= 16 && /\d/.test(s)));

/** Whether the address a step led to holds the last part of the row's own address: then it differs for every row. */
function followsRow(landed: URL, opened: readonly URL[]): boolean {
  const segments = (u: URL) => u.pathname.split('/').filter(Boolean);
  const in_ = new Set(segments(landed));
  return opened.some((u) => in_.has(segments(u).at(-1) ?? ''));
}

const parse = (url: string | undefined): URL | undefined => {
  try {
    return url ? new URL(url) : undefined;
  } catch {
    return undefined;
  }
};

export function compileRow(task: TaskRecord, src: RowSource, now: number = Date.now()): CompileRowResult {
  const no = (refused: string): CompileRowResult => ({ ok: false, refused });
  if (CONDITIONAL.test(src.instruction)) return no('The instruction depends on the row (for example "if" or "when").');
  if (task.plan?.steps.some((s) => s.kind !== 'subgoal')) return no('The plan has a condition, a loop or a question.');

  // Reads were for the model only: a replay does not need them.
  const reads = new Set<string>(['extractText', 'inspectPage']);
  const log = task.log.filter((e) => !(e.recorded && reads.has(e.recorded.action.type)));
  const entries = log.filter((e): e is AgentLogEntry & { recorded: NonNullable<AgentLogEntry['recorded']> } => e.kind === 'result' && !!e.recorded);
  if (!entries.length) return no('The row made no change that could be repeated.');
  const base = compileTask({ ...task, log }, new Set(), now);
  if (!base.ok) return no(base.refused.join(' '));
  if (base.compiled.problems.length) return no('The steps could not be described as a workflow.');
  const steps = base.compiled.definition.steps as ActionStep[];
  // compileTask keeps every recorded action or refuses, so steps and entries match one to one.
  if (steps.length !== entries.length) return no('Not every action could be described.');

  const inputs = Object.entries(src.inputs).filter(([, v]) => v.trim());
  const variableOf = (value: string): string | undefined => {
    const same = inputs.filter(([, v]) => v.trim() === value.trim());
    return same.length === 1 ? same[0]![0] : undefined;
  };
  const bound = new Set<string>();
  /** Columns whose value is an address the row opened, and those addresses. */
  const opened = new Map<string, URL>();
  const columnOfUrl = (url: string): string | undefined => {
    const at = normalizeNavigableUrl(url);
    const same = inputs.filter(([, v]) => at && normalizeNavigableUrl(v) === at);
    return same.length === 1 ? same[0]![0] : undefined;
  };
  const scope = { knownHosts: [...hostsNamedIn(src.instruction), ...[webHost(entries[0]!.recorded.page ?? '')].filter((h): h is string => !!h)] };

  for (const [i, step] of steps.entries()) {
    const { action } = step;
    const rec = entries[i]!.recorded;
    if (action.type === 'openTab') return no('The row opened a new tab.');
    const column = action.type === 'navigate' ? columnOfUrl(action.url) : undefined;
    if (action.type === 'navigate' && column) {
      // The row's own address. Whether another row's address may be opened is decided for that row (`repeatRefusal`).
      const url = new URL(normalizeNavigableUrl(action.url)!);
      if (isManualOnlyDomain(url.href)) return no('A step opens a site that is handled manually.');
      opened.set(column, url);
      action.url = `{{${column}}}`;
      // Where the address led in this row: the address itself, or (after a redirect) only its site is checked.
      if (sameDestination(entries[i + 1]?.recorded.page ?? rec.landed, url)) step.expect = [{ kind: 'url', equals: action.url }];
      continue;
    }
    if (action.type === 'navigate' && navigationScopeReason(action.url, scope, { newSites: true })) return no('A step opens a site your instruction does not name.');
    if (action.type === 'type') {
      if (rec.sensitive) return no('The row typed into a sensitive field.');
      if (!rec.typed) return no('Some typed text is not exactly one column’s value.');
      bound.add(rec.typed);
      action.text = `{{${rec.typed}}}`;
      step.expect = step.expect?.map((c) => (c.kind === 'element' && c.value !== undefined ? { ...c, value: action.text } : c));
    }
    if (action.type === 'select') {
      const v = variableOf(action.value);
      if (v) {
        bound.add(v);
        action.value = `{{${v}}}`;
      }
    }
    // The page a click or Enter led to is what shows that a form was accepted.
    const landed = parse(rec.landed);
    if (landed && action.type !== 'navigate' && !hasIdSegment(landed) && !followsRow(landed, [...opened.values()]) && !sameDestination(rec.page, landed)) {
      step.expect = [...(step.expect ?? []), { kind: 'url', equals: `${landed.origin}${landed.pathname}` }];
    }
  }

  const both = [...opened.keys()].find((v) => bound.has(v));
  if (both) return no(`{{${both}}} was both opened and typed.`);
  const variables = [...bound, ...opened.keys()];
  const unbound = src.used.filter((v) => !variables.includes(v));
  if (unbound.length) return no(`{{${unbound[0]}}} was not typed, selected or opened as it is in the table.`);
  const last = [...steps].reverse().find((s) => !READ_ONLY_ACTION_TYPES.has(s.action.type) && s.action.type !== 'scroll');
  if (!last) return no('The row made no change that could be repeated.');
  if (!last.idempotent && !last.expect?.length) return no('The result of the last action cannot be checked on the page.');

  // The next row starts where this one ended: go back to the page the row began on, unless the steps do so themselves.
  const start = entries[0]!.recorded.page;
  const end = [...entries].reverse().map((e) => e.recorded.landed ?? (e.recorded.action.type === 'navigate' ? e.recorded.action.url : undefined)).find((u) => u);
  const all: ActionStep[] = steps.map((s, i) => ({ ...s, id: `s${i + 1}` }));
  if (steps[0]!.action.type !== 'navigate' && end) {
    if (!start || navigationScopeReason(start, scope, { newSites: true })) return no('The page the row began on cannot be opened again without asking you.');
    all.unshift({ id: 's0', type: 'action', action: { type: 'navigate', url: start }, idempotent: true, expect: [{ kind: 'url', host: new URL(start).hostname.toLowerCase() }] });
  }

  // LinkedIn is manual-only: never part of repeated steps (the controller refuses it again at dispatch).
  if (all.some((s) => s.action.type === 'navigate' && isManualOnlyDomain(s.action.url))) return no('A step opens a site that is handled manually.');

  const literal = all.flatMap((s) => strings([s.action, s.expect])).filter((s) => !isTemplate(s));
  const leaked = inputs.find(([, v]) => literal.some((s) => holds(s, v)));
  if (leaked) return no(`A step names or opens something that contains this row’s {{${leaked[0]}}}.`);

  const hosts = base.compiled.definition.allowedDomains;
  if (!hosts?.length) return no('The site of the steps is not known.');
  const definition: WorkflowDefinition = {
    id: 'table-job-row',
    name: 'Table job row',
    description: 'Compiled from a table row the agent finished; repeated for the other rows without the model.',
    version: 1,
    parameters: variables.map((name) => ({ name, type: opened.has(name) ? 'url' : 'string', required: true })),
    steps: all,
    completionCriteria: ['Every step completed.'],
    allowedDomains: hosts,
    budget: { maxActions: all.length * 2 + 5, maxPages: all.length + 2 },
  };
  const v = validateWorkflowDefinition(definition);
  return v.ok ? { ok: true, compiled: { definition: v.definition, variables } } : no('The steps could not be described as a workflow.');
}

/**
 * Why a row must go to the agent instead of repeating the compiled steps, or undefined. An address from the table is
 * opened without the agent only when the agent itself could open it without asking the owner: on the site the tab is
 * on or one the instruction names, and not shaped to carry data out. The agent asks about any other.
 */
export function repeatRefusal(c: CompiledRow, instruction: string, inputs: Record<string, string>, tabUrl: string | undefined): string | undefined {
  if (c.variables.some((v) => !inputs[v]?.trim())) return 'A value is blank.';
  const domains = c.definition.allowedDomains;
  if (!withinDomains(tabUrl, domains)) return 'The tab is on another site.';
  const scope = { knownHosts: [...hostsNamedIn(instruction), ...[webHost(tabUrl)].filter((h): h is string => !!h)] };
  for (const p of c.definition.parameters) {
    if (p.type !== 'url') continue;
    const url = normalizeNavigableUrl(inputs[p.name]!);
    if (!url || isRestrictedUrl(url)) return `{{${p.name}}} is not an address that can be opened.`;
    if (!withinDomains(url, domains) || navigationScopeReason(url, scope, { newSites: true })) return `{{${p.name}}} opens another site, or an address the agent has to ask about.`;
  }
  return undefined;
}
