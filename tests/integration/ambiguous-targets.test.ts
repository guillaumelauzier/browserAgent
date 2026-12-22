/**
 * Ambiguity regression (live test on the synthetic Acme Corp fixture, tests/e2e/fixtures/index.html): two identical,
 * visible Save buttons. "Click the Save button exactly once" fell back from the native route to the model, which
 * clicked one of them after four model calls without asking which one was meant.
 *
 * The rule, on every path (native route, deterministic engine, model decisions): a control the owner named is clicked
 * only once their words (exact name, explicit ordinal) or their answer establish one control. Otherwise they are asked
 * first, and nothing is clicked.
 */
import { describe, expect, it } from 'vitest';
import { ordinalOfAnswer, ownerClickTargets, resolveOwnerTarget } from '../../src/agent/deterministic/targets';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const URL = 'https://acme.example.test/';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

/** A model that, when asked to act, clicks the first duplicate (the reported behaviour). */
class Model implements ModelProvider {
  calls = 0;
  actor = 0;
  constructor(
    private steps: { id: string; kind: 'subgoal'; description: string }[] = [{ id: 's1', kind: 'subgoal', description: 'Click the control' }],
    private act: (n: number) => [string, Record<string, unknown>] = (n) => (n === 1 ? ['click', { ref: 'e10' }] : ['step_done', { evidence: 'Clicked.' }]),
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Click the control', inputs: {}, constraints: [], success_criteria: ['Clicked'] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.steps });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    return reply(...this.act(++this.actor));
  }
}

/** Two controls per name unless listed otherwise; e10/e11 are the first pair, e20/e21 the second pair, etc. */
function page(controls: ResolvedElement[]) {
  const actions: BrowserAction[] = [];
  const snapshot = (): PageSnapshot => ({ url: URL, title: 'Fixture: Acme Corp', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [el({ ref: 'e1', role: 'heading', name: 'Acme Corp', tag: 'h1' }), ...controls], truncated: 0, frames: [], headings: [] });
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    if (a.type === 'inspectPage') return ok(a, 'not_applicable', { url: URL, title: 'Fixture: Acme Corp', text: 'Acme Corp' });
    actions.push(a);
    return ok(a, 'verified', { url: URL });
  };
  return { execute, actions, clicks: () => actions.filter((a): a is Extract<BrowserAction, { type: 'click' }> => a.type === 'click').map((a) => (a.target as { ref: string }).ref) };
}

function setup(model: Model, p: ReturnType<typeof page>, mode: ExecutionMode = 'autonomous', nativeRoutes = true) {
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: p.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: mode }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Fixture: Acme Corp', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    nativeRoutes,
  });
  const settle = async (id: string): Promise<TaskRecord> => {
    await orch.idle(id);
    let t = await orch.get(id);
    if (t.status === 'awaiting_plan_approval') {
      await orch.approvePlan(t.id, true);
      await orch.idle(t.id);
      t = await orch.get(t.id);
    }
    return t;
  };
  const run = async (instruction: string) => settle((await orch.start({ instruction, tabId: 1 })).id);
  const answer = async (t: TaskRecord, text: string) => {
    await orch.answer(t.id, text);
    return settle(t.id);
  };
  return { orch, run, answer };
}

const dup = (name: string, base: number, role: 'button' | 'link' = 'button') => [
  el({ ref: `e${base}`, role, name, tag: role === 'link' ? 'a' : 'button' }),
  el({ ref: `e${base + 1}`, role, name, tag: role === 'link' ? 'a' : 'button' }),
];

