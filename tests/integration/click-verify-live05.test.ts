/**
 * Live Test 05 regression: "Click the Add Element button exactly once. Verify
 * that one Delete button appears. Complete the task." on a synthetic
 * add/remove page. The click and its postcondition are carried out and
 * verified on the DOM without model decisions, the click is never repeated,
 * and the task completes with a report built from the verified results.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { isCompletionStep, isVerifyOnlyStep, parseClickIntent, parsePostcondition } from '../../src/agent/orchestrator/clickVerify';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

const URL = 'https://add-remove.example.test/';
const EXACT = 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.';
/** The same task with a sentence the compiler does not take: the model plans it, and the engine runs the planned steps. */
const PLANNED = 'Click the Add Element button exactly once. Verify that one Delete button appears. Then summarize what changed.';
const PLAN3 = [
  { id: 's1', kind: 'subgoal' as const, description: 'Click the Add Element button exactly once' },
  { id: 's2', kind: 'subgoal' as const, description: 'Verify that one Delete button appears' },
  { id: 's3', kind: 'subgoal' as const, description: 'Complete the task' },
];

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

class Model implements ModelProvider {
  interpret = 0;
  plan = 0;
  actor = 0;
  summary = 0;
  constructor(
    private steps: { id: string; kind: 'subgoal'; description: string }[],
    private act: (n: number) => [string, Record<string, unknown>] = () => ['give_up', { reason: 'the model was not expected here' }],
  ) {}
  get calls() {
    return this.interpret + this.plan + this.actor + this.summary;
  }
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) {
      this.interpret++;
      return reply('submit_task', { goal: 'Add one element and verify its Delete button', inputs: {}, constraints: [], success_criteria: ['One Delete button appears'] });
    }
    if (names.includes('submit_plan')) {
      this.plan++;
      return reply('submit_plan', { steps: this.steps });
    }
    if (!names.length) {
      this.summary++;
      return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    }
    return reply(...this.act(++this.actor));
  }
}

/** A synthetic add/remove page: each click on "Add Element" adds a "Delete" button (optionally none, or two "Add Element" buttons). */
function page(o: { addsNothing?: boolean; twoAddButtons?: boolean; truncated?: boolean } = {}) {
  let deletes = 0;
  const actions: BrowserAction[] = [];
  const elements = (): ResolvedElement[] => [
    el({ ref: 'e1', role: 'heading', name: 'Add/Remove Elements', tag: 'h3' }),
    el({ ref: 'e2', role: 'button', name: 'Add Element', tag: 'button' }),
    ...(o.twoAddButtons ? [el({ ref: 'e3', role: 'button', name: 'Add Element', tag: 'button' })] : []),
    ...Array.from({ length: deletes }, (_, i) => el({ ref: `e${10 + i}`, role: 'button', name: 'Delete', tag: 'button' })),
  ];
  const snapshot = (): PageSnapshot => ({ url: URL, title: 'Synthetic add/remove', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: o.truncated ? 5 : 0, frames: [], headings: [] });
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    actions.push(a);
    if (a.type === 'click') {
      const target = elements().find((e) => e.ref === a.target.ref);
      if (!target) return fail(a, 'ELEMENT_NOT_FOUND');
      if (target.name === 'Add Element' && !o.addsNothing) deletes++;
      return ok(a, 'verified', { url: URL });
    }
    return ok(a);
  };
  return { execute, actions, deletes: () => deletes, clicks: () => actions.filter((a) => a.type === 'click') };
}

function setup(model: Model, p = page(), mode: ExecutionMode = 'autonomous') {
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: p.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: mode }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Synthetic add/remove', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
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

