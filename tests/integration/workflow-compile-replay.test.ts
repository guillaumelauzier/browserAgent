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
import type { BrowserAction, ElementTarget } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { compileRefusals, compileTask } from '../../src/workflows/compile';
import { matchesTarget } from '../../src/workflows/checks';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition } from '../../src/workflows/types';
import { el, fail, ok } from '../agent/helpers';

const URL = 'https://forms.example.test/';

class CountingModel implements ModelProvider {
  calls = 0;
  async complete(_req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    return { finishReason: 'stop', message: { role: 'assistant', content: 'Not expected.' } };
  }
}

interface PageOpts {
  /** The Add Element button no longer adds anything (the site changed). */
  addsNothing?: boolean;
  /** Two "Add Element" buttons: the description is ambiguous. */
  twoAdds?: boolean;
  /** The field silently drops what is typed. */
  dropsTyping?: boolean;
  /** Each action's result is decided here first (approval rejected, timeout, …). */
  intercept?: (a: BrowserAction) => ActionResult | undefined;
}

/**
 * A synthetic page that re-renders: refs are stable between renders (as the content script's ref registry keeps them
 * for the same node), and every render (each Add Element click, or `rerender()`) hands out new ones; refs from an
 * earlier render are stale.
 */
function page(o: PageOpts = {}) {
  const state = { deletes: 0, quantity: '', terms: false, url: URL };
  let gen = 0;
  const actions: BrowserAction[] = [];
  const base = (): Omit<ResolvedElement, 'ref'>[] => [
    { ...el({ ref: '', role: 'heading', name: 'Synthetic form', tag: 'h1' }) },
    { ...el({ ref: '', role: 'button', name: 'Add Element', tag: 'button', type: 'button' }) },
    ...(o.twoAdds ? [el({ ref: '', role: 'button', name: 'Add Element', tag: 'button', type: 'button' })] : []),
    { ...el({ ref: '', role: 'spinbutton', name: 'Quantity', tag: 'input', type: 'number', editable: true, value: state.quantity, inForm: true }) },
    { ...el({ ref: '', role: 'checkbox', name: 'Accept terms', tag: 'input', type: 'checkbox', checked: state.terms }) },
    ...Array.from({ length: state.deletes }, () => el({ ref: '', role: 'button', name: 'Delete', tag: 'button', type: 'button' })),
  ];
  let current: ResolvedElement[] = [];
  const rerender = () => gen++;
  const snapshot = (): PageSnapshot => {
    current = base().map((e, i) => ({ ...e, ref: `g${gen}e${i}` }) as ResolvedElement);
    return { url: state.url, title: 'Synthetic form', documentId: `doc${gen}`, viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: current, truncated: 0, frames: [], headings: [] };
  };
  /** Resolves like the controller: a ref of the current render, or a description matching exactly one element. */
  const resolve = (a: BrowserAction, t: ElementTarget): ResolvedElement | ActionResult => {
    if (t.ref) {
      const hit = current.find((e) => e.ref === t.ref);
      return hit ?? fail(a, 'STALE_REF');
    }
    const live = snapshot().elements.filter((e) => matchesTarget(e, t));
    if (live.length > 1) return fail(a, 'AMBIGUOUS_TARGET');
    return live[0] ?? fail(a, 'TARGET_NOT_FOUND');
  };
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    actions.push(a);
    const pre = o.intercept?.(a);
    if (pre) return pre;
    if (a.type === 'navigate') {
      state.url = a.url;
      return ok(a, 'verified', { url: a.url });
    }
    if (!('target' in a) || !a.target) return ok(a);
    const target = resolve(a, a.target);
    if ('success' in target) return target;
    const done = (status: ActionResult['verification']['status'] = 'verified'): ActionResult => ({ ...ok(a, status), target });
    switch (a.type) {
      case 'click':
        if (target.name === 'Add Element' && !o.addsNothing) state.deletes++;
        rerender();
        return done();
      case 'type':
        if (target.name === 'Quantity' && !o.dropsTyping) state.quantity = a.text;
        return done(o.dropsTyping ? 'failed' : 'verified');
      case 'check':
        if (target.name === 'Accept terms') state.terms = a.checked;
        return done();
      default:
        return done();
    }
  };
  return { execute, actions, state, rerender, effects: () => actions.filter((a) => a.type !== 'snapshot') };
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
