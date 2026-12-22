import type { BrowserAction, InspectPageAction } from '../shared/types/actions';
import type { PageInspection, PageSnapshot, ResolvedElement } from '../shared/types/results';
import type { Settings } from '../shared/types/settings';
import { normalizeNavigableUrl } from '../shared/util/url';
import { classifyAction } from '../security/policy/SecurityPolicy';
import { classifyByRules, type NativeRoute } from './complexity';
import { VISIBLE_TEXT_CHARS } from './pageRead';
import { decideScope } from './scope';
import type { Plan, TaskScope, TaskSpec } from './types';

/**
 * Native routes for simple act forms (#174, PERF-13; spec §4 of
 * docs/PERFORMANCE-ARCHITECTURE.md).
 *
 * PERF-11's classifier (complexity.ts) parses a closed set of forms by rules:
 * "open https://…", "click the Save button", "type "X" into Name", "scroll
 * down", and, for a page read, "find "X" on this page". This module turns such
 * a route into ONE browser action, without a model call, when — and only
 * when — it is unambiguous:
 * - a named target resolves to exactly one visible, enabled element of the
 *   right kind by its accessible name (or placeholder, for a field) on a fresh
 *   snapshot of the current page, from the top document, never a sensitive
 *   field;
 * - a navigation's address is a plain http(s) URL that the domain policy and
 *   the manual-only safeguard allow;
 * - the instruction states no prohibition.
 * Anything else falls back to the model pipeline. It never guesses: names are
 * compared whole (case and spacing aside), never as substrings.
 *
 * Security: the action is dispatched by the orchestrator through the SAME
 * path as a model-chosen action (read-only, hidden-element, tab and domain
 * checks, the delegation gate, then the BrowserController's policy, approval,
 * sensitive-field refusal and manual-only checks). The pre-checks here only
 * decide whether to skip the model; they never replace a dispatch check.
 *
 * Rationales are fixed sentences: no instruction, page or URL text.
 *
 * Reuse: `decideNativeRoute` / `nativeRouteFor` are pure (instruction +
 * snapshot → route and action, or null) so that a later instruction compiler
 * for multi-primitive sentences (Session 01, src/agent/deterministic/) can
 * call them for each single-action clause instead of writing a second parser.
 * This module handles single-action instructions only; compound ones are not
 * routed (the classifier rejects them) and go to the model.
 */

/** Native routes that act on the page (find_text is a page read, run by the page-read fast path). */
export type ActRoute = Extract<NativeRoute, { kind: 'navigate' | 'click_named' | 'type_named' | 'scroll' }>;

export const isActRoute = (r: NativeRoute | undefined): r is ActRoute => !!r && (r.kind === 'navigate' || r.kind === 'click_named' || r.kind === 'type_named' || r.kind === 'scroll');

/** Elements read for a resolution; a page with more is not resolved natively (another match could be past the cap). */
export const NATIVE_SNAPSHOT_MAX = 500;