describe('Live Test 05: click exactly once → verify one Delete button → complete', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`a model-planned variant (${mode}): 2 model calls (goal, plan), exactly one click, one Delete button, 0 failures, deterministic report`, async () => {
      const model = new Model(PLAN3);
      const s = setup(model, page(), mode);
      const started = performance.now();
      const t = await s.run(PLANNED);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(t.status).toBe('completed');
      expect(t.completed).toEqual(['s1', 's2', 's3']);
      expect(s.page.clicks()).toHaveLength(1);
      expect(s.page.clicks()[0]).toMatchObject({ type: 'click', target: { ref: 'e2', role: 'button', name: 'Add Element' } });
      expect(s.page.deletes()).toBe(1);
      expect(model.actor).toBe(0);
      expect(model.summary).toBe(0);
      expect(model.calls).toBe(2);
      expect(t.stats.failed).toBe(0);
      expect(t.log.filter((l) => /^Asking the user/.test(l.text))).toHaveLength(0);
      // No screenshot, OCR or look_at_page: the DOM decides.
      expect(s.page.actions.map((a) => a.type)).toEqual(['click']);
      expect(t.summary).toBe(
        'Clicked the "Add Element" button once (verified). Verified on the page: 1 new visible "Delete" button(s) (before 0, after 1; expected 1 new). Completed 3 plan steps: 1 verified, 0 failed.',
      );
    });
  }

  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`the exact prompt (${mode}): compiled with 0 model calls, exactly one click, one Delete button, report from the evidence`, async () => {
      const model = new Model(PLAN3);
      const s = setup(model, page(), mode);
      const started = performance.now();
      const t = await s.run(EXACT);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(t.status).toBe('completed');
      expect(t.fastPath).toEqual({ intent: 'interaction', needsModel: false });
      expect(model.calls).toBe(0);
      expect(t.stats.modelCalls).toBe(0);
      expect(s.page.actions.map((a) => a.type)).toEqual(['click']);
      expect(s.page.deletes()).toBe(1);
      expect(t.stats.failed).toBe(0);
      expect(t.plan!.steps.map((x) => x.description)).toEqual(['Click the "Add Element" button once', 'Verify that 1 "Delete" button(s) appear']);
      expect(t.summary).toBe('Clicked the "Add Element" button once (verified). Verified on the page: 1 new visible "Delete" button(s) (before 0, after 1; expected 1 new). Completed 2 plan steps: 1 verified, 0 failed.');
      expect(t.metrics!.primitives!.map((x) => [x.kind, x.ok])).toEqual([
        ['click', true],
        ['verify', true],
      ]);
    });
  }

  it('compiled path, the click fails: the model takes over and does not repeat the failed click', async () => {
    const model = new Model(PLAN3, () => ['click', { ref: 'e2' }]);
    const p = page();
    const failing = { ...p, execute: async (a: BrowserAction) => (a.type === 'click' ? (p.actions.push(a), fail(a, 'ELEMENT_NOT_INTERACTABLE')) : p.execute(a)) };
    const s = setup(model, failing as typeof p);
    const t = await s.run(EXACT);
    expect(p.clicks()).toHaveLength(1);
    expect(t.log.some((l) => /already failed in this step/.test(l.text))).toBe(true);
  });

  describe('a failed engine click is settled by the recovery supervisor, not handed straight to the model', () => {
    const failing = (code: string) => {
      const p = page();
      return { ...p, execute: async (a: BrowserAction) => (a.type === 'click' ? (p.actions.push(a), fail(a, code)) : p.execute(a)) } as typeof p;
    };
    for (const [path, instruction] of [
      ['planned step (click-and-verify)', PLANNED],
      ['compiled prompt (primitive)', EXACT],
    ] as const) {
      it(`${path}: a rejected approval asks the owner; the engine does not click again, and the model is not asked first`, async () => {
        const model = new Model(PLAN3);
        const s = setup(model, failing('APPROVAL_REJECTED'), 'supervised');
        let t = await s.run(instruction);
        expect(t.status).toBe('awaiting_user');
        expect(t.pending).toMatchObject({ kind: 'question', question: 'You rejected that action. How would you like me to continue with this step?' });
        expect(s.page.clicks()).toHaveLength(1);
        expect(model.actor).toBe(0);
        expect(t.interaction?.handedOff?.s1).toBe('APPROVAL_REJECTED');
        // The owner's answer goes to the model; the engine does not try the rejected click again.
        t = await s.orch.answer(t.id, 'Skip it, do not click anything.');
        await s.orch.idle(t.id);
        t = await s.orch.get(t.id);
        expect(model.actor).toBeGreaterThan(0);
        expect(s.page.clicks()).toHaveLength(1);
        // The owner's answer is not evidence that the click happened: no false completion.
        expect(t.completed).not.toContain('s1');
        expect(t.status).not.toBe('completed');
      });
    }

    it('a click whose outcome is unknown (timeout) is recorded as a possible effect: a repeat by the model needs the owner', async () => {
      const model = new Model(PLAN3, () => ['click', { ref: 'e2' }]);
      const s = setup(model, failing('TIMEOUT'));
      const t = await s.run(PLANNED);
      expect(s.page.clicks()).toHaveLength(1);
      expect(t.recovery?.uncertain).toMatchObject({ stepKey: 's1', code: 'TIMEOUT', action: { type: 'click' } });
      expect(t.interaction?.handedOff?.s1).toBe('TIMEOUT');
      expect(t.status).not.toBe('completed');
    });

    it('a stale or missing control still hands the step to the model directly (no question)', async () => {
      const model = new Model(PLAN3, () => ['give_up', { reason: 'synthetic' }]);
      const s = setup(model, failing('TARGET_NOT_FOUND'));
      const t = await s.run(PLANNED);
      expect(t.interaction?.handedOff?.s1).toBeUndefined();
      expect(model.actor).toBeGreaterThan(0);
      expect(t.log.filter((l) => /You rejected that action/.test(l.text))).toHaveLength(0);
    });
  });

  it('one combined step ("click … exactly once and verify …") is done the same way', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the Add Element button exactly once and verify that one Delete button appears' }]);
    const s = setup(model);
    const t = await s.run(PLANNED);
    expect(t.status).toBe('completed');
    expect(s.page.clicks()).toHaveLength(1);
    expect(model.actor + model.summary).toBe(0);
    expect(t.summary).toContain('before 0, after 1');
  });

  it('postcondition not met: the click is not repeated by the engine, and a model re-click of the same control is refused', async () => {
    const model = new Model(PLAN3.slice(0, 1), () => ['click', { ref: 'e2' }]);
    const s = setup(model, page({ addsNothing: true }));
    const t = await s.run(PLANNED);
    expect(s.page.clicks()).toHaveLength(1);
    expect(t.log.some((l) => /Postcondition not met yet/.test(l.text))).toBe(true);
    expect(t.log.some((l) => /REFUSED \(POLICY_BLOCKED\): The "Add Element" button was already clicked once/.test(l.text))).toBe(true);
    expect(t.status).not.toBe('completed');
  });

  it('a model-driven step (no named control in the step) still never clicks the named control twice', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Add one element to the list' }], () => ['click', { ref: 'e2' }]);
    const s = setup(model);
    const t = await s.run(PLANNED);
    expect(s.page.clicks()).toHaveLength(1);
    expect(s.page.deletes()).toBe(1);
    expect(t.log.some((l) => /already clicked once/.test(l.text))).toBe(true);
  });

  it('an ambiguous control (two "Add Element" buttons): the owner is asked which one; nothing is clicked and the model does not pick', async () => {
    const model = new Model(PLAN3.slice(0, 1), () => ['click', { ref: 'e2' }]);
    const s = setup(model, page({ twoAddButtons: true }));
    let t = await s.run(PLANNED);
    expect(s.page.clicks()).toHaveLength(0);
    expect(model.actor).toBe(0);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('There are 2 visible "Add Element" buttons') });
    // The owner picks the second one: exactly that control is clicked, once.
    t = await s.orch.answer(t.id, 'The second one');
    await s.orch.idle(t.id);
    t = await s.orch.get(t.id);
    expect(s.page.clicks()).toEqual([expect.objectContaining({ target: expect.objectContaining({ ref: 'e3' }) })]);
    expect(model.actor).toBe(0);
  });

  it('a truncated snapshot (counts unreliable) is left to the model', async () => {
    const model = new Model(PLAN3.slice(0, 1), () => ['give_up', { reason: 'stop' }]);
    const s = setup(model, page({ truncated: true }));
    await s.run(PLANNED);
    expect(s.page.clicks()).toHaveLength(0);
    expect(model.actor).toBe(1);
  });

  it('a step naming a control the owner did not name is not clicked by the engine (plan text is model-written)', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the Delete button exactly once' }], () => ['give_up', { reason: 'stop' }]);
    const s = setup(model);
    await s.run('Click the Add Element button exactly once. Then summarize what changed.');
    expect(s.page.clicks()).toHaveLength(0);
    expect(model.actor).toBe(1);
  });

  it('a read-only task never reaches the click engine', async () => {
    const model = new Model(PLAN3.slice(0, 1));
    const s = setup(model);
    const t = await s.run('Read the current webpage title only. Do not click or navigate.');
    expect(t.status).toBe('completed');
    expect(s.page.clicks()).toHaveLength(0);
  });
});

describe('click-and-verify parsing', () => {
  it('reads the named control, the count and the expected result from the owner\'s words', () => {
    expect(parseClickIntent(EXACT)).toEqual({ name: 'Add Element', role: 'button', times: 1 });
    expect(parseClickIntent('Press the "Save" button twice')).toEqual({ name: 'Save', role: 'button', times: 2 });
    expect(parseClickIntent('Click the first button')).toBeUndefined();
    expect(parseClickIntent('Click Add Element')).toBeUndefined();
    expect(parsePostcondition(EXACT)).toEqual({ name: 'Delete', role: 'button', count: 1, total: false });
    expect(parsePostcondition('Confirm there is exactly one Delete button')).toEqual({ name: 'Delete', role: 'button', count: 1, total: true });
    expect(parsePostcondition('Check that 2 new Delete buttons are shown')).toMatchObject({ count: 2, total: false });
    expect(isVerifyOnlyStep('Verify that one Delete button appears')).toBe(true);
    expect(isVerifyOnlyStep('Click Save and verify that one Delete button appears')).toBe(false);
    expect(isCompletionStep('Complete the task')).toBe(true);
    expect(isCompletionStep('Complete the checkout form')).toBe(false);
  });
});
