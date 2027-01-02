import { INSPECT_PARTS, type BrowserAction, type ElementTarget, type InspectPart, type ScrollDirection } from '../../shared/types/actions';
import type { AgentDecision, ToolCall, ToolDefinition, ToolNeed } from '../types';
import { REF_PATTERN } from '../../browser/frames/frameRefs';

/**
 * Tools the model may call while executing a step. Each call is validated
 * here; the model never produces a BrowserAction directly. Element targets
 * are refs from the current snapshot (preferred) or semantic targets.
 */

const str = (description: string) => ({ type: 'string', description });
// Short on purpose (PERF-05): they are repeated in most tool schemas, which are resent with every decision.
const REASON = str('Why, in one short sentence.');
const REF = str('Ref from CURRENT PAGE ("e12"; "f3:e4" in a frame).');

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}

export const ACTION_TOOLS: ToolDefinition[] = [
  tool('click', 'Click an element.', { ref: REF, reason: REASON }, ['ref']),
  tool(
    'type_text',
    'Type text into a field. Replaces the existing value unless clear=false.',
    { ref: REF, text: str('Text to type.'), clear: { type: 'boolean' }, press_enter: { type: 'boolean', description: 'Press Enter afterwards (may submit a form).' }, reason: REASON },
    ['ref', 'text'],
  ),
  tool('press_key', 'Press a key (Enter, Tab, Escape, ArrowDown, ...) on an element or the focused element.', { key: str('Key name.'), ref: REF, reason: REASON }, ['key']),
  tool(
    'scroll',
    'Scroll the page, to ref, or with ref and direction its list.',
    { direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom', 'left', 'right'] }, ref: REF, reason: REASON },
  ),
  tool('select_option', 'Choose an option in a native <select>.', { ref: REF, value: str('Option value or visible label.'), reason: REASON }, ['ref', 'value']),
  tool('set_checked', 'Check or uncheck a checkbox, radio or switch.', { ref: REF, checked: { type: 'boolean' }, reason: REASON }, ['ref', 'checked']),
  tool('navigate', 'Open a URL in the current tab. Never a LinkedIn (manual-only) address: give the user that link instead.', { url: str('Absolute http(s) URL or domain.'), reason: REASON }, ['url']),
  tool('go_back', 'Go back one page in the current tab.', { reason: REASON }),
  tool('open_tab', 'Open a URL in a new tab, which becomes the working tab. Never a LinkedIn (manual-only) address: give the user that link instead.', { url: str('Absolute http(s) URL or domain.'), reason: REASON }, ['url']),
  tool('switch_tab', 'Make another tab the working tab.', { tab_id: { type: 'integer' }, reason: REASON }, ['tab_id']),
  tool('close_tab', 'Close a tab this task opened (default: the working tab). Asks the user for approval.', { tab_id: { type: 'integer' }, reason: REASON }),
  tool('list_tabs', 'List the tabs this task may use (Chrome tab and window IDs, address, title). Pass tab_id to list only that tab.', { tab_id: { type: 'integer' }, reason: REASON }),
  tool(
    'inspect_page',
    'Read the current page without changing it: address, title, metadata (description, canonical, Open Graph), headings, link labels with their destinations, and optionally the visible text. One call answers most questions about the page.',
    {
      include: { type: 'array', items: { type: 'string', enum: ['meta', 'headings', 'links', 'text'] }, description: 'Parts to read (default: meta, headings, links). Add "text" for the visible text.' },
      reason: REASON,
    },
  ),
  tool('extract_text', 'Read the visible text of the page or of one element.', { ref: REF, max_length: { type: 'integer' }, reason: REASON }),
  tool('wait_for_text', 'Wait until some text appears on the page.', { text: str('Text to wait for.'), timeout_ms: { type: 'integer' }, reason: REASON }, ['text']),
];

/** extract_text for a read-only task: the whole page's visible text, with no element ref to go stale; a frame ref only reaches an embedded frame (#144). */
const READ_ONLY_EXTRACT_TOOL: ToolDefinition = tool('extract_text', 'Read the visible text of the whole page. Leave ref out, except for text inside an embedded frame: then give a ref of that frame (like f3:e12).', {
  ref: str('Only for an embedded frame: a ref inside it (f3:e12).'),
  max_length: { type: 'integer' },
  reason: REASON,
});

/** Offered only when the user allowed screenshots and the model accepts images. */
export const LOOK_TOOL: ToolDefinition = tool(
  'look_at_page',
  'See a screenshot of the visible part of the page, with each element from the snapshot boxed and labelled with its ref. Use it when the element list is not enough: icons without names, canvas or image content, visual layout. Sensitive fields are blacked out.',
  { reason: REASON },
);

/**
 * Offered only in a decision that has a screenshot attached, in act steps.
 * Coordinates are pixels of that screenshot. Every point click needs the
 * user's approval, so it is the last resort after refs.
 */
export const CLICK_AT_TOOL: ToolDefinition = tool(
  'click_at',
  'Click a point on the screenshot attached to this message, in its pixels (x from the left, y from the top). Only for things that have no ref (canvas, image maps, unlabelled drawings): use click with a ref whenever the target is marked. The user must approve every point click. Points inside blacked-out areas are refused.',
  {
    x: { type: 'integer', description: 'Pixels from the left edge of the screenshot.' },
    y: { type: 'integer', description: 'Pixels from the top edge of the screenshot.' },
    description: str('What is at that point, as you see it (shown to the user who approves the click).'),
    reason: REASON,
  },
  ['x', 'y', 'description'],
);

/**
 * Offered in act steps only when the user turned on local OCR (#3). The text
 * is found on a screenshot read by the OCR engine bundled in the extension;
 * the image is not sent to the model or anywhere else. The target still goes
 * through the DOM-first resolver, and a click on a position asks the user.
 */
export const CLICK_TEXT_TOOL: ToolDefinition = tool(
  'click_text',
  'Click visible text that has no ref (text drawn in an image, canvas or video), found by OCR on this device. The screenshot is not sent anywhere. Use click with a ref whenever the text is in CURRENT PAGE. If the text appears more than once or is hard to read, it is refused: ask the user. The user approves every click on a position.',
  { text: str('The exact text to click, as it appears on screen (1–200 characters).'), reason: REASON },
  ['text'],
);

/**
 * Offered in act steps only to a coordinator task, with `agent.delegation.enabled`
 * on (M10 gate 4, ADR-014). Roles, grants, budgets and limits are set by code;
 * the helper's actions still go through the same policy and approvals.
 */
export const DELEGATE_TOOL: ToolDefinition = tool(
  'delegate_task',
  'Hand a subtask to a helper task and wait for it. You coordinate: you may read pages yourself, but any click, typing or other page change must be delegated to a "writer" helper. A "reader" helper only reads. Its result reaches you (in VALUES) only if it is verified.',
  {
    role: { type: 'string', enum: ['reader', 'writer'], description: 'reader: read-only; writer: may change the page (every change still needs the usual approvals).' },
    instruction: str('What the helper should do, as a complete, self-contained instruction (max 2000 characters).'),
    required: { type: 'boolean', description: 'true when your step cannot continue without this result (a failed required reader fails your task).' },
    reason: REASON,
  },
  ['role', 'instruction'],
);

const FROM_SCREENSHOT = {
  type: 'boolean',
  description: 'true only when your evidence is what you see in the screenshot attached to this message (a visual check). It is logged as your reading of the image.',
};

const READ_ONLY_TOOL_NAMES = new Set(['scroll', 'inspect_page', 'extract_text', 'wait_for_text', 'list_tabs']);

/** Browser actions a read-only task may perform (#144): none of them clicks, types, submits or navigates. */
export const READ_ONLY_ACTION_TYPES: ReadonlySet<BrowserAction['type']> = new Set(['inspectPage', 'extractText', 'scroll', 'waitFor', 'listTabs', 'snapshot', 'screenshot']);

export const CONTROL_TOOLS: ToolDefinition[] = [
  tool(
    'remember',
    'Store a value for later steps (e.g. a list of URLs to loop over, an extracted email). Use JSON values.',
    { key: str('Variable name (letters, digits, underscore).'), value: { description: 'Any JSON value.' } },
    ['key', 'value'],
  ),
  tool(
    'step_done',
    'Declare the current step complete. Cite concrete evidence from the page or action results.',
    { evidence: str('What you observed that proves the step is done.'), from_screenshot: FROM_SCREENSHOT },
    ['evidence'],
  ),
  tool('ask_user', 'Pause and ask the user a question (missing information, a login or CAPTCHA, a judgement call).', { question: str('A clear question for the user.') }, ['question']),
  tool('give_up', 'Stop working on this step because it cannot be completed.', { reason: str('Why it cannot be completed.') }, ['reason']),
];

export const CONDITION_TOOL: ToolDefinition = tool(
  'evaluate_condition',
  'Report whether the condition holds, with evidence.',
  { result: { type: 'boolean' }, evidence: str('What you observed.'), from_screenshot: FROM_SCREENSHOT },
  ['result', 'evidence'],
);

/**
 * What an act step needs beyond the core tools (PERF-05, #174). Decided in
 * code from the step text by `stepNeeds`, never by the model. Look, point,
 * OCR and delegation tools stay governed by their own consent options.
 */
export type { ToolNeed };

/** Offered in every act step with known needs (besides the control tools). */
const CORE_ACT_TOOLS: readonly string[] = ['click'];

/** Allow-list per need. A tool name outside every list is never offered by pruning. */
export const TOOLS_BY_NEED: Readonly<Record<ToolNeed, readonly string[]>> = {
  form: ['type_text', 'press_key'],
  choice: ['select_option', 'set_checked', 'scroll'],
  navigate: ['scroll', 'navigate', 'go_back', 'wait_for_text'],
  read: ['scroll', 'inspect_page', 'extract_text', 'wait_for_text'],
  tabs: ['open_tab', 'switch_tab', 'close_tab', 'list_tabs'],
};

/** Words in the step text that mean a need. Generous on purpose: a missed need costs a refused call and a retry with every tool. */
const NEED_RULES: readonly [ToolNeed, RegExp][] = [
  ['form', /\b(type|typing|fill|enter|input|write|search|submit|log ?in|sign ?in|field|form|press|key|upload|date|comment|message|reply|post|send|set|edit|change|update|rename|login|password|query)/i],
  ['choice', /\b(select|choose|pick|option|dropdown|menu|check|uncheck|tick|toggle|agree|consent|accept|radio|checkbox|form\b|preference|setting)/i],
  ['navigate', /\b(open|go|visit|navigat|back|url|address|website|site|link|return|reload|refresh|https?:|www\.)/i],
  ['read', /\b(read|scroll|extract|find|look|get|copy|note|remember|record|collect|list|count\b|verify|confirm|price|heading|summar|wait|see|show|capture|compare|whether|which|how many)/i],
  ['tabs', /\b(tabs?|windows?)\b/i],
];

/**
 * The needs of an act step from its text (PERF-05). `undefined` means unknown
 * (no rule matched, e.g. a bare "Click Increment"): the step is offered every
 * tool, as before.
 */
export function stepNeeds(stepText: string): ReadonlySet<ToolNeed> | undefined {
  const needs = new Set<ToolNeed>();
  for (const [need, rule] of NEED_RULES) if (rule.test(stepText)) needs.add(need);
  return needs.size ? needs : undefined;
}

/** Tools offered for a step. Condition steps may only look, not act. */
export function toolsFor(kind: 'act' | 'condition', opts: { vision?: boolean; screenshot?: boolean; ocr?: boolean; delegate?: boolean; readOnly?: boolean; needs?: ReadonlySet<ToolNeed> } = {}): ToolDefinition[] {
  const look = opts.vision ? [LOOK_TOOL] : [];
  if (opts.readOnly) {
    // A read-only task (#144) is never offered a tool that clicks, types, submits or navigates.
    // Reading does not depend on element refs (#144): extract_text reads the whole page, so a re-rendered element cannot fail it.
    const read = ACTION_TOOLS.filter((t) => READ_ONLY_TOOL_NAMES.has(t.name)).map((t) => (t.name === 'extract_text' ? READ_ONLY_EXTRACT_TOOL : t));
    if (kind === 'condition') return [...read, ...look, CONDITION_TOOL, CONTROL_TOOLS.find((t) => t.name === 'ask_user')!];
    // A read-only coordinator may still delegate reading (a writer is refused by the orchestrator).
    return [...read, ...look, ...(opts.delegate ? [DELEGATE_TOOL] : []), ...CONTROL_TOOLS];
  }
  if (kind === 'condition') {
    return [...ACTION_TOOLS.filter((t) => READ_ONLY_TOOL_NAMES.has(t.name)), ...look, CONDITION_TOOL, CONTROL_TOOLS.find((t) => t.name === 'ask_user')!];
  }
  const point = opts.screenshot ? [CLICK_AT_TOOL] : [];
  const text = opts.ocr ? [CLICK_TEXT_TOOL] : [];
  const delegate = opts.delegate ? [DELEGATE_TOOL] : [];
  // Pruning (PERF-05) only removes tools; the fixed ACTION_TOOLS order is kept, so equal sets give byte-identical tool blocks (PERF-06).
  const allowed = opts.needs && new Set([...CORE_ACT_TOOLS, ...[...opts.needs].flatMap((n) => TOOLS_BY_NEED[n])]);
  const actions = allowed ? ACTION_TOOLS.filter((t) => allowed.has(t.name)) : ACTION_TOOLS;
  return [...actions, ...look, ...point, ...text, ...delegate, ...CONTROL_TOOLS];
}

/** Error whose message is fed back to the model so it can correct itself. */
export class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolArgumentError';
  }
}

