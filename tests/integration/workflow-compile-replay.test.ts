/**
 * PERF-12 (#174): a fully verified agent task is compiled into a parameterized workflow with typed page checks,
 * published, and replayed by WorkflowRunner with zero model calls. The fake page re-renders (new refs on every
 * read) and resolves targets by role and name like the controller, so replays never depend on snapshot refs.
 * Oracles independent of the code under test: the page's own state, its action log, and the model's call counter.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { compileRefusals, compileTask } from '../../src/workflows/compile';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition } from '../../src/workflows/types';
import { fail } from '../agent/helpers';
import { page } from '../agent/rerenderPage';


class CountingModel implements ModelProvider {
  calls = 0;
  async complete(_req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    return { finishReason: 'stop', message: { role: 'assistant', content: 'Not expected.' } };
  }
}

/** Runs the agent task on the page (as the owner would, autonomous mode). */
async function agentTask(instruction: string, p = page()) {
  const model = new CountingModel();
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: p.execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async (id) => ({ id, windowId: 1, url: p.state.url, title: 'Synthetic form', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    nativeRoutes: true,
  });
  let t = await orch.start({ instruction, tabId: 1 });
  await orch.idle(t.id);
  t = await orch.get(t.id);
  return { task: t, model, page: p };
}

const noTasks: WorkflowTaskPort = {
  startPrepared: async () => {
    throw new Error('a compiled workflow must not start an agent task');
  },
  get: async () => {
    throw new Error('unexpected');
  },
  pause: async () => {
    throw new Error('unexpected');
  },
  resume: async () => {
    throw new Error('unexpected');
  },
  stop: async () => {
    throw new Error('unexpected');
  },
  busy: () => false,
  onUpdate: () => () => undefined,
};

async function replay(def: WorkflowDefinition, p: ReturnType<typeof page>, inputs: Record<string, unknown> = {}, opts: { tabUrl?: string } = {}) {
  // A later visit: the page was rendered again, so any ref from the original task would be stale.
  p.rerender();
  const definitions = new MemoryWorkflowDefinitionRepository();
  await definitions.publish(def);
  const runner = new WorkflowRunner({
    definitions,
    runs: new MemoryWorkflowRunRepository(),
    tasks: noTasks,
    executeAction: (a) => p.execute(a),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, url: opts.tabUrl ?? p.state.url, title: 'Synthetic form', active: true, windowId: 1 }) as TabInfo,
    emit: () => undefined,
    sleep: async () => undefined,
  });
  const started = await runner.start({ workflowId: def.id, inputs, tabId: 1 });
  await runner.idle(started.id);
  return { ...(await runner.get(started.id)), runner, id: started.id };
}

function compiled(task: TaskRecord): WorkflowDefinition {
  const c = compileTask(task, new Set(), 0);
  if (!c.ok) throw new Error(`not compiled: ${c.refused.join(' ')}`);
  expect(c.compiled.problems).toEqual([]);
  const v = validateWorkflowDefinition(c.compiled.definition);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return v.definition;
}

const LT05 = 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.';
const FORM = 'Enter 12345 into the Quantity field and verify its value. Ensure the Accept terms checkbox is checked.';

