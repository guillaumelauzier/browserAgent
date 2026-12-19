/** M5 phase 5.3 form editor: mapping between the form and the definition, and lossless round trips. Synthetic data only. */
import { describe, expect, it } from 'vitest';
import type { AgentLogEntry, RecordedAction, TaskRecord } from '../../src/agent/types';
import { draftFromTask } from '../../src/workflows/authoring';
import { WORKFLOW_EXAMPLES } from '../../src/workflows/examples';
import {
  appendAt,
  blankDefinition,
  changeActionType,
  changeWaitKind,
  defaultInput,
  definitionText,
  editDraft,
  editorFor,
  editText,
  getAt,
  moveAt,
  newParameter,
  newStep,
  numberInput,
  pathText,
  problemsAt,
  problemsUnder,
  removeAt,
  setAt,
  setBudgetField,
  setOptionalList,
  stepIds,
  STEP_KINDS,
  switchMode,
  unknownFields,
  type Json,
} from '../../src/workflows/form';
import { validateWorkflowDefinition } from '../../src/workflows/schema';

function task(recorded: RecordedAction[]): TaskRecord {
  const log: AgentLogEntry[] = recorded.map((r, i) => ({ at: i, kind: 'result', text: 'OK', outcome: { success: true, verification: 'verified' }, recorded: r }));
  return { id: 'task_form', instruction: 'Fill the Synthetic example form', status: 'completed', mode: 'autonomous', variables: {}, completed: [], log, stats: { actions: recorded.length, verified: 0, unverified: 0, failed: 0, modelCalls: 1 }, createdAt: 0, updatedAt: 0 };
}

const DRAFTS = [
  draftFromTask(task([{ action: { type: 'navigate', url: 'https://form.example/' } }, { action: { type: 'type', target: { role: 'textbox', name: 'Name' }, text: '' }, host: 'form.example' }, { action: { type: 'click', target: { role: 'button', name: 'Send' } }, host: 'form.example' }]), new Set(), Date.UTC(2026, 0, 1)).definition,
  draftFromTask(task([{ action: { type: 'reload' }, host: 'form.example' }, { action: { type: 'extractText', target: { selector: 'h1' } }, host: 'form.example' }]), new Set(), Date.UTC(2026, 0, 1)).definition,
];
const ALL: [string, unknown][] = [...WORKFLOW_EXAMPLES.map((e) => [e.label, e.definition] as [string, unknown]), ...DRAFTS.map((d, i) => [`draft ${i + 1}`, d] as [string, unknown])];

