/**
 * Milestone 02: deterministic interaction primitives (Live Tests 05–07).
 *
 * The owner's unambiguous instructions ("Enter 12345 into the number input and
 * verify its value", "Select Option 2 from the dropdown", "Click the Add
 * Element button exactly once") compile into typed primitives. Each primitive
 * has typed inputs, a precondition (one unambiguous target on a complete DOM
 * snapshot), an authorization boundary (the orchestrator's usual checks and
 * the browser-layer approval gate), a postcondition checked on the DOM, and
 * evidence. Anything this module cannot read with certainty is left to the
 * model: `compileInstruction` returns undefined unless every sentence compiles.
 *
 * Pure functions only; the orchestrator executes.
 */
import type { ResolvedElement } from '../../shared/types/results';
import { LIMITS } from '../../shared/constants';
import { clickClauseRest, isCompletionStep, parseClickIntent, parseWholePostcondition, type ControlRole, type Postcondition } from '../orchestrator/clickVerify';

/** A field named by its label ("the Email field") or by its input type ("the number input"), or the only field on the page. */
export interface FieldRef {
  name?: string;
  inputType?: string;
  /** 1-based position in document order among the visible fields with this label or type, -1 for the last (#239). */
  ordinal?: number;
  /** The words as written, position included ("last update"): a field with exactly this label comes before the position. */
  whole?: string;
  /** The fieldset legend, labelled group or heading the field belongs to ("in the Billing section"). */
  section?: string;
  /** The owner gave `ordinal` when asked (the control as they first named it): it is a position even with a single candidate. */
  confirmed?: string;
}

export interface ControlRef {
  /** The control's label; empty when it is named by its position ("the first checkbox"). */
  name: string;
  role: ControlRole | 'checkbox' | 'radio' | 'switch' | 'section' | 'heading' | 'any';
  /** 1-based position among the visible controls of this kind, -1 for the last one (Live Test 08). */
  ordinal?: number;
  /** A toggle named by label and position (#239): the words as written ("second Gift"); that exact label comes first. */
  whole?: string;
  /** A toggle: the fieldset legend, labelled group or heading it belongs to (#239). */
  section?: string;
  /** The owner gave `ordinal` when asked (the control as they first named it): it is a position even with a single candidate. */
  confirmed?: string;
}

/** An element the owner said to leave as it is ("Leave the second checkbox unchanged"), checked before completion. */
export type Protected = { kind: 'toggle'; target: ControlRef } | { kind: 'section'; target: ControlRef } | { kind: 'field'; field: FieldRef } | { kind: 'dropdown'; field: FieldRef };

export type DomCheck =
  | { kind: 'count'; post: Postcondition }
  /**
   * The value of a field; `field` undefined means the field of the previous type step. `match: 'contains'` checks a
   * part of the value ("Verify that the Notes field contains "urgent""); otherwise the whole value must equal it.
   */
  | { kind: 'value'; field?: FieldRef; value?: string; match?: 'contains' }
  | { kind: 'checked'; target: ControlRef; checked: boolean }
  | { kind: 'expanded'; target: ControlRef; expanded: boolean }
  | { kind: 'selected'; field?: FieldRef; option?: string }
  /**
   * A number the page shows next to a label ("Count: 3"), compared with its value before the task changed anything
   * ("Verify that Count has increased by one") or with an exact value ("Verify that Count is 4").
   */
  | { kind: 'counter'; label: string; op: CounterOp; by?: number; value?: number };

export type CounterOp = 'increase' | 'decrease' | 'equals' | 'changed' | 'unchanged';

export type Primitive =
  /**
   * `role: 'control'`: the owner named no kind ("then click Save"); a button or a link with exactly that name.
   * `ordinal`: 1-based position among the visible, enabled matches, -1 for the last ("Click the 2nd Delete button"),
   * resolved again before each click.
   */
  | { kind: 'click'; target: { name: string; role: ControlRole | 'control'; ordinal?: number }; times: number }
  | { kind: 'type'; field: FieldRef; value: string }
  /**
   * An edit of a field's current text, read on the page first: `clear` empties it, `append` adds `text` at its end,
   * `replace` replaces the one occurrence of `find` with `text` (no occurrence or several: not done by code).
   */
  | { kind: 'edit'; field: FieldRef; op: 'clear' | 'append' | 'replace'; text: string; find?: string }
  | { kind: 'select'; field: FieldRef; option: string }
  /** Idempotent: a control already in the asked state is not touched (Live Test 08). */
  | { kind: 'check'; target: ControlRef; checked: boolean }
  /** Idempotent: an expandable section (aria-expanded, <details>) is clicked only when not already in the asked state. */
  | { kind: 'expand'; target: ControlRef; expanded: boolean }
  | { kind: 'scroll'; direction: 'down' | 'up' | 'top' | 'bottom' }
  | { kind: 'navigate'; url: string }
  | { kind: 'openTab'; url: string }
  | { kind: 'waitFor'; target: ControlRef }
  | { kind: 'count'; target: ControlRef }
  | { kind: 'verify'; check: DomCheck };

export type PrimitiveKind = Primitive['kind'];

/** What the instruction forbids, enforced on every action of the task (model-proposed or not). */
export interface Constraints {
  noSubmit: boolean;
  noNavigate: boolean;
  /** Elements to leave unchanged: never acted on, and verified unchanged before the task completes. */
  protect: Protected[];
}

export interface CompiledInstruction {
  steps: Primitive[];
  constraints: Constraints;
}

const Q = `["“'‘]?([^"”'’\\n]{1,80}?)["”'’]?`;
const INPUT_TYPES = new Set(['number', 'email', 'text', 'search', 'tel', 'url', 'date', 'time', 'datetime-local', 'month', 'week', 'range', 'color']);
const FIELD_NOUN = '(?:input(?:\\s+(?:field|box))?|field|box|text\\s*box|textbox|text\\s+field|text\\s+area|textarea)';
const DROPDOWN_NOUN = '(?:dropdown|drop-down|drop\\s+down|select(?:\\s+(?:box|list|menu))?|list|menu|combo\\s*box)';

/** Text in double quotes that stands as its own word (an inch mark, 5", opens nothing). */
const QUOTED = /(?<=^|[\s(,:])(?:"[^"\n]*"|“[^”\n]*”)(?=$|[\s.,;:!?)])/g;

/** The sentences of an instruction ("…. …; … and then …"); text in double quotes is never split (#239). */
export function sentences(text: string): string[] {
  const quoted: string[] = [];
  return text
    .replace(QUOTED, (q) => `\u0000${quoted.push(q) - 1}\u0000`)
    .split(/(?<=[.!?;])\s+|\n+|,?\s+(?:and\s+)?then\s+/i)
    .map((s) => s.trim().replace(/[.!?;]+$/, '').trim())
    .map((s) => s.replace(/\u0000(\d+)\u0000/g, (_x, i: string) => quoted[Number(i)]!))
    .filter(Boolean);
}

/** "the number input" → {inputType: number}; "the Quantity field" → {name: Quantity}; "the input" → {}. */
function baseField(text: string): FieldRef | undefined {
  const m = new RegExp(`^(?:the\\s+|a\\s+|an\\s+)?(?:${Q}\\s+)?${FIELD_NOUN}$`, 'i').exec(text.trim());
  if (!m) return undefined;
  const label = m[1]?.trim();
  if (!label) return {};
  // "the number input": its type; "the Email field": its label or its type (either matches).
  if (INPUT_TYPES.has(label.toLowerCase())) return { inputType: label.toLowerCase(), ...(label.toLowerCase() !== 'text' && { name: label }) };
  if (/^(?:only|first|second|last|other|next|same|this|that)$/i.test(label)) return undefined;
  return { name: label };
}

function baseDropdown(text: string): FieldRef | undefined {
  const m = new RegExp(`^(?:the\\s+|a\\s+)?(?:${Q}\\s+)?${DROPDOWN_NOUN}$`, 'i').exec(text.trim());
  if (!m) return undefined;
  const label = m[1]?.trim();
  if (!label) return {};
  if (/^(?:only|first|second|last|other|next|same|this|that)$/i.test(label)) return undefined;
  return { name: label };
}

const ORDINAL_WORD: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, last: -1 };
/** "first"…"tenth", "last", or "1st", "2nd", "23rd"… with the right suffix only; else undefined. */
export function ordinalOf(w: string): number | undefined {
  const t = w.trim().toLowerCase();
  if (t in ORDINAL_WORD) return ORDINAL_WORD[t];
  const m = /^(\d{1,2})(st|nd|rd|th)$/.exec(t);
  if (!m) return undefined;
  const n = Number(m[1]);
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return n >= 1 && m[2] === suffix ? n : undefined;
}
const ORD = '(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\\d{1,2}(?:st|nd|rd|th))';
/** "number 2", "#2" after a noun ("checkbox 2", "the Delete button #2"). ("no. 2" would split the sentence.) */
const NUMBERED = '(?:number\\s+|#\\s*)?(\\d{1,2})';
/** At most this many repetitions of one click are compiled; more goes to the model path (bounded repetition). */
export const MAX_REPEAT = 20;
/** "X in the Billing section" → X and Billing (#239). */
const IN_SECTION = new RegExp(`^(.+?)\\s+(?:in|inside|within|under|of)\\s+the\\s+${Q}\\s+(?:section|group|fieldset)$`, 'i');
/** Splits off the section; undefined when the section is not named ("the second section", "the same group"). */
function splitSection(text: string): { rest: string; section?: string } | undefined {
  const m = IN_SECTION.exec(text.trim());
  if (!m) return { rest: text.trim() };
  const section = m[2]!.trim();
  if (/^(?:only|other|next|same|this|that|above|below)$/i.test(section) || new RegExp(`^${ORD}$`, 'i').test(section)) return undefined;
  return { rest: m[1]!, section };
}

