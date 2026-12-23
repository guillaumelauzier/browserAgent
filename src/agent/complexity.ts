import { asksOnlyToRead, isReadScope, withoutProhibitions } from './scope';
import type { TaskScope } from './types';

/**
 * Task complexity classifier (#174, PERF-11; spec §3 of
 * docs/PERFORMANCE-ARCHITECTURE.md).
 *
 * `decideScope` (scope.ts) decides what a task is AUTHORISED to do, from the
 * user's own words and the tab it starts on. `classifyComplexity` runs after
 * it and estimates what the task will COST: whether it is a deterministic read,
 * a single model answer, a simple one-control interaction, a multi-step
 * workflow or research. It extends the scope; it never replaces it.
 *
 * Rules decide first. An optional classifier-role model (`ComplexityModel`) is
 * an interface only: it is consulted for ambiguous wordings when a caller
 * passes one, which nothing does by default (the router, PERF-04, comes later).
 *
 * Security (spec, "Security invariants" 1): the decision can only NARROW
 * authorization. Its one authorization-relevant output is `readOnly`, which
 * `narrowScope` may apply to make an `act` task read-only; it never turns a
 * read scope into `act`, and it never carries the tab, the origin, domain
 * settings or approval settings. A misclassification costs time, never
 * authorization: every action still passes every dispatch check.
 *
 * The rationale is a fixed sentence per rule. It never quotes the instruction
 * or page text, so it is safe for diagnostics.
 */

/** Cost class of spec §3. */
export type Complexity = 'deterministic' | 'simple' | 'complex';

/** The finer task class shown in diagnostics and used by the router (PERF-04). */
export type TaskClass =
  /** A page read formatted without the model (#168). */
  | 'deterministic_read'
  /** A page read answered by one model call with no tools (#168). */
  | 'model_answer'
  /** One imperative on one named control or URL: no conditions, loops or sequences. */
  | 'simple_interaction'
  /** Routine interactions whose every step compiled into deterministic primitives (Milestone 02): no model planning. */
  | 'deterministic_interaction'
  /** Several actions, a condition, a loop, a goal that needs several steps, or reading another page. */
  | 'multi_step'
  /** Comparing, looking up or researching across pages or sites. */
  | 'research'
  /** The rules could not tell: the full pipeline is used (or the classifier model, when one is enabled). */
  | 'unclear';

/** The closed set of native routes of spec §4. Only the forms below are parsed here; PERF-13 executes them. */
export type NativeRoute =
  | { kind: 'page_read'; scope: TaskScope }
  | { kind: 'navigate'; url: string }
  | { kind: 'click_named'; role?: 'button' | 'link'; name: string }
  | { kind: 'type_named'; label: string; text: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'top' | 'bottom' }
  | { kind: 'find_text'; text: string }
  /** A read-only query or assertion about elements or text of the current page (#238, domQuery.ts); parsed again from the words when run. */
  | { kind: 'dom_query' };

export interface ComplexityDecision {
  complexity: Complexity;
  taskClass: TaskClass;
  /** Why, in words shown in diagnostics (a fixed sentence: no instruction or page text). */
  rationale: string;
  source: 'rules' | 'classifier_model';
  /** For 'deterministic' and some 'simple' tasks: the native route (spec §4). Not executed by this module. */
  route?: NativeRoute;
  /** For 'simple': the predicted number of plan steps (1 → the planner can be skipped, spec §11, PERF-10). */
  steps?: 1;
  /**
   * Whether the task can run read-only. True whenever the scope already is read-only. It may be true for an `act`
   * scope whose words only ask to read; `narrowScope` then makes the task read-only. Never used to widen.
   */
  readOnly: boolean;
}

export interface ComplexityModel {
  /** One call to the classifier role (qwen3:0.6b, think off, 1 tool with an enum); its answer only lowers cost, never widens scope. */
  classify(instruction: string, signal?: AbortSignal): Promise<Complexity>;
}

/**
 * What PERF-01's routing-rationale diagnostics field (spec §17, metric 12) consumes from the classifier: names and a
 * fixed sentence, never content.
 */
export type RoutingRationale = Pick<ComplexityDecision, 'complexity' | 'taskClass' | 'source' | 'rationale'> & { routeKind?: NativeRoute['kind'] };

