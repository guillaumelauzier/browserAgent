/** M5 phase 5.4: per-workflow budgets and per-domain permission profiles in the workflow engine. */
import { describe, expect, it } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import type { DomainProfile } from '../../src/security/policy/types';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { usageOf, WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition, WorkflowStep } from '../../src/workflows/types';
import { fail, ok } from '../agent/helpers';

type StartInput = Parameters<WorkflowTaskPort['startPrepared']>[0];

/** Agent stand-in: every task completes at once having performed `actions` browser actions. */
class DoneTasks implements WorkflowTaskPort {
  started: StartInput[] = [];
  private fns = new Set<(t: TaskRecord) => void>();
  private tasks = new Map<string, TaskRecord>();
  constructor(private readonly actions: number) {}
  async startPrepared(input: StartInput): Promise<TaskRecord> {
    this.started.push(input);
    const t = { id: `task_${this.started.length}`, instruction: input.instruction, status: 'running', mode: 'autonomous', variables: {}, completed: [], log: [], stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 0, updatedAt: 0, workflowRunId: input.workflowRunId } as unknown as TaskRecord;
    this.tasks.set(t.id, t);
    queueMicrotask(() => {
      const done = { ...t, status: 'completed', summary: 'ok', stats: { ...t.stats, actions: this.actions } } as TaskRecord;
      this.tasks.set(t.id, done);
      for (const f of this.fns) f(structuredClone(done));
    });
    return structuredClone(t);
  }
  async get(id: string) {
    return structuredClone(this.tasks.get(id)!);
  }
  async pause(id: string) {
    return this.get(id);
  }
  async resume(id: string) {
    return this.get(id);
  }
  async stop(id: string) {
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

const def = (steps: WorkflowStep[], over: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({ id: 'wf', name: 'Budgeted', description: '', version: 1, parameters: [], steps, completionCriteria: [], ...over });
const go = (id: string, path = id): WorkflowStep => ({ id, type: 'action', action: { type: 'navigate', url: `https://shop.test/${path}` }, idempotent: true });
const read = (id: string): WorkflowStep => ({ id, type: 'action', action: { type: 'extractText' }, idempotent: true });
const press = (id: string): WorkflowStep => ({ id, type: 'action', action: { type: 'click', target: { role: 'button', name: 'Next' } }, idempotent: false });

async function setup(d: WorkflowDefinition, o: { exec?: (a: BrowserAction) => ActionResult; stepMs?: number; agentActions?: number } = {}) {
  const definitions = new MemoryWorkflowDefinitionRepository();
  await definitions.publish(d);
  let clock = 1_000;
  const calls: { action: BrowserAction; profiles: readonly DomainProfile[] | undefined }[] = [];
  const tasks = new DoneTasks(o.agentActions ?? 0);
  const runner = new WorkflowRunner({
    definitions,
    runs: new MemoryWorkflowRunRepository(),
    tasks,
    executeAction: async (action, opts) => {
      calls.push({ action, profiles: opts?.domainProfiles });
      clock += o.stepMs ?? 0;
      return o.exec ? o.exec(action) : ok(action);
    },
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, url: 'https://shop.test/', title: 't', active: true, windowId: 1 }) as TabInfo,
    emit: () => undefined,
    now: () => clock,
    sleep: async () => undefined,
  });
  const start = async () => {
    const r = await runner.start({ workflowId: d.id, inputs: {}, tabId: 3 });
    await runner.idle(r.id);
    return runner.get(r.id);
  };
  return { runner, calls, tasks, start, advance: (ms: number) => (clock += ms) };
}

describe('WorkflowRunner budgets (M5 phase 5.4)', () => {
  it('maxActions: the step past the limit is never started and the run fails with the reason', async () => {
    const s = await setup(def([read('a'), read('b'), press('c')], { budget: { maxActions: 2 } }));
    const { run, checkpoints } = await s.start();
    expect(s.calls.map((c) => c.action.type)).toEqual(['extractText', 'extractText']);
    expect(run.status).toBe('failed');
    expect(run.error).toBe('Step "c" was not started: this workflow\'s budget allows 2 browser action(s) per run and 2 were used. Publish a new version with a higher budget to allow more.');
    // No intent was written for the refused step: nothing is left uncertain.
    expect(checkpoints.some((c) => c.stepPath[0] === 'c')).toBe(false);
    expect(run.pending).toBeUndefined();
  });

  it('maxPages counts page loads only; other actions go on', async () => {
    const s = await setup(def([go('one'), read('r1'), go('two'), read('r2')], { budget: { maxPages: 1 } }));
    const { run } = await s.start();
    expect(s.calls.map((c) => c.action.type)).toEqual(['navigate', 'extractText']);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Step "two" was not started: this workflow\'s budget allows 1 page load(s) per run and 1 were used');
    expect(usageOf(run)).toMatchObject({ pages: 1 });
  });

  it('a failed page load that may have started still counts', async () => {
    const s = await setup(def([go('one'), go('two')], { budget: { maxPages: 1 } }), { exec: (a) => (a.type === 'navigate' ? fail(a, 'TIMEOUT') : ok(a)) });
    const first = await s.start();
    // The idempotent navigation failed and the run paused; resuming would load a second page, which the budget refuses.
    expect(first.run.status).toBe('paused');
    await s.runner.resume(first.run.id);
    await s.runner.idle(first.run.id);
    const { run } = await s.runner.get(first.run.id);
    expect(s.calls).toHaveLength(1);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Step "one" was not started');
  });

  it('maxMinutes counts running time only, not time paused for a person', async () => {
    const s = await setup(def([read('a'), { id: 'wait', type: 'pauseForUser', message: 'Sign in' }, read('b'), read('c')], { budget: { maxMinutes: 1 } }), { stepMs: 25_000 });
    const first = await s.start();
    expect(first.run.pending?.kind).toBe('user_step');
    s.advance(60 * 60_000); // an hour waiting for the person is not running time
    await s.runner.continue(first.run.id);
    await s.runner.idle(first.run.id);
    const { run } = await s.runner.get(first.run.id);
    // Running time before each step: a 0 s, b 25 s, c 50 s, all under a minute; the hour paused is not counted.
    expect(s.calls.map((c) => c.action.type)).toEqual(['extractText', 'extractText', 'extractText']);
    expect(run.status).toBe('completed');
    expect(usageOf(run).activeMs).toBe(75_000);
  });

  it('maxMinutes stops the run once the running time is used', async () => {
    const s = await setup(def([read('a'), read('b'), read('c')], { budget: { maxMinutes: 1 } }), { stepMs: 40_000 });
    const { run } = await s.start();
    expect(s.calls).toHaveLength(2);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Step "c" was not started: this workflow\'s budget allows 1 minute(s) of running time per run');
  });

