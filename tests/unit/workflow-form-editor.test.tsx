/** M5 phase 5.3 form editor, rendered in jsdom: add, remove, reorder, inline validation and the JSON tab. Synthetic data only. */
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentLogEntry, RecordedAction, TaskRecord } from '../../src/agent/types';
import { WorkflowEditor } from '../../src/ui/components/workflows/WorkflowEditor';
import { draftFromTask } from '../../src/workflows/authoring';
import { WORKFLOW_EXAMPLES } from '../../src/workflows/examples';
import { editorFor, type EditorState } from '../../src/workflows/form';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let state: EditorState;

function Harness({ initial }: { initial: EditorState }) {
  const [s, setS] = useState(initial);
  useEffect(() => {
    state = s;
  }, [s]);
  return <WorkflowEditor state={s} onState={setS} />;
}

function render(def: unknown) {
  act(() => root.render(<Harness initial={editorFor(def)} />));
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const byLabel = (label: string, scope: ParentNode = host): HTMLButtonElement | HTMLSelectElement => {
  const el = scope.querySelector<HTMLButtonElement | HTMLSelectElement>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`No control labelled "${label}"`);
  return el;
};
/** The input of a <label> whose text is `label`, the n-th match within `scope`. */
function field(label: string, scope: ParentNode = host, n = 0): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const labels = [...scope.querySelectorAll('label')].filter((l) => l.textContent === label);
  const l = labels[n];
  const el = (l?.htmlFor ? document.getElementById(l.htmlFor) : l?.querySelector('input, textarea, select')) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
  if (!el) throw new Error(`No field "${label}" (#${n})`);
  return el;
}
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function choose(el: HTMLSelectElement, value: string) {
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const click = (el: HTMLElement) => act(() => el.click());
const tab = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === name)!;
const steps = (): string[] => ((state.draft as { steps: { id: string }[] }).steps ?? []).map((s) => s.id);
const status = () => host.querySelector('[data-testid="wf-form-status"]')!.textContent;

function draftTask(): TaskRecord {
  const rec: RecordedAction[] = [{ action: { type: 'navigate', url: 'https://form.example/' } }, { action: { type: 'type', target: { role: 'textbox', name: 'Name' }, text: '' }, host: 'form.example' }];
  const log: AgentLogEntry[] = rec.map((r, i) => ({ at: i, kind: 'result', text: 'OK', outcome: { success: true, verification: 'verified' }, recorded: r }));
  return { id: 'task_ui', instruction: 'Fill the Synthetic example form', status: 'completed', mode: 'autonomous', variables: {}, completed: [], log, stats: { actions: 2, verified: 0, unverified: 0, failed: 0, modelCalls: 1 }, createdAt: 0, updatedAt: 0 };
}