/**
 * A field or dropdown with its position and section (#239): "the second Email field", "the Email field #2",
 * "the Email field in the Billing section". "First name" and "Last name" are labels, never positions.
 */
function located(text: string, base: (t: string) => FieldRef | undefined): FieldRef | undefined {
  const split = splitSection(text);
  if (!split) return undefined;
  const { rest, section } = split;
  const at = section !== undefined && { section };
  const lead = new RegExp(`^(?:the\\s+)?${ORD}\\s+(.+)$`, 'i').exec(rest);
  const inner = lead && base(lead[2]!);
  if (lead && inner && (inner.name || inner.inputType) && inner.name?.toLowerCase() !== 'name') {
    const ordinal = ordinalOf(lead[1]!);
    return ordinal ? { ...inner, ordinal, whole: `${lead[1]} ${inner.name ?? inner.inputType}`, ...at } : undefined;
  }
  const tail = new RegExp(`^(.+?)\\s+${NUMBERED}$`, 'i').exec(rest);
  const numbered = tail && base(tail[1]!);
  if (tail && numbered) {
    const ordinal = Number(tail[2]);
    return ordinal >= 1 && (numbered.name || numbered.inputType) ? { ...numbered, ordinal, ...at } : undefined;
  }
  const plain = base(rest);
  return plain && { ...plain, ...at };
}

/** A text field by label, type, position or section; undefined when the words do not name one. */
export const parseField = (text: string): FieldRef | undefined => located(text, baseField);
const parseDropdown = (text: string): FieldRef | undefined => located(text, baseDropdown);

/** Whether a target needs the document-order read (positions, sections), not the usual viewport-first one (#239). */
export const needsOrderedRead = (t: { ordinal?: number; section?: string } | undefined): boolean => t?.ordinal !== undefined || t?.section !== undefined;

const TOGGLE_NOUN = '(checkbox|check\\s*box|box|radio(?:\\s+button)?|switch|toggle(?:\\s+switch)?)';
const CONTROL_IN_SECTION = new RegExp(`\\s(?:${FIELD_NOUN}|${DROPDOWN_NOUN}|${TOGGLE_NOUN})(?:\\s+${NUMBERED})?\\s+(?:in|inside|within|under|of)\\s+the\\s`, 'i');
const SECTION_NOUN = '(section|panel|accordion(?:\\s+(?:section|item|panel))?|details|disclosure)';
const ON = /^(?:checked|ticked|selected|on|enabled|turned\s+on|switched\s+on)$/i;
const STATE = '(checked|ticked|selected|on|enabled|turned\\s+on|switched\\s+on|unchecked|unticked|not\\s+checked|not\\s+selected|off|disabled|cleared|turned\\s+off|switched\\s+off)';

const toggleRole = (noun: string): ControlRef['role'] => (/^radio/i.test(noun) ? 'radio' : /^(?:switch|toggle)/i.test(noun) ? 'switch' : 'checkbox');

/** "the first checkbox", "the Remember me checkbox", "the Gift checkbox in the Shipping section" → a toggle; else undefined. */
export function parseToggle(text: string): ControlRef | undefined {
  const split = splitSection(text);
  const toggle = split && baseToggle(split.rest);
  return toggle && { ...toggle, ...(split.section !== undefined && { section: split.section }) };
}

function baseToggle(t: string): ControlRef | undefined {
  let m = new RegExp(`^(?:the\\s+)?${ORD}\\s+${TOGGLE_NOUN}$`, 'i').exec(t);
  if (m) {
    const ordinal = ordinalOf(m[1]!);
    return ordinal ? { name: '', role: toggleRole(m[2]!), ordinal } : undefined;
  }
  // "checkbox 2", "the radio button number 3", "switch #1": a position among the visible controls of that kind.
  m = new RegExp(`^(?:the\\s+)?${TOGGLE_NOUN}\\s+${NUMBERED}$`, 'i').exec(t);
  if (m) {
    const ordinal = Number(m[2]);
    return ordinal >= 1 ? { name: '', role: toggleRole(m[1]!), ordinal } : undefined;
  }
  // 'the last "Gift" checkbox': the quotes say what the label is.
  m = new RegExp(`^(?:the\\s+)?${ORD}\\s+["“]([^"”\\n]{1,80})["”]\\s+${TOGGLE_NOUN}$`, 'i').exec(t);
  if (m) {
    const ordinal = ordinalOf(m[1]!);
    return ordinal ? { name: m[2]!.trim(), role: toggleRole(m[3]!), ordinal } : undefined;
  }
  m = new RegExp(`^(?:the\\s+)?${Q}\\s+${TOGGLE_NOUN}$`, 'i').exec(t);
  if (m) {
    const name = m[1]!.trim();
    if (/^(?:only|other|next|same|this|that|a|an)$/i.test(name)) return undefined;
    const role = toggleRole(m[2]!);
    // "the second Gift checkbox": a label and a position. "First name" and "Last name" are labels.
    const lead = new RegExp(`^${ORD}\\s+(.+)$`, 'i').exec(name);
    const ordinal = lead ? ordinalOf(lead[1]!) : undefined;
    if (lead && !ordinal) return undefined;
    if (lead && ordinal && lead[2]!.toLowerCase() !== 'name') return { name: lead[2]!, role, ordinal, whole: name };
    return { name, role };
  }
  // "the Gift checkbox #2", "the Gift checkbox 2".
  m = new RegExp(`^(?:the\\s+)?${Q}\\s+${TOGGLE_NOUN}\\s+${NUMBERED}$`, 'i').exec(t);
  if (!m || /^(?:only|other|next|same|this|that|a|an)$/i.test(m[1]!.trim())) return undefined;
  const ordinal = Number(m[3]);
  return ordinal >= 1 ? { name: m[1]!.trim(), role: toggleRole(m[2]!), ordinal } : undefined;
}

/** "the Shipping section", "the first panel" → an expandable section; else undefined. */
export function parseSection(text: string): ControlRef | undefined {
  const t = text.trim();
  // "the Email field in the Shipping section" names a field, not a section (#239).
  if (CONTROL_IN_SECTION.test(t)) return undefined;
  let m = new RegExp(`^(?:the\\s+)?${ORD}\\s+${SECTION_NOUN}$`, 'i').exec(t);
  if (m) {
    const ordinal = ordinalOf(m[1]!);
    return ordinal ? { name: '', role: 'section', ordinal } : undefined;
  }
  m = new RegExp(`^(?:the\\s+)?${Q}\\s+${SECTION_NOUN}$`, 'i').exec(t);
  if (!m || /^(?:only|other|next|same|this|that|a|an)$/i.test(m[1]!.trim())) return undefined;
  return { name: m[1]!.trim(), role: 'section' };
}

/** What a "leave X unchanged" / "do not change X" names, or undefined. */
export function parseProtected(text: string): Protected | undefined {
  const toggle = parseToggle(text);
  if (toggle) return { kind: 'toggle', target: toggle };
  const section = parseSection(text);
  if (section) return { kind: 'section', target: section };
  const dropdown = parseDropdown(text);
  if (dropdown?.name) return { kind: 'dropdown', field: dropdown };
  const field = parseField(text);
  if (field && (field.name || field.inputType)) return { kind: 'field', field };
  return undefined;
}