/** Why a native route ran, or why the model was used instead: fixed sentences only (diagnostics). */
export const NATIVE_RATIONALES = {
  planned: 'Native route: the rules parsed one action with an explicit target, resolved without the model; it is dispatched through the same checks as a model-chosen action.',
  executed: 'Native route: the action was dispatched through the usual checks and verified on the page; no model call.',
  unverified: 'Native route: the action ran but was not verified on the page; the model checks the step.',
  refused: 'Native route: the action was refused or failed at dispatch; the model path takes over with the reason as a note.',
  prohibition: 'Native route not used: the instruction states a prohibition, so the model path reads it whole.',
  noTab: 'Native route not used: the task has no tab to act on.',
  notAllowed: 'Native route not used: this task runs inside a job, workflow or delegation, which keep their own flow.',
  invalidUrl: 'Native route not used: the address is not a plain http(s) URL.',
  policy: 'Native route not used: the domain policy or the manual-only safeguard does not allow this navigation.',
  snapshotFailed: 'Native route not used: the current page could not be read to resolve the target.',
  truncated: 'Native route not used: the page has more elements than one read covers, so the target may not be unique.',
  noMatch: 'Native route not used: no visible element has exactly that name.',
  ambiguous: 'Native route not used: more than one visible element has that name.',
  hidden: 'Native route not used: the only element with that name is hidden.',
  disabled: 'Native route not used: the only element with that name is disabled.',
  sensitive: 'Native route not used: the field is sensitive (password, one-time code or payment); it is never typed into automatically.',
  frame: 'Native route not used: the element is inside an embedded frame.',
  findText: 'Native route: the quoted text was searched for in one read of the page, in code; no model call.',
  alreadyDone: 'Native route: the field already holds exactly the requested text, read on the page; nothing was typed and no model call was made.',
  domQuery: 'Native route: the query was evaluated in code on one read of the page (read-only); no model call.',
  compiledPlanned: 'Compiled routine: planned in code without the model; each step is verified on the page when it runs.',
  compiled: 'Compiled routine: every step was carried out and verified on the page in code; no model call.',
  compiledFallback: 'Compiled routine: a step could not be settled in code, so the model continued it; see the model calls.',
} as const;

export type NativeRationale = (typeof NATIVE_RATIONALES)[keyof typeof NATIVE_RATIONALES];