describe('workflow form editor', () => {
  it.each([...WORKFLOW_EXAMPLES.map((e) => [e.label, e.definition] as const), ['a draft from a task', draftFromTask(draftTask()).definition] as const])('opens %s in the form with every field editable and no problems', (_l, def) => {
    render(def);
    expect(tab('Form').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[data-testid="wf-form"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="wf-other-fields"]')).toBeNull();
    expect(field('Workflow id').value).toBe(def.id);
    expect(field('Name').value).toBe(def.name);
    expect(host.querySelectorAll('[data-testid="wf-step"]').length).toBeGreaterThanOrEqual(def.steps.length);
    expect(status()).toMatch(/No problems found/);
    expect(state.draft).toEqual(def);
  });

  it('adds a step, shows the validator\'s problem on its field (aria-invalid, aria-live count), and clears it when fixed', () => {
    render(WORKFLOW_EXAMPLES[0]!.definition);
    choose(byLabel('Kind of step to add to Steps') as HTMLSelectElement, 'pauseForUser');
    click(byLabel('Add step to Steps'));
    expect(steps()).toEqual(['open', 'heading', 'pause1']);
    expect(host.querySelector('[data-testid="wf-form-announce"]')!.textContent).toBe('Added step pause1 to Steps.');
    expect(status()).toBe('1 problem to fix before publishing.');
    const card = host.querySelector('[data-path="steps[2]"]')!;
    const msg = field('Message for the person', card) as HTMLTextAreaElement;
    expect(msg.getAttribute('aria-invalid')).toBe('true');
    const described = msg.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!.textContent).join(' ');
    expect(described).toContain('Must not be empty');
    expect(described).toContain('presses Continue'); // the hint
    expect(host.querySelector('[data-testid="wf-form-problems"]')!.textContent).toContain('steps[2].message');
    type(msg, 'Check the heading.');
    expect(msg.hasAttribute('aria-invalid')).toBe(false);
    expect(status()).toMatch(/No problems found/);
    expect((state.draft as { steps: unknown[] }).steps[2]).toEqual({ id: 'pause1', type: 'pauseForUser', message: 'Check the heading.' });
  });

  it('removes and reorders steps with buttons, keeping focus on the moved step', async () => {
    render(WORKFLOW_EXAMPLES[1]!.definition);
    expect(steps()).toEqual(['open', 'query', 'submit', 'settle', 'results']);
    const up = byLabel('Move step results up') as HTMLButtonElement;
    up.focus();
    click(up);
    expect(steps()).toEqual(['open', 'query', 'submit', 'results', 'settle']);
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(document.activeElement).toBe(byLabel('Move step results up'));
    expect(host.querySelector('[data-testid="wf-form-announce"]')!.textContent).toBe('Moved step results to position 4 of 5.');
    expect((byLabel('Move step open up') as HTMLButtonElement).disabled).toBe(true);
    click(byLabel('Move step open down'));
    expect(steps()).toEqual(['query', 'open', 'submit', 'results', 'settle']);
    click(byLabel('Remove step submit'));
    expect(steps()).toEqual(['query', 'open', 'results', 'settle']);
    // Reordering leaves step contents untouched.
    expect((state.draft as { steps: unknown[] }).steps[3]).toEqual(WORKFLOW_EXAMPLES[1]!.definition.steps[3]);
  });

  it('edits nested steps, parameters, budget and action fields in place', () => {
    render(WORKFLOW_EXAMPLES[2]!.definition);
    const loop = host.querySelector('[data-path="steps[0]"]')!;
    click(byLabel('Add step to Loop body', loop));
    expect((state.draft as { steps: { body: { id: string }[] }[] }).steps[0]!.body.map((s) => s.id)).toEqual(['open', 'heading', 'action1']);
    const added = host.querySelector('[data-path="steps[0].body[2]"]')!;
    choose(field('Action', added) as HTMLSelectElement, 'extractText');
    expect((state.draft as { steps: { body: unknown[] }[] }).steps[0]!.body[2]).toEqual({ id: 'action1', type: 'action', action: { type: 'extractText' }, idempotent: true });
    click([...added.querySelectorAll('button')].find((b) => b.textContent === 'Describe an element')!);
    type(field('CSS selector', added) as HTMLInputElement, 'h2');
    expect((state.draft as { steps: { body: { action: unknown }[] }[] }).steps[0]!.body[2]!.action).toEqual({ type: 'extractText', target: { selector: 'h2' } });

    type(field('Max actions') as HTMLInputElement, '');
    type(field('Max page loads') as HTMLInputElement, '');
    type(field('Max minutes running') as HTMLInputElement, 'soon');
    expect((state.draft as { budget: unknown }).budget).toEqual({ maxMinutes: 'soon' });
    expect(host.querySelector('[data-testid="wf-form-problems"]')!.textContent).toContain('budget.maxMinutes');
    type(field('Max minutes running') as HTMLInputElement, '');
    expect(state.draft).not.toHaveProperty('budget');

    click([...host.querySelectorAll('button')].find((b) => b.textContent === 'Add parameter')!);
    expect((state.draft as { parameters: unknown[] }).parameters[1]).toEqual({ name: 'param1', type: 'string', required: true });
    const p = host.querySelector('[data-testid="wf-form-parameters"]')!;
    choose(field('Type', p, 1) as HTMLSelectElement, 'number');
    type(field('Default', p, 1) as HTMLInputElement, '3');
    expect((state.draft as { parameters: unknown[] }).parameters[1]).toEqual({ name: 'param1', type: 'number', required: true, default: 3 });
  });

  it('authors prerequisites and expected evidence without JSON and resets repeatability when changing to a click', () => {
    render(WORKFLOW_EXAMPLES[0]!.definition);
    const step = [...host.querySelectorAll('fieldset')].find((fieldset) => fieldset.querySelector('legend')?.textContent?.startsWith('Step 1'))!;
    const container = step ?? host;
    const button = (text: string) => [...container.querySelectorAll('button')].find((element) => element.textContent === text)!;
    click(button('Add prerequisite'));
    type(field('Title contains', container) as HTMLInputElement, 'Before');
    click(button('Add expected result'));
    type(field('Title contains', container, 1) as HTMLInputElement, 'Confirmed');
    choose(field('Action', container) as HTMLSelectElement, 'click');
    expect((state.draft as { steps: unknown[] }).steps[0]).toMatchObject({
      action: { type: 'click' }, idempotent: false, require: [{ kind: 'title', contains: 'Before' }], expect: [{ kind: 'title', contains: 'Confirmed' }],
    });
    click(button('Remove check 1'));
    expect((state.draft as { steps: Record<string, unknown>[] }).steps[0]?.require).toBeUndefined();
  });

  it('shows unknown fields read-only and keeps them through form edits', () => {
    const def = { ...WORKFLOW_EXAMPLES[0]!.definition, xFuture: { synthetic: true } };
    render(def);
    const other = host.querySelector('[data-testid="wf-other-fields"]')!;
    expect(other.textContent).toContain('xFuture');
    expect(other.textContent).toContain('Unknown field.');
    expect(other.querySelector('input, textarea, select')).toBeNull();
    type(field('Name') as HTMLInputElement, 'Renamed');
    expect(state.draft).toMatchObject({ name: 'Renamed', xFuture: { synthetic: true } });
  });

  it('keeps the JSON tab in sync both ways and will not leave it while the text does not parse', () => {
    render(WORKFLOW_EXAMPLES[3]!.definition);
    type(field('Name') as HTMLInputElement, 'Edited in the form');
    click(tab('JSON'));
    const text = byLabel('Workflow definition (JSON)') as unknown as HTMLTextAreaElement;
    expect(JSON.parse(text.value)).toEqual({ ...WORKFLOW_EXAMPLES[3]!.definition, name: 'Edited in the form' });
    type(text, '{ broken');
    click(tab('Form'));
    expect(tab('JSON').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/Not valid JSON/);
    type(byLabel('Workflow definition (JSON)') as unknown as HTMLTextAreaElement, JSON.stringify({ ...WORKFLOW_EXAMPLES[3]!.definition, version: 2 }));
    click(tab('Form'));
    expect(tab('Form').getAttribute('aria-selected')).toBe('true');
    expect(field('Version').value).toBe('2');
    expect(state.draft).toEqual({ ...WORKFLOW_EXAMPLES[3]!.definition, version: 2 });
  });
});