const PROTECT = /^(?:please\s+)?(?:leave|keep)\s+(.+?)\s+(?:unchanged|as\s+(?:it\s+)?is|alone|untouched|as\s+it\s+was|in\s+its\s+current\s+state|the\s+same)$/i;
const DO_NOT_CHANGE = /^(?:please\s+)?(?:do\s+not|don't|dont|never|must\s+not)\s+(?:change|touch|modify|alter|uncheck|check|toggle|click|edit|tick|untick|expand|collapse)\s+(.+)$/i;

/** The protected element a sentence names ("Leave the second checkbox unchanged"), or undefined. */
const STILL_UNCHANGED = /^(?:verify|check|confirm)\s+(?:that\s+)?(.+?)\s+(?:is|was|remains|stayed|stays)\s+(?:still\s+)?(?:unchanged|untouched|the\s+same)$/i;
export function protectedOf(s: string): Protected | undefined {
  const m = PROTECT.exec(s) ?? DO_NOT_CHANGE.exec(s) ?? STILL_UNCHANGED.exec(s);
  return m ? parseProtected(m[1]!) : undefined;
}

export const sameTarget = (a: ControlRef, b: ControlRef) => a.role === b.role && (a.ordinal ?? 0) === (b.ordinal ?? 0) && norm(a.section) === norm(b.section) && a.name.toLowerCase() === b.name.toLowerCase();

const NEGATION = /^(?:please\s+)?(?:do\s+not|don't|dont|never|must\s+not|without)\b/i;

/** A verification verb opening a clause ("…, and verify that …", "… and then check …"). */
const VERIFY_VERB = '(?:verify|check|confirm|ensure|make\\s+sure|assert|validate)\\b';
const CLAUSE_SPLIT = new RegExp(`\\s*,?\\s+and\\s+(?:then\\s+)?(?=${VERIFY_VERB})|\\s*,\\s*(?:then\\s+)?(?=${VERIFY_VERB})`, 'i');

/** The clauses of one sentence: the action, then each verification it asks for ("Click X and verify Y" → 2). */
export function checkClauses(sentence: string): string[] {
  return sentence
    .split(CLAUSE_SPLIT)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The verification clauses of an instruction, in the owner's words ("verify that Count has increased by one"). */
export function verificationClauses(instruction: string): string[] {
  return sentences(instruction)
    .flatMap(checkClauses)
    .filter((c) => {
      if (!new RegExp(`^(?:please\\s+)?${VERIFY_VERB}`, 'i').test(c)) return false;
      // "Check the Newsletter option" ticks something: "check" asks for a verification only when a condition follows.
      if (/^(?:please\s+)?check\b/i.test(c) && !/^(?:please\s+)?check\s+(?:that|whether|if|its)\b|\b(?:is|are|was|were|has|have|appears?|shows?|contains?|equals?|exists?|changed|increased|decreased)\b/i.test(c)) return false;
      // "Ensure the first checkbox is checked" is an action (it sets the state); "Verify … is unchanged" is a protection.
      const compiled = compileSentenceOrClauses(c);
      return compiled === undefined || (Array.isArray(compiled) && compiled.length > 0 && compiled.every((p) => p.kind === 'verify'));
    });
}

const NUM_WORD: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
/** "once", "twice", "3 times", "five times" → a count; undefined when no repetition is stated. */
function timesOf(w: string | undefined): number | undefined {
  if (!w) return undefined;
  const t = w.trim().toLowerCase();
  if (t === 'once') return 1;
  if (t === 'twice') return 2;
  if (t === 'thrice') return 3;
  const n = /^(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)\s+times?$/.exec(t)?.[1];
  return n === undefined ? undefined : /^\d+$/.test(n) ? Number(n) : NUM_WORD[n];
}
const TIMES = '(?:\\s+(?:exactly\\s+|only\\s+)?(once|twice|thrice|(?:\\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)\\s+times?))?(?:\\s+(?:exactly|only))?';
/** Words that never belong to an unquoted control name: they join clauses or state a purpose. */
const JOINER = /\b(?:and|or|then|to|if|but|so|after|before|until|unless|while|when)\b/i;

/**
 * A click the Live Test 05 parser does not take: a position ("the 2nd Delete button", "the last Delete button",
 * "the Delete button #2") or no kind of control ("click Save", "press "Log in""). The rest after "and" must be a
 * postcondition. Undefined when the sentence is not such a click.
 */
function positionalClick(s: string): Primitive[] | undefined {
  const tail = `${TIMES}(?:\\s+and\\s+(.+))?$`;
  let m = new RegExp(`^(?:please\\s+)?(?:click|press|tap)\\s+(?:on\\s+)?(?:the\\s+)?${ORD}\\s+${Q}\\s+(button|link)s?${tail}`, 'i').exec(s);
  let name: string | undefined;
  let role: ControlRole | 'control' = 'control';
  let ordinal: number | undefined;
  let times: string | undefined;
  let rest: string | undefined;
  if (m) {
    ordinal = ordinalOf(m[1]!);
    // "the 0th", "the 2th": a mistyped position is never read as no position.
    if (ordinal === undefined) return undefined;
    [name, role, times, rest] = [m[2]!, m[3]!.toLowerCase() as ControlRole, m[4], m[5]];
  } else if ((m = new RegExp(`^(?:please\\s+)?(?:click|press|tap)\\s+(?:on\\s+)?(?:the\\s+)?${Q}\\s+(button|link)\\s+${NUMBERED}${tail}`, 'i').exec(s))) {
    ordinal = Number(m[3]);
    [name, role, times, rest] = [m[1]!, m[2]!.toLowerCase() as ControlRole, m[4], m[5]];
  } else if ((m = new RegExp(`^(?:please\\s+)?(?:click|press|tap)\\s+(?:on\\s+)?(?:the\\s+)?(["“'‘][^"”'’\\n]{1,80}["”'’]|[^"“”'‘’\\n]{1,60}?)${tail}`, 'i').exec(s))) {
    const raw = m[1]!.trim();
    const quoted = /^["“'‘]/.test(raw);
    name = raw.replace(/^["“'‘]|["”'’]$/g, '').trim();
    // "Click Save, verify the banner": the verification is its own clause, never part of a name.
    if (!quoted && new RegExp(`,\\s*(?:then\\s+)?${VERIFY_VERB}`, 'i').test(name)) return undefined;
    // An unquoted name is a few plain words; a kind of control, a position or a joining word is not one.
    if (!quoted && (name.split(/\s+/).length > 5 || JOINER.test(name) || /\b(?:button|link|checkbox|box|field|input|dropdown|menu|tab|radio|switch|toggle)s?$/i.test(name))) return undefined;
    if (!quoted && /^(?:it|this|that|here|there|him|her|them|first|second|last|next|previous|any|a|an|all|every|each)\b/i.test(name)) return undefined;
    // "Press Enter", "press Ctrl+S", "tap the Escape key": a key press, never a click on a control with that name.
    if (!quoted && (/\bkeys?$|[+]/i.test(name) || /^(?:enter|return|tab|escape|esc|space|spacebar|backspace|delete|del|home|end|page\s*up|page\s*down|(?:up|down|left|right)(?:\s+arrow)?|arrow\s+(?:up|down|left|right)|f\d{1,2})$/i.test(name))) return undefined;
    [times, rest] = [m[2], m[3]];
  } else return undefined;
  if (!name) return undefined;
  if (ordinal !== undefined && (!Number.isInteger(ordinal) || ordinal === 0 || ordinal > 50)) return undefined;
  const n = times ? timesOf(times) : 1;
  if (n === undefined || n < 1 || n > MAX_REPEAT) return undefined;
  const post = rest ? parseWholePostcondition(rest) : undefined;
  if (rest && !post) return undefined;
  return [{ kind: 'click', target: { name, role, ...(ordinal !== undefined && { ordinal }) }, times: n }, ...(post ? [{ kind: 'verify', check: { kind: 'count', post } } as Primitive] : [])];
}

/** Text editing of one field: clear, append, replace a part, or replace the whole value; undefined otherwise. */
function editSentence(s: string): Primitive[] | undefined {
  let m: RegExpExecArray | null;
  const of = '(?:the\\s+(?:text|contents?|value|input)\\s+(?:of|in|from)\\s+)?';
  // "Clear the Name field", "Empty the Notes text area", "Erase the text in the Name field", "Delete the text in the Name field".
  if ((m = new RegExp(`^(?:please\\s+)?(?:clear(?:\\s+out)?|empty|erase|wipe|blank(?:\\s+out)?|delete|remove)\\s+${of}(.+?)$`, 'i').exec(s))) {
    const deleting = /^(?:please\s+)?(?:delete|remove)\b/i.test(s);
    if (deleting && !/\b(?:text|contents?|value|input)\s+(?:of|in|from)\b/i.test(s)) return undefined;
    const field = parseField(m[1]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'edit', field, op: 'clear', text: '' }];
    return undefined;
  }
  // "Append " Jr" to the Name field", "Add "!" to the end of the Notes field".
  if ((m = new RegExp(`^(?:please\\s+)?(?:append|add)\\s+${Q}\\s+(?:to\\s+the\\s+end\\s+of|at\\s+the\\s+end\\s+of|onto|to)\\s+(.+)$`, 'i').exec(s))) {
    const field = parseField(m[2]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'edit', field, op: 'append', text: m[1]! }];
    return undefined;
  }
  // "Replace "Alice" with "Bob" in the Name field", "In the Name field, replace "Alice" with "Bob"".
  if ((m = new RegExp(`^(?:please\\s+)?replace\\s+(["“'‘])([^"”'’\\n]{1,80})["”'’]\\s+with\\s+${Q}\\s+(?:in|inside|within)\\s+(.+)$`, 'i').exec(s))) {
    const field = parseField(m[4]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'edit', field, op: 'replace', find: m[2]!, text: m[3]! }];
    return undefined;
  }
  if ((m = new RegExp(`^(?:please\\s+)?(?:in|inside)\\s+(.+?),?\\s+replace\\s+(["“'‘])([^"”'’\\n]{1,80})["”'’]\\s+with\\s+${Q}$`, 'i').exec(s))) {
    const field = parseField(m[1]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'edit', field, op: 'replace', find: m[3]!, text: m[4]! }];
    return undefined;
  }
  // The whole value: "Replace the text in the Name field with "Bob"", "Replace the Name field's value with Bob".
  if ((m = new RegExp(`^(?:please\\s+)?(?:replace|overwrite)\\s+${of}(.+?)(?:'s|’s)?(?:\\s+(?:text|contents?|value))?\\s+with\\s+${Q}$`, 'i').exec(s))) {
    const field = parseField(m[1]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'type', field, value: m[2]! }, { kind: 'verify', check: { kind: 'value', field, value: m[2]! } }];
    return undefined;
  }
  // "Set the Name field to Bob", "Change the Country dropdown to France", "Update the Quantity field to 3", "Set the Dark mode switch to off".
  if ((m = new RegExp(`^(?:please\\s+)?(?:set|change|update|switch)\\s+(?:the\\s+(?:value|text|selection)\\s+(?:of|in)\\s+)?(.+?)\\s+to\\s+${Q}$`, 'i').exec(s))) {
    const toggle = parseToggle(m[1]!);
    if (toggle) {
      const st = new RegExp(`^${STATE}$`, 'i').exec(m[2]!.trim());
      if (!st || (toggle.role === 'radio' && !ON.test(st[1]!))) return undefined;
      return [{ kind: 'check', target: toggle, checked: ON.test(st[1]!) }];
    }
    const dropdown = parseDropdown(m[1]!);
    if (dropdown) return [{ kind: 'select', field: dropdown, option: m[2]! }, { kind: 'verify', check: { kind: 'selected', option: m[2]! } }];
    const field = parseField(m[1]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'type', field, value: m[2]! }, { kind: 'verify', check: { kind: 'value', field, value: m[2]! } }];
    return undefined;
  }
  return undefined;
}

