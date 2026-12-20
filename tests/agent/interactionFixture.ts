/**
 * A synthetic form page and a scripted model for the Milestone 02 interaction engine (Live Tests 06–08):
 * shared by the integration tests and the benchmarks. Fakes only; no real site, no real model.
 */
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { el, ok } from './helpers';

export const URL = 'https://forms.example.test/';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

export class Model implements ModelProvider {
  calls = 0;
  constructor(
    private steps: { id: string; kind: 'subgoal'; description: string }[] = [{ id: 's1', kind: 'subgoal', description: 'Do the task' }],
    private act: (n: number) => [string, Record<string, unknown>] = () => ['give_up', { reason: 'not expected' }],
  ) {}
  private n = 0;
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Fill the synthetic form', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.steps });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'The number input contains 12345.' } };
    return reply(...this.act(++this.n));
  }
}

export interface PageOptions {
  /** The page ignores typing (the field stays empty): what the owner saw in Live Test 06. */
  ignoresTyping?: boolean;
  /** The page changes what was typed. */
  rewrites?: (v: string) => string;
  twoNumberInputs?: boolean;
  /** Live Test 08: the page's own script flips the second checkbox when the first is checked. */
  sideEffect?: boolean;
  check1?: boolean;
  check2?: boolean;
  quantity?: string;
  /** #239: the label the dropdown shows for each option value (a page can show another option than the one asked for). */
  selectLabels?: Record<string, string>;
  /** #239: the page clears the dropdown when a checkbox changes (a dependent form). */
  resetsSelect?: boolean;
}

export function page(o: PageOptions = {}) {
  const state = { number: '', quantity: o.quantity ?? '', select: '', check1: o.check1 ?? false, check2: o.check2 ?? true, express: false, dark: true, shipping: false, deletes: 0, submitted: 0, scrollY: 0 };
  const actions: BrowserAction[] = [];
  const elements = (): ResolvedElement[] => [
    el({ ref: 'e1', role: 'spinbutton', name: '', tag: 'input', type: 'number', editable: true, value: state.number, inForm: true }),
    ...(o.twoNumberInputs ? [el({ ref: 'e11', role: 'spinbutton', name: 'Age', tag: 'input', type: 'number', editable: true, value: '', inForm: true })] : []),
    el({ ref: 'e2', role: 'textbox', name: 'Quantity', tag: 'input', type: 'text', editable: true, value: state.quantity, inForm: true }),
    el({ ref: 'e3', role: 'combobox', name: 'Dropdown', tag: 'select', value: state.select, selectedText: ({ '': 'Choose', '1': 'Option 1', '2': 'Option 2', ...o.selectLabels } as Record<string, string>)[state.select] }),
    el({ ref: 'e4', role: 'checkbox', name: 'checkbox 1', tag: 'input', type: 'checkbox', checked: state.check1 }),
    el({ ref: 'e5', role: 'checkbox', name: 'checkbox 2', tag: 'input', type: 'checkbox', checked: state.check2 }),
    el({ ref: 'e6', role: 'radio', name: 'Express', tag: 'input', type: 'radio', checked: state.express }),
    el({ ref: 'e7', role: 'textbox', name: 'Password', tag: 'input', type: 'password', editable: true, sensitiveField: 'password', inForm: true }),
    el({ ref: 'e8', role: 'button', name: 'Submit', tag: 'button', type: 'submit', inForm: true }),
    el({ ref: 'e9', role: 'button', name: 'Add Element', tag: 'button', type: 'button' }),
    el({ ref: 'e30', role: 'switch', name: 'Dark mode', tag: 'button', type: 'button', checked: state.dark }),
    el({ ref: 'e31', role: 'button', name: 'Shipping details', tag: 'button', type: 'button', expanded: state.shipping }),
    ...Array.from({ length: state.deletes }, (_, i) => el({ ref: `e${20 + i}`, role: 'button', name: 'Delete', tag: 'button', type: 'button' })),
  ];
  const snapshot = (): PageSnapshot => ({ url: URL, title: 'Synthetic form', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: state.scrollY, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: 0, frames: [], headings: [] });
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    actions.push(a);
    switch (a.type) {
      case 'type': {
        if (a.pressEnter) state.submitted++;
        const v = o.ignoresTyping ? '' : (o.rewrites ?? ((x: string) => x))(a.text);
        if (a.target.ref === 'e1') state.number = v;
        if (a.target.ref === 'e2') state.quantity = v;
        return ok(a, o.ignoresTyping ? 'failed' : 'verified');
      }
      case 'select':
        state.select = a.value === 'Option 2' ? '2' : a.value === 'Option 1' ? '1' : '';
        return ok(a, state.select ? 'verified' : 'failed');
      case 'check':
        if (o.resetsSelect) state.select = '';
        if (a.target.ref === 'e4') {
          state.check1 = a.checked;
          if (o.sideEffect) state.check2 = !state.check2;
        }
        if (a.target.ref === 'e30') state.dark = a.checked;
        if (a.target.ref === 'e5') state.check2 = a.checked;
        if (a.target.ref === 'e6') state.express = a.checked;
        return ok(a, 'verified');
      case 'click':
        if (a.target.ref === 'e8') state.submitted++;
        if (a.target.ref === 'e9') state.deletes++;
        if (a.target.ref === 'e4') state.check1 = !state.check1;
        if (a.target.ref === 'e5') state.check2 = !state.check2;
        if (a.target.ref === 'e31') state.shipping = !state.shipping;
        return ok(a, 'verified');
      case 'pressKey':
        if (/enter/i.test(a.key)) state.submitted++;
        return ok(a);
      case 'scroll':
        state.scrollY = 1000;
        return ok(a, 'verified');
      case 'openTab':
        return ok(a, 'verified', { url: a.url, tabId: 2 });
      default:
        return ok(a);
    }
  };
  return { execute, actions, state };
}

export function setup(model: Model, p = page(), mode: ExecutionMode = 'autonomous') {
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: p.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: mode }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Synthetic form', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    // As in the extension: single-action forms take PERF-13's native route (#174).
    nativeRoutes: true,
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    let t = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t.id);
    t = await orch.get(t.id);
    if (t.status === 'awaiting_plan_approval') {
      await orch.approvePlan(t.id, true);
      await orch.idle(t.id);
      t = await orch.get(t.id);
    }
    return t;
  };
  return { orch, run, page: p };
}