/** Roles a click_named route may target when the user named no role. */
const CLICKABLE_ROLES: ReadonlySet<string> = new Set(['button', 'link', 'menuitem', 'tab']);
/** Roles of a text field a type_named route may target. */
const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/** A negation in the instruction ("do not", "never", "without"…), outside quoted text: the model reads such limits. */
const PROHIBITION = /\b(?:do\s+not|don'?t|never|must\s*not|mustn'?t|should\s*not|shouldn'?t|without|not|no|ne\s+pas|nicht|nunca|jamais|sans|ohne|sin)\b/i;

const unquoted = (text: string): string => text.replace(/(["“«])[^"”»]*["”»]/g, ' Q ');

/** Whether the words carry a prohibition the native route could not honour by itself. */
export const statesProhibition = (instruction: string): boolean => PROHIBITION.test(unquoted(instruction));

const norm = (s: string | undefined): string => (s ?? '').replace(/["“”«»]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

export type Resolution = { ok: true; element: ResolvedElement } | { ok: false; rationale: NativeRationale };

/**
 * The single element a named route targets on this snapshot, or why there is none. Exact (normalised) name
 * equality only; hidden or disabled duplicates never make a match.
 */
export function resolveNamed(route: Extract<NativeRoute, { kind: 'click_named' | 'type_named' }>, snap: Pick<PageSnapshot, 'elements' | 'truncated'>): Resolution {
  if (snap.truncated && snap.truncated > 0) return { ok: false, rationale: NATIVE_RATIONALES.truncated };
  const want = norm(route.kind === 'click_named' ? route.name : route.label);
  if (!want) return { ok: false, rationale: NATIVE_RATIONALES.noMatch };
  const fits = (e: ResolvedElement): boolean => {
    if (route.kind === 'click_named') return route.role ? e.role === route.role : CLICKABLE_ROLES.has(e.role);
    return FIELD_ROLES.has(e.role) || (e.tag === 'textarea' && e.editable);
  };
  const named = (e: ResolvedElement): boolean => norm(e.name) === want || (route.kind === 'type_named' && !!e.placeholder && norm(e.placeholder) === want);
  const matches = snap.elements.filter((e) => fits(e) && named(e));
  const usable = matches.filter((e) => e.visible && !e.disabled);
  if (usable.length > 1) return { ok: false, rationale: NATIVE_RATIONALES.ambiguous };
  if (usable.length === 0) {
    if (matches.some((e) => e.visible && e.disabled)) return { ok: false, rationale: NATIVE_RATIONALES.disabled };
    if (matches.length) return { ok: false, rationale: NATIVE_RATIONALES.hidden };
    return { ok: false, rationale: NATIVE_RATIONALES.noMatch };
  }
  const el = usable[0]!;
  if (/^f\d+:/.test(el.ref)) return { ok: false, rationale: NATIVE_RATIONALES.frame };
  if (route.kind === 'type_named') {
    if (el.sensitiveField) return { ok: false, rationale: NATIVE_RATIONALES.sensitive };
    if (!el.editable) return { ok: false, rationale: NATIVE_RATIONALES.noMatch };
  }
  return { ok: true, element: el };
}

/**
 * Whether the policy would refuse this navigation outright (domain rules, manual-only sites). A pre-check only: the
 * BrowserController checks the same again at dispatch, and on arrival.
 */
export function navigationRefusal(url: string, settings: Pick<Settings, 'domainPolicy' | 'executionMode'>): NativeRationale | undefined {
  const target = normalizeNavigableUrl(url);
  if (!target || !/^https?:\/\//i.test(url.trim())) return NATIVE_RATIONALES.invalidUrl;
  const d = classifyAction({ type: 'navigate', url: target }, { url: target, initiator: 'agent', mode: settings.executionMode, domainPolicy: settings.domainPolicy });
  return d.level === 'blocked' ? NATIVE_RATIONALES.policy : undefined;
}

/**
 * Whether a type_named route is already satisfied on this element: its current value equals the requested text
 * exactly. A retried or resumed "Type X into Y" then performs nothing (idempotent). Sensitive fields never get here
 * (`resolveNamed` refuses them), and an element whose value was not read is never treated as satisfied.
 */
export function typeAlreadyDone(route: ActRoute, element: ResolvedElement | undefined): boolean {
  return route.kind === 'type_named' && !!element && !element.sensitiveField && typeof element.value === 'string' && element.value === route.text;
}

/** The browser action of a route; a named route needs its resolved element (it is clicked or typed into by ref). */
export function routeAction(route: ActRoute, element?: ResolvedElement): BrowserAction | undefined {
  switch (route.kind) {
    case 'navigate': {
      const url = normalizeNavigableUrl(route.url);
      return url ? { type: 'navigate', url } : undefined;
    }
    case 'scroll':
      return { type: 'scroll', direction: route.direction };
    case 'click_named':
      return element ? { type: 'click', target: { ref: element.ref } } : undefined;
    case 'type_named':
      return element ? { type: 'type', target: { ref: element.ref }, text: route.text } : undefined;
  }
}

/** The plan step's text, as the user sees it in the plan to approve. */
export function describeRoute(route: ActRoute): string {
  switch (route.kind) {
    case 'navigate':
      return `Open ${route.url}`;
    case 'scroll':
      return route.direction === 'top' || route.direction === 'bottom' ? `Scroll to the ${route.direction} of the page` : `Scroll ${route.direction}`;
    case 'click_named':
      return `Click the "${route.name}" ${route.role ?? 'control'}`;
    case 'type_named':
      return `Type "${route.text}" into the "${route.label}" field`;
  }
}

/** The task spec of a native route: the user's own words; nothing interpreted by a model. */
export function nativeSpec(instruction: string): TaskSpec {
  return { goal: instruction.trim(), inputs: {}, constraints: [], successCriteria: ['The one requested action is performed and verified on the page.'], readOnly: false };
}

/** A one-step plan whose step carries the route (a name target, resolved again on the page when the step runs). */
export function nativePlan(route: ActRoute): Plan {
  return { steps: [{ id: 's1', kind: 'subgoal', description: describeRoute(route), idempotent: route.kind === 'scroll', native: route }], revision: 1 };
}

/* ------------------------------------------------------------------ */
/* find_text: a page read matched in code                              */
/* ------------------------------------------------------------------ */

/** The one read of a find_text route: the whole visible text (not only the main content), no model. */
export const FIND_TEXT_READ: InspectPageAction = { type: 'inspectPage', include: ['text'], maxTextLength: VISIBLE_TEXT_CHARS };

/** How often the quoted text occurs in the visible text (case and spacing aside). */
export function countText(haystack: string, needle: string): number {
  const h = norm(haystack);
  const n = norm(needle);
  if (!n) return 0;
  let count = 0;
  for (let i = h.indexOf(n); i >= 0; i = h.indexOf(n, i + n.length)) count++;
  return count;
}

/** The answer of a find_text route, from the read only. A text not found in a cut read is said to be "not found in the part read". */
export function formatFindText(text: string, page: PageInspection | undefined): string {
  const n = countText(page?.text ?? '', text);
  if (n > 0) return `Yes: "${text}" appears on the page${n > 1 ? ` (${n} times)` : ''}, in its visible text.`;
  if (page?.textTruncated) return `"${text}" was not found in the first ${VISIBLE_TEXT_CHARS.toLocaleString('en')} characters of the page's visible text (the rest was not read).`;
  return `No: "${text}" does not appear in the page's visible text.`;
}

/* ------------------------------------------------------------------ */
/* Pure entry point (reusable by other deterministic planners)         */
/* ------------------------------------------------------------------ */

export interface NativeRouteInput {
  /** The user's own words. */
  instruction: string;
  /** The task's scope; default: decided from the instruction alone (`decideScope`). */
  scope?: TaskScope;
  /** A snapshot of the current page; required to resolve a click_named or type_named target. */
  snapshot?: Pick<PageSnapshot, 'elements' | 'truncated'>;
  /** Domain policy and execution mode, to pre-check a navigation; without them a navigation is not routed. */
  settings?: Pick<Settings, 'domainPolicy' | 'executionMode'>;
}

export type NativeRouteDecision =
  | { ok: true; route: ActRoute; action: BrowserAction; element?: ResolvedElement }
  /** `route` is the parsed route when there was one (the reason then says why it cannot run without the model). */
  | { ok: false; route?: ActRoute; rationale?: NativeRationale };

/**
 * Pure: the single native act route of an instruction and its browser action on this snapshot, or why not. No
 * route at all (not a single-action form, a page read, an injection attempt…) gives `{ ok: false }` with no
 * rationale. The action still has to go through the normal dispatch checks; this decides only whether the model
 * can be skipped.
 */
export function decideNativeRoute(input: NativeRouteInput): NativeRouteDecision {
  const scope = input.scope ?? decideScope({ instruction: input.instruction });
  if (scope.mode !== 'act') return { ok: false };
  const route = classifyByRules(scope, input.instruction).route;
  if (!isActRoute(route)) return { ok: false };
  if (statesProhibition(input.instruction)) return { ok: false, route, rationale: NATIVE_RATIONALES.prohibition };
  if (route.kind === 'navigate') {
    if (!input.settings) return { ok: false, route, rationale: NATIVE_RATIONALES.policy };
    const why = navigationRefusal(route.url, input.settings);
    if (why) return { ok: false, route, rationale: why };
  }
  if (route.kind === 'click_named' || route.kind === 'type_named') {
    if (!input.snapshot) return { ok: false, route, rationale: NATIVE_RATIONALES.snapshotFailed };
    const r = resolveNamed(route, input.snapshot);
    if (!r.ok) return { ok: false, route, rationale: r.rationale };
    const action = routeAction(route, r.element);
    return action ? { ok: true, route, action, element: r.element } : { ok: false, route, rationale: NATIVE_RATIONALES.noMatch };
  }
  const action = routeAction(route);
  return action ? { ok: true, route, action } : { ok: false, route, rationale: NATIVE_RATIONALES.invalidUrl };
}

/** `decideNativeRoute` without the reason: the route and its action, or null. */
export function nativeRouteFor(input: NativeRouteInput): { route: ActRoute; action: BrowserAction } | null {
  const d = decideNativeRoute(input);
  return d.ok ? { route: d.route, action: d.action } : null;
}
