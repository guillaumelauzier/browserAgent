/**
 * Deterministic click-and-verify (Live Test 05): "Click the Add Element button
 * exactly once. Verify that one Delete button appears."
 *
 * The owner's words name the control and the expected result; the browser's
 * DOM snapshot resolves the control by role and accessible name, and the same
 * snapshot before and after the click checks the result (name, visibility,
 * count). No model decision, no screenshot, no OCR. Anything ambiguous (no
 * match, several matches, a truncated snapshot) is left to the model.
 *
 * Pure functions only: the orchestrator performs the click through the same
 * checks and approval gate as any other click.
 */
import type { ResolvedElement } from '../../shared/types/results';

export type ControlRole = 'button' | 'link';

export interface ClickIntent {
  /** The accessible name as the owner wrote it. */
  name: string;
  role: ControlRole;
  /** How many clicks the owner asked for; 1 unless a number is given. */
  times: number;
}

export interface Postcondition {
  name: string;
  role: ControlRole;
  /** How many new controls with that name must appear (or, with `total`, how many there must be). */
  count: number;
  /** "Verify that there is exactly one Delete button": the total, not the change. */
  total: boolean;
}

const NUMBER: Record<string, number> = { a: 1, an: 1, one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const num = (w: string): number | undefined => (/^\d+$/.test(w) ? Number(w) : NUMBER[w.toLowerCase()]);
const TIMES: Record<string, number> = { once: 1, twice: 2, thrice: 3 };

const QUOTED = `["“'‘]?([^"”'’\\n]{1,60}?)["”'’]?`;
/** "Click the Add Element button (exactly) once", "Press the “Save” button", "Click on the Next link 2 times". */
const CLICK = new RegExp(
  `^\\s*(?:please\\s+)?(?:click|press|tap)\\s+(?:on\\s+)?(?:the\\s+)?${QUOTED}\\s+(button|link)\\b(?:\\s+(?:exactly\\s+|only\\s+)?(once|twice|thrice|(\\d+|one|two|three|four|five)\\s+times?))?(?:\\s+(?:exactly|only))?\\s*(?:[.;,]|\\band\\b|$)`,
  'i',
);
/** "Verify that one Delete button appears", "Check that 2 new Delete buttons are shown", "Confirm there is exactly one Delete button". */
const VERIFY = new RegExp(
  `\\b(?:verify|check|confirm|ensure|make sure)\\s+(?:that\\s+)?(?:(there\\s+(?:is|are)\\s+)(?:exactly\\s+|only\\s+)?(\\w+)|(?:exactly\\s+|only\\s+)?(\\w+))\\s+(?:new\\s+|additional\\s+)?${QUOTED}\\s+(buttons?|links?)\\b\\s*(appears?|is\\s+(?:shown|added|visible|displayed)|are\\s+(?:shown|added|visible|displayed)|exists?|was\\s+added|were\\s+added|now\\s+(?:appears?|exists?))?`,
  'i',
);

/** The first sentence of a text that asks for a click on a named button or link. */
export function parseClickIntent(text: string): ClickIntent | undefined {
  for (const sentence of text.split(/(?<=[.!;])\s+|\n+/)) {
    const m = CLICK.exec(sentence);
    if (!m) continue;
    const name = m[1]!.trim();
    if (!name || /^(?:first|second|last|next|previous|any|a|an|that|this|it)$/i.test(name)) return undefined;
    const times = m[3] ? (TIMES[m[3].toLowerCase()] ?? num(m[4] ?? '') ?? 1) : 1;
    return { name, role: m[2]!.toLowerCase() as ControlRole, times };
  }
  return undefined;
}

/** The expected DOM result the owner named, if any. */
export function parsePostcondition(text: string): Postcondition | undefined {
  const m = VERIFY.exec(text);
  if (!m) return undefined;
  const count = num((m[2] ?? m[3] ?? '').toLowerCase());
  if (count === undefined) return undefined;
  const name = m[4]!.trim();
  if (!name) return undefined;
  const role = m[5]!.toLowerCase().startsWith('link') ? 'link' : 'button';
  // "there is exactly one X" (no "appears"/"added") is a total; "one X appears" is a change.
  const total = !!m[1] && !m[6];
  return { name, role, count, total };
}

/** A step that only verifies a postcondition ("Verify that one Delete button appears"), with no other activity. */
export function isVerifyOnlyStep(description: string): boolean {
  return !!parsePostcondition(description) && !/\b(?:click|press|tap|type|enter|fill|submit|navigate|open|go to|select)\b/i.test(description);
}

const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Visible, enabled controls whose role and accessible name (or visible text) match exactly, case and spacing aside. */
export function matchingControls(elements: readonly ResolvedElement[], name: string, role: ControlRole): ResolvedElement[] {
  const want = norm(name);
  return elements.filter((e) => e.role === role && e.visible && !e.disabled && (norm(e.name) === want || (!!e.text && norm(e.text) === want)));
}

/** How many visible controls of that role and name a snapshot shows. */
export const countControls = (elements: readonly ResolvedElement[], name: string, role: ControlRole): number => matchingControls(elements, name, role).length;

/** Whether the postcondition holds, from the counts before and after. */
export function postconditionHolds(p: Postcondition, before: number, after: number): boolean {
  return p.total ? after === p.count : after - before === p.count;
}

export function describePostcondition(p: Postcondition, before: number, after: number): string {
  const what = `"${p.name}" ${p.role}`;
  return p.total ? `${after} visible ${what}(s) (expected exactly ${p.count})` : `${after - before} new visible ${what}(s) (before ${before}, after ${after}; expected ${p.count} new)`;
}

/** A plan step that only closes the task ("Complete the task", "Finish", "Report completion"): nothing to do in the browser. */
export function isCompletionStep(description: string): boolean {
  return /^\s*(?:mark\s+(?:the\s+)?task\s+(?:as\s+)?(?:complete|completed|done)|(?:complete|finish|end|conclude)\s+(?:the\s+)?(?:task|workflow)|report\s+(?:the\s+)?(?:completion|result|outcome)|(?:task\s+)?(?:complete|done|finish(?:ed)?))\s*[.!]?\s*$/i.test(description);
}
