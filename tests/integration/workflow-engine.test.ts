import { describe, expect, it } from 'vitest';
import type { Plan, TaskRecord, TaskSpec } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../src/shared/types/settings';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition, WorkflowStep } from '../../src/workflows/types';
import { fail, ok } from '../agent/helpers';

type StartInput = Parameters<WorkflowTaskPort['startPrepared']>[0];

/** Agent stand-in: tasks start "running"; the test settles them with finish(). */
class FakeTasks implements WorkflowTaskPort {
  started: StartInput[] = [];
  tasks = new Map<string, TaskRecord>();
  stopped: string[] = [];
  /** Settles each new task right away, if set. */
  auto?: (input: StartInput) => Partial<TaskRecord>;
  private fns = new Set<(t: TaskRecord) => void>();
  private n = 0;

  async startPrepared(input: StartInput): Promise<TaskRecord> {
    this.started.push(input);
    const t = { id: `task_${++this.n}`, instruction: input.instruction, status: 'running', mode: 'autonomous', variables: { ...input.variables }, completed: [], log: [], stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 0, updatedAt: 0, workflowRunId: input.workflowRunId, tabId: input.tabId } as TaskRecord;
    this.tasks.set(t.id, t);
    if (this.auto) {
      const patch = this.auto(input);
      queueMicrotask(() => this.update(t.id, patch));
    }
    return structuredClone(t);
  }
  update(id: string, patch: Partial<TaskRecord>): void {
    const t = { ...this.tasks.get(id)!, ...patch, variables: { ...this.tasks.get(id)!.variables, ...(patch.variables ?? {}) } };
    this.tasks.set(id, t);
    for (const f of this.fns) f(structuredClone(t));
  }
  async get(id: string) {
    return structuredClone(this.tasks.get(id)!);
  }
  async pause(id: string) {
    this.update(id, { status: 'paused' });
    return this.get(id);
  }
  async resume(id: string) {
    this.update(id, { status: 'running' });
    return this.get(id);
  }
  async stop(id: string) {
    this.stopped.push(id);
    if (this.tasks.has(id)) this.update(id, { status: 'stopped' });
    return this.get(id);
  }
  busy() {
    return false;
  }
  onUpdate(fn: (t: TaskRecord) => void) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
}

const def = (steps: WorkflowStep[], over: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({
  id: 'wf',
  name: 'Test flow',
  description: '',
  version: 1,
  parameters: [
    { name: 'site', type: 'url', required: true },
    { name: 'names', type: 'string', required: false, default: 'Ada\nGrace' },
  ],
  steps,
  completionCriteria: [],
  ...over,
});

async function setup(d: WorkflowDefinition, exec: (a: BrowserAction, n: number) => ActionResult = (a) => ok(a), o: { settings?: Settings; tabUrl?: string } = {}) {
  const definitions = new MemoryWorkflowDefinitionRepository();
  await definitions.publish(d);
  const runs = new MemoryWorkflowRunRepository();
  const tasks = new FakeTasks();
  const actions: BrowserAction[] = [];
  const emitted: string[] = [];
  let tabUrl = o.tabUrl ?? 'https://shop.test/';
  const runner = new WorkflowRunner({
    definitions,
    runs,
    tasks,
    executeAction: async (a) => {
      actions.push(a);
      const r = exec(a, actions.length);
      if (r.success && a.type === 'navigate') tabUrl = a.url;
      return r;
    },
    getSettings: async () => o.settings ?? mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, url: tabUrl, title: 't', active: true, windowId: 1 }) as TabInfo,
    emit: (r) => emitted.push(r.status),
    sleep: async () => undefined,
  });
  const start = async (inputs: Record<string, unknown> = { site: 'https://shop.test/' }) => {
    const r = await runner.start({ workflowId: d.id, inputs, tabId: 7 });
    await runner.idle(r.id);
    return r.id;
  };
  const view = (id: string) => runner.get(id);
  return { runner, runs, tasks, actions, emitted, start, view, setTabUrl: (u: string) => (tabUrl = u) };
}