  it("an agent step's own actions count towards maxActions", async () => {
    const s = await setup(def([{ id: 'agent', type: 'agent', instruction: 'Fill the form' }, read('after')], { budget: { maxActions: 4 } }), { agentActions: 4 });
    const { run } = await s.start();
    expect(s.tasks.started).toHaveLength(1);
    expect(s.calls).toHaveLength(0);
    expect(usageOf(run).agentActions).toBe(4);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Step "after" was not started');
  });

  it('a run without a budget is unchanged and still records its usage', async () => {
    const s = await setup(def([go('one'), read('r')]));
    const { run } = await s.start();
    expect(run.status).toBe('completed');
    expect(run.stats).toEqual({ steps: 2, actions: 2, agentTasks: 0 });
    expect(usageOf(run)).toEqual({ agentActions: 0, pages: 1, activeMs: 0 });
  });
});

describe('WorkflowRunner permission profiles (M5 phase 5.4)', () => {
  const profiles: DomainProfile[] = [{ domain: 'shop.test', mode: 'read_only' }];

  it('passes the profiles to the controller with every action step, and to agent steps', async () => {
    const s = await setup(def([read('a'), { id: 'agent', type: 'agent', instruction: 'Look around' }], { domainProfiles: profiles }));
    const { run } = await s.start();
    expect(run.status).toBe('completed');
    expect(s.calls[0]!.profiles).toEqual(profiles);
    expect(s.tasks.started[0]!.domainProfiles).toEqual(profiles);
  });

  it('without profiles nothing extra is passed', async () => {
    const s = await setup(def([read('a'), { id: 'agent', type: 'agent', instruction: 'Look around' }]));
    await s.start();
    expect(s.calls[0]!.profiles).toBeUndefined();
    expect(s.tasks.started[0]!.domainProfiles).toBeUndefined();
  });

  it('a change the profile blocks is "not performed": the run pauses and nothing is uncertain', async () => {
    const s = await setup(def([press('c')], { domainProfiles: profiles }), { exec: (a) => (a.type === 'click' ? fail(a, 'POLICY_BLOCKED') : ok(a)) });
    const { run, checkpoints } = await s.start();
    expect(run.status).toBe('paused');
    expect(run.pending).toBeUndefined();
    expect(checkpoints.map((c) => c.state)).toEqual(['intent', 'failed']);
    expect(run.error).toContain('POLICY_BLOCKED');
  });
});
