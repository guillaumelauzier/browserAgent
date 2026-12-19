/** M5: an agent step gets what is left of the workflow's budget as its own limits, and its page loads count. */
import { describe, expect, it } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import type { TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { usageOf, WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import type { WorkflowDefinition, WorkflowStep } from '../../src/workflows/types';
import { ok } from '../agent/helpers';

type StartInput = Parameters<WorkflowTaskPort['startPrepared']>[0];

/** Agent stand-in: every task ends at once as `end(input)` says. */
class Tasks implements WorkflowTaskPort {
  started: StartInput[] = [];
  private fns = new Set<(t: TaskRecord) => void>();
  private tasks = new Map<string, TaskRecord>();
  constructor(private readonly end: (input: StartInput) => Partial<TaskRecord>) {}
  async startPrepared(input: StartInput): Promise<TaskRecord> {
    this.started.push(structuredClone(input));
    const t = { id: `task_${this.started.length}`, instruction: input.instruction, status: 'running', mode: 'autonomous', variables: {}, completed: [], log: [], stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 0, updatedAt: 0, workflowRunId: input.workflowRunId, ...(input.workflowLimits && { workflowLimits: input.workflowLimits }) } as unknown as TaskRecord;
    this.tasks.set(t.id, t);
    queueMicrotask(() => {
      const done = { ...t, ...this.end(input) } as TaskRecord;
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

const def = (steps: WorkflowStep[], over: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({ id: 'wf', name: 'Limits', description: '', version: 1, parameters: [], steps, completionCriteria: [], ...over });
const go: WorkflowStep = { id: 'go', type: 'action', action: { type: 'navigate', url: 'https://shop.example/' }, idempotent: true };
const agent = (id: string): WorkflowStep => ({ id, type: 'agent', instruction: 'Find the Example widget' });
const stats = (actions: number) => ({ actions, verified: 0, unverified: 0, failed: 0, modelCalls: 1 });

async function run(d: WorkflowDefinition, end: (input: StartInput) => Partial<TaskRecord>) {
  const definitions = new MemoryWorkflowDefinitionRepository();
  await definitions.publish(d);
  const tasks = new Tasks(end);
  const runner = new WorkflowRunner({
    definitions,
    runs: new MemoryWorkflowRunRepository(),
    tasks,
    executeAction: async (a) => ok(a),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, url: 'https://shop.example/', title: 't', active: true, windowId: 1 }) as TabInfo,
    emit: () => undefined,
    sleep: async () => undefined,
  });
  const r = await runner.start({ workflowId: d.id, inputs: {}, tabId: 3 });
  await runner.idle(r.id);
  return { tasks, ...(await runner.get(r.id)) };
}

describe('agent steps within a workflow budget (M5)', () => {
  it('hands each agent step what is left of maxActions and maxPages, and counts its page loads', async () => {
    const s = await run(def([go, agent('a'), agent('b')], { budget: { maxActions: 10, maxPages: 5 } }), () => ({ status: 'completed', summary: 'ok', stats: stats(3), pageLoads: 2 }));
    expect(s.run.status).toBe('completed');
    // After the navigate step: 9 actions and 4 pages left; after agent step a (3 actions, 2 pages): 6 and 2.
    expect(s.tasks.started.map((i) => i.workflowLimits)).toEqual([
      { maxActions: 9, maxPages: 4 },
      { maxActions: 6, maxPages: 2 },
    ]);
    expect(usageOf(s.run)).toMatchObject({ agentActions: 6, pages: 5 });
  });

  it('only the limits the workflow sets are passed, and none without a budget', async () => {
    const a = await run(def([agent('a')], { budget: { maxMinutes: 5 } }), () => ({ status: 'completed', stats: stats(1) }));
    expect(a.tasks.started[0]!.workflowLimits).toBeUndefined();
    const b = await run(def([agent('a')], { budget: { maxPages: 3 } }), () => ({ status: 'completed', stats: stats(1) }));
    expect(b.tasks.started[0]!.workflowLimits).toEqual({ maxPages: 3 });
    const c = await run(def([agent('a')]), () => ({ status: 'completed', stats: stats(1), pageLoads: 1 }));
    expect(c.tasks.started[0]!.workflowLimits).toBeUndefined();
    expect(usageOf(c.run).pages).toBe(1);
  });

  it('an agent step that stops at the limits fails the run with BUDGET_EXCEEDED, not as a step to settle', async () => {
    const s = await run(def([go, agent('a'), { ...go, id: 'again' }], { budget: { maxActions: 4 } }), (input) => ({
      status: 'failed',
      error: "The workflow's budget allowed this step 3 browser action(s), and they are used up.",
      stats: stats(input.workflowLimits!.maxActions!),
    }));
    expect(s.run.status).toBe('failed');
    expect(s.run.error).toContain('Step "a" stopped at the workflow\'s budget');
    expect(s.run.pending).toBeUndefined();
    const last = s.checkpoints.filter((c) => c.stepPath[0] === 'a').pop()!;
    expect(last).toMatchObject({ state: 'failed', error: { code: 'BUDGET_EXCEEDED' } });
    // The run never went past the budget: 1 action step + 3 agent actions.
    expect((s.run.stats?.actions ?? 0) + usageOf(s.run).agentActions).toBe(4);
  });

  it('a page load refused at the limit also fails the run; other failures stay steps to settle', async () => {
    const refused = { at: 0, kind: 'result' as const, text: 'REFUSED (BUDGET_EXCEEDED)', outcome: { success: false, verification: 'not_applicable' as const, errorCode: 'BUDGET_EXCEEDED' } };
    const p = await run(def([agent('a')], { budget: { maxPages: 1 } }), () => ({ status: 'failed', error: 'pages used up', stats: stats(1), pageLoads: 1, log: [refused] }));
    expect(p.run.status).toBe('failed');
    expect(p.run.error).toContain('pages used up');
    // Within its limits, an agent step that fails may have done part of the work: the person settles it.
    const q = await run(def([agent('a')], { budget: { maxActions: 10 } }), () => ({ status: 'failed', error: 'gave up', stats: stats(2) }));
    expect(q.run.status).toBe('paused');
    expect(q.run.pending?.kind).toBe('uncertain_step');
  });
});