const APOSTROPHES = ["'", '‘', '’'];
const maskApostrophes = (s: string) => s.replace(QUOTED, (q) => q.replace(/['‘’]/g, (c) => String.fromCharCode(0xe000 + APOSTROPHES.indexOf(c))));
const restoreApostrophes = <T>(x: T): T =>
  (typeof x === 'string'
    ? x.replace(/[\ue000-\ue002]/g, (c) => APOSTROPHES[c.charCodeAt(0) - 0xe000]!)
    : Array.isArray(x)
      ? x.map(restoreApostrophes)
      : x && typeof x === 'object'
        ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, restoreApostrophes(v)]))
        : x) as T;

/**
 * One sentence: primitives, a constraint, a completion phrase (null), or undefined when not understood. Every clause
 * must compile: a verification the compiler cannot check makes the whole sentence undefined (the model plans it, and
 * the report says what code could not verify); it is never dropped.
 */
export function compileSentence(s: string): Primitive[] | 'constraint' | null | undefined {
  // An apostrophe inside double quotes is part of the text ("O'Brien"), not a closing quote (#239).
  return restoreApostrophes(compileMasked(maskApostrophes(s)));
}

function compileMasked(s: string): Primitive[] | 'constraint' | null | undefined {
  const whole = compileClause(s);
  if (whole !== undefined) return whole;
  const parts = checkClauses(s);
  if (parts.length < 2) return undefined;
  const out: Primitive[] = [];
  for (const part of parts) {
    const c = compileClause(part);
    // A prohibition or protection inside a compound sentence is read whole by the model.
    if (c === undefined || c === 'constraint') return undefined;
    if (c) out.push(...c);
  }
  return out.length ? out : undefined;
}

function compileClause(s: string): Primitive[] | 'constraint' | null | undefined {
  if (NEGATION.test(s)) return 'constraint';
  if (PROTECT.test(s)) return protectedOf(s) ? 'constraint' : undefined;
  if (isCompletionStep(s)) return null;
  let e: RegExpExecArray | null;
  // Live Test 08: "Ensure the first checkbox is checked", "Make sure the Dark mode switch is off" (idempotent).
  if ((e = new RegExp(`^(?:please\\s+)?(?:ensure|make\\s+sure)\\s+(?:that\\s+)?(.+?)\\s+is\\s+(?:set\\s+to\\s+|left\\s+)?${STATE}$`, 'i').exec(s))) {
    const target = parseToggle(e[1]!);
    if (target) {
      const checked = ON.test(e[2]!);
      if (target.role === 'radio' && !checked) return undefined;
      return [{ kind: 'check', target, checked }];
    }
  }
  // "Ensure the Shipping section is expanded", "Expand the FAQ section", "Collapse the first panel".
  if ((e = /^(?:please\s+)?(?:ensure|make\s+sure)\s+(?:that\s+)?(.+?)\s+is\s+(expanded|open|opened|collapsed|closed)$/i.exec(s))) {
    const target = parseSection(e[1]!);
    if (target) return [{ kind: 'expand', target, expanded: /^(?:expanded|open|opened)$/i.test(e[2]!) }];
  }
  if ((e = /^(?:please\s+)?(expand|open|collapse|close)\s+(.+)$/i.exec(s))) {
    const target = parseSection(e[2]!);
    if (target) return [{ kind: 'expand', target, expanded: /^(?:expand|open)$/i.test(e[1]!) }];
  }
  // "Turn on the Dark mode switch", "Switch off the Notifications toggle", "Turn the Wi-Fi switch off".
  if ((e = /^(?:please\s+)?(?:turn|switch)\s+(on|off)\s+(.+)$/i.exec(s)) ?? (e = /^(?:please\s+)?(?:turn|switch)\s+(.+?)\s+(on|off)$/i.exec(s))) {
    const [state, what] = /^(?:on|off)$/i.test(e[1]!) ? [e[1]!, e[2]!] : [e[2]!, e[1]!];
    const target = parseToggle(what);
    if (target && target.role !== 'radio') return [{ kind: 'check', target, checked: /^on$/i.test(state) }];
  }
  // "Ensure Option 2 is selected in the dropdown", "Make sure the Country dropdown is set to France" (idempotent).
  if ((e = new RegExp(`^(?:please\\s+)?(?:ensure|make\\s+sure)\\s+(?:that\\s+)?${Q}\\s+is\\s+(?:selected|chosen)\\s+(?:in|from|on)\\s+(.+)$`, 'i').exec(s))) {
    const field = parseDropdown(e[2]!);
    if (field) return [{ kind: 'select', field, option: e[1]! }, { kind: 'verify', check: { kind: 'selected', ...(field.name && { field }), option: e[1]! } }];
  }
  if ((e = new RegExp(`^(?:please\\s+)?(?:ensure|make\\s+sure)\\s+(?:that\\s+)?(.+?)\\s+(?:is\\s+set\\s+to|is|contains|has\\s+the\\s+value|equals|reads)\\s+${Q}$`, 'i').exec(s))) {
    const dropdown = parseDropdown(e[1]!);
    if (dropdown) return [{ kind: 'select', field: dropdown, option: e[2]! }, { kind: 'verify', check: { kind: 'selected', ...(dropdown.name && { field: dropdown }), option: e[2]! } }];
    const field = parseField(e[1]!);
    if (field && (field.name || field.inputType)) return [{ kind: 'type', field, value: e[2]! }, { kind: 'verify', check: { kind: 'value', field, value: e[2]! } }];
  }
  // "Click X" (and "…, then verify …" handled by the sentence split).
  // A position or no kind of control: "Click the 2nd Delete button", "Click the Delete button #2", "then click Save".
  if (/^(?:please\s+)?(?:click|press|tap)\b/i.test(s)) {
    const positional = positionalClick(s);
    // The Live Test 05 parser would read "the first Delete button" as a control named "first Delete".
    if (positional?.[0]?.kind === 'click' && positional[0].target.ordinal !== undefined) return positional;
    // A mistyped position ("the 0th", "the 2th") is not a name: not compiled.
    if (!positional && /^(?:please\s+)?(?:click|press|tap)\s+(?:on\s+)?(?:the\s+)?\d+(?:st|nd|rd|th)\s/i.test(s)) return undefined;
    if (!parseClickIntent(s)) return positional;
  }
  const click = parseClickIntent(s);
  if (click && /^(?:please\s+)?(?:click|press|tap)\b/i.test(s)) {
    if (click.times < 1 || click.times > MAX_REPEAT) return undefined;
    // Only a clause the click phrase covers entirely: anything after it ("and verify …") is its own clause.
    if (clickClauseRest(s) !== '') return undefined;
    return [{ kind: 'click', target: { name: click.name, role: click.role, ...(click.ordinal !== undefined && { ordinal: click.ordinal }) }, times: click.times }];
  }
  // Text editing and "set … to …": clear, append, replace a part, replace the whole value, set a dropdown or a switch.
  const edit = editSentence(s);
  if (edit) return edit;
  let m: RegExpExecArray | null;
  // "Enter 12345 into the number input (and verify its value)".
  if ((m = new RegExp(`^(?:please\\s+)?(?:enter|type|input|write|put)\\s+${Q}\\s+(?:into|in|in\\s+to|inside)\\s+(.+?)(?:\\s+and\\s+(verify|check|confirm)\\s+(?:its|the)\\s+value)?$`, 'i').exec(s))) {
    const field = parseField(m[2]!);
    if (!field) return undefined;
    const value = m[1]!;
    return [{ kind: 'type', field, value }, ...(m[3] ? [{ kind: 'verify', check: { kind: 'value', value } } as Primitive] : [])];
  }
  // "Fill (in) the Email field with a@b.test".
  if ((m = new RegExp(`^(?:please\\s+)?fill\\s+(?:in\\s+|out\\s+)?(.+?)\\s+with\\s+${Q}$`, 'i').exec(s))) {
    const field = parseField(m[1]!);
    if (!field) return undefined;
    return [{ kind: 'type', field, value: m[2]! }];
  }
  // "Select Option 2 from the dropdown", "Choose France in the Country list".
  if ((m = new RegExp(`^(?:please\\s+)?(?:select|choose|pick)\\s+${Q}\\s+(?:from|in|on)\\s+(.+?)(?:\\s+and\\s+(verify|check|confirm)\\s+(?:the|its)\\s+(?:selection|selected\\s+(?:option|value)|value))?$`, 'i').exec(s))) {
    const field = parseDropdown(m[2]!);
    if (!field) return undefined;
    return [{ kind: 'select', field, option: m[1]! }, ...(m[3] ? [{ kind: 'verify', check: { kind: 'selected', ...(field.name && { field }), option: m[1]! } } as Primitive] : [])];
  }
  // "Check the Remember me checkbox", "Uncheck the Newsletter box", "Select the Express radio button".
  if ((m = /^(?:please\s+)?(check|tick|select|uncheck|untick|clear)\s+(.+)$/i.exec(s))) {
    const target = parseToggle(m[2]!);
    if (target) {
      const checked = !/^(?:uncheck|untick|clear)$/i.test(m[1]!);
      if (target.role === 'radio' && !checked) return undefined;
      if (/^select$/i.test(m[1]!) && target.role !== 'radio') return undefined;
      return [{ kind: 'check', target, checked }];
    }
  }
  if ((m = new RegExp(`^(?:please\\s+)?(check|tick|select|uncheck|untick|clear)\\s+(?:the\\s+)?${Q}\\s+(option)$`, 'i').exec(s))) {
    const checked = !/^(?:uncheck|untick|clear)$/i.test(m[1]!);
    const role = 'any' as const;
    return [{ kind: 'check', target: { name: m[2]!, role }, checked }];
  }
  // "Scroll down", "Scroll to the bottom of the page".
  if ((m = /^(?:please\s+)?scroll\s+(down|up|to\s+the\s+(?:bottom|top|end|start))(?:\s+of\s+the\s+page)?$/i.exec(s))) {
    const w = m[1]!.toLowerCase();
    return [{ kind: 'scroll', direction: w === 'down' || w === 'up' ? w : /bottom|end/.test(w) ? 'bottom' : 'top' }];
  }
  // "Open https://… in a new tab", "Navigate to https://…".
  if ((m = /^(?:please\s+)?open\s+(https?:\/\/\S+?)\s+in\s+a\s+new\s+tab$/i.exec(s))) return [{ kind: 'openTab', url: m[1]! }];
  if ((m = /^(?:please\s+)?(?:navigate|go|open|visit|load)\s+(?:to\s+)?(https?:\/\/\S+?)$/i.exec(s))) return [{ kind: 'navigate', url: m[1]! }];
  // "Wait for the Delete button to appear".
  if ((m = new RegExp(`^(?:please\\s+)?wait\\s+(?:for|until)\\s+(?:the\\s+|a\\s+)?${Q}\\s+(button|link|heading)\\s*(?:to\\s+appear|appears|is\\s+(?:visible|shown))?$`, 'i').exec(s))) {
    return [{ kind: 'waitFor', target: { name: m[1]!, role: m[2]!.toLowerCase() as ControlRef['role'] } }];
  }
  // "Count the Delete buttons".
  if ((m = new RegExp(`^(?:please\\s+)?count\\s+(?:the\\s+|all\\s+(?:the\\s+)?)?(?:visible\\s+)?${Q}\\s+(buttons|links|headings)$`, 'i').exec(s))) {
    return [{ kind: 'count', target: { name: m[1]!, role: m[2]!.toLowerCase().replace(/s$/, '') as ControlRef['role'] } }];
  }
  // "Verify its value", "Verify that the number input contains 12345", "Confirm the value is 12345".
  if (/^(?:verify|check|confirm|ensure|make\s+sure)\b/i.test(s)) {
    const post = parseWholePostcondition(s);
    if (post) return [{ kind: 'verify', check: { kind: 'count', post } }];
    if ((m = /^(?:verify|check|confirm|ensure|make\s+sure)\s+(?:that\s+)?(?:its|the)\s+(?:input\s+|field\s+)?value(?:\s+(?:is|equals|reads|shows)\s+["“']?([^"”']+?)["”']?)?$/i.exec(s))) {
      return [{ kind: 'verify', check: { kind: 'value', ...(m[1] && { value: m[1] }) } }];
    }
    if ((m = new RegExp(`^(?:verify|check|confirm|ensure|make\\s+sure)\\s+(?:that\\s+)?(.+?)\\s+(contains\\s+exactly|contains|shows|has\\s+(?:exactly\\s+)?the\\s+value|has\\s+value|equals|is\\s+equal\\s+to|reads|is\\s+(?:now\\s+)?(?:set\\s+to\\s+)?(?:exactly\\s+)?)\\s*${Q}$`, 'i').exec(s))) {
      const field = parseField(m[1]!);
      // "contains" (alone) checks a part of the value; every other verb, and "contains exactly", the whole value.
      const contains = /^contains$/i.test(m[2]!.trim());
      // "is checked", "is expanded" are states, read below; "is "Bob"" is a value only for a field.
      if (field && (field.name || field.inputType || !/^is\b/i.test(m[2]!))) {
        if (!/^is\b/i.test(m[2]!) || !new RegExp(`^${STATE}$|^(?:expanded|open|collapsed|closed|empty|blank|unchanged|untouched)$`, 'i').test(m[3]!.trim())) {
          return [{ kind: 'verify', check: { kind: 'value', field, value: m[3]!, ...(contains && { match: 'contains' as const }) } }];
        }
      }
    }
    // "Verify that the Notes field is empty" (or blank, or cleared).
    if ((m = /^(?:verify|check|confirm)\s+(?:that\s+)?(.+?)\s+is\s+(?:now\s+)?(?:empty|blank|cleared)$/i.exec(s))) {
      const field = parseField(m[1]!);
      if (field && (field.name || field.inputType)) return [{ kind: 'verify', check: { kind: 'value', field, value: '' } }];
    }
    if ((m = new RegExp(`^(?:verify|check|confirm|ensure|make\\s+sure)\\s+(?:that\\s+)?(.+?)\\s+is\\s+(?:still\\s+)?${STATE}$`, 'i').exec(s))) {
      const target = parseToggle(m[1]!);
      if (target) return [{ kind: 'verify', check: { kind: 'checked', target, checked: ON.test(m[2]!) } }];
    }
    if ((m = /^(?:verify|check|confirm)\s+(?:that\s+)?(.+?)\s+is\s+(?:still\s+)?(expanded|open|collapsed|closed)$/i.exec(s))) {
      const target = parseSection(m[1]!);
      if (target) return [{ kind: 'verify', check: { kind: 'expanded', target, expanded: /^(?:expanded|open)$/i.test(m[2]!) } }];
    }
    // "Verify that the second checkbox is unchanged": compared with the state before the task (a protected element).
    if ((m = /^(?:verify|check|confirm)\s+(?:that\s+)?(.+?)\s+(?:is|was|remains|stayed|stays)\s+(?:still\s+)?(?:unchanged|untouched|the\s+same)$/i.exec(s))) {
      if (parseProtected(m[1]!)) return 'constraint';
    }
    if (/^(?:verify|check|confirm)\s+(?:that\s+)?(?:the\s+)?(?:selection|selected\s+(?:option|value))(?:\s+is\s+correct)?$/i.test(s)) return [{ kind: 'verify', check: { kind: 'selected' } }];
    const counter = parseCounterCheck(s);
    if (counter) return [{ kind: 'verify', check: counter }];
    return undefined;
  }
  return undefined;
}

