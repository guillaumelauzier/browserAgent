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
import { clickClauseRest, isCompletionStep, parseClickIntent, parseWholePostcondition, type ControlRole, type Postcondition } from '../orchestrator/clickVerify';

/** A field named by its label ("the Email field") or by its input type ("the number input"), or the only field on the page. */
export interface FieldRef {
  name?: string;
  inputType?: string;
}

export interface ControlRef {
  /** The control's label; empty when it is named by its position ("the first checkbox"). */
  name: string;
  role: ControlRole | 'checkbox' | 'radio' | 'switch' | 'section' | 'heading' | 'any';
  /** 1-based position among the visible controls of this kind, -1 for the last one (Live Test 08). */
  ordinal?: number;
}

/** An element the owner said to leave as it is ("Leave the second checkbox unchanged"), checked before completion. */
export type Protected = { kind: 'toggle'; target: ControlRef } | { kind: 'section'; target: ControlRef } | { kind: 'field'; field: FieldRef } | { kind: 'dropdown'; field: FieldRef };

export type DomCheck =
  | { kind: 'count'; post: Postcondition }
  /** The value of a field; `field` undefined means the field of the previous type step. */
  | { kind: 'value'; field?: FieldRef; value?: string }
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
  | { kind: 'click'; target: { name: string; role: ControlRole; ordinal?: number }; times: number }
  | { kind: 'type'; field: FieldRef; value: string }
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

/** The sentences of an instruction ("…. …; … and then …"). */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+|,?\s+(?:and\s+)?then\s+/i)
    .map((s) => s.trim().replace(/[.!?;]+$/, '').trim())
    .filter(Boolean);
}

/** "the number input" → {inputType: number}; "the Quantity field" → {name: Quantity}; "the input" → {}. */
export function parseField(text: string): FieldRef | undefined {
  const m = new RegExp(`^(?:the\\s+|a\\s+|an\\s+)?(?:${Q}\\s+)?${FIELD_NOUN}$`, 'i').exec(text.trim());
  if (!m) return undefined;
  const label = m[1]?.trim();
  if (!label) return {};
  // "the number input": its type; "the Email field": its label or its type (either matches).
  if (INPUT_TYPES.has(label.toLowerCase())) return { inputType: label.toLowerCase(), ...(label.toLowerCase() !== 'text' && { name: label }) };
  if (/^(?:only|first|second|last|other|next|same|this|that)$/i.test(label)) return undefined;
  return { name: label };
}

function parseDropdown(text: string): FieldRef | undefined {
  const m = new RegExp(`^(?:the\\s+|a\\s+)?(?:${Q}\\s+)?${DROPDOWN_NOUN}$`, 'i').exec(text.trim());
  if (!m) return undefined;
  const label = m[1]?.trim();
  if (!label) return {};
  if (/^(?:only|first|second|last|other|next|same|this|that)$/i.test(label)) return undefined;
  return { name: label };
}

const ORDINALS: Record<string, number> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, last: -1 };
const ORD = '(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)';
const TOGGLE_NOUN = '(checkbox|check\\s*box|box|radio(?:\\s+button)?|switch|toggle(?:\\s+switch)?)';
const SECTION_NOUN = '(section|panel|accordion(?:\\s+(?:section|item|panel))?|details|disclosure)';
const ON = /^(?:checked|ticked|selected|on|enabled|turned\s+on|switched\s+on)$/i;
const STATE = '(checked|ticked|selected|on|enabled|turned\\s+on|switched\\s+on|unchecked|unticked|not\\s+checked|not\\s+selected|off|disabled|cleared|turned\\s+off|switched\\s+off)';

const toggleRole = (noun: string): ControlRef['role'] => (/^radio/i.test(noun) ? 'radio' : /^(?:switch|toggle)/i.test(noun) ? 'switch' : 'checkbox');

/** "the first checkbox", "the Remember me checkbox", "the Dark mode switch" → a toggle; else undefined. */
export function parseToggle(text: string): ControlRef | undefined {
  const t = text.trim();
  let m = new RegExp(`^(?:the\\s+)?${ORD}\\s+${TOGGLE_NOUN}$`, 'i').exec(t);
  if (m) return { name: '', role: toggleRole(m[2]!), ordinal: ORDINALS[m[1]!.toLowerCase()]! };
  m = new RegExp(`^(?:the\\s+)?${Q}\\s+${TOGGLE_NOUN}$`, 'i').exec(t);
  if (!m || /^(?:only|other|next|same|this|that|a|an)$/i.test(m[1]!.trim())) return undefined;
  return { name: m[1]!.trim(), role: toggleRole(m[2]!) };
}