describe('form paths', () => {
  it('uses the validator path notation', () => {
    expect(pathText(['steps', 2, 'then', 0, 'action', 'url'])).toBe('steps[2].then[0].action.url');
    expect(pathText([])).toBe('');
    const problems = [{ path: 'steps[0].id', message: 'a' }, { path: 'steps[0].action.url', message: 'b' }, { path: 'steps[10]', message: 'c' }];
    expect(problemsAt(problems, ['steps', 0, 'id']).map((p) => p.message)).toEqual(['a']);
    expect(problemsUnder(problems, ['steps', 0]).map((p) => p.message)).toEqual(['a', 'b']);
  });

  it('sets, removes, appends and moves without touching anything else', () => {
    const def = { id: 'x', future: { kept: true }, steps: [{ id: 'a', extra: 1 }, { id: 'b' }, { id: 'c' }] } as unknown as Json;
    const named = setAt(def, ['steps', 0, 'id'], 'z');
    expect(named).toEqual({ id: 'x', future: { kept: true }, steps: [{ id: 'z', extra: 1 }, { id: 'b' }, { id: 'c' }] });
    expect(def).toEqual({ id: 'x', future: { kept: true }, steps: [{ id: 'a', extra: 1 }, { id: 'b' }, { id: 'c' }] }); // immutable
    expect(getAt(moveAt(def, ['steps'], 0, 2), ['steps'])).toEqual([{ id: 'b' }, { id: 'c' }, { id: 'a', extra: 1 }]);
    expect(moveAt(def, ['steps'], 0, -1)).toBe(def);
    expect(moveAt(def, ['steps'], 2, 3)).toBe(def);
    expect(getAt(removeAt(def, ['steps'], 1), ['steps'])).toEqual([{ id: 'a', extra: 1 }, { id: 'c' }]);
    expect(getAt(appendAt(def, ['completionCriteria'], 'done'), ['completionCriteria'])).toEqual(['done']);
    expect(setAt(def, ['future'], undefined)).not.toHaveProperty('future');
  });

  it('converts typed values without hiding mistakes', () => {
    expect(numberInput('')).toBeUndefined();
    expect(numberInput(' 12 ')).toBe(12);
    expect(numberInput('12x')).toBe('12x'); // kept for the validator to report
    expect(defaultInput('number', '3.5')).toBe(3.5);
    expect(defaultInput('boolean', 'false')).toBe(false);
    expect(defaultInput('url', '')).toBeUndefined();
    expect(defaultInput('string', '{{x}}')).toBe('{{x}}');
  });

  it('keeps the budget and optional lists absent when empty', () => {
    let def: Json = blankDefinition();
    def = setBudgetField(def, 'maxActions', '5');
    expect(getAt(def, ['budget'])).toEqual({ maxActions: 5 });
    def = setBudgetField(def, 'maxActions', '');
    expect(def).not.toHaveProperty('budget');
    expect(setOptionalList(blankDefinition(), ['allowedDomains'], [])).not.toHaveProperty('allowedDomains');
    expect(getAt(setOptionalList(blankDefinition(), ['allowedDomains'], ['example.com']), ['allowedDomains'])).toEqual(['example.com']);
  });
});

describe('new items', () => {
  it('gives every new step and parameter a name nothing else uses', () => {
    const def = WORKFLOW_EXAMPLES[2]!.definition; // nested ids
    expect([...stepIds(def)].sort()).toEqual(['each', 'heading', 'open']);
    for (const k of STEP_KINDS) expect(stepIds(def).has(String(newStep(k, def).id))).toBe(false);
    expect(newStep('forEach', def)).toMatchObject({ type: 'forEach', items: 'pages', as: 'item', body: [] });
    expect(newParameter({ parameters: [{ name: 'param1' }] })).toEqual({ name: 'param2', type: 'string', required: true });
  });

  it('a filled-in new step of every kind passes the validator', () => {
    let def: Json = { ...blankDefinition(), id: 'form-new', name: 'New', parameters: [{ name: 'pages', type: 'string', required: true }] };
    const fill: Record<string, Record<string, Json>> = {
      action: { action: { type: 'navigate', url: 'https://example.com/' } },
      agent: { instruction: 'Read the page.' },
      if: { condition: 'Is there a heading?', then: [{ id: 'inner', type: 'pauseForUser', message: 'Check it.' }] },
      forEach: { body: [{ id: 'each_open', type: 'action', action: { type: 'navigate', url: '{{item}}' }, idempotent: true }] },
      pauseForUser: { message: 'Continue when ready.' },
    };
    for (const k of STEP_KINDS) def = appendAt(def, ['steps'], { ...newStep(k, def), ...fill[k] });
    def = setAt(def, ['completionCriteria'], ['Done.']);
    expect(validateWorkflowDefinition(def)).toMatchObject({ ok: true });
  });

  it('a blank definition and an unfilled step are reported by the validator, not hidden', () => {
    const v = validateWorkflowDefinition(appendAt(blankDefinition(), ['steps'], newStep('action', blankDefinition())));
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.map((e) => e.path)).toEqual(expect.arrayContaining(['id', 'name', 'steps[0].action.url']));
  });
});