type Args = Record<string, unknown>;

function reqString(a: Args, k: string, max = 10_000): string {
  const v = a[k];
  if (typeof v !== 'string' || !v.trim()) throw new ToolArgumentError(`"${k}" must be a non-empty string.`);
  if (v.length > max) throw new ToolArgumentError(`"${k}" is too long (max ${max} chars).`);
  return v;
}

function optString(a: Args, k: string): string | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ToolArgumentError(`"${k}" must be a string.`);
  return v;
}

function optBool(a: Args, k: string): boolean | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new ToolArgumentError(`"${k}" must be true or false.`);
  return v;
}

function optInt(a: Args, k: string, min: number, max: number): number | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ToolArgumentError(`"${k}" must be an integer between ${min} and ${max}.`);
  return v;
}

function ref(a: Args, required: true): ElementTarget;
function ref(a: Args, required: false): ElementTarget | undefined;
function ref(a: Args, required: boolean): ElementTarget | undefined {
  const r = required ? reqString(a, 'ref', 20) : optString(a, 'ref');
  if (r === undefined) return undefined;
  if (!REF_PATTERN.test(r.trim())) throw new ToolArgumentError(`"ref" must look like "e12" or "f3:e4" (taken from the snapshot); got "${r}".`);
  return { ref: r.trim() };
}