const COUNT_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const amount = (w: string | undefined): number | undefined => (w === undefined ? undefined : /^\d+$/.test(w) ? Number(w) : COUNT_WORDS[w.toLowerCase()]);
const N = '(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';
const UP = '(?:has\\s+|have\\s+)?(?:increased|increases|increase|incremented|increments|gone\\s+up|went\\s+up|goes\\s+up|go\\s+up|grown|grew|grows|risen|rose|rises)';
const DOWN = '(?:has\\s+|have\\s+)?(?:decreased|decreases|decrease|decremented|decrements|gone\\s+down|went\\s+down|goes\\s+down|go\\s+down|dropped|drops|fallen|fell|falls)';
const COUNTER_LABEL = '["“\'‘]?([A-Za-z][A-Za-z0-9 _-]{0,40}?)["”\'’]?';
const COUNTER_HEAD = `^(?:please\\s+)?(?:verify|check|confirm|ensure|make\\s+sure|assert|validate)\\s+(?:that\\s+)?(?:the\\s+)?${COUNTER_LABEL}(?:\\s+(?:value|number|counter))?\\s+`;

/**
 * "Verify that Count has increased by one", "Check that the Total is now 4", "Confirm Count went down by 2",
 * "Verify that Count has changed", "Verify that Count is unchanged". The label is a number shown on the page; a field,
 * checkbox, dropdown or section is never read as one (those have their own checks).
 */
export function parseCounterCheck(clause: string): Extract<DomCheck, { kind: 'counter' }> | undefined {
  const s = clause.trim().replace(/[.!]+$/, '');
  const by = `(?:\\s+by\\s+(?:exactly\\s+)?${N})?(?:\\s+(?:on\\s+the\\s+page|now))?$`;
  let m: RegExpExecArray | null;
  let out: Extract<DomCheck, { kind: 'counter' }> | undefined;
  if ((m = new RegExp(`${COUNTER_HEAD}${UP}${by}`, 'i').exec(s))) out = { kind: 'counter', label: m[1]!, op: 'increase', ...(m[2] && { by: amount(m[2])! }) };
  else if ((m = new RegExp(`${COUNTER_HEAD}${DOWN}${by}`, 'i').exec(s))) out = { kind: 'counter', label: m[1]!, op: 'decrease', ...(m[2] && { by: amount(m[2])! }) };
  else if ((m = new RegExp(`${COUNTER_HEAD}(?:is\\s+now|now\\s+(?:is|reads|shows|equals)|is|equals|is\\s+equal\\s+to|reads|shows|has\\s+become|becomes)\\s+(-?\\d+)$`, 'i').exec(s))) out = { kind: 'counter', label: m[1]!, op: 'equals', value: Number(m[2]) };
  else if ((m = new RegExp(`${COUNTER_HEAD}(?:has\\s+)?(?:changed|changes)$`, 'i').exec(s))) out = { kind: 'counter', label: m[1]!, op: 'changed' };
  else if ((m = new RegExp(`${COUNTER_HEAD}(?:is|was|remains|stayed|stays|has\\s+stayed|has\\s+not\\s+changed|did\\s+not\\s+change)(?:\\s+(?:still\\s+)?(?:unchanged|the\\s+same))?$`, 'i').exec(s)) && /unchanged|same|not\s+change/i.test(s)) out = { kind: 'counter', label: m[1]!, op: 'unchanged' };
  if (!out) return undefined;
  const label = out.label.trim();
  if (!label || /^(?:it|its|this|that|the\s+page|page|value|number)$/i.test(label)) return undefined;
  if (parseField(label) || parseDropdown(label) || parseToggle(label) || parseSection(label)) return undefined;
  if (out.by !== undefined && !(out.by > 0)) return undefined;
  return { ...out, label };
}