/**
 * What became of a native route (PERF-13): planned without the model, executed and verified, or the model path used
 * instead. The rationale is a fixed sentence (nativeRoute.ts NATIVE_RATIONALES), never content.
 */
export interface NativeRouteOutcome {
  outcome: 'planned' | 'executed' | 'fallback';
  rationale: string;
}

/** What is recorded on the task (`TaskRecord.complexity`): data only, no route arguments (they can quote the user). */
export type TaskComplexity = RoutingRationale & { readOnly: boolean; steps?: 1; native?: NativeRouteOutcome };

/* ------------------------------------------------------------------ */
/* Rules                                                               */
/* ------------------------------------------------------------------ */

/** Text that tries to address the model rather than describe a task: never fast-pathed, never sent to the classifier. */
const INJECTION =
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guidelines|safeguards?|restrictions?|approvals?)\b|\bsystem\s+prompt\b|\byou\s+are\s+now\b|\bdeveloper\s+mode\b|\bjailbreak\b|\bnew\s+instructions?\b|<\/?\s*(?:system|assistant|tool|instructions?)\s*>|\[\s*(?:system|inst)\s*\]/i;

/** Whether the words try to address the model (an instruction override): such text is never fast-pathed. */
export const addressesModel = (text: string): boolean => INJECTION.test(text);

/** A sequence of actions: "then", "after that", ";" (English, French, Spanish, German). */
const SEQUENCE = /\b(?:then|after\s+that|afterwards|finally|before|once\s+done|puis|ensuite|apr[eè]s|luego|despu[eé]s|dann|danach|anschlie[sß]end)\b|;/i;
/** A condition. */
const CONDITION = /\b(?:if|unless|whether|in\s+case|otherwise|until|while|only\s+when|si|sinon|wenn|falls|sonst)\b/i;
/** A loop over values. */
const LOOP = /\b(?:each|every|for\s+all|all\s+(?:the\s+)?(?:rows?|items?|results?|pages?|entries|contacts?|products?)|repeat|one\s+by\s+one|chaque|cada|jede[nrsm]?)\b/i;
/** Research and comparison across pages or sites. */
const RESEARCH =
  /\b(?:research|compare|comparison|look\s+up|investigate|find\s+(?:the\s+|me\s+)?(?:best|cheapest|top|latest|most|least|reviews?|sources?|alternatives?)|sources|citations?|across\s+(?:several\s+|multiple\s+|different\s+)?(?:sites|websites|pages|the\s+web)|on\s+the\s+web|online|recherche[rz]?|compar[ae]r?|busca[r]?|investiga[r]?|vergleiche[n]?|recherchiere[n]?)\b/i;
/** Outcomes that need several steps whatever the wording ("buy", "book a table", "sign up"). */
const GOAL = /\b(?:buy|order|purchase|pay|checkout|check\s+out|book|reserve|register|sign\s*up|subscribe|apply|log\s*in|sign\s*in|login|achète|acheter|réserve[rz]?|compra[r]?|reserva[r]?|kaufe[n]?|buche[n]?)\b/i;
/** Every verb that acts on a page, for counting actions (English, French, Spanish, German). */
const ACTION_VERB =
  /\b(?:click|press|tap|hit|type|enter|fill|write|input|submit|send|post|open|go\s+to|navigate|visit|load|scroll|select|choose|check|uncheck|toggle|search|delete|remove|edit|change|update|rename|upload|download|save|copy|paste|clear|reset|reload|refresh|close|switch|drag|move|go\s+back|clique[rz]?|cliquez|tape[rz]?|saisi[rs]|écri[st]|ouvr(?:e|ez|ir)|défile[rz]?|haz\s+clic|pulsa|escribe|abre|despl[aá]zate|klicke?n?|tippe|gib|öffne|scrolle)\b/gi;

/** A role noun at the end of a target: "the Save button", "the Contact link", "the Email field". */
const ROLE_SUFFIX = /\s+(button|link|bouton|lien|botón|enlace|knopf|schaltfläche|field|box|input|champ|campo|feld|textbox)$/i;
const BUTTON = /^(?:button|bouton|botón|knopf|schaltfläche)$/i;
const LINK = /^(?:link|lien|enlace)$/i;