const nav: WorkflowStep = { id: 'open', type: 'action', action: { type: 'navigate', url: '{{site}}orders' }, idempotent: true };
const search = (id = 'search'): WorkflowStep => ({ id, type: 'action', action: { type: 'type', target: { label: 'Search' }, text: '{{name}}', pressEnter: true }, idempotent: false });
const read: WorkflowStep = { id: 'read', type: 'action', action: { type: 'extractText', target: { label: 'Results' } }, idempotent: true };

describe('WorkflowRunner: deterministic action steps', () => {
  it('runs steps in order with inputs and loop items filled in, in the run tab, and records every step', async () => {
    const s = await setup(def([nav, { id: 'each', type: 'forEach', items: 'names', as: 'name', body: [search(), read] }]), (a) => (a.type === 'extractText' ? ok(a, 'not_applicable', { text: 'found' }) : ok(a)));
    const id = await s.start();
    const { run, checkpoints } = await s.view(id);
    expect(run.status).toBe('completed');
    expect(s.actions).toEqual([
      { type: 'navigate', url: 'https://shop.test/orders', tabId: 7 },
      { type: 'type', target: { label: 'Search' }, text: 'Ada', pressEnter: true, tabId: 7 },
      { type: 'extractText', target: { label: 'Results' }, tabId: 7 },
      { type: 'type', target: { label: 'Search' }, text: 'Grace', pressEnter: true, tabId: 7 },
      { type: 'extractText', target: { label: 'Results' }, tabId: 7 },
    ]);
    // Intent before outcome for every step; outputs kept.
    expect(checkpoints.map((c) => `${c.stepPath.join('/')}#${c.iterations.join('.')}:${c.state}`)).toEqual([
      'open#:intent', 'open#:completed',
      'each/search#0:intent', 'each/search#0:completed', 'each/read#0:intent', 'each/read#0:completed',
      'each/search#1:intent', 'each/search#1:completed', 'each/read#1:intent', 'each/read#1:completed',
    ]);
    expect(checkpoints.find((c) => c.state === 'completed' && c.stepPath.at(-1) === 'read')?.output).toBe('found');
    expect(run.stats).toEqual({ steps: 5, actions: 5, agentTasks: 0 });
    expect(run.log.at(-1)?.message).toMatch(/^Completed: 5 step\(s\), 5 browser action\(s\)/);
  });

  it('admits only one initial run while its durable record is being written', async () => {
    const s = await setup(def([read]));
    const original = s.runs.commit.bind(s.runs);
    let release!: () => void;
    let entered!: () => void;
    const committing = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    s.runs.commit = async (update) => {
      if (!update.run.stats?.steps) {
        entered();
        await blocked;
      }
      await original(update);
    };
    const start = () => s.runner.start({ workflowId: 'wf', inputs: { site: 'https://shop.test/' }, tabId: 7 });
    const first = start();
    await committing;
    expect(s.runner.activeLabel()).toContain('workflow run');
    await expect(start()).rejects.toThrow(/another workflow run/i);
    release();
    const run = await first;
    await s.runner.idle(run.id);
    expect(await s.runner.list()).toHaveLength(1);
    expect(s.actions).toHaveLength(1);
  });

  it('holds a possible side effect when dispatch throws after starting it', async () => {
    const flow = def([search('submit'), read], { parameters: [{ name: 'name', type: 'string', required: true }] });
    const s = await setup(flow, (action) => {
      if (action.type === 'type') throw new Error('fixture connection lost after dispatch');
      return ok(action);
    });
    const id = await s.start({ name: 'Ada' });
    expect((await s.view(id)).run.pending).toMatchObject({ kind: 'uncertain_step', stepPath: ['submit'] });
    await expect(s.runner.resume(id)).rejects.toThrow(/may or may not have happened/);
    await s.runner.resolve(id, 'mark_done');
    await s.runner.idle(id);
    expect(s.actions.map((a) => a.type)).toEqual(['type', 'extractText']);
  });

  it('pauses on an action that was not performed, and resuming never repeats completed steps', async () => {
    let missing = true;
    const flow = def([nav, search('s1'), read], { parameters: [{ name: 'site', type: 'url', required: true }, { name: 'name', type: 'string', required: true }] });
    const s = await setup(flow, (a) => (a.type === 'type' && missing ? fail(a, 'TARGET_NOT_FOUND') : ok(a)));
    const id = await s.start({ site: 'https://shop.test/', name: 'Ada' });
    let { run } = await s.view(id);
    expect(run.status).toBe('paused');
    expect(run.error).toContain('Step "s1" failed: TARGET_NOT_FOUND');
    expect(run.pending).toBeUndefined();
    missing = false;
    await s.runner.resume(id);
    await s.runner.idle(id);
    ({ run } = await s.view(id));
    expect(run.status).toBe('completed');
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'type', 'type', 'extractText']);
  });

  it('never repeats a non-idempotent step whose outcome is unknown: a person decides', async () => {
    let n = 0;
    const flow = def([search('pay'), read], { parameters: [{ name: 'site', type: 'url', required: true }, { name: 'name', type: 'string', required: true }] });
    const s = await setup(flow, (a) => (a.type === 'type' && n++ === 0 ? fail(a, 'TIMEOUT', true) : ok(a)));
    const id = await s.start({ site: 'https://shop.test/', name: 'Ada' });
    let { run, checkpoints } = await s.view(id);
    expect(run.status).toBe('paused');
    expect(run.pending).toMatchObject({ kind: 'uncertain_step', stepPath: ['pay'] });
    expect(checkpoints.at(-1)?.state).toBe('uncertain');
    // Resume alone is refused while the question is open.
    await expect(s.runner.resume(id)).rejects.toThrow(/may or may not have happened/);
    // "It happened": continue without repeating it.
    await s.runner.resolve(id, 'mark_done');
    await s.runner.idle(id);
    ({ run } = await s.view(id));
    expect(run.status).toBe('completed');
    expect(s.actions.map((a) => a.type)).toEqual(['type', 'extractText']);

    // "Repeat": runs it once more.
    const s2 = await setup(flow, (a, k) => (a.type === 'type' && k === 1 ? ok(a, 'no_observable_change') : ok(a)));
    const id2 = await s2.start({ site: 'https://shop.test/', name: 'Ada' });
    expect((await s2.view(id2)).run.pending?.message).toContain('the change could not be confirmed (no observable change)');
    await s2.runner.resolve(id2, 'repeat');
    await s2.runner.idle(id2);
    expect((await s2.view(id2)).run.status).toBe('completed');
    expect(s2.actions.map((a) => a.type)).toEqual(['type', 'type', 'extractText']);
  });

  it('retries only idempotent steps, on listed errors, up to the rule', async () => {
    const step: WorkflowStep = { ...read, retry: { maxAttempts: 3, backoffMs: 10, retryOn: ['TIMEOUT'] } };
    const s = await setup(def([step]), (a) => fail(a, 'TIMEOUT', true));
    const id = await s.start();
    const { run } = await s.view(id);
    expect(s.actions).toHaveLength(3);
    expect(run.status).toBe('paused');
    expect(run.error).toContain('The step is idempotent, so resuming runs it again.');
  });

  it("keeps to the workflow's allowed sites before acting, and pauses when a page lands elsewhere", async () => {
    const flow = def([nav, read], { allowedDomains: ['shop.test'] });
    const s = await setup(flow);
    const id = await s.start({ site: 'https://evil.test/' });
    expect(s.actions).toEqual([]);
    expect((await s.view(id)).run.error).toContain('outside this workflow\'s allowed sites (shop.test). Nothing was done.');

    const s2 = await setup(def([read], { allowedDomains: ['shop.test'] }), undefined, { tabUrl: 'https://elsewhere.test/' });
    const id2 = await s2.start();
    expect(s2.actions).toEqual([]);
    expect((await s2.view(id2)).run.error).toContain("The run's tab is on https://elsewhere.test/");

    const s3 = await setup(flow, (a) => (a.type === 'navigate' ? ok(a, 'verified', { url: 'https://login.other.test/' }) : ok(a)));
    const id3 = await s3.start();
    const v3 = await s3.view(id3);
    expect(v3.run.status).toBe('paused');
    expect(v3.run.error).toContain('landed on https://login.other.test/');
    expect(v3.checkpoints.at(-1)).toMatchObject({ stepPath: ['open'], state: 'completed' });
  });

  it('checks inputs before anything runs', async () => {
    const s = await setup(def([nav]));
    await expect(s.runner.start({ workflowId: 'wf', inputs: { site: 'chrome://settings', extra: 1 }, tabId: 7 })).rejects.toThrow(/extra: Not a parameter.*site: Must be an http\(s\) address/);
    expect(await s.runner.list()).toEqual([]);
  });

  it('pauseForUser waits for the person, then continues', async () => {
    const s = await setup(def([nav, { id: 'login', type: 'pauseForUser', message: 'Sign in to {{site}}' }, read]));
    const id = await s.start();
    let { run } = await s.view(id);
    expect(run.status).toBe('paused');
    expect(run.pending).toMatchObject({ kind: 'user_step', message: 'Sign in to https://shop.test/' });
    await expect(s.runner.resume(id)).rejects.toThrow(/Sign in/);
    await s.runner.continue(id);
    await s.runner.idle(id);
    ({ run } = await s.view(id));
    expect(run.status).toBe('completed');
    expect(s.actions.map((a) => a.type)).toEqual(['navigate', 'extractText']);
  });

  it('stops between steps when asked', async () => {
    const s = await setup(def([{ id: 'login', type: 'pauseForUser', message: 'wait' }, read]));
    const id = await s.start();
    const stopped = await s.runner.stop(id);
    expect(stopped.status).toBe('stopped');
    await expect(s.runner.continue(id)).rejects.toThrow();
    expect(s.actions).toEqual([]);
  });
});