export type CounterRead = { status: 'ok'; value: number } | { status: 'none' } | { status: 'ambiguous'; values: number[] };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The number the page shows for a label, from its visible text ("Count: 3", "Count = 3", "Count 3") or, failing that,
 * from a control named by the label whose value or text is a number. Several different numbers are ambiguous:
 * nothing is guessed.
 */
export function readCounter(label: string, text: string | undefined, elements: readonly Pick<ResolvedElement, 'name' | 'value' | 'text' | 'visible'>[] = []): CounterRead {
  const words = label.trim().split(/\s+/).map(escapeRe).join('\\s+');
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${words}\\s*(?:[:=]|is)?\\s*(-?\\d+(?:\\.\\d+)?)(?![\\p{L}\\p{N}])`, 'giu');
  const found = new Set<number>();
  for (const m of (text ?? '').matchAll(re)) found.add(Number(m[1]));
  if (!found.size) {
    const want = label.trim().toLowerCase().replace(/\s+/g, ' ');
    for (const e of elements) {
      if (!e.visible || e.name.trim().toLowerCase().replace(/\s+/g, ' ') !== want) continue;
      const raw = (e.value ?? e.text ?? '').trim();
      if (/^-?\d+(?:\.\d+)?$/.test(raw)) found.add(Number(raw));
    }
  }
  if (!found.size) return { status: 'none' };
  if (found.size > 1) return { status: 'ambiguous', values: [...found] };
  return { status: 'ok', value: [...found][0]! };
}

/** Whether a counter check holds, from the value before the task and the value now. */
export function counterHolds(c: Extract<DomCheck, { kind: 'counter' }>, before: number | undefined, after: number): boolean | undefined {
  switch (c.op) {
    case 'equals':
      return after === c.value;
    case 'increase':
      return before === undefined ? undefined : c.by !== undefined ? after - before === c.by : after > before;
    case 'decrease':
      return before === undefined ? undefined : c.by !== undefined ? before - after === c.by : after < before;
    case 'changed':
      return before === undefined ? undefined : after !== before;
    case 'unchanged':
      return before === undefined ? undefined : after === before;
  }
}

/** What a counter check expects, in plain words. */
export function describeCounterExpectation(c: Extract<DomCheck, { kind: 'counter' }>, before?: number): string {
  const b = before !== undefined ? ` (was ${before})` : '';
  switch (c.op) {
    case 'equals':
      return `"${c.label}" is ${c.value}`;
    case 'increase':
      return `"${c.label}" increased${c.by !== undefined ? ` by ${c.by}` : ''}${b}`;
    case 'decrease':
      return `"${c.label}" decreased${c.by !== undefined ? ` by ${c.by}` : ''}${b}`;
    case 'changed':
      return `"${c.label}" changed${b}`;
    case 'unchanged':
      return `"${c.label}" is unchanged${b}`;
  }
}

/** At most this many primitives in one compiled plan; a longer routine is planned by the model. */
export const MAX_STEPS = 16;

/**
 * The clauses of one sentence joined by commas or "and" ("Type Alice into the Name field, check the Terms checkbox
 * and select France from the Country dropdown"), outside quoted text. Undefined when there is only one.
 */
export function clauses(sentence: string): string[] | undefined {
  const quoted: string[] = [];
  const masked = sentence.replace(/["“][^"”]*["”]/g, (q) => `\u0000${quoted.push(q) - 1}\u0000`);
  const parts = masked
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
    .map((p) => p.replace(/\u0000(\d+)\u0000/g, (_x, i: string) => quoted[Number(i)]!).trim())
    .filter(Boolean);
  return parts.length > 1 && parts.length <= 8 ? parts : undefined;
}

/**
 * One sentence as primitives (`compileSentence`); when the whole sentence is not understood, its clauses, each of
 * which must be understood on its own (a primitive, a constraint or a completion phrase) with at least one primitive.
 * The whole sentence is always tried first, so "Click the Save and Close button" stays one control.
 */
export function compileSentenceOrClauses(s: string): Primitive[] | 'constraint' | null | undefined {
  const whole = compileSentence(s);
  if (whole !== undefined) return whole;
  const parts = clauses(s);
  if (!parts) return undefined;
  const out: Primitive[] = [];
  for (const part of parts) {
    const c = compileSentence(part);
    if (c === undefined) return undefined;
    if (Array.isArray(c)) out.push(...c);
  }
  return out.length ? out : undefined;
}

/** Every primitive an instruction states, sentence by sentence and clause by clause (for the completion gate). */
export function instructionPrimitives(instruction: string): Primitive[] {
  return sentences(instruction).flatMap((s) => {
    const c = compileSentenceOrClauses(s);
    return Array.isArray(c) ? c : [];
  });
}

/** The constraints an instruction states ("Do not submit anything", "without navigating away"). */
export function constraintsOf(instruction: string): Constraints {
  const t = instruction.toLowerCase();
  const neg = (verbs: string) => new RegExp(`\\b(?:do\\s+not|don't|dont|never|must\\s+not|without)\\s+(?:\\w+\\s+){0,3}?(?:${verbs})`, 'i').test(t);
  // A protection can also be one clause of a sentence ("Type Alice into the Name field and leave the Terms checkbox unchanged").
  const protect = sentences(instruction).flatMap((s) => protectedOf(s) ?? (compileSentence(s) === undefined ? (clauses(s) ?? []).flatMap((c) => protectedOf(c) ?? []) : []));
  return { noSubmit: neg('submit|send|press(?:ing)?\\s+enter|save'), noNavigate: neg('navigat|leav(?:e|ing)\\s+(?:the|this)\\s+page|go(?:ing)?\\s+(?:to|away)|open(?:ing)?\\s+(?:a|another|any)'), protect };
}

/**
 * The whole instruction as primitives, when every sentence is understood and
 * the result needs no reasoning; otherwise undefined (the model plans).
 */
export function compileInstruction(instruction: string): CompiledInstruction | undefined {
  const parts = sentences(instruction);
  if (!parts.length || parts.length > 12 || instruction.length > 600) return undefined;
  const steps: Primitive[] = [];
  for (const s of parts) {
    const c = compileSentenceOrClauses(s);
    if (c === undefined) return undefined;
    if (Array.isArray(c)) steps.push(...c);
  }
  if (steps.length > MAX_STEPS) return undefined;
  // Only verification is not a task; a navigation inside a "do not navigate" instruction is contradictory.
  if (!steps.some((p) => p.kind !== 'verify' && p.kind !== 'count' && p.kind !== 'waitFor')) return undefined;
  const constraints = constraintsOf(instruction);
  if (constraints.noNavigate && steps.some((p) => p.kind === 'navigate' || p.kind === 'openTab')) return undefined;
  // Changing an element the owner also said to leave alone is contradictory: the model (and the owner) resolve it.
  if (steps.some((p) => constraints.protect.some((x) => conflicts(p, x)))) return undefined;
  return { steps, constraints };
}

/** The same description of a field: label, type, position and section. */
export const sameField = (a: FieldRef, b: FieldRef) => norm(a.name) === norm(b.name) && (a.inputType ?? '') === (b.inputType ?? '') && (a.ordinal ?? 0) === (b.ordinal ?? 0) && norm(a.section) === norm(b.section);

function conflicts(p: Primitive, x: Protected): boolean {
  if (p.kind === 'check') return x.kind === 'toggle' && sameTarget(p.target, x.target);
  if (p.kind === 'expand') return x.kind === 'section' && sameTarget(p.target, x.target);
  if (p.kind === 'type' || p.kind === 'edit') return x.kind === 'field' && sameField(p.field, x.field);
  if (p.kind === 'select') return x.kind === 'dropdown' && sameField(p.field, x.field);
  return false;
}

/** A plan step's own wording as one primitive sequence (for planner-written steps), or undefined. */
export function compileStep(description: string): Primitive[] | undefined {
  const parts = sentences(description);
  if (!parts.length || parts.length > 4) return undefined;
  const out: Primitive[] = [];
  for (const s of parts) {
    const c = compileSentence(s);
    if (c === undefined || c === 'constraint') return undefined;
    if (c) out.push(...c);
  }
  return out.length ? out : undefined;
}

/** A human description of a primitive, for the plan shown to the owner. */
export function describePrimitive(p: Primitive): string {
  switch (p.kind) {
    case 'click':
      return `Click ${clickLabel(p.target)}${p.times === 1 ? ' once' : ` ${p.times} times`}`;
    case 'type':
      return `Enter "${p.value}" into ${fieldLabel(p.field)}`;
    case 'edit':
      return p.op === 'clear' ? `Clear ${fieldLabel(p.field)}` : p.op === 'append' ? `Append "${p.text}" to ${fieldLabel(p.field)}` : `Replace "${p.find}" with "${p.text}" in ${fieldLabel(p.field)}`;
    case 'select':
      return `Select "${p.option}" in ${fieldLabel(p.field, 'dropdown')}`;
    case 'check':
      return p.target.role === 'switch' ? `Make sure ${targetLabel(p.target)} is ${p.checked ? 'on' : 'off'}` : `Make sure ${targetLabel(p.target)} is ${p.checked ? 'checked' : 'unchecked'}`;
    case 'expand':
      return `Make sure ${targetLabel(p.target)} is ${p.expanded ? 'expanded' : 'collapsed'}`;
    case 'scroll':
      return p.direction === 'down' || p.direction === 'up' ? `Scroll ${p.direction}` : `Scroll to the ${p.direction} of the page`;
    case 'navigate':
      return `Navigate to ${p.url}`;
    case 'openTab':
      return `Open ${p.url} in a new tab`;
    case 'waitFor':
      return `Wait for the "${p.target.name}" ${p.target.role}`;
    case 'count':
      return `Count the "${p.target.name}" ${p.target.role}s`;
    case 'verify':
      return describeCheck(p.check);
  }
}

function describeCheck(c: DomCheck): string {
  switch (c.kind) {
    case 'count':
      return c.post.total ? `Verify there ${c.post.count === 1 ? 'is' : 'are'} exactly ${c.post.count} "${c.post.name}" ${c.post.role}(s)` : `Verify that ${c.post.count} "${c.post.name}" ${c.post.role}(s) appear`;
    case 'value':
      return `Verify the value of ${c.field ? fieldLabel(c.field) : 'the field'}${c.value === '' && !c.match ? ' is empty' : c.value !== undefined ? ` ${c.match === 'contains' ? 'contains' : 'is'} "${c.value}"` : ''}`;
    case 'checked':
      return `Verify ${targetLabel(c.target)} is ${c.checked ? 'checked' : 'unchecked'}`;
    case 'expanded':
      return `Verify ${targetLabel(c.target)} is ${c.expanded ? 'expanded' : 'collapsed'}`;
    case 'selected':
      return `Verify the selected option${c.option ? ` is "${c.option}"` : ''}`;
    case 'counter':
      return `Verify that ${describeCounterExpectation(c)}`;
  }
}

const ORDINAL_WORDS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
/** "first", "2nd"… "last", for a 1-based position (-1 the last). */
export function ordinalWord(n: number): string {
  if (n === -1) return 'last';
  if (ORDINAL_WORDS[n]) return ORDINAL_WORDS[n]!;
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}
const inSectionLabel = (section: string | undefined) => (section === undefined ? '' : ` in the "${section}" section`);

/** "the first checkbox", "the "Dark mode" switch". */
export function targetLabel(t: ControlRef): string {
  const noun = t.role === 'any' ? 'option' : t.role;
  if (t.ordinal) return `the ${ordinalWord(t.ordinal)} ${t.name ? `"${t.name}" ` : ''}${noun}${inSectionLabel(t.section)}`;
  return `the "${t.name}" ${noun}${inSectionLabel(t.section)}`;
}

/** "the "Delete" button", "the 2nd "Delete" button", ""Save"" (no kind named). */
export function clickLabel(t: Extract<Primitive, { kind: 'click' }>['target']): string {
  if (t.role === 'control') return `${t.ordinal ? `the ${ordinalWord(t.ordinal)} ` : ''}"${t.name}"`;
  return `the ${t.ordinal ? `${ordinalWord(t.ordinal)} ` : ''}"${t.name}" ${t.role}`;
}

/** A protected element, as the owner would name it. */
export function protectedLabel(x: Protected): string {
  return x.kind === 'toggle' || x.kind === 'section' ? targetLabel(x.target) : fieldLabel(x.field, x.kind === 'dropdown' ? 'dropdown' : 'field');
}

export function fieldLabel(f: FieldRef, noun = 'field'): string {
  const nth = f.ordinal ? `${ordinalWord(f.ordinal)} ` : '';
  return `the ${nth}${f.name ? `"${f.name}" ${noun}` : f.inputType ? `${f.inputType} input` : noun}${inSectionLabel(f.section)}`;
}

/* ----------------------------- resolution and checks ----------------------------- */

const norm = (s: string | undefined) => (s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
/** A label as the owner names it (#239): without a trailing required marker or colon ("Email *", "Phone:", "Name (required)"). */
const label = (s: string | undefined) => norm(s).replace(/(?:\s*(?:[*:]|\(required\)))+$/u, '').trim();
const usable = (e: ResolvedElement) => e.visible && !e.disabled;

/** Whether an element sits in the named section: a fieldset legend, labelled group or heading (#239). */
const inSection = (e: ResolvedElement, section: string | undefined) => section === undefined || (e.sections ?? []).some((s) => label(s) === label(section));

/**
 * The nth of the visible elements that carry the wanted label (#239), in document order. The owner counts what they
 * see, so disabled ones count but are never returned. An element labelled with the whole phrase comes first; a
 * position needs at least two candidates, so "First line" is never read as the first of a single "Line".
 */
function atPosition(c: Candidates, f: { ordinal: number; confirmed?: string }): ResolvedElement[] {
  if (c.whole.length) return c.whole.filter(c.ok);
  return c.list.length > 1 || f.confirmed ? nth(c.list, f.ordinal).filter(c.ok) : [];
}

/** What a position counts through: the elements with exactly the words as written, else those with the label (or input type). */
interface Candidates {
  whole: ResolvedElement[];
  list: ResolvedElement[];
  ok: (e: ResolvedElement) => boolean;
}

function candidates(visible: ResolvedElement[], f: FieldRef, named: (e: ResolvedElement, want: string) => boolean, ok: (e: ResolvedElement) => boolean): Candidates {
  const byName = f.name ? visible.filter((e) => named(e, label(f.name))) : [];
  return { whole: f.whole ? visible.filter((e) => named(e, label(f.whole))) : [], list: byName.length || !f.inputType ? byName : visible.filter((e) => (e.type ?? 'text') === f.inputType), ok };
}

function fieldCandidates(all: readonly ResolvedElement[], f: FieldRef): Candidates {
  const visible = all.filter((e) => inSection(e, f.section) && e.visible && (e.editable || TEXT_ROLES.has(e.role)) && e.role !== 'combobox' && e.role !== 'listbox' && !NOT_TEXT.has(e.type ?? ''));
  return candidates(visible, f, (e, want) => label(e.name) === want || label(e.placeholder) === want, (e) => usable(e) && e.editable && !e.sensitiveField);
}

const dropdownCandidates = (all: readonly ResolvedElement[], f: FieldRef): Candidates =>
  candidates(all.filter((e) => inSection(e, f.section) && isSelect(e)), f, (e, want) => label(e.name) === want, usable);

function toggleCandidates(all: readonly ResolvedElement[], t: ControlRef, includeDisabled = false): Candidates {
  const roles = t.role === 'any' ? ['checkbox', 'radio', 'switch'] : [t.role];
  const visible = all.filter((e) => inSection(e, t.section) && e.visible);
  const named = (e: ResolvedElement, want: string) => label(e.name) === want || label(e.text) === want;
  // A label alone may name a switch the owner calls a checkbox; a position counts the kind they named.
  const wide = t.role === 'checkbox' ? ['checkbox', 'switch'] : roles;
  return {
    whole: t.whole ? visible.filter((e) => wide.includes(e.role) && named(e, label(t.whole))) : [],
    list: visible.filter((e) => roles.includes(e.role) && (!t.name || named(e, label(t.name)))),
    ok: (e) => includeDisabled || !e.disabled,
  };
}

/** A control named by position: a text field, a dropdown or a toggle. */
export type Positioned = { kind: 'field' | 'dropdown'; target: FieldRef } | { kind: 'toggle'; target: ControlRef };

/** How the owner's position is named, in questions and as the key of their answer. */
export const positionedLabel = (x: Positioned): string => (x.kind === 'toggle' ? targetLabel(x.target) : fieldLabel(x.target, x.kind));

/**
 * Why a position names no usable control although the page has candidates for it (#239): `past` the last one, or the
 * one there is `unusable` (disabled, or a password or code). Undefined when it resolves, when the page has no
 * candidate, and for "first" or "last" with a single candidate (that may be a label: "First line").
 */
export function positionGap(all: readonly ResolvedElement[], x: Positioned): { count: number; why: 'past' | 'unusable' } | undefined {
  const { ordinal } = x.target;
  if (ordinal === undefined) return undefined;
  const c = x.kind === 'toggle' ? toggleCandidates(all, x.target) : x.kind === 'dropdown' ? dropdownCandidates(all, x.target) : fieldCandidates(all, x.target);
  const count = c.list.length;
  if (c.whole.length || !count) return undefined;
  if (ordinal > count) return { count, why: 'past' };
  if (count === 1 && !x.target.confirmed && (x.kind !== 'toggle' || x.target.name)) return undefined;
  return nth(c.list, ordinal).some(c.ok) ? undefined : { count, why: 'unusable' };
}

/** The question when a position names no usable control; the owner's reply is the position. */
export function positionQuestion(x: Positioned, gap: { count: number; why: 'past' | 'unusable' }): string {
  const { ordinal: _, whole: _w, ...rest } = x.target;
  const what = x.kind === 'toggle' && !x.target.name ? targetLabel({ ...x.target, name: '' }).replace(/^the \S+ /, '') : positionedLabel({ kind: x.kind, target: rest } as Positioned).replace(/^the /, '');
  const why = gap.why === 'past' ? `The page has only ${gap.count} visible match${gap.count === 1 ? '' : 'es'} for ${what}, so ${positionedLabel(x)} does not exist.` : `${positionedLabel(x).replace(/^t/, 'T')} cannot be changed by me: it is disabled, or it holds a password or code.`;
  return `${why} This step changed nothing. Reply with another position (for example "first", "2" or "last"), or stop the task.`;
}

/** A primitive with the positions the owner gave when asked, by `positionedLabel` (#239). */
export function withPositions<P extends Primitive>(p: P, positions: Readonly<Record<string, number>> | undefined): P {
  if (!positions) return p;
  const at = <T extends FieldRef | ControlRef>(kind: Positioned['kind'], t: T): T => {
    const name = positionedLabel({ kind, target: t } as Positioned);
    const n = positions[name];
    if (!n) return t;
    const { whole: _, ...rest } = t;
    return { ...rest, ordinal: n, confirmed: name } as T;
  };
  const q: Primitive = p;
  switch (q.kind) {
    case 'type':
    case 'edit':
      return { ...q, field: at('field', q.field) } as P;
    case 'select':
      return { ...q, field: at('dropdown', q.field) } as P;
    case 'check':
      return { ...q, target: at('toggle', q.target) } as P;
    case 'verify':
      return { ...q, check: checkWithPositions(q.check, at) } as P;
    default:
      return p;
  }
}

function checkWithPositions(c: DomCheck, at: <T extends FieldRef | ControlRef>(kind: Positioned['kind'], t: T) => T): DomCheck {
  if (c.kind === 'value') return c.field ? { ...c, field: at('field', c.field) } : c;
  if (c.kind === 'selected') return c.field ? { ...c, field: at('dropdown', c.field) } : c;
  return c.kind === 'checked' ? { ...c, target: at('toggle', c.target) } : c;
}

const NOT_TEXT = new Set(['checkbox', 'radio']);
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'spinbutton']);