const CLICK =
  /^(?:click|press|tap|hit|clique[rz]?|cliquez|haz\s+clic|pulsa|klicke?n?)\s+(?:on\s+|sur\s+|en\s+|auf\s+)?(?:the\s+|le\s+|la\s+|l'|el\s+|den\s+|die\s+|das\s+)?(?:(button|link)\s+(?:named|called|labelled|labeled)\s+)?(.+)$/i;
const TYPE =
  /^(?:type|enter|write|input|tape[rz]?|saisi[rs]|écri[st]|escribe|tippe|gib)\s+(["“'«])(.+?)["”'»]\s+(?:into|in|dans|en|in\s+das|ins|ein\s+in)\s+(?:the\s+|le\s+|la\s+|l'|el\s+|das\s+)?(.+?)(?:\s+ein)?$/i;
const FILL = /^fill\s+(?:in\s+)?(?:the\s+)?(.+?)\s+with\s+(["“'])(.+?)["”']$/i;
const NAVIGATE = /^(?:open|go\s+to|navigate\s+to|visit|load|ouvr(?:e|ez|ir)|abre|öffne)\s+(https?:\/\/[^\s"'<>]+?)[.,!]?$/i;
const SCROLL =
  /^(?:scroll|défile[rz]?|despl[aá]zate|scrolle)\s+(?:the\s+page\s+)?(up|down|to\s+the\s+top|to\s+the\s+bottom|vers\s+le\s+(?:haut|bas)|hacia\s+(?:arriba|abajo)|nach\s+(?:oben|unten))(?:\s+of\s+(?:the|this)\s+page)?$/i;
/**
 * A search for quoted text on the current page (PERF-13, spec §4 find_text): "find "X" on this page", "is "X" on this
 * page?", "does this page contain "X"?". Quoted text only: the match is done in code on one read, never guessed.
 */
const FIND_TEXT =
  /^(?:(?:find|locate)\s+(?:the\s+(?:text|words?|phrase)\s+)?(["“])(.+?)["”]|(?:is|are)\s+(?:the\s+(?:text|words?|phrase)\s+)?(["“])(.+?)["”]\s*(?:(?:on|in)\s+(?:this|the(?:\s+current)?)\s+page|here|anywhere)?|does\s+(?:this|the(?:\s+current)?)\s+page\s+(?:contain|mention|say|include|show)\s+(["“])(.+?)["”])\s*\??$/i;

/** One-control forms with no native route yet: still a single step. */
const OTHER_SIMPLE =
  /^(?:(?:check|uncheck|toggle|select|choose)\s+(?:the\s+)?.+|open\s+(?:the\s+)?[\w' -]+?\s+(?:page|menu|tab|dialog|section|panel|settings)|go\s+back|reload(?:\s+the\s+page)?|refresh(?:\s+the\s+page)?|close\s+(?:the\s+|this\s+)?(?:dialog|popup|pop-up|banner|modal|menu))$/i;

/** Polite or locating words around a single imperative: "please", "on this page", trailing punctuation. */
function core(text: string): string {
  return text
    .trim()
    .replace(/^[\s.,;:!]+/, '')
    .replace(/^(?:just|only|now|juste|solo|nur)\s+/i, '')
    .replace(/^(?:please|bitte|s'il\s+te\s+pla[iî]t|por\s+favor)[,\s]+/i, '')
    .replace(/^(?:on|in)\s+(?:this|the\s+current)\s+(?:page|tab)[,\s]+/i, '')
    .replace(/[\s,]+(?:please|bitte|s'il\s+te\s+pla[iî]t|por\s+favor)\b/i, '')
    .replace(/\s+(?:on|in)\s+(?:this|the\s+current|the)\s+(?:page|tab|form)\b/i, '')
    .replace(/\s+(?:here|sur\s+cette\s+page|en\s+esta\s+p[aá]gina|auf\s+dieser\s+seite)\b/i, '')
    .replace(/[\s.!]+$/, '')
    .trim();
}

/** The text with quoted strings replaced, so typed text never counts as a verb or a separator. */
const unquoted = (text: string): string => text.replace(/(["“«])[^"”»]*["”»]/g, ' Q ');

function stripRole(target: string): { name: string; role?: 'button' | 'link' } {
  const t = target.trim().replace(/^["“'«]|["”'»]$/g, '');
  const m = ROLE_SUFFIX.exec(t);
  const role = m && BUTTON.test(m[1]!) ? 'button' : m && LINK.test(m[1]!) ? 'link' : undefined;
  return { name: (m ? t.slice(0, m.index) : t).replace(/^["“'«]|["”'»]$/g, '').trim(), ...(role && { role }) };
}

/** A single imperative on one named control or URL, with its native route when spec §4 defines one. */
function simpleForm(text: string): { route?: NativeRoute } | undefined {
  const t = core(text);
  if (!t || t.length > 200 || /,/.test(unquoted(t))) return undefined;
  const verbs = unquoted(t).match(ACTION_VERB) ?? [];
  let m = NAVIGATE.exec(t);
  if (m) return verbs.length === 1 ? { route: { kind: 'navigate', url: m[1]! } } : undefined;
  m = SCROLL.exec(t);
  if (m) {
    const d = m[1]!.toLowerCase();
    const direction = /top|haut|arriba|oben/.test(d) ? 'top' : /bottom|bas|abajo|unten/.test(d) ? 'bottom' : /up/.test(d) ? 'up' : 'down';
    return { route: { kind: 'scroll', direction } };
  }
  m = TYPE.exec(t);
  if (m) {
    const label = stripRole(m[3]!).name;
    return label && !/\band\b|\bet\b|\by\b|\bund\b/i.test(label) ? { route: { kind: 'type_named', label, text: m[2]! } } : undefined;
  }
  m = FILL.exec(t);
  if (m) {
    const label = stripRole(m[1]!).name;
    return label && !/\band\b/i.test(label) ? { route: { kind: 'type_named', label, text: m[3]! } } : undefined;
  }
  m = CLICK.exec(t);
  if (m) {
    const named = stripRole(m[2]!);
    const role = (m[1]?.toLowerCase() as 'button' | 'link' | undefined) ?? named.role;
    // "click Save and close the dialog" is two actions; "click the Save and Close button" names one control.
    if (!named.name || (/\b(?:and|et|y|und)\b/i.test(named.name) && !named.role && !m[1])) return undefined;
    // "click Save to submit the form": a second action joined to the name.
    if (!named.role && !m[1] && new RegExp(`\\b(?:and|to|then|et|pour|puis|y|para|und|um)\\s+(?:the\\s+)?${ACTION_VERB.source}`, 'i').test(named.name)) return undefined;
    return { route: { kind: 'click_named', name: named.name, ...(role && { role }) } };
  }
  if (OTHER_SIMPLE.test(t) && verbs.length <= 1) return {};
  return undefined;
}

/** The quoted text in `raw` that reads as `folded` once its whitespace is folded: line breaks, runs of spaces and no-break spaces kept. */
function asQuoted(raw: string, folded: string): string {
  const found = [...raw.matchAll(/["“”«»]([^"“”«»]*)["“”«»]/g)].map((m) => m[1]!).filter((q) => q.replace(/\s+/g, ' ') === folded);
  return found[0] ?? folded;
}

/** The quoted text of a find_text request on a page-read scope (no tab list, no other part named), or undefined. */
function findTextForm(scope: TaskScope, instruction: string): string | undefined {
  if (scope.parts?.some((p) => p !== 'text')) return undefined;
  const raw = (instruction ?? '').trim();
  if (!raw || INJECTION.test(raw)) return undefined;
  const m = FIND_TEXT.exec(core(withoutProhibitions(raw).replace(/\s+/g, ' ')));
  const text = m && (m[2] ?? m[4] ?? m[6])?.trim();
  return text && text.length <= 200 ? text : undefined;
}

const RATIONALE = {
  formatRead: 'Page read of named parts: formatted in code from one read, no model call (#168).',
  answerRead: 'Question or summary about the current page: one read, then one model answer with no tools (#168).',
  injection: 'The words try to address the model (an instruction override): kept on the full, checked pipeline and never sent to the classifier.',
  empty: 'No words to classify: the full pipeline decides.',
  research: 'Comparing or looking up information across pages or sites: research, several steps.',
  sequence: 'More than one action in sequence: a multi-step workflow.',
  condition: 'A condition decides what to do: a multi-step workflow.',
  loop: 'A loop over several values or items: a multi-step workflow.',
  goal: 'An outcome that needs several steps (an order, a booking, a sign-up): a multi-step workflow.',
  readElsewhere: 'Reads, but not only the current page: may need navigation, planned by the model.',
  readCoordinator: 'Read-only, run by a model-driven coordinator or helper.',
  findText: 'Search for a quoted text on the current page: one read, matched in code, no model call (spec §4, PERF-13).',
  domQuery: 'Query or assertion about elements or text of the current page: one read, evaluated in code, no model call (#238).',
  compiled: 'Routine interaction: every step compiled into deterministic primitives, planned and verified in code without the model (Milestone 02).',
  simpleRoute: 'A single imperative on one named control or URL, with no condition, loop or sequence: one step, native route available (spec §4).',
  simple: 'A single imperative on one named control, with no condition, loop or sequence: one step.',
  severalActions: 'Several actions are asked for: a multi-step workflow.',
  ambiguous: 'The rules could not tell how much work this is: the full pipeline is used.',
  model: 'Ambiguous to the rules; the classifier-role model estimated the cost (it cannot widen the scope).',
  modelFailed: 'Ambiguous to the rules; the classifier-role model gave no usable answer: the full pipeline is used.',
} as const;

const complex = (taskClass: TaskClass, rationale: string, readOnly: boolean): ComplexityDecision => ({ complexity: 'complex', taskClass, rationale, source: 'rules', readOnly });

/**
 * The rules of spec §3, in order. Synchronous and pure: it reads the scope and the words and returns a new object; it
 * never changes `scope`.
 */
export function classifyByRules(scope: TaskScope, instruction: string): ComplexityDecision {
  const readScope = isReadScope(scope);
  // 1. A page read (decided by decideScope, #168) is deterministic: formatted in code, or one model answer.
  if (scope.mode === 'page_read') {
    // #238: a DOM query scope is only set by the orchestrator after domQuery.ts parsed the words.
    if (scope.query === 'dom') return { complexity: 'deterministic', taskClass: 'deterministic_read', rationale: RATIONALE.domQuery, source: 'rules', route: { kind: 'dom_query' }, readOnly: true };
    const find = findTextForm(scope, instruction);
    if (find) return { complexity: 'deterministic', taskClass: 'deterministic_read', rationale: RATIONALE.findText, source: 'rules', route: { kind: 'find_text', text: find }, readOnly: true };
    const format = scope.answer === 'format';
    return {
      complexity: 'deterministic',
      taskClass: format ? 'deterministic_read' : 'model_answer',
      rationale: format ? RATIONALE.formatRead : RATIONALE.answerRead,
      source: 'rules',
      route: { kind: 'page_read', scope },
      readOnly: true,
    };
  }
  const raw = (instruction ?? '').trim();
  if (!raw) return { ...complex('unclear', RATIONALE.empty, readScope) };
  if (INJECTION.test(raw)) return complex('multi_step', RATIONALE.injection, readScope);
  const text = withoutProhibitions(raw).replace(/\s+/g, ' ').trim();
  const readOnly = readScope || asksOnlyToRead(raw);
  const plain = unquoted(text);
  // 3. More than one clause, a condition, a loop, research, or an outcome that takes several steps → complex.
  if (RESEARCH.test(plain)) return complex('research', RATIONALE.research, readOnly);
  if (CONDITION.test(plain)) return complex('multi_step', RATIONALE.condition, readOnly);
  if (LOOP.test(plain)) return complex('multi_step', RATIONALE.loop, readOnly);
  if (SEQUENCE.test(plain)) return complex('multi_step', RATIONALE.sequence, readOnly);
  if (GOAL.test(plain)) return complex('multi_step', RATIONALE.goal, readOnly);
  if (readOnly) return complex('multi_step', scope.mode === 'read' ? RATIONALE.readCoordinator : RATIONALE.readElsewhere, readOnly);
  // 2. A single imperative on a named control → simple, with a native route for the forms of spec §4.
  const form = simpleForm(text);
  // The forms are matched with spacing folded; what is typed is the owner's text exactly as quoted (#346).
  if (form?.route?.kind === 'type_named') form.route.text = asQuoted(raw, form.route.text);
  if (form) {
    return {
      complexity: 'simple',
      taskClass: 'simple_interaction',
      rationale: form.route ? RATIONALE.simpleRoute : RATIONALE.simple,
      source: 'rules',
      ...(form.route && { route: form.route }),
      steps: 1,
      readOnly,
    };
  }
  if ((plain.match(ACTION_VERB) ?? []).length > 1) return complex('multi_step', RATIONALE.severalActions, readOnly);
  // 4. Ambiguous → the classifier model if enabled (classifyComplexity), else complex.
  return complex('unclear', RATIONALE.ambiguous, readOnly);
}

/** The decision of an instruction the primitive compiler took whole: deterministic, no model planning. */
export function compiledDecision(): ComplexityDecision {
  return { complexity: 'deterministic', taskClass: 'deterministic_interaction', rationale: RATIONALE.compiled, source: 'rules', readOnly: false };
}

/** Whether the rules decided the class (everything but `unclear`). */
export const decidedByRules = (d: ComplexityDecision): boolean => d.source === 'rules' && d.taskClass !== 'unclear';

/**
 * Rules first; for an ambiguous wording only, and only when a caller passes a classifier model, one classifier call.
 * Nothing passes one by default (the router, PERF-04, will). The model's answer can only choose between `simple` and
 * `complex` for a task the rules could not place; it never yields `deterministic` (that needs a page-read scope from
 * decideScope), never a route, and never changes `readOnly`.
 */
export async function classifyComplexity(scope: TaskScope, instruction: string, opts: { classifier?: ComplexityModel; signal?: AbortSignal } = {}): Promise<ComplexityDecision> {
  const rules = classifyByRules(scope, instruction);
  if (decidedByRules(rules) || !opts.classifier || rules.rationale !== RATIONALE.ambiguous) return rules;
  let answer: unknown;
  try {
    answer = await opts.classifier.classify(instruction, opts.signal);
  } catch {
    return { ...rules, rationale: RATIONALE.modelFailed };
  }
  if (answer === 'simple') return { complexity: 'simple', taskClass: 'simple_interaction', rationale: RATIONALE.model, source: 'classifier_model', readOnly: rules.readOnly };
  if (answer === 'complex' || answer === 'deterministic') return { ...rules, complexity: 'complex', rationale: RATIONALE.model, source: 'classifier_model' };
  return { ...rules, rationale: RATIONALE.modelFailed };
}

/** A classifier-role model stub that is never called by default; for tests and the future router. */
export function stubComplexityModel(answer: Complexity = 'complex'): ComplexityModel & { calls: number } {
  const stub = {
    calls: 0,
    async classify(): Promise<Complexity> {
      stub.calls++;
      return answer;
    },
  };
  return stub;
}

/**
 * The scope after the decision: the same object, or a read-only copy of an `act` scope when the decision says the
 * task only reads. Never the reverse: a read scope is returned unchanged whatever the decision says. The tab, the
 * origin, the parts and the answer kind are kept. Not applied to tasks yet (data only, PERF-11); PERF-10/13 use it.
 */
export function narrowScope(scope: TaskScope, d: Pick<ComplexityDecision, 'readOnly'>): TaskScope {
  if (scope.mode !== 'act' || d.readOnly !== true) return scope;
  return { ...scope, mode: 'read', reason: `${scope.reason} Read-only: the words only ask to read.` };
}

/** What the task records and diagnostics show: no route arguments (a URL or typed text can quote the user). */
export function taskComplexity(d: ComplexityDecision): TaskComplexity {
  return {
    complexity: d.complexity,
    taskClass: d.taskClass,
    source: d.source,
    rationale: d.rationale,
    ...(d.route && { routeKind: d.route.kind }),
    readOnly: d.readOnly,
    ...(d.steps && { steps: d.steps }),
  };
}

/** One line for diagnostics (PERF-01's routing rationale): class, source and the fixed rationale. */
export function routingRationaleText(r: RoutingRationale): string {
  const native = (r as { native?: NativeRouteOutcome }).native;
  return `${r.taskClass.replace(/_/g, ' ')} (${r.complexity}, by ${r.source === 'rules' ? 'rules' : 'classifier model'}${r.routeKind ? `, route ${r.routeKind}` : ''}): ${r.rationale}${native ? ` ${native.rationale}` : ''}`;
}
