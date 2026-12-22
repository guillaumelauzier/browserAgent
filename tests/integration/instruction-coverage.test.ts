/**
 * P1 regression (live test): "Click the "Does nothing" button exactly once and verify that Count has increased by one."
 *
 * The deterministic compiler planned the click and silently dropped the verification clause; Count stayed 3, the task
 * completed in 624 ms with zero model calls and an unverified objective, and the summary called the click verified.
 *
 * Covered here: every clause of the instruction compiles or the whole instruction falls back; the counter
 * postcondition is compiled and checked on the page (false postcondition, unchanged DOM); a model plan that omits the
 * owner's check gets it back (incomplete plan); and no summary claims what the page does not show.
 */
import { describe, expect, it } from 'vitest';
import { checkClauses, compileInstruction, compileSentence, counterHolds, parseCounterCheck, readCounter, verificationClauses } from '../../src/agent/deterministic/primitives';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const URL = 'https://counter.example.test/';
const OWNER = 'Click the "Does nothing" button exactly once and verify that Count has increased by one.';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

class Model implements ModelProvider {
  calls = 0;
  actor = 0;
  constructor(
    private steps: { id: string; kind: 'subgoal'; description: string }[] = [],
    private act: (n: number) => [string, Record<string, unknown>] = () => ['give_up', { reason: 'the model was not expected here' }],
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Click and check the count', inputs: {}, constraints: [], success_criteria: ['Count increased'] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.steps });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Clicked the button; the count increased as asked.' } };
    return reply(...this.act(++this.actor));
  }
}

/** A synthetic counter page: "Does nothing" changes nothing; "Increment" adds one to Count. */
function page(o: { start?: number; noCounter?: boolean; twoCounters?: boolean } = {}) {
  let count = o.start ?? 3;
  const actions: BrowserAction[] = [];
  const elements = (): ResolvedElement[] => [
    el({ ref: 'e1', role: 'button', name: 'Does nothing', tag: 'button' }),
    el({ ref: 'e2', role: 'button', name: 'Increment', tag: 'button' }),
  ];
  const text = () => (o.noCounter ? 'A synthetic page' : o.twoCounters ? `Count: ${count}\nCount: ${count + 10}` : `Synthetic counter\nCount: ${count}\nDoes nothing Increment`);
  const snapshot = (): PageSnapshot => ({ url: URL, title: 'Counter', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: 0, frames: [], headings: [] });
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    if (a.type === 'inspectPage') return ok(a, 'not_applicable', { url: URL, title: 'Counter', text: text() });
    actions.push(a);
    if (a.type === 'click') {
      const target = elements().find((e) => e.ref === a.target.ref);
      if (target?.name === 'Increment') {
        count++;
        return ok(a, 'verified', { url: URL });
      }
      return ok(a, 'no_observable_change', { url: URL });
    }
    return ok(a);
  };
  return { execute, actions, count: () => count, clicks: () => actions.filter((a) => a.type === 'click') };
}

function setup(model: Model, p = page(), mode: ExecutionMode = 'autonomous') {
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: p.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: mode }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Counter', active: true, status: 'complete', agentControlled: false }) as never,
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