/** "the Shipping section", "the first panel" → an expandable section; else undefined. */
export function parseSection(text: string): ControlRef | undefined {
  const t = text.trim();
  let m = new RegExp(`^(?:the\\s+)?${ORD}\\s+${SECTION_NOUN}$`, 'i').exec(t);
  if (m) return { name: '', role: 'section', ordinal: ORDINALS[m[1]!.toLowerCase()]! };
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

export const sameTarget = (a: ControlRef, b: ControlRef) => a.role === b.role && (a.ordinal ?? 0) === (b.ordinal ?? 0) && a.name.toLowerCase() === b.name.toLowerCase();

const NEGATION = /^(?:please\s+)?(?:do\s+not|don't|dont|never|must\s+not|without)\b/i;

/** A verification verb opening a clause ("…, and verify that …", "… and then check …"). */
const VERIFY_VERB = '(?:verify|check|confirm|ensure|make\\s+sure|assert|validate)\\b';
const CLAUSE_SPLIT = new RegExp(`\\s*,?\\s+and\\s+(?:then\\s+)?(?=${VERIFY_VERB})|\\s*,\\s*(?:then\\s+)?(?=${VERIFY_VERB})`, 'i');

/** The clauses of one sentence: the action, then each verification it asks for ("Click X and verify Y" → 2). */
export function clauses(sentence: string): string[] {
  return sentence
    .split(CLAUSE_SPLIT)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** The verification clauses of an instruction, in the owner's words ("verify that Count has increased by one"). */
export function verificationClauses(instruction: string): string[] {
  return sentences(instruction)
    .flatMap(clauses)
    .filter((c) => {
      if (!new RegExp(`^(?:please\\s+)?${VERIFY_VERB}`, 'i').test(c)) return false;
      // "Ensure the first checkbox is checked" is an action (it sets the state); "Verify … is unchanged" is a protection.
      const compiled = compileClause(c);
      return compiled === undefined || (Array.isArray(compiled) && compiled.length > 0 && compiled.every((p) => p.kind === 'verify'));
    });
}

/**
 * One sentence: primitives, a constraint, a completion phrase (null), or undefined when not understood. Every clause
 * must compile: a verification the compiler cannot check makes the whole sentence undefined (the model plans it, and
 * the report says what code could not verify); it is never dropped.
 */
export function compileSentence(s: string): Primitive[] | 'constraint' | null | undefined {
  const whole = compileClause(s);
  if (whole !== undefined) return whole;
  const parts = clauses(s);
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
  // Only a clause the click phrase covers entirely: anything after it ("and verify …") is its own clause.
  const click = parseClickIntent(s);
  if (click && /^(?:please\s+)?(?:click|press|tap)\b/i.test(s)) {
    if (clickClauseRest(s) !== '') return undefined;
    return [{ kind: 'click', target: { name: click.name, role: click.role, ...(click.ordinal !== undefined && { ordinal: click.ordinal }) }, times: click.times }];
  }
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
    if ((m = new RegExp(`^(?:verify|check|confirm|ensure|make\\s+sure)\\s+(?:that\\s+)?(.+?)\\s+(?:contains|shows|has\\s+the\\s+value|has\\s+value|equals|reads)\\s+${Q}$`, 'i').exec(s))) {
      const field = parseField(m[1]!);
      if (field) return [{ kind: 'verify', check: { kind: 'value', field, value: m[2]! } }];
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

/** The constraints an instruction states ("Do not submit anything", "without navigating away"). */
export function constraintsOf(instruction: string): Constraints {
  const t = instruction.toLowerCase();
  const neg = (verbs: string) => new RegExp(`\\b(?:do\\s+not|don't|dont|never|must\\s+not|without)\\s+(?:\\w+\\s+){0,3}?(?:${verbs})`, 'i').test(t);
  const protect = sentences(instruction).flatMap((s) => protectedOf(s) ?? []);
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
    const c = compileSentence(s);
    if (c === undefined) return undefined;
    if (Array.isArray(c)) steps.push(...c);
  }
  // Only verification is not a task; a navigation inside a "do not navigate" instruction is contradictory.
  if (!steps.some((p) => p.kind !== 'verify' && p.kind !== 'count' && p.kind !== 'waitFor')) return undefined;
  const constraints = constraintsOf(instruction);
  if (constraints.noNavigate && steps.some((p) => p.kind === 'navigate' || p.kind === 'openTab')) return undefined;
  // Changing an element the owner also said to leave alone is contradictory: the model (and the owner) resolve it.
  if (steps.some((p) => constraints.protect.some((x) => conflicts(p, x)))) return undefined;
  return { steps, constraints };
}

function conflicts(p: Primitive, x: Protected): boolean {
  const sameField = (a: FieldRef, b: FieldRef) => (a.name ?? '').toLowerCase() === (b.name ?? '').toLowerCase() && (a.inputType ?? '') === (b.inputType ?? '');
  if (p.kind === 'check') return x.kind === 'toggle' && sameTarget(p.target, x.target);
  if (p.kind === 'expand') return x.kind === 'section' && sameTarget(p.target, x.target);
  if (p.kind === 'type') return x.kind === 'field' && sameField(p.field, x.field);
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
      return `Click the ${p.target.ordinal ? `${p.target.ordinal === -1 ? 'last' : ORDINAL_WORDS[p.target.ordinal] ?? `#${p.target.ordinal}`} ` : ''}"${p.target.name}" ${p.target.role}${p.times === 1 ? ' once' : ` ${p.times} times`}`;
    case 'type':
      return `Enter "${p.value}" into ${fieldLabel(p.field)}`;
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
      return `Verify the value of ${c.field ? fieldLabel(c.field) : 'the field'}${c.value !== undefined ? ` is "${c.value}"` : ''}`;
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

const ORDINAL_WORDS = ['', 'first', 'second', 'third', 'fourth', 'fifth'];
/** "the first checkbox", "the "Dark mode" switch". */
export function targetLabel(t: ControlRef): string {
  const noun = t.role === 'any' ? 'option' : t.role;
  if (t.ordinal) return `the ${t.ordinal === -1 ? 'last' : ORDINAL_WORDS[t.ordinal]} ${noun}`;
  return `the "${t.name}" ${noun}`;
}

/** A protected element, as the owner would name it. */
export function protectedLabel(x: Protected): string {
  return x.kind === 'toggle' || x.kind === 'section' ? targetLabel(x.target) : fieldLabel(x.field, x.kind === 'dropdown' ? 'dropdown' : 'field');
}

export function fieldLabel(f: FieldRef, noun = 'field'): string {
  return f.name ? `the "${f.name}" ${noun}` : f.inputType ? `the ${f.inputType} input` : `the ${noun}`;
}

/* ----------------------------- resolution and checks ----------------------------- */

const norm = (s: string | undefined) => (s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const usable = (e: ResolvedElement) => e.visible && !e.disabled;

/** Editable text-like fields (never sensitive ones: passwords, codes and cards are the owner's to fill). */
export function resolveField(elements: readonly ResolvedElement[], f: FieldRef): ResolvedElement[] {
  const fields = elements.filter((e) => usable(e) && e.editable && !e.sensitiveField && e.role !== 'combobox' && e.role !== 'listbox' && e.type !== 'checkbox' && e.type !== 'radio');
  if (!f.name && !f.inputType) return fields;
  const want = f.name ? norm(f.name) : undefined;
  const byName = want ? fields.filter((e) => norm(e.name) === want || norm(e.placeholder) === want) : [];
  if (byName.length) return byName;
  return f.inputType ? fields.filter((e) => (e.type ?? 'text') === f.inputType) : [];
}

export function resolveDropdown(elements: readonly ResolvedElement[], f: FieldRef): ResolvedElement[] {
  const lists = elements.filter((e) => usable(e) && (e.role === 'combobox' || e.role === 'listbox') && e.tag === 'select');
  if (!f.name) return lists;
  const want = norm(f.name);
  return lists.filter((e) => norm(e.name) === want);
}

/** The nth (1-based, -1 last) of the visible elements, as a one- or zero-element list. */
function nth(list: ResolvedElement[], ordinal: number): ResolvedElement[] {
  const el = ordinal === -1 ? list.at(-1) : list[ordinal - 1];
  return el ? [el] : [];
}

/** Toggles by label or by position; with `includeDisabled`, also disabled ones (to read a protected state). */
export function resolveToggle(elements: readonly ResolvedElement[], t: ControlRef, includeDisabled = false): ResolvedElement[] {
  const roles = t.role === 'any' ? ['checkbox', 'radio', 'switch'] : t.role === 'checkbox' && !t.ordinal ? ['checkbox', 'switch'] : [t.role];
  const ok = (e: ResolvedElement) => (includeDisabled ? e.visible : usable(e));
  if (t.ordinal) return nth(elements.filter((e) => e.visible && roles.includes(e.role)), t.ordinal).filter(ok);
  const want = norm(t.name);
  return elements.filter((e) => ok(e) && roles.includes(e.role) && (norm(e.name) === want || norm(e.text) === want));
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
  if (x.kind === 'dropdown') return elements.filter((e) => e.visible && (e.role === 'combobox' || e.role === 'listbox') && e.tag === 'select' && norm(e.name) === norm(x.field.name));
  return resolveField(elements, x.field);
}

/** The state of an element that "unchanged" compares: checked, expanded, value. */
export function stateOf(e: ResolvedElement): string {
  return JSON.stringify([e.checked ?? null, e.expanded ?? null, e.value ?? null]);
}

/** "checked", "collapsed", "value "5"" — an element's state as the owner would read it. */
export function describeState(e: ResolvedElement): string {
  const parts: string[] = [];
  if (e.checked !== undefined) parts.push(e.role === 'switch' ? (e.checked ? 'on' : 'off') : e.checked ? 'checked' : 'unchecked');
  if (e.expanded !== undefined) parts.push(e.expanded ? 'expanded' : 'collapsed');
  if (e.value !== undefined && e.checked === undefined) parts.push(`value "${e.value}"`);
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

/** Whether a field's DOM value is the expected value (numbers compared as the browser normalises them). */
export function valueMatches(field: ResolvedElement, expected: string): boolean {
  const actual = field.value ?? '';
  if (actual === expected) return true;
  if ((field.type === 'number' || field.type === 'range') && actual !== '' && Number(actual) === Number(expected)) return true;
  return false;
}