describe('duplicate controls: the owner is asked before anything is clicked', () => {
  const cases: [string, string, ResolvedElement[]][] = [
    ['Save', 'Click the Save button exactly once', dup('Save', 10)],
    ['Submit', 'Click the Submit button exactly once', dup('Submit', 10)],
    ['Send', 'Press the "Send" button', dup('Send', 10)],
  ];
  for (const [name, instruction, controls] of cases) {
    for (const mode of ['autonomous', 'supervised'] as const) {
      it(`${name} (${mode}): no click, no model call, a question naming the ${name} buttons`, async () => {
        const model = new Model();
        const p = page(controls);
        const s = setup(model, p, mode);
        const t = await s.run(instruction);
        expect(p.clicks()).toEqual([]);
        expect(model.calls).toBe(0);
        expect(t.status).toBe('awaiting_user');
        expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining(`There are 2 visible "${name}" buttons on this page`) });
        expect(t.interaction?.ambiguity).toMatchObject({ name, role: 'button', count: 2 });
      });
    }
  }

  it('the owner\'s answer by position is enforced: exactly that control is clicked, exactly once', async () => {
    const model = new Model();
    const p = page(dup('Save', 10));
    const s = setup(model, p);
    let t = await s.run('Click the Save button exactly once');
    t = await s.answer(t, 'the second one');
    expect(p.clicks()).toEqual(['e11']);
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
  });

  const MODEL_DRIVEN = 'Click the Save button exactly once. Then summarize what changed.';
  const MODEL_STEP = [{ id: 's1', kind: 'subgoal' as const, description: 'Save the form' }];

  it('model-driven path (a step the engine does not take): the model\'s pick of a duplicate is not executed, the owner is asked', async () => {
    const model = new Model(MODEL_STEP);
    const p = page(dup('Save', 10));
    const s = setup(model, p, 'autonomous', false);
    const t = await s.run(MODEL_DRIVEN);
    expect(model.actor).toBe(1);
    expect(p.clicks()).toEqual([]);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ question: expect.stringContaining('There are 2 visible "Save" buttons') });
  });

  it('a compound instruction planned by the model: the click step still asks first', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the Send button' }, { id: 's2', kind: 'subgoal', description: 'Summarize the page' }]);
    const p = page(dup('Send', 10));
    const s = setup(model, p);
    const t = await s.run('Click the Send button, then tell me what the page says about the message.');
    expect(p.clicks()).toEqual([]);
    expect(t.status).toBe('awaiting_user');
  });

  it('after the owner picks by position, a model click on the other duplicate is refused', async () => {
    const model = new Model(MODEL_STEP, (n) => (n === 1 ? ['click', { ref: 'e10' }] : n === 2 ? ['click', { ref: 'e10' }] : n === 3 ? ['click', { ref: 'e11' }] : ['step_done', { evidence: 'Clicked.' }]));
    const p = page(dup('Save', 10));
    const s = setup(model, p, 'autonomous', false);
    let t = await s.run(MODEL_DRIVEN);
    t = await s.answer(t, 'second');
    expect(p.clicks()).toEqual(['e11']);
    expect(t.log.some((l) => /REFUSED \(POLICY_BLOCKED\): That is not the "Save" control the owner chose/.test(l.text))).toBe(true);
  });
});

describe('uniquely identified controls are clicked without a question', () => {
  it('contextual accessible names: "Save billing address" is one control even though both show "Save"', async () => {
    const controls = [
      el({ ref: 'e10', role: 'button', name: 'Save billing address', text: 'Save', tag: 'button' }),
      el({ ref: 'e11', role: 'button', name: 'Save shipping address', text: 'Save', tag: 'button' }),
    ];
    const model = new Model();
    const p = page(controls);
    const s = setup(model, p);
    const t = await s.run('Click the Save billing address button');
    expect(p.clicks()).toEqual(['e10']);
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
    // …while the visible text alone ("Save") still matches both: the owner is asked.
    const p2 = page(controls);
    const t2 = await setup(new Model(), p2).run('Click the Save button exactly once');
    expect(p2.clicks()).toEqual([]);
    expect(t2.status).toBe('awaiting_user');
  });

  it('a single Save among other controls is clicked directly', async () => {
    const p = page([el({ ref: 'e10', role: 'button', name: 'Save', tag: 'button' }), el({ ref: 'e11', role: 'button', name: 'Cancel', tag: 'button' })]);
    const t = await setup(new Model(), p).run('Click the Save button exactly once');
    expect(p.clicks()).toEqual(['e10']);
    expect(t.status).toBe('completed');
  });

  it('a hidden or disabled duplicate does not make a visible control ambiguous', async () => {
    const p = page([el({ ref: 'e10', role: 'button', name: 'Submit', tag: 'button' }), el({ ref: 'e11', role: 'button', name: 'Submit', tag: 'button', visible: false }), el({ ref: 'e12', role: 'button', name: 'Submit', tag: 'button', disabled: true })]);
    const t = await setup(new Model(), p).run('Click the Submit button exactly once');
    expect(p.clicks()).toEqual(['e10']);
    expect(t.status).toBe('completed');
  });
});

