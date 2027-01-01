import { MAX_INSPECT_HEADINGS, safeLinkHref } from '../browser/dom/pageInspection';
import type { InspectPageAction, SnapshotAction } from '../shared/types/actions';
import type { PageInspection, PageSnapshot, ResolvedElement, SelectOption } from '../shared/types/results';
import { addressesModel } from './complexity';
import { valueMatches } from './deterministic/primitives';
import { countText, statesProhibition } from './nativeRoute';
import { VISIBLE_TEXT_CHARS } from './pageRead';
import type { TaskScope } from './types';

/**
 * Deterministic DOM queries and state assertions (#238).
 *
 * "How many visible Delete buttons are there?", "Is the Save button
 * enabled?", "Verify that there are exactly 2 Delete buttons", "What is the
 * value of the Email field?", "Is the Terms checkbox checked?", "Which option
 * is selected in the Country dropdown?", "Verify that the page shows "Order
 * saved"": a closed set of read-only questions and assertions about the page
 * the user is on. They are parsed here by fixed patterns, evaluated in code on
 * ONE read of the page (an element snapshot, or the visible text), and
 * answered from templates. No model call, no LLM summary.
 *
 * It extends the page-read path (#144/#168) and the native routes (PERF-13):
 * the orchestrator gives such a task a `page_read` scope (read-only: nothing
 * can be clicked, typed, submitted or navigated) and runs the one read as a
 * direct read-only step, with the usual tab, domain and same-document checks.
 *
 * Parsing never guesses. Anything ambiguous or unsupported returns undefined
 * and the request goes to the existing model path, unchanged:
 * - text inside quotes is a literal (a name, a value, a text to find);
 * - a sentence that also asks to click, type, submit or navigate is not a
 *   pure query (patterns are anchored on the whole sentence, and names cannot
 *   contain a conjunction or a sequence word);
 * - a stated prohibition (`statesProhibition`) or text that addresses the
 *   model (an instruction override) is left to the model path;
 * - names are compared whole (case and spacing aside), never as substrings.
 *
 * Page content is untrusted data: names, values and text read from the page
 * are only compared and quoted back (clipped, on one line). They never decide
 * what is done.
 *
 * Pure: no browser access, no clock. The orchestrator executes the read and
 * times it.
 */

/* ------------------------------------------------------------------ */
/* Query model                                                         */
/* ------------------------------------------------------------------ */

/** The kind of element a query names ("button", "checkbox", "field", "dropdown"…). */
export type DomRole = 'button' | 'link' | 'checkbox' | 'radio' | 'switch' | 'field' | 'dropdown' | 'menuitem';

/** A state that can be asked about or used as a filter ("the disabled buttons"). */
export type DomState = 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'unchecked';

export interface DomTarget {
  role: DomRole;
  /** The accessible name (or, for fields, the placeholder) as the owner wrote it; absent: every element of the role. */
  name?: string;
  /** 1-based position among the matches in document order, -1 for the last one. */
  ordinal?: number;
  /** The owner named several ("the Delete buttons", "all buttons"). */
  plural: boolean;
  /** An adjective that narrows the matches ("disabled Delete buttons"). */
  filter?: DomState;
}

export type CountComparator = 'exactly' | 'at_least' | 'at_most';

export type DomQuery =
  | { kind: 'address'; expected: string; assert: boolean }
  | { kind: 'outline' }
  /** "How many visible Delete buttons are there?" */
  | { kind: 'count'; target: DomTarget }
  /** "There are exactly 2 Delete buttons": passes or fails. */
  | { kind: 'count_assert'; target: DomTarget; expected: number; comparator: CountComparator }
  /** "Is there a Save button?"; asserted: "Verify that there is a Save button". */
  | { kind: 'exists'; target: DomTarget; assert: boolean }
  /** "Is the Delete button enabled?"; asserted: "Verify that the Terms checkbox is checked". */
  | { kind: 'state'; target: DomTarget; state: DomState; assert: boolean }
  /** "What is the value of the Email field?"; with an expected value: "Does the Email field contain "a@b.test"?" */
  | { kind: 'value'; target: DomTarget; expected?: string; match: 'equals' | 'contains'; assert: boolean }
  /** "Which option is selected in the Country dropdown?"; with an expected option: "Is "France" selected in the Country dropdown?" */
  | { kind: 'selected'; target: DomTarget; expected?: string; assert: boolean; keepSelection?: true }
  /** "Verify that the page shows "Order saved"", "Is "Order saved" displayed?" */
  | {
      kind: 'text';
      text: string;
      assert: boolean;
      /** "does not contain", "is not visible", "is hidden": the text must NOT be in the page's visible text. */
      absent?: true;
      /** 'exact': the whole visible text of the page equals the text (case and spacing aside). Default: contains. */
      match?: 'contains' | 'exact';
    }
  /**
   * A dropdown's options: "what are the options in the Country dropdown" (list), "how many options does the Country
   * dropdown have" (count), "is 'Canada' an option in the Country dropdown" (has).
   */
  | { kind: 'options'; target: DomTarget; mode: 'list' | 'count' | 'has'; expected?: string; assert: boolean; keepSelection?: true };

export type DomQueryKind = DomQuery['kind'];

/** Whether the query asserts (pass or fail) rather than asks (an answer). */
export const isAssertion = (q: DomQuery): boolean => q.kind === 'count_assert' || ('assert' in q && q.assert);

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

const ROLE_WORDS: readonly [RegExp, DomRole][] = [
  [/^radio(?:\s+button|\s+option)?s?$/i, 'radio'],
  [/^(?:check\s*box(?:es)?|tick\s*box(?:es)?)$/i, 'checkbox'],
  [/^(?:switch(?:es)?|toggles?(?:\s+switch(?:es)?)?)$/i, 'switch'],
  [/^(?:drop-?\s?downs?|select(?:\s+(?:box(?:es)?|lists?|menus?))?s?|combo\s*box(?:es)?|list\s*box(?:es)?)$/i, 'dropdown'],
  [/^(?:(?:input|text|search|number|email)\s+(?:fields?|box(?:es)?)|fields?|inputs?|text\s*box(?:es)?|text\s*areas?|textareas?)$/i, 'field'],
  [/^(?:menu\s+items?)$/i, 'menuitem'],
  [/^buttons?$/i, 'button'],
  [/^links?$/i, 'link'],
];
const ROLE_RE =
  '(?:radio(?:\\s+button|\\s+option)?s?|check\\s*box(?:es)?|tick\\s*box(?:es)?|switch(?:es)?|toggles?(?:\\s+switch(?:es)?)?|drop-?\\s?downs?|select(?:\\s+(?:box(?:es)?|lists?|menus?))?s?|combo\\s*box(?:es)?|list\\s*box(?:es)?|(?:input|text|search|number|email)\\s+(?:fields?|box(?:es)?)|fields?|inputs?|text\\s*box(?:es)?|text\\s*areas?|textareas?|menu\\s+items?|buttons?|links?)';

const isPluralRole = (w: string): boolean => /(?:s|es)$/i.test(w.trim()) && !/^(?:radio|switch|toggle|combo\s*box|check\s*box|list\s*box|text\s*box|tick\s*box)$/i.test(w.trim()) && !/(?:ss)$/i.test(w.trim());

function roleOf(word: string): DomRole | undefined {
  const w = word.trim().replace(/\s+/g, ' ');
  return ROLE_WORDS.find(([re]) => re.test(w))?.[1];
}

const ORDINAL_WORDS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, last: -1 };
const ORD_RE = '(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\\d{1,3}(?:st|nd|rd|th))';
function ordinalOf(w: string): number | undefined {
  const t = w.toLowerCase();
  if (t in ORDINAL_WORDS) return ORDINAL_WORDS[t];
  const m = /^(\d{1,3})(st|nd|rd|th)$/.exec(t);
  if (!m) return undefined;
  const n = Number(m[1]);
  // "1st", "2nd", "3rd", "4th"…, "11th"–"13th": only the right suffix is read as an ordinal.
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return n >= 1 && m[2] === suffix ? n : undefined;
}

const NUMBERS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const NUM_RE = '(\\d{1,4}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a\\s+single|only\\s+one)';
function numberOf(w: string): number | undefined {
  const t = w.toLowerCase().replace(/\s+/g, ' ');
  if (/^\d+$/.test(t)) return Number(t);
  if (t === 'a single' || t === 'only one') return 1;
  return NUMBERS[t];
}

const FILTER_RE = '(visible|hidden|enabled|disabled|checked|unchecked|ticked|unticked)';
const filterOf = (w: string): DomState => {
  const t = w.toLowerCase();
  return t === 'ticked' ? 'checked' : t === 'unticked' ? 'unchecked' : (t as DomState);
};