describe('WorkflowRunner: agent steps and conditions', () => {
  const agentStep: WorkflowStep = { id: 'fill', type: 'agent', instruction: 'Fill the form for {{name}}' };
  const flow = def([{ id: 'each', type: 'forEach', items: 'names', as: 'name', body: [agentStep] }], { allowedDomains: ['shop.test'] });

  it('hands each agent step to the agent with a one-step plan, limited to the run tab and allowed sites', async () => {
    const s = await setup(flow);
    s.tasks.auto = () => ({ status: 'completed', summary: 'Done.', variables: { order: 'A-1' } });
    const id = await s.start();
    const { run, checkpoints } = await s.view(id);
    expect(run.status).toBe('completed');
    expect(s.tasks.started).toHaveLength(2);
    const first = s.tasks.started[0]!;
    expect(first).toMatchObject({ instruction: 'Fill the form for Ada', tabId: 7, workflowRunId: id, allowedDomains: ['shop.test'], rowLabel: 'Workflow "Test flow", step fill' });
    expect((first.plan as Plan).steps).toEqual([{ id: 's1', kind: 'subgoal', description: 'Fill the form for Ada' }]);
    expect((first.spec as TaskSpec).constraints).toEqual(['Stay on these sites: shop.test.']);
    expect(first.variables).toMatchObject({ name: 'Ada', name_index: 0 });
    expect(checkpoints.find((c) => c.state === 'completed')?.output).toEqual({ taskId: 'task_1', summary: 'Done.', remembered: { order: 'A-1' } });
    expect(run.stats?.agentTasks).toBe(2);
    expect(run.agentTaskId).toBeUndefined();
  });

  it('an agent step that ends without completing is uncertain', async () => {
    const s = await setup(flow);
    s.tasks.auto = () => ({ status: 'failed', error: 'Budget reached.' });
    const id = await s.start();
    const { run } = await s.view(id);
    expect(run.pending).toMatchObject({ kind: 'uncertain_step', stepPath: ['each', 'fill'], iterations: [0] });
    expect(run.pending?.message).toContain('ended without completing (Budget reached.)');
  });

  it('decides an if with a read-only condition task, remembers the answer, and takes the branch', async () => {
    const branchy = def([{ id: 'cookie', type: 'if', condition: 'a cookie banner is visible on {{site}}', then: [{ id: 'dismiss', type: 'action', action: { type: 'click', target: { role: 'button', name: 'Accept' } }, idempotent: false }], else: [read] }]);
    const s = await setup(branchy);
    s.tasks.auto = (input) => ({ status: 'completed', variables: { [`__cond:c`]: input.plan.steps[0]!.kind === 'condition' } });
    const id = await s.start();
    const { run, checkpoints } = await s.view(id);
    expect(run.status).toBe('completed');
    expect(s.tasks.started[0]!.plan.steps[0]).toMatchObject({ kind: 'condition', when: 'a cookie banner is visible on https://shop.test/' });
    expect(s.actions.map((a) => a.type)).toEqual(['click']);
    expect(checkpoints.find((c) => c.stepPath.join('/') === 'cookie' && c.state === 'completed')?.output).toEqual({ result: true, taskId: 'task_1' });
    expect(run.log.some((l) => l.message === 'Condition "a cookie banner is visible on https://shop.test/": yes.')).toBe(true);
  });

  it('needs consent for the model before a run with agent steps starts', async () => {
    const s = await setup(flow, undefined, { settings: DEFAULT_SETTINGS });
    await expect(s.runner.start({ workflowId: 'wf', inputs: { site: 'https://shop.test/' }, tabId: 7 })).rejects.toThrow(/Settings → Privacy/);
  });

  it('pausing the run pauses its agent task, and resuming continues the same task', async () => {
    const s = await setup(def([agentStep], { parameters: [{ name: 'site', type: 'url', required: true }, { name: 'name', type: 'string', required: false, default: 'Ada' }] }));
    const r = await s.runner.start({ workflowId: 'wf', inputs: { site: 'https://shop.test/' }, tabId: 7 });
    await new Promise((res) => setTimeout(res, 0));
    const paused = await s.runner.pause(r.id);
    expect(paused.status).toBe('paused');
    expect(s.tasks.tasks.get('task_1')!.status).toBe('paused');
    await s.runner.resume(r.id);
    await new Promise((res) => setTimeout(res, 0));
    expect(s.tasks.started).toHaveLength(1);
    expect(s.tasks.tasks.get('task_1')!.status).toBe('running');
    s.tasks.update('task_1', { status: 'completed' });
    await s.runner.idle(r.id);
    expect((await s.view(r.id)).run.status).toBe('completed');
  });

  it('stopping the run stops its agent task and does not mark the step uncertain', async () => {
    const s = await setup(def([agentStep], { parameters: [{ name: 'site', type: 'url', required: true }, { name: 'name', type: 'string', required: false, default: 'Ada' }] }));
    const r = await s.runner.start({ workflowId: 'wf', inputs: { site: 'https://shop.test/' }, tabId: 7 });
    await new Promise((res) => setTimeout(res, 0));
    const stopped = await s.runner.stop(r.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.pending).toBeUndefined();
    expect(s.tasks.stopped).toEqual(['task_1']);
  });
});

