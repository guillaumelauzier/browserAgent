/**
 * Form editing of workflow definitions (M5 phase 5.3, issue #4).
 *
 * The form edits the definition object itself: there is no separate form
 * model, so nothing can be lost between the Form and JSON tabs. Every
 * update below is immutable and touches only the key it names; any field the
 * form does not know (an unknown or advanced field) is kept as it is and
 * shown read-only. Validation is NOT done here: the editor calls the same
 * `validateWorkflowDefinition` that Publish runs in the background.
 */
import type { ActionType } from '../shared/types/actions';
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStep } from './types';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };
/** A path into the definition, e.g. `['steps', 2, 'action', 'url']`. */
export type FormPath = readonly (string | number)[];

export const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The validator's path notation: `steps[2].then[0].action.url`. */
export function pathText(path: FormPath): string {
  let out = '';
  for (const p of path) out += typeof p === 'number' ? `[${p}]` : out ? `.${p}` : p;
  return out;
}

export function getAt(root: unknown, path: FormPath): unknown {
  let cur = root;
  for (const p of path) {
    if (typeof p === 'number') cur = Array.isArray(cur) ? cur[p] : undefined;
    else cur = isObject(cur) ? cur[p] : undefined;
  }
  return cur;
}

/**
 * A copy of `root` with `path` set to `value`; `undefined` removes the key
 * (an object field) or the element (an array index). Only the containers on
 * the path are copied, so everything else, unknown fields included, is kept.
 */
export function setAt(root: unknown, path: FormPath, value: unknown): Json {
  if (path.length === 0) return value as Json;
  const [head, ...rest] = path;
  if (typeof head === 'number') {
    const list = Array.isArray(root) ? [...root] : [];
    const next = rest.length ? setAt(list[head], rest, value) : (value as Json);
    if (next === undefined) list.splice(head, 1);
    else list[head] = next;
    return list;
  }
  const obj: JsonObject = isObject(root) ? { ...root } : {};
  const next = rest.length ? setAt(obj[head!], rest, value) : (value as Json);
  if (next === undefined) delete obj[head!];
  else obj[head!] = next;
  return obj;
}