/** Words that never belong to an unquoted name: they join clauses, so the sentence is not one pure query. */
const NAME_STOP = /^(?:and|or|then|if|but|after|before|while|when|unless|also|so|because|until|et|ou|puis|y|und|oder|dann|named|called|labelled|labeled|visible|hidden|enabled|disabled|checked|unchecked|the|a|an|any|all|every|each|this|that|these|those|it|them|is|are|on|in|of|to)$/i;
const NAME_WORD = /^[\p{L}\p{N}][\p{L}\p{N}'’&+./#:-]*$/u;
/** Quoted text (a literal): straight or curly double quotes, or guillemets. */
const QUOTED = /^["“«]([^"”»]{1,120})["”»]$/;

/** An unquoted name of 1–5 plain words, none of them a joining word; or a quoted literal. */
function nameOf(text: string): string | undefined {
  const t = text.trim();
  const q = QUOTED.exec(t);
  if (q) return q[1]!.trim() || undefined;
  const words = t.split(/\s+/);
  if (!t || words.length > 5) return undefined;
  if (words.some((w) => !NAME_WORD.test(w) || NAME_STOP.test(w))) return undefined;
  // The name must not itself be a kind of element ("the button button").
  if (roleOf(t)) return undefined;
  return t;
}

/** "the 2nd Delete button", "visible Delete buttons", "the button named "Save"", "all checkboxes" → a target; else undefined. */
export function parseTarget(text: string): DomTarget | undefined {
  let t = text.trim().replace(/\s+/g, ' ');
  let all = false;
  const art = /^(all\s+of\s+the|all\s+the|all|the|a|an|any|some)\s+/i.exec(t);
  if (art) {
    all = /^all/i.test(art[1]!);
    t = t.slice(art[0].length);
  }
  let ordinal: number | undefined;
  const ord = new RegExp(`^${ORD_RE}\\s+`, 'i').exec(t);
  if (ord) {
    ordinal = ordinalOf(ord[1]!);
    if (ordinal === undefined) return undefined;
    t = t.slice(ord[0].length);
  }
  let filter: DomState | undefined;
  const adj = new RegExp(`^${FILTER_RE}\\s+`, 'i').exec(t);
  if (adj) {
    filter = filterOf(adj[1]!);
    t = t.slice(adj[0].length);
  }
  // "checkbox 2", "the Delete button #2", "Delete button number 3": a position, like "the 2nd Delete button".
  const numbered = new RegExp(`^(.+?)\\s+(?:number\\s+|no\\.?\\s*|#\\s*)?(\\d{1,3})$`, 'i').exec(t);
  if (numbered && ordinal === undefined && !art?.[1]?.match(/^all/i)) {
    const inner = parseTarget(numbered[1]!);
    const n = Number(numbered[2]);
    if (inner && !inner.plural && inner.ordinal === undefined && n >= 1 && !(inner.name === undefined && /\d$/.test(numbered[1]!))) return { ...inner, ordinal: n, ...(filter && { filter }) };
  }
  let roleWord: string | undefined;
  let name: string | undefined;
  let m = new RegExp(`^(${ROLE_RE})\\s+(?:named|called|labell?ed|with\\s+the\\s+(?:name|label|text))\\s+(.+)$`, 'i').exec(t);
  if (m) {
    roleWord = m[1]!;
    name = nameOf(m[2]!);
    if (!name) return undefined;
  } else if ((m = new RegExp(`^(${ROLE_RE})\\s+(["“«][^"”»]{1,120}["”»])$`, 'i').exec(t))) {
    roleWord = m[1]!;
    name = nameOf(m[2]!);
  } else if ((m = new RegExp(`^(?:(.+?)\\s+)?(${ROLE_RE})$`, 'i').exec(t))) {
    roleWord = m[2]!;
    if (m[1] !== undefined) {
      name = nameOf(m[1]);
      if (!name) return undefined;
    }
  } else return undefined;
  const role = roleOf(roleWord);
  if (!role) return undefined;
  const plural = all || isPluralRole(roleWord);
  if (ordinal !== undefined && plural) return undefined;
  return { role, ...(name !== undefined && { name }), ...(ordinal !== undefined && { ordinal }), plural, ...(filter && { filter }) };
}

/** Polite words, the page itself ("on this page", "here") and end punctuation around one query. */
function core(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?]+$/, '')
    .replace(/^(?:please|kindly)[,\s]+/i, '')
    .replace(/^(?:can|could|would)\s+you\s+(?:please\s+)?(?:tell\s+me\s+)?/i, '')
    .replace(/[\s,]+please$/i, '')
    .replace(/\s+(?:on|in)\s+(?:this|the(?:\s+current)?)\s+(?:page|tab|form|screen)$/i, '')
    .replace(/\s+(?:here|right\s+now|currently|now)$/i, '')
    .trim();
}

/** "verify that", "confirm", "assert that", "check that": the rest is an assertion. */
const ASSERT_PREFIX = /^(?:(?:verify|confirm|assert|validate|check)\s+that|verify|confirm|assert|validate)\s+/i;
/** "check whether", "tell me if": the rest is a question. */
const ASK_PREFIX = /^(?:check|see|tell\s+me|find\s+out|let\s+me\s+know)\s+(?:whether|if)\s+/i;

const STATE_RE = '(visible|shown|displayed|hidden|enabled|disabled|greyed\\s+out|grayed\\s+out|checked|ticked|unchecked|unticked|selected|on|off)';
function stateOf(word: string, role: DomRole): DomState | undefined {
  const w = word.toLowerCase().replace(/\s+/g, ' ');
  if (w === 'visible' || w === 'shown' || w === 'displayed') return 'visible';
  if (w === 'hidden') return 'hidden';
  if (w === 'enabled') return 'enabled';
  if (w === 'disabled' || w === 'greyed out' || w === 'grayed out') return 'disabled';
  const toggle = role === 'checkbox' || role === 'radio' || role === 'switch';
  if (!toggle) return undefined;
  if (w === 'checked' || w === 'ticked') return 'checked';
  if (w === 'unchecked' || w === 'unticked') return 'unchecked';
  if (w === 'selected') return role === 'radio' || role === 'checkbox' ? 'checked' : undefined;
  if (w === 'on' || w === 'off') return role === 'switch' ? (w === 'on' ? 'checked' : 'unchecked') : undefined;
  return undefined;
}

const QUOTE = '(["“«])([^"”»]{1,200})["”»]';
const CMP_RE = '(?:(exactly|only|precisely|just|at\\s+least|at\\s+most)\\s+)?';
const comparatorOf = (w: string | undefined): CountComparator => (!w ? 'exactly' : /least/i.test(w) ? 'at_least' : /most/i.test(w) ? 'at_most' : 'exactly');

/** Fields and dropdowns: the roles a value or a selection is read from. */
const VALUE_ROLES: ReadonlySet<DomRole> = new Set(['field', 'dropdown']);

/**
 * One sentence, read as a single query or assertion. Every pattern is anchored on the whole sentence: anything left
 * over (a second clause, an action) makes it unsupported.
 */