describe('PERF-12: compile a verified task, replay it with zero model calls', () => {
  it('Live Test 05: compiled to one click checked by "1 new Delete button"; each replay clicks once, verifies on the page, 0 model calls', async () => {
    const a = await agentTask(LT05);
    expect(a.task.status).toBe('completed');
    const def = compiled(a.task);
    expect(def.schemaVersion).toBe(2);
    expect(def.steps).toEqual([
      { id: 's1', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Add Element' } }, idempotent: false, expect: [{ kind: 'element', target: { role: 'button', name: 'Delete' }, added: 1 }] },
    ]);
    // Replayed twice on a page that re-renders: each run clicks once and sees exactly one more Delete button.
    const p = page();
    for (const n of [1, 2]) {
      const r = await replay(def, p);
      expect(r.run.status).toBe('completed');
      expect(p.state.deletes).toBe(n);
      expect(r.run.log.some((l) => /Verified on the page: 1 new visible button "Delete"/.test(l.message))).toBe(true);
    }
    expect(p.effects().map((x) => x.type)).toEqual(['click', 'click']);
    expect(p.effects().every((x) => 'target' in x && !x.target?.ref)).toBe(true);
  });

  it('parameterized: the typed value is a parameter and is checked on the page; the checkbox state is checked', async () => {
    const a = await agentTask(FORM);
    expect(a.task.status).toBe('completed');
    const def = compiled(a.task);
    expect(def.parameters.map((x) => x.name)).toEqual(['text_1']);
    const type = def.steps.find((s) => s.type === 'action' && s.action.type === 'type');
    expect(type).toMatchObject({ action: { text: '{{text_1}}' }, expect: [{ kind: 'element', target: { role: 'spinbutton', name: 'Quantity' }, value: '{{text_1}}' }] });
    const check = def.steps.find((s) => s.type === 'action' && s.action.type === 'check');
    expect(check).toMatchObject({ expect: [{ kind: 'element', target: { role: 'checkbox', name: 'Accept terms' }, checked: true }] });
    const p = page();
    const r = await replay(def, p, { text_1: '777' });
    expect(r.run.status).toBe('completed');
    expect(p.state).toMatchObject({ quantity: '777', terms: true });
  });

  it('a page where the click no longer has its effect: the postcondition fails, the click is not repeated, the owner decides', async () => {
    const def = compiled((await agentTask(LT05)).task);
    const p = page({ addsNothing: true });
    const r = await replay(def, p);
    expect(r.run.status).toBe('paused');
    expect(r.run.pending).toMatchObject({ kind: 'uncertain_step' });
    expect(r.run.pending?.message).toMatch(/expected result is not on the page \(expected 1 new visible button "Delete", but 0 appeared \(before 0, after 0\)\)/);
    expect(p.effects()).toHaveLength(1);
  });

  it('an ambiguous description (two Add Element buttons): nothing is clicked and the run pauses', async () => {
    const def = compiled((await agentTask(LT05)).task);
    const p = page({ twoAdds: true });
    const r = await replay(def, p);
    expect(r.run.status).toBe('paused');
    expect(p.state.deletes).toBe(0);
    expect(r.run.log.some((l) => /AMBIGUOUS_TARGET/.test(l.message))).toBe(true);
  });

  it('a field that drops typing: the value check fails; the idempotent step pauses for a retry, nothing is completed', async () => {
    const def = compiled((await agentTask(FORM)).task);
    const p = page({ dropsTyping: true });
    const r = await replay(def, p, { text_1: '777' });
    expect(r.run.status).toBe('paused');
    expect(p.state.terms).toBe(false);
  });

  it('authorization is checked again on replay: a rejected approval performs nothing and pauses', async () => {
    const def = compiled((await agentTask(LT05)).task);
    const p = page({ intercept: (x) => (x.type === 'click' ? fail(x, 'APPROVAL_REJECTED') : undefined) });
    const r = await replay(def, p);
    expect(r.run.status).toBe('paused');
    expect(p.state.deletes).toBe(0);
    expect(r.run.log.some((l) => /You rejected it/.test(l.message))).toBe(true);
  });

  it('allowed sites are checked again on replay: a tab on another site pauses before any action', async () => {
    const def = compiled((await agentTask(LT05)).task);
    expect(def.allowedDomains).toEqual(['forms.example.test']);
    const p = page();
    const r = await replay(def, p, {}, { tabUrl: 'https://elsewhere.example.test/' });
    expect(r.run.status).toBe('paused');
    expect(p.effects()).toHaveLength(0);
  });

  it('a click whose outcome is unknown (timeout) becomes an uncertain step: it is never repeated without the owner', async () => {
    const def = compiled((await agentTask(LT05)).task);
    const p = page({ intercept: (x) => (x.type === 'click' ? fail(x, 'TIMEOUT') : undefined) });
    const r = await replay(def, p);
    expect(r.run.pending).toMatchObject({ kind: 'uncertain_step' });
    expect(p.effects()).toHaveLength(1);
  });
});

describe('PERF-12: preconditions', () => {
  const guarded = (checked: boolean): WorkflowDefinition => ({
    id: 'guarded',
    name: 'Add after accepting terms',
    description: '',
    version: 1,
    parameters: [],
    steps: [
      {
        id: 'add',
        type: 'action',
        action: { type: 'click', target: { role: 'button', name: 'Add Element' } },
        idempotent: false,
        require: [{ kind: 'element', target: { role: 'checkbox', name: 'Accept terms' }, checked }],
        expect: [{ kind: 'element', target: { role: 'button', name: 'Delete' }, added: 1 }],
      },
    ],
    completionCriteria: [],
  });
  it('a precondition not met performs nothing, writes no intent, and pauses with what was expected', async () => {
    const p = page();
    const r = await replay(guarded(true), p);
    expect(r.run.status).toBe('paused');
    expect(r.run.pending).toBeUndefined();
    expect(r.run.log.some((l) => /precondition is not met \(expected checkbox "Accept terms" is checked, but it is not checked\)/.test(l.message))).toBe(true);
    expect(p.effects()).toHaveLength(0);
    expect(r.checkpoints).toHaveLength(0);
  });
  it('a precondition met lets the step run once and verify', async () => {
    const p = page();
    const r = await replay(guarded(false), p);
    expect(r.run.status).toBe('completed');
    expect(p.state.deletes).toBe(1);
  });
});

describe('PERF-12: only fully verified tasks are compiled', () => {
  it('a task with an unverified change, a failure or a question is refused with the reasons', async () => {
    const a = await agentTask(LT05);
    const unverified: TaskRecord = { ...a.task, log: a.task.log.map((e) => (e.kind === 'result' && e.recorded ? { ...e, outcome: { ...e.outcome!, verification: 'no_observable_change' as const } } : e)) };
    expect(compileRefusals(unverified)).toEqual(['1 page-changing action(s) were not verified on the page.']);
    const failed: TaskRecord = { ...a.task, log: [...a.task.log, { at: 0, kind: 'result', text: 'x', actionType: 'click', outcome: { success: false, verification: 'not_applicable', errorCode: 'TARGET_NOT_FOUND' } }] };
    expect(compileRefusals(failed)).toEqual(['1 action(s) of the task failed before it completed.']);
    const asked: TaskRecord = { ...a.task, log: [...a.task.log, { at: 0, kind: 'thought', text: 'Asking the user: Which one?' }] };
    expect(compileRefusals(asked)[0]).toMatch(/asked the owner/);
    expect(compileRefusals({ ...a.task, status: 'failed' })[0]).toMatch(/ended as failed/);
    expect(compileTask({ ...a.task, status: 'stopped' }).ok).toBe(false);
  });
});

describe('PERF-12: an uncertain step is settled from the page, never by repeating it (restarts and timeouts)', () => {
  function runnerOn(p: ReturnType<typeof page>, definitions: MemoryWorkflowDefinitionRepository, runs: MemoryWorkflowRunRepository, execute = (a: BrowserAction) => p.execute(a)) {
    return new WorkflowRunner({
      definitions,
      runs,
      tasks: noTasks,
      executeAction: execute,
      getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
      getTab: async (id) => ({ id, url: p.state.url, title: 'Synthetic form', active: true, windowId: 1 }) as TabInfo,
      emit: () => undefined,
      sleep: async () => undefined,
    });
  }

  /** The worker dies while the compiled click is in flight; `takes` says whether the page got the click. Returns a restarted runner. */
  async function interrupted(takes: boolean) {
    const def = compiled((await agentTask(LT05)).task);
    const p = page();
    p.rerender();
    const definitions = new MemoryWorkflowDefinitionRepository();
    await definitions.publish(def);
    const runs = new MemoryWorkflowRunRepository();
    const dying = runnerOn(p, definitions, runs, async (a) => {
      if (a.type !== 'click') return p.execute(a);
      if (takes) await p.execute(a);
      else p.actions.push(a);
      return new Promise<ActionResult>(() => undefined);
    });
    const { id } = await dying.start({ workflowId: def.id, inputs: {}, tabId: 1 });
    for (let i = 0; i < 200 && !(await runs.checkpoints(id)).some((c) => c.state === 'intent'); i++) await new Promise((r) => setTimeout(r, 5));
    const runner = runnerOn(p, definitions, runs);
    expect(await runner.recover()).toEqual([id]);
    return { runner, id, p, runs };
  }

  it('restart after the click took effect: "Check the page" finds 1 new Delete button and completes, with no second click and 0 model calls', async () => {
    const { runner, id, p, runs } = await interrupted(true);
    let view = await runner.get(id);
    expect(view.run.pending).toMatchObject({ kind: 'uncertain_step' });
    // The count before the click was saved with its intent, so "1 new" can be checked after the restart.
    expect((await runs.checkpoints(id)).find((c) => c.state === 'intent')?.baseline).toEqual({ [JSON.stringify({ role: 'button', name: 'Delete' })]: 0 });
    await runner.resolve(id, 'verify');
    await runner.idle(id);
    view = await runner.get(id);
    expect(view.run.status).toBe('completed');
    expect(p.state.deletes).toBe(1);
    expect(p.effects().filter((a) => a.type === 'click')).toHaveLength(1);
    expect(view.run.log.some((l) => /Verified on the page after the uncertain attempt: 1 new visible button "Delete"\. The step was not performed again\./.test(l.message))).toBe(true);
    expect(view.run.stats?.actions).toBe(0);
  });

  it('restart before the click reached the page: still uncertain after the check, nothing clicked; "repeat" (the owner\'s choice) clicks once', async () => {
    const { runner, id, p } = await interrupted(false);
    await runner.resolve(id, 'verify');
    await runner.idle(id);
    let view = await runner.get(id);
    expect(view.run.status).toBe('paused');
    expect(view.run.pending?.message).toMatch(/expected result is still not on the page \(expected 1 new visible button "Delete", but 0 appeared .*\)\. It was not performed again\./);
    expect(p.state.deletes).toBe(0);
    expect(p.effects().filter((a) => a.type === 'click')).toHaveLength(1); // only the lost attempt
    await runner.resolve(id, 'repeat');
    await runner.idle(id);
    view = await runner.get(id);
    expect(view.run.status).toBe('completed');
    expect(p.state.deletes).toBe(1);
  });

  it('a timeout after the page took the click: the check settles it as done; the click is never repeated', async () => {
    const def = compiled((await agentTask(LT05)).task);
    let first = true;
    const p = page();
    const timedOut = page({
      intercept: (x) => {
        if (x.type !== 'click' || !first) return undefined;
        first = false;
        void p.execute(x);
        return fail(x, 'TIMEOUT');
      },
    });
    // The intercepting page reports TIMEOUT; the effect lands on `p`, which the runner reads.
    const definitions = new MemoryWorkflowDefinitionRepository();
    await definitions.publish(def);
    const runner = runnerOn(p, definitions, new MemoryWorkflowRunRepository(), (a) => (a.type === 'snapshot' ? p.execute(a) : timedOut.execute(a)));
    const { id } = await runner.start({ workflowId: def.id, inputs: {}, tabId: 1 });
    await runner.idle(id);
    expect((await runner.get(id)).run.pending).toMatchObject({ kind: 'uncertain_step' });
    await runner.resolve(id, 'verify');
    await runner.idle(id);
    expect((await runner.get(id)).run.status).toBe('completed');
    expect(p.state.deletes).toBe(1);
    expect(p.effects().filter((a) => a.type === 'click')).toHaveLength(1);
  });

  it('a step without postconditions cannot be "checked": the owner is told to decide, and nothing changes', async () => {
    const def: WorkflowDefinition = {
      id: 'unchecked',
      name: 'Add without a check',
      description: '',
      version: 1,
      parameters: [],
      steps: [{ id: 'add', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Add Element' } }, idempotent: false }],
      completionCriteria: [],
    } as unknown as WorkflowDefinition;
    const p = page({ intercept: (x) => (x.type === 'click' ? fail(x, 'TIMEOUT') : undefined) });
    const r = await replay(def, p);
    expect(r.run.pending).toMatchObject({ kind: 'uncertain_step' });
    await expect(r.runner.resolve(r.id, 'verify')).rejects.toMatchObject({ code: 'INVALID_ACTION', message: expect.stringContaining('has no expected result to check') });
    expect((await r.runner.get(r.id)).run.pending).toMatchObject({ kind: 'uncertain_step' });
    expect(p.effects()).toHaveLength(1);
  });
});
