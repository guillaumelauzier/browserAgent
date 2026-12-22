/**
 * Owner-named click targets and their resolution on the page (ambiguity regression, Acme Corp fixture).
 *
 * "Click the Save button exactly once" on a page with two visible, enabled Save buttons names no single control.
 * Neither the native route, the deterministic engine nor a model decision may pick one of them: the owner is asked
 * which one first. The same rule holds on every path (one function, `resolveOwnerTarget`), so a fallback from one
 * path to another never bypasses it.
 *
 * - An exact accessible name (or visible text) that matches one visible, enabled control establishes the target.
 * - An explicit ordinal ("the second Save button", "the last Save button") picks among the matches in document order.
 * - An answer to the disambiguation question ("the second one", "2", "last") is an ordinal too.
 * - Anything else with more than one match is ambiguous: nothing is clicked until the owner says which.
 *
 * Pure functions only; the orchestrator asks the owner and enforces the result.
 */
import type { ResolvedElement } from '../../shared/types/results';
import type { ControlRole } from '../orchestrator/clickVerify';

export interface OwnerTarget {
  /** The control's name as the owner wrote it. */
  name: string;
  /** 'control': no kind named ("click Save"). */
  role: ControlRole | 'control';
  /** 1-based position among the matching visible controls; -1 for the last one. */
  ordinal?: number;
  /** A qualifier the owner added after the role noun ("in the Billing form"); code cannot resolve it. */
  context?: string;
}

const ORDINALS: Record<string, number> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, last: -1 };
const ORD = '(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)';

const norm = (s: string | undefined): string => (s ?? '').normalize('NFKC').replace(/["“”'‘’«»]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Words that never name a control ("click the button", "click that link"). */
const NOT_A_NAME = /^(?:a|an|the|that|this|it|any|one|next|previous|same|other|button|link)$/i;

const TARGET = new RegExp(
  `\\b(?:click|press|tap|hit|select)\\s+(?:on\\s+)?(?:the\\s+)?(?:${ORD}\\s+)?["“'‘]?([^"”'’\\n.;,]{1,60}?)["”'’]?\\s+(button|link)\\b(?:\\s+(?:that\\s+is\\s+|which\\s+is\\s+)?(?:in|inside|within|under|below|above|next\\s+to|beside|near|of|for|on)\\s+(?:the\\s+)?([^.;,\\n]{1,60}))?`,
  'gi',
);
const TIMES_TAIL = /^(?:exactly\s+|only\s+)?(?:once|twice|thrice|\d+\s+times?)\b/i;

/** The controls the owner's own words ask to click, by name and role. */
export function ownerClickTargets(instruction: string): OwnerTarget[] {
  const out: OwnerTarget[] = [];
  for (const m of instruction.matchAll(TARGET)) {
    const name = m[2]!.trim();
    if (!name || NOT_A_NAME.test(name)) continue;
    const ordinal = m[1] ? ORDINALS[m[1].toLowerCase()] : undefined;
    const context = m[4]?.trim();
    out.push({ name, role: m[3]!.toLowerCase() as ControlRole, ...(ordinal !== undefined && { ordinal }), ...(context && !TIMES_TAIL.test(context) && { context }) });
  }
  return out;
}

/** The roles a click on a control of no named kind may mean. */
const CONTROL_ROLES: ReadonlySet<string> = new Set(['button', 'link', 'menuitem', 'tab']);
const roleFits = (role: string | undefined, t: Pick<OwnerTarget, 'role'>): boolean => !role || (t.role === 'control' ? CONTROL_ROLES.has(role) : role === t.role);

/** Visible, enabled controls whose role and exact name (or visible text) match, in document order. */
export function candidates(elements: readonly ResolvedElement[], t: Pick<OwnerTarget, 'name' | 'role'>): ResolvedElement[] {
  const want = norm(t.name);
  return elements.filter((e) => roleFits(e.role, t) && e.visible && !e.disabled && (norm(e.name) === want || (!!e.text && norm(e.text) === want)));
}

export type TargetResolution =
  | { status: 'unique'; element: ResolvedElement; how: 'only_match' | 'ordinal' }
  | { status: 'ambiguous'; matches: ResolvedElement[] }
  | { status: 'none' }
  /** An ordinal beyond the matches ("the third Save button" with two). */
  | { status: 'out_of_range'; matches: ResolvedElement[] };

/** The one control an owner target names on this page, or why there is none (no guessing). */
export function resolveOwnerTarget(elements: readonly ResolvedElement[], t: OwnerTarget, chosen?: number): TargetResolution {
  const matches = candidates(elements, t);
  if (!matches.length) return { status: 'none' };
  // The owner's later answer replaces the position they first gave ("the third" of two).
  const ordinal = chosen ?? t.ordinal;
  if (ordinal !== undefined) {
    const el = ordinal === -1 ? matches.at(-1) : matches[ordinal - 1];
    return el ? { status: 'unique', element: el, how: 'ordinal' } : { status: 'out_of_range', matches };
  }
  if (matches.length === 1) return { status: 'unique', element: matches[0]!, how: 'only_match' };
  return { status: 'ambiguous', matches };
}

/** Key of a target for the owner's recorded choice. */
export const targetKey = (t: Pick<OwnerTarget, 'name' | 'role' | 'ordinal'>): string => `${t.role}:${norm(t.name)}${t.ordinal !== undefined ? `#${t.ordinal}` : ''}`;

/** Whether an element is one of the controls an owner target could mean (same role, same exact name or text). */
export const couldMean = (e: { role?: string; name: string; text?: string }, t: Pick<OwnerTarget, 'name' | 'role'>): boolean =>
  roleFits(e.role, t) && (norm(e.name) === norm(t.name) || (!!e.text && norm(e.text) === norm(t.name)));

/** The question that asks the owner which control they mean; plain words, no element references. */
export function disambiguationQuestion(t: OwnerTarget, count: number, clicked = 0): string {
  const done = clicked ? `${clicked} click${clicked === 1 ? ' was' : 's were'} already made and will not be repeated.` : 'Nothing was clicked.';
  if (t.ordinal !== undefined) {
    return `There ${count === 1 ? 'is' : 'are'} only ${count} visible, enabled match${count === 1 ? '' : 'es'} for "${t.name}" on the page, so the position you gave does not exist. ${done} Reply with another position, or stop the task.`;
  }
  return `There are ${count} visible "${t.name}" ${t.role}s on this page, so it is not clear which one you mean. ${done} Which one should I click? Reply with its position (for example "first", "second" or "last"), or stop the task.`;
}

/** An ordinal in the owner's answer ("the second one", "2", "Last"), or undefined when the answer names no position. */
export function ordinalOfAnswer(answer: string): number | undefined {
  const t = answer.trim().toLowerCase();
  const word = new RegExp(`\\b${ORD}\\b`).exec(t);
  if (word) return ORDINALS[word[1]!];
  const n = /^(?:#|no\.?\s*|number\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?\s*[.!]?$/.exec(t);
  return n ? Number(n[1]) || undefined : undefined;
}