/** Moves the item at `from` to `to` in the list at `path`. Out-of-range moves change nothing. */
export function moveAt(root: unknown, path: FormPath, from: number, to: number): Json {
  const list = getAt(root, path);
  if (!Array.isArray(list) || from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return root as Json;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return setAt(root, path, next);
}

/** Inserts `value` at the end of the list at `path` (creating the list if needed). */
export function appendAt(root: unknown, path: FormPath, value: Json): Json {
  const list = getAt(root, path);
  return setAt(root, path, [...(Array.isArray(list) ? list : []), value]);
}

/** Removes the item at `index` of the list at `path`. */
export const removeAt = (root: unknown, path: FormPath, index: number): Json => setAt(root, [...path, index], undefined);

// ---------------------------------------------------------------------------
// Text <-> definition
// ---------------------------------------------------------------------------

/** The JSON tab's text for a definition. Parsing it gives back an equal value. */
export const definitionText = (def: unknown): string => JSON.stringify(def, null, 2);

export type ParsedText = { ok: true; value: Json } | { ok: false; error: string };

export function parseDefinitionText(text: string): ParsedText {
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch (e) {
    return { ok: false, error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** A blank definition to start from in the form. */
export function blankDefinition(): JsonObject {
  return { id: '', name: '', description: '', version: 1, parameters: [], steps: [], completionCriteria: [] };
}

// ---------------------------------------------------------------------------
// Values typed into the form
// ---------------------------------------------------------------------------

/**
 * A number field: empty removes the key, a number is stored as a number, and
 * anything else is stored as typed so the validator reports it (nothing is
 * silently changed or dropped).
 */
export function numberInput(text: string): Json | undefined {
  const t = text.trim();
  if (!t) return undefined;
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : text;
}

/** An optional text field: empty removes the key. */
export const optionalText = (text: string): string | undefined => (text === '' ? undefined : text);

/** A field value as shown in an input. */
export const shown = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));

/** A parameter default typed into the form, converted for its type. */
export function defaultInput(type: unknown, text: string): Json | undefined {
  if (text === '') return undefined;
  if (type === 'number') return numberInput(text);
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : text;
  return text;
}

/** Sets one budget limit; removes the budget when no limit is left. */
export function setBudgetField(def: unknown, field: 'maxActions' | 'maxPages' | 'maxMinutes', text: string): Json {
  const next = setAt(def, ['budget', field], numberInput(text));
  const b = getAt(next, ['budget']);
  return isObject(b) && Object.keys(b).length === 0 ? setAt(next, ['budget'], undefined) : next;
}

/** Sets an optional list (allowedDomains, domainProfiles, else); an empty list removes it. */
export function setOptionalList(def: unknown, path: FormPath, list: Json[]): Json {
  return setAt(def, path, list.length ? list : undefined);
}

// ---------------------------------------------------------------------------
// Known fields (anything else is shown read-only and preserved)
// ---------------------------------------------------------------------------

export const DEFINITION_FIELDS = ['schemaVersion', 'id', 'name', 'description', 'version', 'parameters', 'steps', 'completionCriteria', 'allowedDomains', 'budget', 'domainProfiles'] as const;
export const PARAMETER_FIELDS = ['name', 'type', 'required', 'description', 'default'] as const;
export const PARAMETER_TYPES = ['string', 'number', 'boolean', 'url', 'spreadsheet', 'column'] as const;
export const BUDGET_FIELDS = ['maxActions', 'maxPages', 'maxMinutes'] as const;
export const PROFILE_FIELDS = ['domain', 'mode'] as const;
export const PROFILE_MODES = ['read_only', 'approve_changes'] as const;
export const RETRY_FIELDS = ['maxAttempts', 'backoffMs', 'retryOn'] as const;
export const TARGET_FIELDS = ['role', 'name', 'text', 'label', 'placeholder', 'selector', 'exact', 'nth'] as const;
export const TARGET_TEXT_FIELDS = ['role', 'name', 'text', 'label', 'placeholder', 'selector'] as const;

export type StepKind = WorkflowStep['type'];
export const STEP_KINDS: readonly StepKind[] = ['action', 'agent', 'if', 'forEach', 'pauseForUser'];
export const STEP_FIELDS: Record<StepKind, readonly string[]> = {
  action: ['id', 'type', 'action', 'idempotent', 'retry', 'checkpoint', 'require', 'expect'],
  agent: ['id', 'type', 'instruction', 'retry', 'checkpoint'],
  if: ['id', 'type', 'condition', 'then', 'else'],
  forEach: ['id', 'type', 'items', 'as', 'body'],
  pauseForUser: ['id', 'type', 'message'],
};

/** Field kinds of an action's own fields, in the order the form shows them. */
export type ActionFieldKind = 'url' | 'text' | 'longText' | 'int' | 'bool' | 'target' | 'optionalTarget' | 'condition' | 'direction' | 'format';
export const ACTION_FIELDS: Record<ActionType, readonly (readonly [string, ActionFieldKind])[]> = {
  navigate: [['url', 'url']],
  openTab: [['url', 'url'], ['active', 'bool']],
  back: [],
  forward: [],
  reload: [],
  closeTab: [],
  switchTab: [],
  listTabs: [],
  inspectPage: [['maxLinks', 'int'], ['maxTextLength', 'int']],
  snapshot: [['viewportOnly', 'bool'], ['maxElements', 'int']],
  click: [['target', 'target']],
  // Shown so an existing definition can be read; the validator refuses it in a workflow.
  clickAt: [],
  type: [['target', 'target'], ['text', 'longText'], ['clear', 'bool'], ['pressEnter', 'bool']],
  pressKey: [['key', 'text'], ['target', 'optionalTarget']],
  scroll: [['direction', 'direction'], ['amount', 'int'], ['target', 'optionalTarget']],
  select: [['target', 'target'], ['value', 'text']],
  check: [['target', 'target'], ['checked', 'bool']],
  extractText: [['target', 'optionalTarget'], ['maxLength', 'int']],
  waitFor: [['condition', 'condition']],
  screenshot: [['format', 'format'], ['quality', 'int']],
};
/** Action types offered for new or changed action steps (clickAt can never be stored). */
export const ACTION_TYPES = (Object.keys(ACTION_FIELDS) as ActionType[]).filter((t) => t !== 'clickAt');
/** Fields every action may have; `tabId` is known but refused by the validator. */
export const ACTION_COMMON_FIELDS = ['type', 'timeoutMs', 'tabId'] as const;
export const actionFields = (type: unknown): readonly string[] => [...ACTION_COMMON_FIELDS, ...(typeof type === 'string' && Object.hasOwn(ACTION_FIELDS, type) ? ACTION_FIELDS[type as ActionType].map(([f]) => f) : [])];

export const WAIT_KINDS = ['selector', 'text', 'urlIncludes', 'loadComplete', 'idle'] as const;
export const WAIT_FIELDS: Record<(typeof WAIT_KINDS)[number], readonly string[]> = {
  selector: ['kind', 'selector', 'state'],
  text: ['kind', 'text'],
  urlIncludes: ['kind', 'value'],
  loadComplete: ['kind'],
  idle: ['kind', 'quietMs'],
};
export const waitFields = (kind: unknown): readonly string[] => (typeof kind === 'string' && Object.hasOwn(WAIT_FIELDS, kind) ? WAIT_FIELDS[kind as (typeof WAIT_KINDS)[number]] : ['kind']);

/** Keys of `obj` the form has no field for; they are shown read-only and kept as they are. */
export function unknownFields(obj: unknown, known: readonly string[]): [string, Json][] {
  return isObject(obj) ? Object.entries(obj).filter(([k]) => !known.includes(k)) : [];
}

/** Every field name that belongs to some action type (used when the type changes). */
const ALL_ACTION_FIELDS: ReadonlySet<string> = new Set([...ACTION_COMMON_FIELDS, ...Object.values(ACTION_FIELDS).flatMap((fs) => fs.map(([f]) => f))]);

/** Fields a new action of `type` needs to start with (empty, for the person to fill in). */
function requiredActionFields(type: ActionType): JsonObject {
  switch (type) {
    case 'navigate':
    case 'openTab':
      return { url: '' };
    case 'click':
      return { target: {} };
    case 'type':
      return { target: {}, text: '' };
    case 'pressKey':
      return { key: '' };
    case 'select':
      return { target: {}, value: '' };
    case 'check':
      return { target: {}, checked: true };
    case 'waitFor':
      return { condition: { kind: 'loadComplete' } };
    default:
      return {};
  }
}

/**
 * Changes an action's type. Fields the new type also has are kept, as are
 * fields that belong to no action type (unknown fields are never dropped);
 * fields only the old type had are removed, since they would be invalid.
 */
export function changeActionType(action: unknown, type: ActionType): JsonObject {
  const old = isObject(action) ? action : {};
  const keep = new Set(actionFields(type));
  const out: JsonObject = { type };
  for (const [k, v] of Object.entries(old)) if (k !== 'type' && (keep.has(k) || !ALL_ACTION_FIELDS.has(k))) out[k] = v;
  for (const [k, v] of Object.entries(requiredActionFields(type))) if (!(k in out)) out[k] = v;
  return out;
}

/** Changes a wait condition's kind, keeping the fields the new kind also has and any unknown ones. */
export function changeWaitKind(condition: unknown, kind: (typeof WAIT_KINDS)[number]): JsonObject {
  const old = isObject(condition) ? condition : {};
  const all = new Set(Object.values(WAIT_FIELDS).flat());
  const keep = new Set(WAIT_FIELDS[kind]);
  const out: JsonObject = { kind };
  for (const [k, v] of Object.entries(old)) if (k !== 'kind' && (keep.has(k) || !all.has(k))) out[k] = v;
  if (kind === 'selector' && !('selector' in out)) out.selector = '';
  if (kind === 'text' && !('text' in out)) out.text = '';
  if (kind === 'urlIncludes' && !('value' in out)) out.value = '';
  return out;
}

// ---------------------------------------------------------------------------
// New steps and parameters
// ---------------------------------------------------------------------------

/** Every step id used anywhere in the definition (nested steps included). */
export function stepIds(def: unknown): Set<string> {
  const ids = new Set<string>();
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!isObject(s)) continue;
      if (typeof s.id === 'string') ids.add(s.id);
      walk(s.then);
      walk(s.else);
      walk(s.body);
    }
  };
  walk(getAt(def, ['steps']));
  return ids;
}