describe('changing kinds', () => {
  it('keeps shared and unknown action fields, drops only the old type\'s own fields', () => {
    const typed = { type: 'type', target: { role: 'textbox', name: 'Name' }, text: '{{name}}', clear: false, timeoutMs: 500, futureField: 'kept' };
    expect(changeActionType(typed, 'click')).toEqual({ type: 'click', target: { role: 'textbox', name: 'Name' }, timeoutMs: 500, futureField: 'kept' });
    expect(changeActionType({ type: 'click', target: { role: 'link' } }, 'navigate')).toEqual({ type: 'navigate', url: '' });
    expect(changeActionType({ type: 'navigate', url: 'https://example.com/' }, 'openTab')).toEqual({ type: 'openTab', url: 'https://example.com/' });
    expect(changeActionType(undefined, 'waitFor')).toEqual({ type: 'waitFor', condition: { kind: 'loadComplete' } });
    expect(changeWaitKind({ kind: 'selector', selector: '#x', state: 'visible', other: 1 }, 'idle')).toEqual({ kind: 'idle', other: 1 });
    expect(changeWaitKind({ kind: 'idle' }, 'text')).toEqual({ kind: 'text', text: '' });
  });
});

describe('Form and JSON tabs', () => {
  it.each(ALL)('%s round-trips losslessly through both tabs and passes the validator', (_label, def) => {
    expect(validateWorkflowDefinition(def)).toMatchObject({ ok: true });
    const s = editorFor(def);
    expect(s.mode).toBe('form');
    expect(s.draft).toEqual(def);
    const json = switchMode(s, 'json');
    expect(JSON.parse(json.text)).toEqual(def);
    const back = switchMode(json, 'form');
    expect(back.mode).toBe('form');
    expect(back.draft).toEqual(def);
    expect(definitionText(back.draft)).toBe(definitionText(def));
  });

  it('keeps unknown and advanced fields through edits in either tab', () => {
    const def = { ...WORKFLOW_EXAMPLES[0]!.definition, xFuture: { a: 1 }, steps: [{ ...WORKFLOW_EXAMPLES[0]!.definition.steps[0]!, note: 'kept' }] } as unknown as Json;
    let s = editorFor(def);
    s = editDraft(s, setAt(s.draft, ['name'], 'Renamed'));
    s = switchMode(s, 'json');
    expect(JSON.parse(s.text)).toMatchObject({ name: 'Renamed', xFuture: { a: 1 }, steps: [{ note: 'kept' }] });
    s = editText(s, s.text.replace('"Renamed"', '"Renamed again"'));
    s = switchMode(s, 'form');
    expect(s.draft).toMatchObject({ name: 'Renamed again', xFuture: { a: 1 }, steps: [{ note: 'kept' }] });
    expect(unknownFields(s.draft, ['id', 'name', 'description', 'version', 'parameters', 'steps', 'completionCriteria', 'allowedDomains', 'budget', 'domainProfiles'])).toEqual([['xFuture', { a: 1 }]]);
    // The validator still reports the unknown fields: they are kept, never silently published.
    const v = validateWorkflowDefinition(s.draft);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.map((e) => e.path)).toEqual(['xFuture', 'steps[0].note']);
  });

  it('refuses to leave the JSON tab while its text does not parse, keeping the text', () => {
    let s = switchMode(editorFor(WORKFLOW_EXAMPLES[1]!.definition), 'json');
    s = editText(s, '{ not json');
    expect(s.textError).toMatch(/Not valid JSON/);
    expect(s.draft).toEqual(WORKFLOW_EXAMPLES[1]!.definition); // last parsed value
    const stay = switchMode(s, 'form');
    expect(stay.mode).toBe('json');
    expect(stay.text).toBe('{ not json');
    const arr = switchMode(editText(s, '[1, 2]'), 'form');
    expect(arr.mode).toBe('json');
    expect(arr.textError).toMatch(/JSON object/);
    const fixed = switchMode(editText(s, '{"id":"ok"}'), 'form');
    expect(fixed).toMatchObject({ mode: 'form', draft: { id: 'ok' } });
    expect(fixed.textError).toBeUndefined();
  });
});