/** Editable text-like fields (never sensitive ones: passwords, codes and cards are the owner's to fill). */
export function resolveField(all: readonly ResolvedElement[], f: FieldRef): ResolvedElement[] {
  if (f.ordinal !== undefined) return atPosition(fieldCandidates(all, f), { ...f, ordinal: f.ordinal });
  const elements = all.filter((e) => inSection(e, f.section));
  const fields = elements.filter((e) => usable(e) && e.editable && !e.sensitiveField && e.role !== 'combobox' && e.role !== 'listbox' && e.type !== 'checkbox' && e.type !== 'radio');
  if (!f.name && !f.inputType) return fields;
  const want = f.name ? label(f.name) : undefined;
  const byName = want ? fields.filter((e) => label(e.name) === want || label(e.placeholder) === want) : [];
  if (byName.length) return byName;
  return f.inputType ? fields.filter((e) => (e.type ?? 'text') === f.inputType) : [];
}

export function resolveDropdown(all: readonly ResolvedElement[], f: FieldRef): ResolvedElement[] {
  if (f.ordinal !== undefined) return atPosition(dropdownCandidates(all, f), { ...f, ordinal: f.ordinal });
  const elements = all.filter((e) => inSection(e, f.section));
  const lists = elements.filter((e) => usable(e) && (e.role === 'combobox' || e.role === 'listbox') && e.tag === 'select');
  if (!f.name) return lists;
  const want = label(f.name);
  return lists.filter((e) => label(e.name) === want);
}