describe('instruction coverage: no clause is dropped', () => {
  it('the owner-reported instruction compiles into the click AND the counter postcondition', () => {
    const c = compileInstruction(OWNER)!;
    expect(c.steps).toEqual([
      { kind: 'click', target: { name: 'Does nothing', role: 'button' }, times: 1 },
      { kind: 'verify', check: { kind: 'counter', label: 'Count', op: 'increase', by: 1 } },
    ]);
  });

  it('an unsupported verification clause makes the whole instruction fall back instead of being discarded', () => {
    for (const s of [
      'Click the Save button exactly once and verify that the toast fades out gracefully.',
      'Click the Save button, then make sure the page feels faster.',
      'Click the Save button and confirm the email was delivered.',
      'Click the Save button, verify the banner looks right.',
    ]) {
      expect(compileInstruction(s), s).toBeUndefined();
    }
  });

  it('a click clause with any trailing words it does not account for is not compiled as a bare click', () => {
    expect(compileSentence('Click the Save button and wave')).toBeUndefined();
    expect(compileSentence('Click the Save button exactly once')).toEqual([{ kind: 'click', target: { name: 'Save', role: 'button' }, times: 1 }]);
  });

  it('a verification clause is read whole: a known count followed by an unknown condition does not compile', () => {
    expect(compileSentence('Verify that one Delete button appears and that the list is sorted')).toBeUndefined();
    expect(compileSentence('Verify that one Delete button appears and verify that Count is 4')).toEqual([
      { kind: 'verify', check: { kind: 'count', post: { name: 'Delete', role: 'button', count: 1, total: false } } },
      { kind: 'verify', check: { kind: 'counter', label: 'Count', op: 'equals', value: 4 } },
    ]);
  });

  it('existing forms still compile the same way', () => {
    expect(compileInstruction('Click the Add Element button exactly once. Verify that one Delete button appears.')!.steps).toHaveLength(2);
    expect(compileInstruction('Click the Add Element button and verify that one Delete button appears')!.steps).toHaveLength(2);
    expect(compileInstruction('Enter 12345 into the number input and verify its value')!.steps).toHaveLength(2);
  });

  it('splits clauses and finds the verification clauses in the owner\'s words', () => {
    expect(checkClauses(OWNER.replace(/\.$/, ''))).toEqual(['Click the "Does nothing" button exactly once', 'verify that Count has increased by one']);
    expect(verificationClauses(OWNER)).toEqual(['verify that Count has increased by one']);
    // "Ensure X is checked" sets the state: an action, not a check.
    expect(verificationClauses('Ensure the first checkbox is checked.')).toEqual([]);
  });

  it('parses and evaluates counter checks', () => {
    expect(parseCounterCheck('Verify that Count has increased by one')).toEqual({ kind: 'counter', label: 'Count', op: 'increase', by: 1 });
    expect(parseCounterCheck('Check that the Total went down by 2')).toEqual({ kind: 'counter', label: 'Total', op: 'decrease', by: 2 });
    expect(parseCounterCheck('Confirm Count is now 4')).toEqual({ kind: 'counter', label: 'Count', op: 'equals', value: 4 });
    expect(parseCounterCheck('Verify that Count is unchanged')).toEqual({ kind: 'counter', label: 'Count', op: 'unchanged' });
    expect(parseCounterCheck('Verify that the Email field is 5')).toBeUndefined();
    const inc = parseCounterCheck('Verify that Count has increased by one')!;
    expect(counterHolds(inc, 3, 4)).toBe(true);
    expect(counterHolds(inc, 3, 3)).toBe(false);
    expect(counterHolds(inc, 3, 5)).toBe(false);
    expect(counterHolds(inc, undefined, 4)).toBeUndefined();
    expect(readCounter('Count', 'Synthetic\nCount: 3\n')).toEqual({ status: 'ok', value: 3 });
    expect(readCounter('Count', 'Count = 7')).toEqual({ status: 'ok', value: 7 });
    expect(readCounter('Count', 'Account: 9')).toEqual({ status: 'none' });
    expect(readCounter('Count', 'Count: 1 and Count: 2')).toEqual({ status: 'ambiguous', values: [1, 2] });
    expect(readCounter('Count', '', [el({ role: 'status', name: 'Count', text: '5' })])).toEqual({ status: 'ok', value: 5 });
  });
});