const DIRECTIONS: ScrollDirection[] = ['up', 'down', 'top', 'bottom', 'left', 'right'];

function parseArgs(raw: string): Args {
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new ToolArgumentError('Arguments are not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ToolArgumentError('Arguments must be a JSON object.');
  return parsed as Args;
}

/** Converts one tool call into a validated decision. Throws ToolArgumentError. */
export function parseDecision(call: ToolCall, allowed: readonly ToolDefinition[]): AgentDecision {
  if (!allowed.some((t) => t.name === call.name)) throw new ToolArgumentError(`Tool "${call.name}" is not available in this step. Available: ${allowed.map((t) => t.name).join(', ')}.`);
  const a = parseArgs(call.arguments);
  const reason = optString(a, 'reason');
  const act = (action: BrowserAction): AgentDecision => (reason ? { kind: 'action', action, reason } : { kind: 'action', action });

  switch (call.name) {
    case 'click':
      return act({ type: 'click', target: ref(a, true) });
    case 'type_text': {
      const clear = optBool(a, 'clear');
      const pressEnter = optBool(a, 'press_enter');
      const text = a.text;
      if (typeof text !== 'string') throw new ToolArgumentError('"text" must be a string.');
      return act({ type: 'type', target: ref(a, true), text, ...(clear !== undefined && { clear }), ...(pressEnter && { pressEnter }) });
    }
    case 'press_key': {
      const target = ref(a, false);
      return act({ type: 'pressKey', key: reqString(a, 'key', 40), ...(target && { target }) });
    }
    case 'scroll': {
      const target = ref(a, false);
      const dir = optString(a, 'direction');
      if (dir && !DIRECTIONS.includes(dir as ScrollDirection)) throw new ToolArgumentError(`"direction" must be one of ${DIRECTIONS.join(', ')}.`);
      return act(target ? { type: 'scroll', target, ...(dir && { direction: dir as ScrollDirection }) } : { type: 'scroll', direction: (dir as ScrollDirection | undefined) ?? 'down' });
    }
    case 'select_option':
      return act({ type: 'select', target: ref(a, true), value: reqString(a, 'value', 500) });
    case 'set_checked': {
      const checked = optBool(a, 'checked');
      if (checked === undefined) throw new ToolArgumentError('"checked" is required.');
      return act({ type: 'check', target: ref(a, true), checked });
    }
    case 'navigate':
      return act({ type: 'navigate', url: reqString(a, 'url', 2048) });
    case 'go_back':
      return act({ type: 'back' });
    case 'open_tab':
      return act({ type: 'openTab', url: reqString(a, 'url', 2048) });
    case 'switch_tab': {
      const id = optInt(a, 'tab_id', 0, Number.MAX_SAFE_INTEGER);
      if (id === undefined) throw new ToolArgumentError('"tab_id" is required.');
      return act({ type: 'switchTab', tabId: id });
    }
    case 'close_tab': {
      const id = optInt(a, 'tab_id', 0, Number.MAX_SAFE_INTEGER);
      return act(id === undefined ? { type: 'closeTab' } : { type: 'closeTab', tabId: id });
    }
    case 'list_tabs': {
      const tabId = optInt(a, 'tab_id', 0, Number.MAX_SAFE_INTEGER);
      return act({ type: 'listTabs', ...(tabId !== undefined && { tabId }) });
    }
    case 'extract_text': {
      const target = ref(a, false);
      const maxLength = optInt(a, 'max_length', 100, 20_000);
      return act({ type: 'extractText', ...(target && { target }), maxLength: maxLength ?? 6_000 });
    }
    case 'inspect_page': {
      const include = a.include;
      if (include !== undefined && include !== null && (!Array.isArray(include) || include.some((x) => !(INSPECT_PARTS as readonly unknown[]).includes(x)))) {
        throw new ToolArgumentError(`"include" must be a list of ${INSPECT_PARTS.join(', ')}.`);
      }
      const parts = Array.isArray(include) && include.length ? [...new Set(include as InspectPart[])] : undefined;
      return act({ type: 'inspectPage', ...(parts && { include: parts }) });
    }
    case 'wait_for_text': {
      const timeoutMs = optInt(a, 'timeout_ms', 500, 30_000);
      return act({ type: 'waitFor', condition: { kind: 'text', text: reqString(a, 'text', 500) }, timeoutMs: timeoutMs ?? 10_000 });
    }
    case 'look_at_page':
      return reason ? { kind: 'look', reason } : { kind: 'look' };
    case 'click_at': {
      const x = optInt(a, 'x', 0, 100_000);
      const y = optInt(a, 'y', 0, 100_000);
      if (x === undefined || y === undefined) throw new ToolArgumentError('"x" and "y" are required (integers, pixels of the screenshot).');
      const description = reqString(a, 'description', 200).trim();
      return { kind: 'point', x, y, description, ...(reason && { reason }) };
    }
    case 'click_text': {
      const text = reqString(a, 'text', 200).trim();
      if (!text) throw new ToolArgumentError('"text" must not be empty.');
      return { kind: 'text_click', text, ...(reason && { reason }) };
    }
    case 'delegate_task': {
      const role = optString(a, 'role');
      if (role !== 'reader' && role !== 'writer') throw new ToolArgumentError('"role" must be "reader" or "writer".');
      const instruction = reqString(a, 'instruction', 2000).trim();
      return { kind: 'delegate', role, instruction, required: optBool(a, 'required') === true, ...(reason && { reason }) };
    }
    case 'remember': {
      const key = reqString(a, 'key', 64);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ToolArgumentError('"key" must use letters, digits and underscores.');
      if (!('value' in a)) throw new ToolArgumentError('"value" is required.');
      if (JSON.stringify(a.value ?? null).length > 50_000) throw new ToolArgumentError('"value" is too large.');
      return { kind: 'remember', key, value: a.value };
    }
    case 'step_done':
      return { kind: 'step_done', evidence: reqString(a, 'evidence', 2000), ...(optBool(a, 'from_screenshot') && { visual: true as const }) };
    case 'evaluate_condition': {
      const result = optBool(a, 'result');
      if (result === undefined) throw new ToolArgumentError('"result" is required.');
      return { kind: 'condition_result', result, evidence: reqString(a, 'evidence', 2000), ...(optBool(a, 'from_screenshot') && { visual: true as const }) };
    }
    case 'ask_user':
      return { kind: 'ask_user', question: reqString(a, 'question', 2000) };
    case 'give_up':
      return { kind: 'give_up', reason: reqString(a, 'reason', 2000) };
    default:
      throw new ToolArgumentError(`Unknown tool "${call.name}".`);
  }
}

/**
 * Whether repeating the action has the same effect as doing it once. Used to
 * decide automatic retries and resume-after-restart behaviour.
 */
export function isIdempotent(action: BrowserAction): boolean {
  switch (action.type) {
    case 'snapshot':
    case 'extractText':
    case 'inspectPage':
    case 'waitFor':
    case 'screenshot':
    case 'listTabs':
    case 'navigate':
    case 'reload':
    case 'scroll':
    case 'select':
    case 'check':
    case 'switchTab':
      return true;
    case 'type':
      return action.clear !== false && !action.pressEnter;
    default:
      return false;
  }
}