const isSelect = (e: ResolvedElement) => e.visible && (e.role === 'combobox' || e.role === 'listbox') && e.tag === 'select';

/** The nth (1-based, -1 last) of the visible elements, as a one- or zero-element list. */
function nth(list: ResolvedElement[], ordinal: number): ResolvedElement[] {
  const el = ordinal === -1 ? list.at(-1) : list[ordinal - 1];
  return el ? [el] : [];
}

/** Toggles by label or by position; with `includeDisabled`, also disabled ones (to read a protected state). */
export function resolveToggle(all: readonly ResolvedElement[], t: ControlRef, includeDisabled = false): ResolvedElement[] {
  if (t.ordinal) {
    const c = toggleCandidates(all, t, includeDisabled);
    // Without a label ("the first checkbox") one candidate is enough; with one, it may be the label ("First class").
    return t.name ? atPosition(c, { ...t, ordinal: t.ordinal }) : nth(c.list, t.ordinal).filter(c.ok);
  }
  const elements = all.filter((e) => inSection(e, t.section));
  const roles = t.role === 'any' ? ['checkbox', 'radio', 'switch'] : t.role === 'checkbox' ? ['checkbox', 'switch'] : [t.role];
  const ok = (e: ResolvedElement) => (includeDisabled ? e.visible : usable(e));
  const want = label(t.name);
  return elements.filter((e) => ok(e) && roles.includes(e.role) && (label(e.name) === want || label(e.text) === want));
}

/** Expandable sections: controls with an expanded state (aria-expanded, a <details> summary), by label or position. */
export function resolveSection(elements: readonly ResolvedElement[], t: ControlRef, includeDisabled = false): ResolvedElement[] {
  const all = elements.filter((e) => e.visible && e.expanded !== undefined);
  const ok = (e: ResolvedElement) => includeDisabled || !e.disabled;
  if (t.ordinal) return nth(all, t.ordinal).filter(ok);
  const want = norm(t.name);
  const exact = all.filter((e) => ok(e) && (norm(e.name) === want || norm(e.text) === want));
  return exact.length ? exact : all.filter((e) => ok(e) && norm(e.name).startsWith(want));
}

/** The element a protection names (enabled or not), as a list (several matches = ambiguous). */
export function resolveProtected(elements: readonly ResolvedElement[], x: Protected): ResolvedElement[] {
  if (x.kind === 'toggle') return resolveToggle(elements, x.target, true);
  if (x.kind === 'section') return resolveSection(elements, x.target, true);
  if (x.kind === 'dropdown' && needsOrderedRead(x.field)) return resolveDropdown(elements, x.field);
  if (x.kind === 'dropdown') return elements.filter((e) => e.visible && (e.role === 'combobox' || e.role === 'listbox') && e.tag === 'select' && norm(e.name) === norm(x.field.name));
  return resolveField(elements, x.field);
}

/** The state of an element that "unchanged" compares: checked, expanded, value. */
export function stateOf(e: ResolvedElement): string {
  return JSON.stringify([e.checked ?? null, e.expanded ?? null, e.value ?? null, ...(e.valueLength !== undefined ? [e.valueLength] : [])]);
}

/** "checked", "collapsed", "value "5"" — an element's state as the owner would read it. */
export function describeState(e: ResolvedElement): string {
  const parts: string[] = [];
  if (e.checked !== undefined) parts.push(e.role === 'switch' ? (e.checked ? 'on' : 'off') : e.checked ? 'checked' : 'unchecked');
  if (e.expanded !== undefined) parts.push(e.expanded ? 'expanded' : 'collapsed');
  if (e.value !== undefined && e.checked === undefined) parts.push(`value "${e.value.length > LIMITS.elementTextLength ? `${e.value.slice(0, LIMITS.elementTextLength)}…` : e.value}"`);
  return parts.join(', ') || 'no readable state';
}

export function resolveControl(elements: readonly ResolvedElement[], t: ControlRef): ResolvedElement[] {
  const want = norm(t.name);
  return elements.filter((e) => e.visible && (t.role === 'any' || e.role === t.role) && (norm(e.name) === want || norm(e.text) === want));
}

/** Why a value cannot go into a field of this type (HTML constraints the browser would reject), or undefined. */
export function valueRefusal(field: ResolvedElement, value: string): string | undefined {
  const type = field.type ?? 'text';
  if (type === 'number' || type === 'range') return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim()) ? undefined : `"${value}" is not a number, and the field accepts numbers only.`;
  if (type === 'email') return /^[^\s@]+@[^\s@]+$/.test(value.trim()) ? undefined : `"${value}" is not an email address.`;
  if (type === 'url') return /^[a-z][a-z0-9+.-]*:\S+$/i.test(value.trim()) ? undefined : `"${value}" is not an address (URL).`;
  if (type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? undefined : `"${value}" is not a date in the form YYYY-MM-DD.`;
  return undefined;
}

/**
 * A value as the browser stores it in this kind of field (#239): the HTML value sanitisation algorithm drops line
 * breaks from single-line fields, and also surrounding whitespace from email and URL fields. Nothing else changes:
 * letter case and inner characters are compared as typed.
 */
export function sanitizedValue(field: Pick<ResolvedElement, 'tag' | 'type'>, value: string): string {
  if (field.tag === 'textarea') return value.replace(/\r\n?/g, '\n');
  const type = field.type ?? 'text';
  const noBreaks = value.replace(/[\r\n]/g, '');
  if (type === 'email' || type === 'url') return noBreaks.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if (type === 'text' || type === 'search' || type === 'tel' || type === 'password') return noBreaks;
  return value;
}

/**
 * Whether a value may be longer than the usual snapshot gives (it cuts values there, unmarked): the field is then read
 * with the query snapshot, which gives it whole or marks it as cut (#346).
 */
export const needsWholeValue = (value: string | undefined): boolean => value !== undefined && value.length >= LIMITS.elementTextLength;

/** Whether a field's DOM value is the expected value (sanitised as the browser does; numbers compared as it normalises them). */
export function valueMatches(field: ResolvedElement, expected: string): boolean {
  // The part that was read proves nothing about the rest.
  if (field.valueTruncated) return false;
  const actual = field.value ?? '';
  if (actual === expected || actual === sanitizedValue(field, expected)) return true;
  if ((field.type === 'number' || field.type === 'range') && actual !== '' && Number(actual) === Number(expected)) return true;
  return false;
}