describe('owner-reported instruction end to end', () => {
  for (const mode of ['autonomous', 'supervised'] as const) {
    it(`false postcondition / unchanged DOM (${mode}): one click, Count stays 3, the task is NOT completed, no "verified" click claim`, async () => {
      const model = new Model();
      const s = setup(model, page(), mode);
      const t = await s.run(OWNER);
      expect(t.plan!.steps.map((x) => x.description)).toEqual(['Click the "Does nothing" button once', 'Verify that "Count" increased by 1']);
      expect(s.page.clicks()).toHaveLength(1);
      expect(s.page.count()).toBe(3);
      expect(model.calls).toBe(0);
      expect(t.status).toBe('awaiting_user');
      expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('"Count" is 3, expected "Count" increased by 1 (was 3)') });
      expect(t.postconditions).toEqual([{ clause: 'Verify that "Count" increased by 1', status: 'not_met', detail: '"Count" is 3, expected "Count" increased by 1 (was 3)' }]);
      expect(t.deterministic?.s1).toBe('Clicked the "Does nothing" button once (no page change was observed).');
      expect(t.log.some((l) => l.kind === 'result' && /^VERIFIED/.test(l.text))).toBe(false);
    });
  }

  it('true postcondition: the same instruction on a button that increments completes, verified from the page', async () => {
    const model = new Model();
    const s = setup(model);
    const t = await s.run('Click the Increment button exactly once and verify that Count has increased by one.');
    expect(t.status).toBe('completed');
    expect(model.calls).toBe(0);
    expect(s.page.count()).toBe(4);
    expect(t.summary).toBe('Clicked the "Increment" button once (verified). Verified on the page: "Count" is 4 (expected: "Count" increased by 1 (was 3)). Completed 2 plan steps: 1 verified, 0 failed.');
    expect(t.postconditions).toEqual([{ clause: 'Verify that "Count" increased by 1', status: 'met', detail: expect.stringContaining('"Count" is 4') }]);
  });

  it('an increase by the wrong amount is a false postcondition too', async () => {
    const s = setup(new Model());
    const t = await s.run('Click the Increment button exactly once and verify that Count has increased by 2.');
    expect(t.status).toBe('awaiting_user');
    expect(t.postconditions?.[0]?.status).toBe('not_met');
  });

  it('a counter the page does not show is never reported as verified: unknown, then the report says so', async () => {
    const model = new Model([], () => ['step_done', { evidence: 'Count increased.' }]);
    const s = setup(model, page({ noCounter: true }));
    const t = await s.run('Click the Increment button exactly once and verify that Count has increased by one.');
    expect(t.status).not.toBe('awaiting_plan_approval');
    if (t.status === 'completed') {
      expect(t.report?.objective.status).not.toBe('met');
      expect(t.summary).toMatch(/Not verified: .*Count/);
    }
    expect(t.postconditions?.some((x) => x.status === 'met')).toBe(false);
  });

  it('several different numbers for the label are ambiguous: never met', async () => {
    const model = new Model([], () => ['step_done', { evidence: 'Count increased.' }]);
    const s = setup(model, page({ twoCounters: true }));
    const t = await s.run('Click the Increment button exactly once and verify that Count has increased by one.');
    expect(t.postconditions?.some((x) => x.status === 'met')).toBe(false);
    expect(t.report?.objective.status ?? 'unverified').not.toBe('met');
  });
});

describe('incomplete plans and contradictory summaries', () => {
  const UNSUPPORTED = 'Click the "Does nothing" button exactly once and verify that the spinner disappears smoothly.';

  it('an unsupported verification is not compiled away: the model plans, and the report names it as not verified', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the "Does nothing" button exactly once' }], () => ['step_done', { evidence: 'The spinner disappeared smoothly.' }]);
    const s = setup(model);
    const t = await s.run(UNSUPPORTED);
    expect(t.fastPath?.intent).not.toBe('interaction');
    expect(model.calls).toBeGreaterThan(0);
    // The plan written by the model omitted the check: it was added back in the owner's words.
    expect(t.plan!.steps.map((x) => x.description)).toEqual(['Click the "Does nothing" button exactly once', 'Verify that the spinner disappears smoothly']);
    expect(t.log.some((l) => /The plan did not include a check you asked for/.test(l.text))).toBe(true);
    expect(s.page.clicks()).toHaveLength(1);
    expect(t.status).toBe('completed');
    // The model's claim is not the page: the summary and the report say the check was not verified by code.
    expect(t.summary).toContain('Not verified: "verify that the spinner disappears smoothly" (code cannot check this on the page)');
    expect(t.report?.objective).toMatchObject({ status: 'unverified', detail: expect.stringContaining('spinner disappears smoothly') });
    expect(t.postconditions).toEqual([{ clause: 'verify that the spinner disappears smoothly', status: 'unsupported', detail: 'code cannot check this on the page' }]);
  });

  it('a model plan that drops a supported check gets it back, and the engine checks it on the page with no model decision', async () => {
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Click the Increment button exactly once' }]);
    const s = setup(model);
    const t = await s.run('Click the Increment button exactly once and verify that Count has increased by one. Then summarize what changed.');
    expect(t.plan!.steps.map((x) => x.description)).toEqual(['Click the Increment button exactly once', 'Verify that Count has increased by one']);
    expect(t.status).toBe('completed');
    expect(model.actor).toBe(0);
    expect(t.postconditions?.every((x) => x.status === 'met')).toBe(true);
  });

  it('a click with no observable page change is never summarised as "verified"', async () => {
    const s = setup(new Model());
    const t = await s.run('Click the "Does nothing" button exactly once. Scroll down.');
    expect(t.fastPath).toEqual({ intent: 'interaction', needsModel: false });
    expect(t.status).toBe('completed');
    expect(t.summary).toContain('Clicked the "Does nothing" button once (no page change was observed).');
    expect(t.summary).not.toMatch(/"Does nothing" button once \(verified\)/);
  });
});