describe('explicit ordinal selection', () => {
  for (const [instruction, ref] of [
    ['Click the second Save button exactly once', 'e11'],
    ['Click the first Save button', 'e10'],
    ['Click the last Send button', 'e11'],
  ] as const) {
    it(`"${instruction}" clicks ${ref} with no question and no model call`, async () => {
      const model = new Model();
      const name = /Send/.test(instruction) ? 'Send' : 'Save';
      const p = page(dup(name, 10));
      const t = await setup(model, p).run(instruction);
      expect(p.clicks()).toEqual([ref]);
      expect(t.status).toBe('completed');
      expect(model.calls).toBe(0);
    });
  }

  it('an ordinal beyond the matches ("the third Save button" with two) asks instead of guessing', async () => {
    const p = page(dup('Save', 10));
    const t = await setup(new Model(), p).run('Click the third Save button exactly once');
    expect(p.clicks()).toEqual([]);
    expect(t.status).toBe('awaiting_user');
  });
});

describe('regressions found while merging with the routine actions of #272', () => {
  it('an answer after an ordinal beyond the matches is honoured (no endless question)', async () => {
    const p = page(dup('Save', 10));
    const s = setup(new Model(), p);
    let t = await s.run('Click the third Save button exactly once');
    t = await s.answer(t, 'second');
    expect(p.clicks()).toEqual(['e11']);
    expect(t.status).toBe('completed');
  });

  it('two positions of the same name are two controls: both are clicked, neither is refused', async () => {
    const p = page(dup('Save', 10));
    const model = new Model();
    const t = await setup(model, p).run('Click the first Save button, then click the second Save button');
    expect(p.clicks()).toEqual(['e10', 'e11']);
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
  });

  it('a position the model wrote into its plan is not the owner\'s: the owner is asked, and their answer wins', async () => {
    const p = page(dup('Save', 10));
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the first Save button' }]);
    const s = setup(model, p, 'autonomous', false);
    let t = await s.run('Click the Save button exactly once. Then summarize what changed.');
    expect(p.clicks()).toEqual([]);
    expect(t.pending).toMatchObject({ question: expect.stringContaining('There are 2 visible "Save" buttons') });
    t = await s.answer(t, 'second');
    expect(p.clicks()).toEqual(['e11']);
  });

  it('no kind named ("click Save"): the owner is asked, on the native, engine and model paths alike', async () => {
    for (const [instruction, native] of [['Click Save', true], ['Click Save exactly once', true], ['Click Save. Then summarize what changed.', false]] as const) {
      const p = page([el({ ref: 'e10', role: 'button', name: 'Save', tag: 'button' }), el({ ref: 'e11', role: 'link', name: 'Save', tag: 'a' })]);
      const t = await setup(new Model([{ id: 's1', kind: 'subgoal', description: 'Save the form' }]), p, 'autonomous', native).run(instruction);
      expect(p.clicks(), instruction).toEqual([]);
      expect(t.status, instruction).toBe('awaiting_user');
      expect(t.pending, instruction).toMatchObject({ question: expect.stringContaining('There are 2 visible "Save" controls') });
    }
  });
});

describe('target parsing', () => {
  it('reads names, ordinals and context from the owner\'s words', () => {
    expect(ownerClickTargets('Click the Save button exactly once')).toEqual([{ name: 'Save', role: 'button' }]);
    expect(ownerClickTargets('Click the second Save button')).toEqual([{ name: 'Save', role: 'button', ordinal: 2 }]);
    expect(ownerClickTargets('Press the last "Send" link')).toEqual([{ name: 'Send', role: 'link', ordinal: -1 }]);
    expect(ownerClickTargets('Click the Save button in the Billing form')).toEqual([{ name: 'Save', role: 'button', context: 'Billing form' }]);
    expect(ownerClickTargets('Click the button')).toEqual([]);
    expect(ordinalOfAnswer('The second one')).toBe(2);
    expect(ordinalOfAnswer('2')).toBe(2);
    expect(ordinalOfAnswer('last')).toBe(-1);
    expect(ordinalOfAnswer('the one in the billing form')).toBeUndefined();
  });

  it('resolves without guessing', () => {
    const els = dup('Save', 10);
    expect(resolveOwnerTarget(els, { name: 'Save', role: 'button' })).toMatchObject({ status: 'ambiguous' });
    expect(resolveOwnerTarget(els, { name: 'Save', role: 'button', ordinal: 2 })).toMatchObject({ status: 'unique', element: { ref: 'e11' } });
    expect(resolveOwnerTarget(els, { name: 'Save', role: 'button' }, -1)).toMatchObject({ status: 'unique', element: { ref: 'e11' } });
    expect(resolveOwnerTarget(els, { name: 'Save', role: 'button', ordinal: 3 })).toMatchObject({ status: 'out_of_range' });
    expect(resolveOwnerTarget(els, { name: 'Save', role: 'link' })).toEqual({ status: 'none' });
  });
});