export function uniqueName(prefix: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) if (!taken.has(`${prefix}${n}`)) return `${prefix}${n}`;
}

/** A new step of `kind` with an id no other step uses; its empty fields are for the person to fill in. */
export function newStep(kind: StepKind, def: unknown): JsonObject {
  const id = uniqueName(kind === 'pauseForUser' ? 'pause' : kind === 'forEach' ? 'each' : kind, stepIds(def));
  switch (kind) {
    case 'action':
      return { id, type: 'action', action: { type: 'navigate', url: '' }, idempotent: true };
    case 'agent':
      return { id, type: 'agent', instruction: '' };
    case 'if':
      return { id, type: 'if', condition: '', then: [] };
    case 'forEach': {
      const first = (getAt(def, ['parameters']) as unknown[] | undefined)?.find(isObject);
      return { id, type: 'forEach', items: typeof first?.name === 'string' ? first.name : '', as: 'item', body: [] };
    }
    case 'pauseForUser':
      return { id, type: 'pauseForUser', message: '' };
  }
}

export function newParameter(def: unknown): JsonObject {
  const list = getAt(def, ['parameters']);
  const taken = new Set((Array.isArray(list) ? list : []).map((p) => (isObject(p) && typeof p.name === 'string' ? p.name : '')));
  return { name: uniqueName('param', taken), type: 'string', required: true };
}