describe('WorkflowRunner: restart', () => {
  it('after a restart, an interrupted step is uncertain and its agent task is stopped; nothing runs on its own', async () => {
    const s = await setup(def([{ id: 'fill', type: 'agent', instruction: 'Do it' }]));
    const r = await s.runner.start({ workflowId: 'wf', inputs: { site: 'https://shop.test/' }, tabId: 7 });
    await new Promise((res) => setTimeout(res, 0));
    // A new runner over the same storage stands for the restarted worker (the old one, and its listeners, are gone).
    const tasks = new FakeTasks();
    tasks.tasks = new Map(s.tasks.tasks);
    const fresh = new WorkflowRunner({
      definitions: (s.runner as unknown as { d: { definitions: MemoryWorkflowDefinitionRepository } }).d.definitions,
      runs: s.runs,
      tasks,
      executeAction: async (a) => ok(a),
      getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
      getTab: async () => undefined,
      emit: () => undefined,
    });
    expect(await fresh.recover()).toEqual([r.id]);
    const { run } = await fresh.get(r.id);
    expect(run.status).toBe('paused');
    expect(run.pending).toMatchObject({ kind: 'uncertain_step', stepPath: ['fill'] });
    expect(run.agentTaskId).toBeUndefined();
    expect(tasks.stopped).toEqual(['task_1']);
    expect(await fresh.recover()).toEqual([]);
  });

  it('exports the run with the exact definition version', async () => {
    const s = await setup(def([read]));
    const id = await s.start();
    const e = await s.runner.export(id);
    expect(e).toMatchObject({ format: 'browser-agent-workflow-run', formatVersion: 1, definition: { id: 'wf', version: 1 }, run: { id, status: 'completed' } });
    expect(e.checkpoints).toHaveLength(2);
    await s.runner.remove(id);
    expect(await s.runner.list()).toEqual([]);
  });
});