function parseCore(s: string, mode: 'assert' | 'ask' | undefined): DomQuery | undefined {
  const assert = mode !== 'ask';
  let m: RegExpExecArray | null;
  const target = (np: string | undefined) => (np === undefined ? undefined : parseTarget(np));

  // Options of a dropdown: "what are the options in the Country dropdown", "how many options does it have",
  // "is 'Canada' an option in the Country dropdown". Single quotes are accepted for the option only.
  const dd = (np: string | undefined) => {
    const t = target(np);
    return t && t.role === 'dropdown' && !t.plural ? t : undefined;
  };
  const OPT = `(?:the\\s+)?(?:available\\s+|possible\\s+)?(?:options|choices|values|entries|items)`;
  if (!mode && (m = new RegExp(`^(?:what|which)\\s+(?:are\\s+)?${OPT}\\s+(?:are\\s+)?(?:in|of|for|on)\\s+(.+)$`, 'i').exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'list', assert: false } : undefined;
  }
  if (!mode && (m = new RegExp(`^(?:list|show(?:\\s+me)?|give\\s+me|read|get|extract)\\s+(?:all\\s+)?${OPT}\\s+(?:in|of|for|from|on)\\s+(.+)$`, 'i').exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'list', assert: false } : undefined;
  }
  // Noun first: "list Country dropdown options", "show the Country dropdown's options", "what are the Country dropdown options".
  // Also the unnamed form "What are the dropdown options?".
  if (!mode && (m = /^(?:list|show(?:\s+me)?|give\s+me|read|get|extract|(?:what|which)\s+are)\s+(?:all\s+)?(.+?)(?:'s|’s)?\s+(?:available\s+|possible\s+)?(?:options|choices)$/i.exec(s))) {
    const t = dd(m[1]);
    if (t) return { kind: 'options', target: t, mode: 'list', assert: false };
  }
  // "What options are available in the Country dropdown?", "Which options can I choose in the dropdown?".
  if (!mode && (m = /^(?:what|which)\s+(?:options|choices|values)\s+(?:are\s+(?:available|offered|listed|there)|can\s+(?:i|you|be)\s+(?:choose|select|pick|chosen|selected|picked))\s+(?:in|from|on|for)\s+(.+)$/i.exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'list', assert: false } : undefined;
  }
  if (!mode && (m = /^(?:what|which)\s+(?:options|choices|values)\s+(?:does|do)\s+(.+?)\s+(?:have|offer|contain|list|show)$/i.exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'list', assert: false } : undefined;
  }
  if (!mode && (m = /^how\s+many\s+(?:options|choices|values|entries|items)\s+(?:does|do)\s+(.+?)\s+(?:have|offer|contain|list|show)$/i.exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'count', assert: false } : undefined;
  }
  if (!mode && (m = new RegExp(`^(?:how\\s+many|count(?:\\s+the)?(?:\\s+number\\s+of)?|(?:what\\s+is\\s+)?the\\s+number\\s+of)\\s+(?:options|choices|values|entries|items)\\s+(?:are\\s+)?(?:in|of|for|on)\\s+(.+?)(?:\\s+(?:are\\s+there|are|is))?$`, 'i').exec(s))) {
    const t = dd(m[1]);
    return t ? { kind: 'options', target: t, mode: 'count', assert: false } : undefined;
  }
  const QV = `(?:["“«]([^"”»]{1,200})["”»]|['‘]([^'’]{1,200})['’])`;
  if ((m = new RegExp(`^(?:is\\s+)?${QV}\\s+(?:is\\s+)?(?:an?\\s+(?:available\\s+)?(?:option|choice|value|entry)|one\\s+of\\s+the\\s+(?:options|choices|values|entries))\\s+(?:in|of|for|on)\\s+(.+)$`, 'i').exec(s))) {
    const question = /^is\s/i.test(s);
    if (question && mode) return undefined;
    if (!question && !/\sis\s+(?:an?\s|one\s)/i.test(s)) return undefined;
    const t = dd(m[3]);
    return t ? { kind: 'options', target: t, mode: 'has', expected: (m[1] ?? m[2])!.trim(), assert: question ? false : assert } : undefined;
  }
  if ((m = new RegExp(`^(?:(does|do)\\s+)?(.+?)\\s+(?:has|have|offers?|includes?|lists?)\\s+(?:an?\\s+|the\\s+)?(?:option|choice|value|entry)\\s+${QV}$`, 'i').exec(s))) {
    const question = !!m[1];
    if (question && mode) return undefined;
    const t = dd(m[2]);
    // Not a dropdown ("the Quantity field has the value "5""): a value check, read below.
    if (t) return { kind: 'options', target: t, mode: 'has', expected: (m[3] ?? m[4])!.trim(), assert: question ? false : assert };
  }

  // Displayed text: "the page shows "Order saved"", ""Order saved" is displayed", "is "Order saved" shown?",
  // "the current webpage contains the visible text "X"", "the page does not contain "X"", "the page text is exactly "X"".
  const PAGE = '(?:the|this)\\s+(?:current\\s+)?(?:web\\s*-?\\s*)?page';
  const PAGE_TEXT = `(?:(?:the\\s+)?(?:visible\\s+)?text\\s+(?:of|on)\\s+${PAGE}|${PAGE}(?:['’]s)?\\s+(?:visible\\s+)?text)`;
  const TEXT_NOUN = '(?:(?:the|a|any)\\s+)?(?:visible\\s+)?(?:text|message|words?|string|phrase)\\s+';
  if ((m = new RegExp(`^${PAGE}\\s+(?:shows|displays|contains|says|mentions|includes|has)\\s+(?:${TEXT_NOUN})?${QUOTE}$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert };
  if ((m = new RegExp(`^${PAGE}\\s+(?:does\\s+not|doesn['’]t|do\\s+not)\\s+(?:show|display|contain|say|mention|include|have)\\s+(?:${TEXT_NOUN})?${QUOTE}$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert, absent: true };
  if ((m = new RegExp(`^${PAGE_TEXT}\\s+(?:is\\s+exactly|exactly\\s+(?:matches|equals|is)|equals|is\\s+equal\\s+to|matches\\s+exactly|is)\\s+${QUOTE}$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert, match: 'exact' };
  if ((m = new RegExp(`^(?:the\\s+(?:text|message|words?)\\s+)?${QUOTE}\\s+(?:is|are)\\s+(?:not\\s+(?:shown|displayed|visible|present)|hidden|invisible|absent|missing)$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert, absent: true };
  if ((m = new RegExp(`^(?:the\\s+(?:text|message|words?)\\s+)?${QUOTE}\\s+(?:is|are)\\s+(?:shown|displayed|visible|present)$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert };
  if (!mode && (m = new RegExp(`^(?:is|are)\\s+(?:the\\s+(?:text|message|words?)\\s+)?${QUOTE}\\s+(?:shown|displayed|visible|present)$`, 'i').exec(s))) return { kind: 'text', text: m[2]!.trim(), assert: false };

  // Selected option: "which option is selected in the Country dropdown", ""France" is selected in the Country dropdown".
  if (!mode && (m = /^(?:what|which)\s+(?:option|value|item|choice|entry)?\s*is\s+(?:currently\s+)?(?:selected|chosen)\s+in\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.role === 'dropdown' && !t.plural ? { kind: 'selected', target: t, assert: false } : undefined;
  }
  if (!mode && (m = /^what(?:'s|’s|\s+is)\s+(?:the\s+)?(?:selected|current|chosen)\s+(?:option|value|item|choice)\s+(?:of|in)\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.role === 'dropdown' && !t.plural ? { kind: 'selected', target: t, assert: false } : undefined;
  }
  if ((m = new RegExp(`^${mode ? '' : '(?:is\\s+)?'}${QUOTE}\\s+(?:is\\s+)?(?:selected|chosen)\\s+in\\s+(.+)$`, 'i').exec(s))) {
    const t = target(m[3]);
    const question = !mode && /^is\s/i.test(s);
    if (!mode && !question && !/\sis\s+(?:selected|chosen)\s/i.test(s)) return undefined;
    return t && t.role === 'dropdown' && !t.plural ? { kind: 'selected', target: t, expected: m[2]!.trim(), assert: question ? false : assert } : undefined;
  }

  // Value of a field: "what is the value of the Email field", "the Email field contains "x"", "does the Email field contain "x"".
  if (!mode && (m = /^(?:what(?:'s|’s|\s+is)|read|get|show(?:\s+me)?)\s+(?:the\s+)?(?:current\s+)?(?:value|text|contents?)\s+(?:of|in)\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    if (!t || t.plural || !VALUE_ROLES.has(t.role)) return undefined;
    return t.role === 'dropdown' ? { kind: 'selected', target: t, assert: false } : { kind: 'value', target: t, match: 'equals', assert: false };
  }
  if (!mode && (m = /^what(?:'s|’s|\s+is)\s+(?:written|entered|typed|filled\s+in)\s+in\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && !t.plural && t.role === 'field' ? { kind: 'value', target: t, match: 'equals', assert: false } : undefined;
  }
  if (!mode && (m = /^what(?:'s|’s|\s+is)\s+(?:currently\s+)?(?:in|inside)\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && !t.plural && t.role === 'field' ? { kind: 'value', target: t, match: 'equals', assert: false } : undefined;
  }
  // "Is the Notes field empty?", "the Notes field is empty", "Verify that the Notes field is blank".
  if ((m = /^(?:(is)\s+(.+?)|(.+?)\s+is)\s+(?:still\s+|currently\s+|now\s+)?(?:empty|blank)$/i.exec(s))) {
    const question = !!m[1];
    if (question && mode) return undefined;
    const t = target(m[2] ?? m[3]);
    return t && !t.plural && t.role === 'field' ? { kind: 'value', target: t, expected: '', match: 'equals', assert: question ? false : assert } : undefined;
  }
  // An assertion of the whole value with "is": "Verify that the Name field is "Bob"" (a quoted value, a field only).
  if (mode === 'assert' && (m = new RegExp(`^(.+?)\\s+is\\s+(?:exactly\\s+)?${QUOTE}$`, 'i').exec(s))) {
    const t = target(m[1]);
    if (t && !t.plural && t.role === 'field') return { kind: 'value', target: t, expected: m[3]!, match: 'equals', assert: true };
    if (t && !t.plural && t.role === 'dropdown') return { kind: 'selected', target: t, expected: m[3]!.trim(), assert: true };
  }
  const valueVerb = (v: string): 'equals' | 'contains' => (/^contains?$/i.test(v.trim()) ? 'contains' : 'equals');
  if ((m = new RegExp(`^(.+?)\\s+(contains\\s+exactly|has\\s+exactly\\s+the\\s+value|contains|has\\s+(?:the\\s+)?value|equals|is\\s+set\\s+to|is\\s+equal\\s+to|reads|shows)\\s+${QUOTE}$`, 'i').exec(s))) {
    const t = target(m[1]);
    if (!t || t.plural || !VALUE_ROLES.has(t.role)) return undefined;
    const expected = m[4]!;
    // "The Country dropdown contains "France"": an option it offers, not the one selected.
    if (t.role === 'dropdown' && /^contain/i.test(m[2]!)) return { kind: 'options', target: t, mode: 'has', expected: expected.trim(), assert };
    return t.role === 'dropdown' ? { kind: 'selected', target: t, expected: expected.trim(), assert } : { kind: 'value', target: t, expected, match: valueVerb(m[2]!), assert };
  }
  if (!mode && (m = new RegExp(`^(?:does|do|is)\\s+(.+?)\\s+(contain|have\\s+(?:the\\s+)?value|equal|show|read|set\\s+to|equal\\s+to)\\s+${QUOTE}$`, 'i').exec(s))) {
    const t = target(m[1]);
    if (!t || t.plural || !VALUE_ROLES.has(t.role)) return undefined;
    const expected = m[4]!;
    if (t.role === 'dropdown' && /^contain/i.test(m[2]!)) return { kind: 'options', target: t, mode: 'has', expected: expected.trim(), assert: false };
    return t.role === 'dropdown' ? { kind: 'selected', target: t, expected: expected.trim(), assert: false } : { kind: 'value', target: t, expected, match: valueVerb(m[2]!), assert: false };
  }

  // Exact counts: "there are exactly 2 Delete buttons", "are there exactly 2 Delete buttons", "the page has 2 Delete buttons".
  if ((m = new RegExp(`^(?:there\\s+(?:are|is)|the\\s+page\\s+(?:has|shows|contains))\\s+${CMP_RE}${NUM_RE}\\s+(.+?)(?:\\s+(?:visible|shown|displayed|on\\s+(?:it|the\\s+page)))?$`, 'i').exec(s))) {
    const n = numberOf(m[2]!);
    const t = target(m[3]);
    if (n === undefined || !t || t.ordinal !== undefined) return undefined;
    return { kind: 'count_assert', target: t, expected: n, comparator: comparatorOf(m[1]) };
  }
  if (!mode && (m = new RegExp(`^(?:are|is)\\s+there\\s+${CMP_RE}${NUM_RE}\\s+(.+?)(?:\\s+(?:visible|shown|displayed))?$`, 'i').exec(s))) {
    const n = numberOf(m[2]!);
    const t = target(m[3]);
    if (n === undefined || !t || t.ordinal !== undefined) return undefined;
    return { kind: 'count_assert', target: t, expected: n, comparator: comparatorOf(m[1]) };
  }

  // Counting: "how many visible Delete buttons are there", "count the Delete buttons", "number of links".
  if (
    !mode &&
    (m = /^(?:how\s+many(?:\s+of\s+the)?|count(?:\s+the|\s+all(?:\s+the)?|\s+all\s+of\s+the)?(?:\s+number\s+of)?|(?:what\s+is\s+|what's\s+|what’s\s+)?the\s+number\s+of|number\s+of)\s+(.+?)(?:\s+(?:are\s+there|is\s+there|are\s+(?:visible|shown|displayed|present|on\s+it)|(?:visible|shown|displayed)|(?:do|can)\s+(?:you|i)\s+see|exist|there\s+are|does\s+(?:it|the\s+page)\s+have|are\s+on\s+it|are|is))?$/i.exec(s))
  ) {
    const t = target(m[1]);
    if (!t || t.ordinal !== undefined) return undefined;
    return { kind: 'count', target: { ...t, plural: true } };
  }

  // Existence: "is there a Save button", "does the page have a Save button", "there is a Save button".
  if (!mode && (m = /^(?:is|are)\s+there\s+(?:an?|any|some)\s+(.+?)(?:\s+(?:visible|shown|displayed))?$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.ordinal === undefined ? { kind: 'exists', target: t, assert: false } : undefined;
  }
  if (!mode && (m = /^(?:does|do)\s+(?:the|this)\s+page\s+(?:have|contain|show|include|display)\s+(?:an?|any|some)\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.ordinal === undefined ? { kind: 'exists', target: t, assert: false } : undefined;
  }
  if (!mode && (m = /^(?:do|can)\s+(?:you|i)\s+see\s+(?:an?|any|some)\s+(.+)$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.ordinal === undefined ? { kind: 'exists', target: t, assert: false } : undefined;
  }
  if ((m = /^there\s+(?:is|are)\s+(?:an?|some)\s+(.+?)(?:\s+(?:visible|shown|displayed))?$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.ordinal === undefined ? { kind: 'exists', target: t, assert } : undefined;
  }
  if ((m = /^(.+?)\s+(?:exists?|is\s+present|are\s+present|appears|appear)$/i.exec(s))) {
    const t = target(m[1]);
    return t && t.ordinal === undefined ? { kind: 'exists', target: t, assert } : undefined;
  }

  // States: "is the Delete button enabled", "the 2nd Delete button is enabled", "are the Delete buttons visible".
  if (!mode && (m = new RegExp(`^(?:is|are)\\s+(.+?)\\s+(?:still\\s+|currently\\s+)?${STATE_RE}$`, 'i').exec(s))) {
    const t = target(m[1]);
    const state = t && stateOf(m[2]!, t.role);
    return t && state ? { kind: 'state', target: t, state, assert: false } : undefined;
  }
  if ((m = new RegExp(`^(.+?)\\s+(?:is|are)\\s+(?:still\\s+|currently\\s+)?${STATE_RE}$`, 'i').exec(s))) {
    const t = target(m[1]);
    const state = t && stateOf(m[2]!, t.role);
    return t && state ? { kind: 'state', target: t, state, assert } : undefined;
  }
  return undefined;
}

/**
 * A trailing clause asking that a dropdown's selection stay as it is: "without changing its selected value", ", but
 * don't change the selection", "without selecting anything". Anchored on the end of the sentence, with a required
 * object: "without changing" alone, or "without changing the Name field", is not this clause.
 */
const KEEP_SELECTION =
  /[,\s]+(?:(?:and|but)\s+)?(?:(?:without\s+(?:changing|altering|modifying|touching|affecting|resetting)|(?:do\s+not|don'?t|don’t|never)\s+(?:change|alter|modify|touch|affect|reset))\s+(?:it|(?:its|it'?s|it’s|the|the\s+dropdown(?:'s|’s))\s+(?:current(?:ly)?\s+)?(?:selected\s+|chosen\s+)?(?:value|option|selection|choice)|(?:the\s+)?(?:current\s+)?selection)|(?:without\s+(?:selecting|choosing|picking)|(?:do\s+not|don'?t|don’t|never)\s+(?:select|choose|pick))\s+(?:anything|any\s+(?:other\s+)?option|another\s+option|a\s+different\s+option))$/i;

/**
 * The query or assertion an instruction asks for, or undefined when it is not exactly one supported, unambiguous,
 * read-only query (the model path then handles it, unchanged).
 */
export function parseDomQuery(instruction: string): DomQuery | undefined {
  let raw = (instruction ?? '').trim();
  if (!raw || raw.length > 240) return undefined;
  // "…without changing its selected value": the one limit a dropdown read can honour by itself, since the task is
  // read-only and nothing can be selected. Only that exact trailing clause is set aside; any other prohibition, or
  // anything after it, still goes to the model path whole.
  const keep = KEEP_SELECTION.exec(raw.replace(/[\s.!?]+$/, ''));
  if (keep) raw = raw.slice(0, keep.index).trim();
  // A negated text predicate ("does not contain "X"", ""X" is not visible") is the condition itself, not a prohibition.
  const predicate = raw
    .replace(/\b(?:does\s+not|doesn['’]t|do\s+not)\s+(?=(?:show|display|contain|say|mention|include|have)\s+(?:(?:the|a|any)\s+)?(?:visible\s+)?(?:(?:text|message|words?|string|phrase)\s+)?["“«])/gi, '')
    .replace(/(["”»])\s+(is|are)\s+not\s+(?=(?:shown|displayed|visible|present)\b)/gi, '$1 $2 ');
  if (!raw || addressesModel(raw) || statesProhibition(predicate)) return undefined;
  // One sentence only: "Is the Save button enabled? If so, click it." is two requests.
  const plain = raw.replace(/(["“«])[^"”»]*["”»]/g, 'Q');
  if (/[.!?;]\s*\S/.test(plain.replace(/[.!?;]+\s*$/, '')) || /\n/.test(raw)) return undefined;
  let s = core(raw);
  let mode: 'assert' | 'ask' | undefined;
  const a = ASSERT_PREFIX.exec(s);
  if (a) {
    mode = 'assert';
    s = s.slice(a[0].length);
  } else {
    const q = ASK_PREFIX.exec(s);
    if (q) {
      mode = 'ask';
      s = s.slice(q[0].length);
    }
  }
  if (!s) return undefined;
  const q = parseCore(s, mode);
  if (!keep || !q) return q;
  // Only a read of a dropdown's options or selection has a selection to keep.
  return (q.kind === 'options' || q.kind === 'selected') && q.target.role === 'dropdown' ? { ...q, keepSelection: true } : undefined;
}

/**
 * The scope of a query task: a read of the tab it starts on, answered in code (#238). It only narrows what the words
 * alone would allow ("Delete" in "how many Delete buttons" is a name, not a request): nothing is clicked, typed,
 * submitted or navigated, the tab and its document must stay the ones the task started on.
 */
export function domQueryScope(tab: { id: number; url: string; title: string }): TaskScope {
  return {
    mode: 'page_read',
    reason: 'Read-only query of elements or text on the current page: one read, evaluated in code (nothing is clicked, typed, submitted or navigated).',
    parts: [],
    answer: 'format',
    query: 'dom',
    tabId: tab.id,
    origin: { url: tab.url, title: tab.title },
  };
}

/* ------------------------------------------------------------------ */
/* The one read                                                        */
/* ------------------------------------------------------------------ */

/** Elements read for a query: the content script's maximum (a page with more is reported as incomplete). */
export const DOM_QUERY_MAX_ELEMENTS = 2000;

/** The single read of a query: the visible text for a text check, else every interactive element (hidden ones marked). */
export function domQueryRead(q: DomQuery): SnapshotAction | InspectPageAction {
  if (q.kind === 'text') return { type: 'inspectPage', include: ['text'], maxTextLength: VISIBLE_TEXT_CHARS };
  if (q.kind === 'address') return { type: 'inspectPage', include: [] };
  if (q.kind === 'outline') return { type: 'inspectPage', include: ['headings'] };
  return { type: 'snapshot', maxElements: DOM_QUERY_MAX_ELEMENTS, includeHidden: true };
}

/* ------------------------------------------------------------------ */
/* Evaluation                                                          */
/* ------------------------------------------------------------------ */

/** One matching element, as evidence: no reference, no page structure beyond its role, name and state. */
export interface DomQueryMatch {
  /** 1-based position among all the matches (document order). */
  ordinal: number;
  role: string;
  name: string;
  visible: boolean;
  enabled: boolean;
  checked?: boolean;
  /** A field's value; "[redacted]" for a sensitive field (password, code, payment, or a name that looks sensitive). */
  value?: string;
  /** A sensitive field: the length of its value only. */
  valueLength?: number;
  /** A dropdown's selected option. */
  selected?: string;
  sensitive?: boolean;
  /** Element reference, for comparing two reads of the same document (`diffDomQuery`); never shown to the user. */
  ref: string;
}

/** One option of a dropdown, as evidence. */
export interface OptionEvidence {
  ordinal: number;
  text: string;
  value?: string;
  selected: boolean;
  disabled: boolean;
  group?: string;
}

export type DomQueryOutcome =
  /** A question was answered from the page. */
  | 'answered'
  /** An assertion holds on the page. */
  | 'passed'
  /** An assertion does not hold on the page. */
  | 'failed'
  /** The page cannot answer it with certainty (ambiguous target, page read cut, no readable state). */
  | 'inconclusive';

export interface PageOutline {
  title: string;
  url: string;
  headings: { level: number; text: string }[];
}

export interface DomQueryResult {
  kind: DomQueryKind;
  /** The query in words ("visible "Delete" buttons"): from the owner's words and fixed nouns. */
  description: string;
  outcome: DomQueryOutcome;
  /** The answer, from templates only. */
  answer: string;
  /** Visible matches (the count asked about); for a text check, the occurrences found. */
  total: number;
  /** Matches that exist but are hidden (never counted as visible). */
  hidden: number;
  /** Every match, hidden ones included, in document order (at most MAX_EVIDENCE). */
  matches: DomQueryMatch[];
  outline?: PageOutline;
  /** An options query: the dropdown's options (at most 200; untrusted page text). */
  options?: OptionEvidence[];
  /** An options query: the dropdown has more options than were listed. */
  optionsTruncated?: boolean;
  /**
   * The owner asked that the dropdown's selection stay as it is ("without changing its selected value"): the option
   * selected on the one read (untrusted page text, clipped). The task is read-only, so nothing could select another.
   */
  selectionKept?: { selected: string };
  /** False when the read did not cover the whole page (too many elements, or the visible text was cut). */
  complete: boolean;
  modelCalls: 0;
}

/** Matches listed as evidence; the total is always exact. */
export const MAX_EVIDENCE = 50;

const norm = (s: string | undefined): string => (s ?? '').normalize('NFKC').replace(/["“”«»]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
/** Page text quoted back to the user: one line, clipped. Data only. */
const quote = (s: string | undefined, n = 80): string => {
  const t = (s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const ROLE_MATCH: Record<DomRole, (e: ResolvedElement) => boolean> = {
  button: (e) => e.role === 'button',
  link: (e) => e.role === 'link',
  checkbox: (e) => e.role === 'checkbox' || e.role === 'menuitemcheckbox',
  radio: (e) => e.role === 'radio' || e.role === 'menuitemradio',
  switch: (e) => e.role === 'switch',
  field: (e) => (e.role === 'textbox' || e.role === 'searchbox' || e.role === 'spinbutton' || (e.role === 'combobox' && e.tag !== 'select') || e.tag === 'textarea' || (e.tag === 'input' && !!e.editable)) && e.type !== 'checkbox' && e.type !== 'radio',
  dropdown: (e) => e.tag === 'select' || e.role === 'listbox' || e.role === 'combobox',
  menuitem: (e) => e.role === 'menuitem',
};

const NOUN: Record<DomRole, [string, string]> = {
  button: ['button', 'buttons'],
  link: ['link', 'links'],
  checkbox: ['checkbox', 'checkboxes'],
  radio: ['radio button', 'radio buttons'],
  switch: ['switch', 'switches'],
  field: ['field', 'fields'],
  dropdown: ['dropdown', 'dropdowns'],
  menuitem: ['menu item', 'menu items'],
};
const noun = (role: DomRole, n: number): string => NOUN[role][n === 1 ? 0 : 1];

const ORDINAL_TEXT = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const ordinalText = (n: number): string => (n === -1 ? 'last' : (ORDINAL_TEXT[n] ?? `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`));

/** "the 2nd "Delete" button", "visible "Delete" buttons", "checkboxes". */
export function describeTarget(t: DomTarget, plural = t.plural): string {
  const name = t.name !== undefined ? `"${quote(t.name)}" ` : '';
  const filter = t.filter ? `${t.filter} ` : '';
  if (t.ordinal !== undefined) return `the ${ordinalText(t.ordinal)} ${filter}${name}${noun(t.role, 1)}`;
  return `${plural ? '' : 'the '}${filter}${name}${noun(t.role, plural ? 2 : 1)}`;
}

/** What a plan step says the read does (shown in the plan to approve). */
export function describeDomQuery(q: DomQuery): string {
  switch (q.kind) {
    case 'address':
      return 'Compare the current tab’s address with the supplied URL in code (read-only)';
    case 'outline':
      return 'Extract the title, address and visible headings of the current page (read-only)';
    case 'text':
      return `Read the visible text of the current page and check, in code, whether ${q.match === 'exact' ? `it is exactly "${quote(q.text)}"` : q.absent ? `it does not show "${quote(q.text)}"` : `it shows "${quote(q.text)}"`} (read-only)`;
    case 'count':
      return `Read the elements of the current page and count the visible ${describeTarget(q.target, true)} in code (read-only)`;
    case 'count_assert':
      return `Read the elements of the current page and check, in code, that there are ${q.comparator === 'exactly' ? 'exactly' : q.comparator === 'at_least' ? 'at least' : 'at most'} ${q.expected} visible ${describeTarget(q.target, true)} (read-only)`;
    case 'exists':
      return `Read the elements of the current page and check, in code, whether there is a visible ${describeTarget({ ...q.target, plural: false }).replace(/^the /, '')} (read-only)`;
    case 'state':
      return `Read the elements of the current page and check, in code, whether ${describeTarget(q.target)} ${q.target.plural ? 'are' : 'is'} ${q.state} (read-only)`;
    case 'value':
      return `Read the elements of the current page and ${q.expected !== undefined ? `check, in code, whether the value of ${describeTarget(q.target)} ${q.match === 'contains' ? 'contains' : 'is'} "${quote(q.expected)}"` : `read the value of ${describeTarget(q.target)}`} (read-only)`;
    case 'options':
      return `Read the elements of the current page and ${q.mode === 'has' ? `check, in code, whether "${quote(q.expected)}" is an option of ${describeTarget(q.target)}` : q.mode === 'count' ? `count the options of ${describeTarget(q.target)}` : `list the options of ${describeTarget(q.target)}`} (read-only${q.keepSelection ? '; the selection is not changed' : ''})`;
    case 'selected':
      return `Read the elements of the current page and ${q.expected !== undefined ? `check, in code, whether "${quote(q.expected)}" is selected in ${describeTarget(q.target)}` : `read the option selected in ${describeTarget(q.target)}`} (read-only${q.keepSelection ? '; the selection is not changed' : ''})`;
  }
}

function hasState(e: ResolvedElement, s: DomState): boolean | undefined {
  switch (s) {
    case 'visible':
      return e.visible;
    case 'hidden':
      return !e.visible;
    case 'enabled':
      return !e.disabled;
    case 'disabled':
      return !!e.disabled;
    case 'checked':
      return e.checked === undefined ? undefined : e.checked;
    case 'unchecked':
      return e.checked === undefined ? undefined : !e.checked;
  }
}

/** What a sensitive value is shown as, in answers, evidence and exports. */
export const REDACTED = '[redacted]';
/** Names of fields whose value is treated as sensitive even when the page does not mark them (defence in depth). */
const SENSITIVE_NAME = /pass(?:word|code|phrase)?|\bpin\b|one[-\s]?time|\botp\b|verification\s+code|security\s+code|\bcvc\b|\bcvv\b|card\s*(?:number|no)|\biban\b|\bssn\b|social\s+security|secret|api\s*key|access\s*token|\btoken\b/i;

/** A field whose value must never appear in evidence: marked sensitive by the content script, a password input, or a sensitive-looking name. */
export function isSensitive(e: Pick<ResolvedElement, 'sensitiveField' | 'type' | 'name' | 'placeholder' | 'tag' | 'role'>): boolean {
  if (e.sensitiveField || e.type === 'password') return true;
  const field = e.tag === 'input' || e.tag === 'textarea' || e.tag === 'select' || e.role === 'textbox' || e.role === 'searchbox' || e.role === 'spinbutton' || e.role === 'combobox' || e.role === 'listbox';
  return field && (SENSITIVE_NAME.test(e.name ?? '') || SENSITIVE_NAME.test(e.placeholder ?? ''));
}

function toMatch(e: ResolvedElement, ordinal: number): DomQueryMatch {
  const sensitive = isSensitive(e);
  return {
    ordinal,
    role: e.role,
    name: quote(e.name || e.placeholder || (!sensitive ? e.text : '') || '', 120),
    visible: e.visible,
    enabled: !e.disabled,
    ...(e.checked !== undefined && { checked: e.checked }),
    ...(e.visible && (sensitive
      ? { sensitive: true, value: REDACTED, ...((e.valueLength ?? (e.sensitiveField ? undefined : e.value?.length)) !== undefined && { valueLength: e.valueLength ?? e.value!.length }) }
      : e.value !== undefined && e.tag !== 'select'
        ? { value: quote(e.value, 200) }
        : {})),
    ...(e.visible && !sensitive && selectedOption(e) !== undefined && { selected: quote(selectedOption(e), 200) }),
    ref: e.ref,
  };
}

/** Every element of the role and name (hidden ones included), in document order, from the top document only. */
export function matchElements(t: DomTarget, elements: readonly ResolvedElement[]): ResolvedElement[] {
  const want = t.name !== undefined ? norm(t.name) : undefined;
  return elements.filter((e) => {
    if (/^f\d+:/.test(e.ref) || !ROLE_MATCH[t.role](e)) return false;
    if (want === undefined) return true;
    return norm(e.name) === want || (!!e.text && norm(e.text) === want) || (t.role === 'field' && !!e.placeholder && norm(e.placeholder) === want);
  });
}

function describeMatch(m: DomQueryMatch): string {
  const states = [m.visible ? 'visible' : 'hidden', m.enabled ? 'enabled' : 'disabled'];
  if (m.checked !== undefined) states.push(m.role === 'switch' ? (m.checked ? 'on' : 'off') : m.checked ? 'checked' : 'unchecked');
  if (m.sensitive) states.push(`value ${REDACTED}${m.valueLength !== undefined ? ` (${m.valueLength} characters)` : ''}`);
  else if (m.selected !== undefined) states.push(`selected "${m.selected}"`);
  else if (m.value !== undefined) states.push(`value "${m.value}"`);
  return `${m.ordinal}. ${m.role} "${m.name}" — ${states.join(', ')}`;
}

/** The evidence lines of a result (match list), for the answer and the log. */
export function evidenceLines(r: Pick<DomQueryResult, 'matches' | 'total' | 'hidden'>): string[] {
  const all = r.total + r.hidden;
  if (!r.matches.length) return [];
  return [`Evidence (read from the page, evaluated in code; no model):`, ...r.matches.map(describeMatch), ...(all > r.matches.length ? [`(${all - r.matches.length} more not listed)`] : [])];
}

interface Read {
  /** An element snapshot for control queries. */
  snapshot?: Pick<PageSnapshot, 'elements' | 'truncated'>;
  /** The page parts read for a page-level query. */
  page?: Partial<Pick<PageInspection, 'title' | 'url' | 'headings' | 'text' | 'textTruncated'>>;
}

const yesNo = (b: boolean): string => (b ? 'Yes' : 'No');
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Evaluates a query on one read of the page. Pure and deterministic: the same read gives the same result. Visible
 * means what the content script measured (a rendered box, not display:none, visibility:hidden or opacity 0).
 */
export function evaluateDomQuery(q: DomQuery, read: Read): DomQueryResult {
  if (q.kind === 'text') return evaluateText(q, read.page);
  if (q.kind === 'address' || q.kind === 'outline') return evaluateMetadata(q, read.page);
  const snap = read.snapshot ?? { elements: [], truncated: 0 };
  const complete = !(snap.truncated > 0);
  const t = q.target;
  const all = matchElements(t, snap.elements);
  const filtered = t.filter && t.filter !== 'hidden' && t.filter !== 'visible' ? all.filter((e) => hasState(e, t.filter!) === true) : all;
  const visible = filtered.filter((e) => e.visible);
  const hiddenCount = t.filter === 'hidden' ? 0 : filtered.length - visible.length;
  const counted = t.filter === 'hidden' ? filtered.filter((e) => !e.visible) : visible;
  const matches = filtered.slice(0, MAX_EVIDENCE).map((e, i) => toMatch(e, i + 1));
  const base = { kind: q.kind, total: counted.length, hidden: hiddenCount, matches, complete, modelCalls: 0 as const };
  const cut = complete ? '' : ` The page has more than ${DOM_QUERY_MAX_ELEMENTS.toLocaleString('en')} controls; only the first ${DOM_QUERY_MAX_ELEMENTS.toLocaleString('en')} were read.`;
  const hiddenNote = hiddenCount ? ` ${plural(hiddenCount, 'hidden match was', 'hidden matches were')} not counted.` : '';
  const what = describeTarget({ ...t, plural: true });
  const visibleWord = t.filter === 'hidden' ? '' : 'visible ';

  switch (q.kind) {
    case 'count': {
      const n = counted.length;
      const answer = `${n} ${visibleWord}${describeTarget({ ...t, filter: t.filter === 'visible' || t.filter === 'hidden' ? undefined : t.filter }, n !== 1)} on the page.${hiddenNote}${cut}`.replace(/^(\d+) the /, '$1 ');
      return { ...base, description: `${visibleWord}${what}`, outcome: complete ? 'answered' : 'inconclusive', answer };
    }
    case 'count_assert': {
      const n = counted.length;
      const ok = q.comparator === 'exactly' ? n === q.expected : q.comparator === 'at_least' ? n >= q.expected : n <= q.expected;
      const want = `${q.comparator === 'exactly' ? 'exactly' : q.comparator === 'at_least' ? 'at least' : 'at most'} ${q.expected}`;
      const description = `${want} ${visibleWord}${what}`;
      // A cut read can still prove "at least N" (and disprove "at most N"); nothing else.
      const certain = complete || (q.comparator === 'at_least' && ok) || (q.comparator === 'at_most' && !ok) || (q.comparator === 'exactly' && n > q.expected);
      if (!certain) return { ...base, description, outcome: 'inconclusive', answer: `Not certain: ${n} ${visibleWord}${what} were found in the part of the page read, expected ${want}.${cut}` };
      return { ...base, description, outcome: ok ? 'passed' : 'failed', answer: `Assertion ${ok ? 'passed' : 'failed'}: expected ${description}; found ${n}.${hiddenNote}${cut}` };
    }
    case 'exists': {
      const found = counted.length > 0;
      const one = describeTarget({ ...t, plural: false }).replace(/^the /, '');
      const description = `a ${visibleWord}${one}`;
      if (!found && !complete) return { ...base, description, outcome: 'inconclusive', answer: `No ${visibleWord}${one} was found in the part of the page read.${cut}` };
      const detail = found ? `${plural(counted.length, `${visibleWord}${one}`, `${visibleWord}${describeTarget({ ...t, plural: true })}`)} on the page.` : `No ${visibleWord}${one} on the page.${hiddenNote}`;
      if (q.assert) return { ...base, description, outcome: found ? 'passed' : 'failed', answer: `Assertion ${found ? 'passed' : 'failed'}: expected ${description}; ${detail}` };
      return { ...base, description, outcome: 'answered', answer: `${yesNo(found)}: ${detail}` };
    }
    case 'state':
      return onPartialRead(q, filtered, evaluateState(q, t, filtered, base, complete, cut), cut);
    case 'value':
    case 'selected':
      return onPartialRead(q, filtered, evaluateValue(q, t, filtered, base, cut), cut);
    case 'options':
      return onPartialRead(q, filtered, evaluateOptions(q, t, filtered, base, cut), cut);
  }
}

function evaluateMetadata(q: Extract<DomQuery, { kind: 'address' | 'outline' }>, page: Read['page']): DomQueryResult {
  const base = { kind: q.kind, total: 0, hidden: 0, matches: [], modelCalls: 0 as const };
  const description = q.kind === 'address' ? 'The current tab’s address matches the supplied URL' : 'The title, address and visible headings of the current page';
  if (!page?.url) return { ...base, description, complete: false, outcome: 'inconclusive', answer: 'The current page’s address could not be read.' };
  if (q.kind === 'outline') {
    const url = safeLinkHref(page.url, page.url);
    if (!url || !Array.isArray(page.headings)) return { ...base, description, complete: false, outcome: 'inconclusive', answer: 'The structured page outline could not be read.' };
    const headings = page.headings.slice(0, MAX_INSPECT_HEADINGS).map(({ level, text }) => ({ level, text }));
    // InspectPage bounds the list without a truncation flag. At that boundary the listing may be partial.
    const complete = headings.length < MAX_INSPECT_HEADINGS;
    return {
      ...base, description, total: headings.length, complete, outcome: complete ? 'answered' : 'inconclusive',
      answer: complete ? 'The page outline was extracted.' : 'The heading limit was reached. The outline may be partial.',
      outline: { title: page.title ?? '', url, headings },
    };
  }
  let same: boolean;
  try {
    same = new URL(page.url).href === q.expected;
  } catch {
    return { ...base, description, complete: false, outcome: 'inconclusive', answer: 'The browser did not return a readable address.' };
  }
  const answer = same ? 'The current tab’s address matches the supplied URL.' : 'The current tab’s address differs from the supplied URL.';
  return { ...base, description, complete: true, outcome: q.assert ? (same ? 'passed' : 'failed') : 'answered', answer };
}

/**
 * A result about particular elements, from a read that did not cover the whole page (`cut`): the elements not read could
 * hold the last match, a missing one, or a second one. Only two things are still certain: a position counted from the
 * start that was reached, and "the Xs are …" when one X already is not. Anything else is not certain, never passed or
 * failed.
 */
function onPartialRead(q: Extract<DomQuery, { target: DomTarget }>, filtered: ResolvedElement[], r: DomQueryResult, cut: string): DomQueryResult {
  if (r.complete) return r;
  const state = q.kind === 'state' ? q.state : undefined;
  const pool = state === 'visible' || state === 'hidden' ? filtered : filtered.filter((e) => e.visible);
  const { ordinal } = q.target;
  if (ordinal !== undefined && ordinal > 0 && pool.length >= ordinal) return r;
  const withCut = (s: string): string => (s.includes(cut) ? s : `${s}${cut}`);
  if (state && q.target.plural && pool.some((e) => hasState(e, state) === false)) return { ...r, answer: withCut(r.answer) };
  const verdict = [`Assertion passed: expected ${r.description}. `, `Assertion failed: expected ${r.description}. `, 'Yes: ', 'No: '].find((p) => r.answer.startsWith(p)) ?? '';
  return { ...r, outcome: 'inconclusive', answer: withCut(`Not certain from the part of the page read: ${r.answer.slice(verdict.length)}`) };
}

const optionEvidence = (o: SelectOption, i: number): OptionEvidence => ({
  ordinal: i + 1,
  text: quote(o.text, 120),
  ...(o.value !== undefined && o.value !== o.text && { value: quote(o.value, 120) }),
  selected: o.selected,
  disabled: o.disabled,
  ...(o.group && { group: quote(o.group, 80) }),
});

function optionLine(o: OptionEvidence): string {
  const notes = [o.value !== undefined ? `value "${o.value}"` : '', o.group ? `group "${o.group}"` : '', o.selected ? 'selected' : '', o.disabled ? 'disabled' : ''].filter(Boolean);
  return `${o.ordinal}. "${o.text}"${notes.length ? ` — ${notes.join(', ')}` : ''}`;
}

function evaluateOptions(q: Extract<DomQuery, { kind: 'options' }>, t: DomTarget, filtered: ResolvedElement[], base: Base, cut: string): DomQueryResult {
  const pool = filtered.filter((e) => e.visible);
  const label = describeTarget(t);
  const description = q.mode === 'has' ? `"${quote(q.expected)}" is an option of ${label}` : q.mode === 'count' ? `the number of options of ${label}` : `the options of ${label}`;
  const notCertain = (why: string): DomQueryResult => ({ ...base, description, outcome: q.assert ? 'failed' : 'inconclusive', answer: `${q.assert ? `Assertion failed: expected ${description}. ` : ''}${why}` });
  const { els, problem } = pick(t, pool);
  if (problem === 'ambiguous') return notCertain(`${els.length} ${describeTarget(t, true)} match. Name one by position ("the first", "the 2nd", "the last").`);
  if (problem) return notCertain(`${problem}${cut}`);
  const el = els[0]!;
  if (isSensitive(el)) return notCertain(`The options of ${label} are redacted because it is sensitive.`);
  const done = (r: DomQueryResult): DomQueryResult => keptSelection(q, el, r);
  if (!el.options) {
    // An ARIA combobox or listbox renders its options only when opened, and opening it is an action: nothing is opened.
    return done({ ...base, description, outcome: 'inconclusive', answer: `The options of ${label} are not on the page until it is opened (it is not a native list), and opening it would be an action, so nothing was opened. Ask the agent to open it and list its options instead.` });
  }
  const options = el.options.map(optionEvidence);
  const count = el.optionCount ?? options.length;
  const truncated = count > options.length;
  const withOptions = { ...base, total: count, options, ...(truncated && { optionsTruncated: true }) };
  if (q.mode === 'count') return done({ ...withOptions, description, outcome: 'answered', answer: `${cap(label)} has ${plural(count, 'option', 'options')}.` });
  if (q.mode === 'list') {
    const head = `${cap(label)} has ${plural(count, 'option', 'options')}${truncated ? ` (the first ${options.length} are listed)` : ''}${count ? ':' : '.'}`;
    return done({ ...withOptions, description, outcome: 'answered', answer: [head, ...options.map(optionLine)].join('\n') });
  }
  const want = norm(q.expected);
  const hit = el.options.findIndex((o) => norm(o.text) === want || (!!o.value && norm(o.value) === want));
  if (hit < 0 && truncated) return done({ ...withOptions, description, outcome: 'inconclusive', answer: `"${quote(q.expected)}" is not among the first ${options.length} of the ${count} options of ${label} (the rest were not read).` });
  const found = hit >= 0;
  const detail = found ? `It is option ${hit + 1} of ${count}${el.options[hit]!.disabled ? ' (disabled)' : ''}${el.options[hit]!.selected ? ' (selected)' : ''}.` : `It is not among the ${plural(count, 'option', 'options')} of ${label}.`;
  if (q.assert) return done({ ...withOptions, description, outcome: found ? 'passed' : 'failed', answer: `Assertion ${found ? 'passed' : 'failed'}: expected ${description}. ${detail}` });
  return done({ ...withOptions, description, outcome: 'answered', answer: `${yesNo(found)}: ${detail}` });
}

/**
 * "…without changing its selected value": states, from the same read, the option that stays selected. Templates and
 * page data only; the guarantee itself is the read-only scope (nothing can be selected, clicked or typed).
 */
function keptSelection(q: DomQuery, el: ResolvedElement, r: DomQueryResult): DomQueryResult {
  if (!('keepSelection' in q) || !q.keepSelection) return r;
  const selected = selectedOption(el);
  if (selected === undefined && el.options === undefined) return r;
  const shown = quote(selected, 200);
  const line = `The selection was not changed (read-only: nothing was selected)${shown ? `; "${shown}" is selected.` : '; nothing is selected.'}`;
  return { ...r, answer: `${r.answer}\n${line}`, selectionKept: { selected: shown } };
}

function selectedOption(el: ResolvedElement): string | undefined {
  return el.selectedText ?? (el.tag === 'select' ? el.value : undefined);
}

type Base = Omit<DomQueryResult, 'description' | 'outcome' | 'answer'>;

/** The element(s) a state, value or selection question is about: by position, the one match, or all (plural). */
function pick(t: DomTarget, pool: ResolvedElement[]): { els: ResolvedElement[]; problem?: string } {
  const label = describeTarget(t);
  if (t.ordinal !== undefined) {
    const el = t.ordinal === -1 ? pool.at(-1) : pool[t.ordinal - 1];
    if (!el) return { els: [], problem: `There is no ${label.replace(/^the /, '')}: ${plural(pool.length, 'match', 'matches')} on the page.` };
    return { els: [el] };
  }
  if (!pool.length) return { els: [], problem: `No ${label.replace(/^the /, '')} was found on the page.` };
  if (t.plural || pool.length === 1) return { els: pool };
  return { els: pool, problem: 'ambiguous' };
}

function evaluateState(q: Extract<DomQuery, { kind: 'state' }>, t: DomTarget, filtered: ResolvedElement[], base: Base, complete: boolean, cut: string): DomQueryResult {
  // Visibility is asked of every match (hidden ones included); any other state of the visible ones.
  const pool = q.state === 'visible' || q.state === 'hidden' ? filtered : filtered.filter((e) => e.visible);
  const label = describeTarget(t);
  const description = `${label} ${t.plural ? 'are' : 'is'} ${q.state}`;
  const { els, problem } = pick(t, pool);
  const states = els.map((e) => hasState(e, q.state));
  if (problem && problem !== 'ambiguous') {
    // "Is the Save button visible?" with no visible match: the answer is no, with what was found.
    // "Is the Save button visible?" with no such element at all: no (it is neither visible nor hidden on the page).
    if ((q.state === 'visible' || q.state === 'hidden') && t.ordinal === undefined && complete) return finishState(q, base, description, false, problem);
    return { ...base, description, outcome: q.assert ? 'failed' : 'inconclusive', answer: `${q.assert ? `Assertion failed: expected ${description}. ` : ''}${problem}${cut}` };
  }
  if (states.some((s) => s === undefined)) {
    return { ...base, description, outcome: q.assert ? 'failed' : 'inconclusive', answer: `${q.assert ? `Assertion failed: expected ${description}. ` : ''}${cap(label)} has no readable ${q.state} state on the page.` };
  }
  if (problem === 'ambiguous') {
    // Several match: a clear answer only when they all agree.
    if (states.every((s) => s === states[0])) return finishState(q, base, description, states[0]!, `All ${els.length} ${describeTarget(t, true)} ${states[0] ? 'are' : 'are not'} ${q.state}.`);
    const yes = states.filter(Boolean).length;
    return {
      ...base,
      description,
      outcome: q.assert ? 'failed' : 'inconclusive',
      answer: `${q.assert ? `Assertion failed: expected ${description}. ` : ''}${els.length} ${describeTarget(t, true)} match, and they differ: ${yes} ${q.state}, ${els.length - yes} not. Name one by position ("the first", "the 2nd", "the last").`,
    };
  }
  const holds = states.every(Boolean);
  const detail = els.length === 1 ? `${cap(label)} is ${holds ? '' : 'not '}${q.state}.` : `${states.filter(Boolean).length} of ${els.length} ${describeTarget(t, true)} are ${q.state}.`;
  return finishState(q, base, description, holds, detail);
}

function finishState(q: { assert: boolean }, base: Base, description: string, holds: boolean, detail: string): DomQueryResult {
  if (q.assert) return { ...base, description, outcome: holds ? 'passed' : 'failed', answer: `Assertion ${holds ? 'passed' : 'failed'}: expected ${description}. ${detail}` };
  return { ...base, description, outcome: 'answered', answer: `${yesNo(holds)}: ${detail}` };
}

function evaluateValue(q: Extract<DomQuery, { kind: 'value' | 'selected' }>, t: DomTarget, filtered: ResolvedElement[], base: Base, cut: string): DomQueryResult {
  const pool = filtered.filter((e) => e.visible);
  const label = describeTarget(t);
  const expected = q.expected;
  const description =
    q.kind === 'value' ? (expected === '' && q.match === 'equals' ? `${label} is empty` : expected !== undefined ? `the value of ${label} ${q.match === 'contains' ? 'contains' : 'is'} "${quote(expected)}"` : `the value of ${label}`) : expected !== undefined ? `"${quote(expected)}" is selected in ${label}` : `the option selected in ${label}`;
  const assertFail = (why: string): DomQueryResult => ({ ...base, description, outcome: q.assert ? 'failed' : 'inconclusive', answer: `${q.assert ? `Assertion failed: expected ${description}. ` : ''}${why}` });
  const { els, problem } = pick(t, pool);
  if (problem === 'ambiguous') return assertFail(`${els.length} ${describeTarget(t, true)} match. Name one by position ("the first", "the 2nd", "the last").`);
  if (problem) return assertFail(`${problem}${cut}`);
  const el = els[0]!;
  if (isSensitive(el)) {
    const len = el.valueLength ?? (el.sensitiveField ? undefined : el.value?.length);
    return assertFail(`${cap(label)} is a sensitive field (password, code, payment or similar): its value is ${REDACTED}${len !== undefined ? ` (${len} characters)` : ''} and is never read or compared.`);
  }
  if (q.kind === 'value') {
    const actual = el.value ?? '';
    if (expected === undefined) return { ...base, description, outcome: 'answered', answer: actual ? `${cap(label)} contains "${quote(actual, 200)}".` : `${cap(label)} is empty.` };
    const holds = q.match === 'contains' ? norm(actual).includes(norm(expected)) : valueMatches(el, expected) || actual.trim() === expected.trim();
    // Only the start of a very long value was read: the rest could hold the text looked for, or make the value differ.
    if (el.valueTruncated && (q.match === 'contains' ? !holds : expected.trim().startsWith(actual.trim()))) {
      return { ...base, description, outcome: 'inconclusive', answer: `Not certain: only the first ${actual.length.toLocaleString('en')} characters of ${label} were read, and they do not settle it.` };
    }
    const detail = actual ? `It contains "${quote(actual, 200)}".` : 'It is empty.';
    if (q.assert) return { ...base, description, outcome: holds ? 'passed' : 'failed', answer: `Assertion ${holds ? 'passed' : 'failed'}: expected ${description}. ${detail}` };
    return { ...base, description, outcome: 'answered', answer: `${yesNo(holds)}: ${detail}` };
  }
  const selected = selectedOption(el);
  if (selected === undefined && el.tag !== 'select' && el.options === undefined) {
    return { ...base, description, outcome: 'inconclusive', answer: `The selected option of ${label} is not rendered.` };
  }
  const shown = selected ?? '';
  const done = (r: DomQueryResult): DomQueryResult => keptSelection(q, el, r);
  if (expected === undefined) return done({ ...base, description, outcome: 'answered', answer: shown ? `"${quote(shown, 200)}" is selected in ${label}.` : `Nothing is selected in ${label}.` });
  // A list that allows several selections: each selected option counts, not only the joined text of all of them.
  const chosen = el.options?.filter((o) => o.selected) ?? [];
  const want = norm(expected);
  const holds = norm(shown) === want || (el.tag === 'select' && !!el.value && norm(el.value) === want) || chosen.some((o) => norm(o.text) === want || (!!o.value && norm(o.value) === want));
  if (!holds && el.role === 'listbox' && (el.optionCount ?? 0) > (el.options?.length ?? 0) && norm(chosen.map((o) => o.text).join(', ')) !== norm(shown)) {
    return done({ ...base, description, outcome: 'inconclusive', answer: `Not certain: ${label} has ${el.optionCount} options and only the first ${el.options!.length} were read; others are selected too.` });
  }
  const detail = shown ? `The selected option${chosen.length > 1 ? 's are' : ' is'} "${quote(shown, 200)}".` : 'Nothing is selected.';
  if (q.assert) return done({ ...base, description, outcome: holds ? 'passed' : 'failed', answer: `Assertion ${holds ? 'passed' : 'failed'}: expected ${description}. ${detail}` });
  return done({ ...base, description, outcome: 'answered', answer: `${yesNo(holds)}: ${detail}` });
}

/**
 * A text predicate on the page's visible text (#238): contains, does not contain, or an exact match of the whole
 * visible text. Text split across elements ("Count:" and "999" in two spans) is found whatever the spacing the read
 * puts between them. A read cut short that does not settle the predicate is inconclusive, never passed.
 */
function evaluateText(q: Extract<DomQuery, { kind: 'text' }>, page: Read['page']): DomQueryResult {
  const visible = page?.text ?? '';
  const complete = page?.text !== undefined && !page.textTruncated;
  const t = quote(q.text);
  const exact = q.match === 'exact';
  const direct = countText(visible, q.text);
  // "Count:" and "999" in two elements can read as "Count:999": a space next to punctuation is optional. A space
  // between two words is not ("now here" is not found in "nowhere").
  const loose = looseText(q.text);
  const split = !direct && loose.test(norm(visible));
  const n = direct || (split ? 1 : 0);
  const found = exact ? norm(visible) === norm(q.text) || new RegExp(`^(?:${loose.source})$`, 'u').test(norm(visible)) : n > 0;
  const description = exact ? `the page's visible text is exactly "${t}"` : q.absent ? `the page does not show "${t}"` : `the page shows "${t}"`;
  const base = { kind: q.kind, total: exact ? (found ? 1 : 0) : n, hidden: 0, matches: [], complete, modelCalls: 0 as const };
  if (page?.text === undefined) return { ...base, description, outcome: 'inconclusive', answer: 'The page did not provide a visible text reading.' };
  const observed = observation(visible, q.text, found, exact, split, direct);
  if (!complete && !exact && !found) {
    return { ...base, description, outcome: 'inconclusive', answer: `"${t}" was not found in the first ${VISIBLE_TEXT_CHARS.toLocaleString('en')} characters of the page's visible text (the rest was not read), so it is not certain that ${description}.` };
  }
  if (!complete && exact) {
    return { ...base, description, outcome: 'inconclusive', answer: `Not certain: expected ${description}, but only the first ${VISIBLE_TEXT_CHARS.toLocaleString('en')} characters of the page's visible text were read. ${observed}` };
  }
  const holds = q.absent ? !found : found;
  if (q.assert) return { ...base, description, outcome: holds ? 'passed' : 'failed', answer: `Assertion ${holds ? 'passed' : 'failed'}: expected ${description}. ${observed}` };
  return { ...base, description, outcome: 'answered', answer: `${yesNo(holds)}: ${observed}` };
}

/** The text as a pattern in which a space next to punctuation may be missing. */
function looseText(text: string): RegExp {
  const words = norm(text).split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
  const wordy = /[\p{L}\p{N}]/u;
  const raw = norm(text).split(' ');
  return new RegExp(words.map((w, i) => (i === 0 ? w : `${wordy.test(raw[i - 1]!.at(-1) ?? '') && wordy.test(raw[i]![0] ?? '') ? ' ' : ' ?'}${w}`)).join(''), 'u');
}

/** What the read showed for a text predicate, in words: the occurrence, or the closest visible text when absent. */
function observation(visible: string, text: string, found: boolean, exact: boolean, split: boolean, count: number): string {
  const t = quote(text);
  const excerpt = (s: string) => `"${quote(s.replace(/\s+/g, ' ').trim().slice(0, 160))}${s.replace(/\s+/g, ' ').trim().length > 160 ? '…' : ''}"`;
  if (exact) return found ? `the page's visible text is ${excerpt(visible)}.` : visible.trim() ? `the page's visible text is ${excerpt(visible)}.` : 'the page has no visible text.';
  if (found) return split ? `"${t}" appears in the page's visible text, split across elements.` : `"${t}" appears in the page's visible text${count > 1 ? ` (${count} times)` : ''}.`;
  // The nearest text the page does show: the line holding the first word of the expected text ("Count: 3" for "Count: 999").
  const first = norm(text).split(' ')[0] ?? '';
  const line = first ? visible.split(/\n+/).find((l) => norm(l).includes(first)) : undefined;
  return `"${t}" does not appear in the page's visible text${line ? `; the page shows ${excerpt(line)}` : ''}.`;
}

/** Re-exported for the query module's callers. */
export { looksLikeAssertion } from './pageRead';

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/* ------------------------------------------------------------------ */
/* Answer and evidence                                                 */
/* ------------------------------------------------------------------ */

/** Timing of the one read and of the evaluation, measured by the orchestrator. */
export interface DomQueryTiming {
  readMs: number;
  evalMs: number;
}

/** The answer shown to the user: the result, the evidence and how it was obtained. Templates only. */
export function formatDomQueryAnswer(r: DomQueryResult, timing?: DomQueryTiming): string {
  const how = `Read once and evaluated in code${timing ? ` in ${Math.round(timing.readMs + timing.evalMs)} ms` : ''}; model calls: 0.`;
  return [r.answer, ...evidenceLines(r), how].join('\n');
}

/** What the task record keeps of a query (data only; no element references). */
export interface DomQueryEvidence {
  kind: DomQueryKind;
  description: string;
  outcome: DomQueryOutcome;
  total: number;
  hidden: number;
  matches: Omit<DomQueryMatch, 'ref'>[];
  options?: OptionEvidence[];
  optionsTruncated?: boolean;
  outline?: PageOutline;
  selectionKept?: { selected: string };
  complete: boolean;
  readMs: number;
  evalMs: number;
  modelCalls: 0;
}

export function domQueryEvidence(r: DomQueryResult, timing: DomQueryTiming): DomQueryEvidence {
  return {
    kind: r.kind,
    description: r.description,
    outcome: r.outcome,
    total: r.total,
    hidden: r.hidden,
    matches: r.matches.map(({ ref: _ref, ...m }) => m),
    ...(r.options && { options: r.options }),
    ...(r.outline && { outline: r.outline }),
    ...(r.optionsTruncated && { optionsTruncated: true }),
    ...(r.selectionKept && { selectionKept: r.selectionKept }),
    complete: r.complete,
    readMs: timing.readMs,
    evalMs: timing.evalMs,
    modelCalls: 0,
  };
}

/* ------------------------------------------------------------------ */
/* Before and after an action                                          */
/* ------------------------------------------------------------------ */

export interface DomQueryDiff {
  /** Visible matches before and after. */
  before: number;
  after: number;
  /** Matches present after but not before (by element identity in the same document). */
  added: Omit<DomQueryMatch, 'ref'>[];
  /** Matches present before but not after. */
  removed: Omit<DomQueryMatch, 'ref'>[];
  /** Matches present in both whose state changed ("enabled → disabled", "value "" → "5""). */
  changed: { name: string; role: string; from: string; to: string }[];
  /** The query's outcome before and after (e.g. an assertion that failed before and passes after). */
  outcome: { before: DomQueryOutcome; after: DomQueryOutcome };
  /** One line, from templates. */
  summary: string;
}

const stateText = (m: DomQueryMatch): string =>
  [m.visible ? 'visible' : 'hidden', m.enabled ? 'enabled' : 'disabled', ...(m.checked !== undefined ? [m.checked ? 'checked' : 'unchecked'] : []), ...(m.selected !== undefined ? [`selected "${m.selected}"`] : m.value !== undefined ? [`value "${m.value}"`] : [])].join(', ');

const strip = ({ ref: _ref, ...m }: DomQueryMatch): Omit<DomQueryMatch, 'ref'> => m;

/**
 * Compares the same query on two reads of the page, before and after an action (#238): counts, matches added and
 * removed, and state changes of the matches present in both. Pure; element identity is the snapshot reference, which
 * is stable for the same element within one document. The orchestrator's verification uses it; no model is involved.
 */
export function diffDomQuery(before: DomQueryResult, after: DomQueryResult): DomQueryDiff {
  const b = new Map(before.matches.map((m) => [m.ref, m]));
  const a = new Map(after.matches.map((m) => [m.ref, m]));
  const added = after.matches.filter((m) => !b.has(m.ref)).map(strip);
  const removed = before.matches.filter((m) => !a.has(m.ref)).map(strip);
  const changed: DomQueryDiff['changed'] = [];
  for (const m of after.matches) {
    const was = b.get(m.ref);
    if (!was) continue;
    const from = stateText(was);
    const to = stateText(m);
    if (from !== to) changed.push({ name: m.name, role: m.role, from, to });
  }
  const delta = after.total - before.total;
  const parts = [`${after.description}: before ${before.total}, after ${after.total} (${delta > 0 ? `+${delta}` : delta === 0 ? 'no change' : delta})`];
  if (added.length) parts.push(`${added.length} added`);
  if (removed.length) parts.push(`${removed.length} removed`);
  if (changed.length) parts.push(`${changed.length} changed state`);
  return { before: before.total, after: after.total, added, removed, changed, outcome: { before: before.outcome, after: after.outcome }, summary: `${parts.join('; ')}.` };
}

/**
 * The count query of a click-and-verify postcondition ("1 new Delete button appears"): visible, enabled controls of
 * that role and name, as `countControls` counts them. Used to compare the page before and after the action.
 */
export function postconditionQuery(p: { name: string; role: 'button' | 'link' }): DomQuery {
  return { kind: 'count', target: { role: p.role, name: p.name, plural: true, filter: 'enabled' } };
}