/** The format version, for display. */
export const formatVersion = (def: unknown): number => {
  const v = getAt(def, ['schemaVersion']);
  return typeof v === 'number' ? v : WORKFLOW_SCHEMA_VERSION;
};

// ---------------------------------------------------------------------------
// Validation problems by place
// ---------------------------------------------------------------------------

export interface Problem {
  path: string;
  message: string;
}

/** Problems reported exactly at `path`. */
export const problemsAt = (problems: readonly Problem[], path: FormPath): Problem[] => {
  const p = pathText(path);
  return problems.filter((x) => x.path === p);
};

/** Problems at `path` or inside it. */
export const problemsUnder = (problems: readonly Problem[], path: FormPath): Problem[] => {
  const p = pathText(path);
  return problems.filter((x) => x.path === p || x.path.startsWith(`${p}.`) || x.path.startsWith(`${p}[`));
};

/** A DOM id for the problems shown at `path`. */
export const problemId = (path: FormPath): string => `wf-problem-${pathText(path).replace(/[^A-Za-z0-9_-]/g, '_') || 'root'}`;

// ---------------------------------------------------------------------------
// Editor state: the Form and JSON tabs over one definition
// ---------------------------------------------------------------------------

export type EditorMode = 'form' | 'json';

export interface EditorState {
  mode: EditorMode;
  /** The definition being edited: what the form shows and what Publish sends. */
  draft: Json;
  /** The JSON tab's text. Equal to `definitionText(draft)` unless the person is typing in it. */
  text: string;
  /** Set while the JSON tab's text does not parse; the draft then keeps its last parsed value. */
  textError?: string;
}

export function editorFor(def: unknown, mode: EditorMode = 'form'): EditorState {
  const draft = JSON.parse(JSON.stringify(def ?? blankDefinition())) as Json;
  return { mode, draft, text: definitionText(draft) };
}

/** Typing in the JSON tab: the draft follows whenever the text parses. */
export function editText(s: EditorState, text: string): EditorState {
  const p = parseDefinitionText(text);
  return p.ok ? { mode: s.mode, draft: p.value, text } : { mode: s.mode, draft: s.draft, text, textError: p.error };
}

/** An edit made in the form. */
export function editDraft(s: EditorState, draft: Json): EditorState {
  return { mode: s.mode, draft, text: definitionText(draft) };
}

/**
 * Switching tabs. Form → JSON shows the draft as text; JSON → Form is refused
 * (the state is returned with `textError`) while the text does not parse or
 * is not a JSON object, so nothing typed is lost.
 */
export function switchMode(s: EditorState, mode: EditorMode): EditorState {
  if (mode === s.mode) return s;
  if (mode === 'json') return { mode, draft: s.draft, text: definitionText(s.draft) };
  const p = parseDefinitionText(s.text);
  if (!p.ok) return { ...s, textError: p.error };
  if (!isObject(p.value)) return { ...s, textError: 'The form edits a JSON object ({ … }); fix the text first.' };
  return { mode, draft: p.value, text: s.text };
}
