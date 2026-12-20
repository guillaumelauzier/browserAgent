/**
 * PERF-12 (#174) regression benchmark: compiled workflows replay with zero model calls. `npm run bench:workflows`.
 *
 * For each scenario, the task is first done the way an owner would (an agent task through the orchestrator), compiled
 * from its verified log, then replayed by WorkflowRunner on a page that re-renders. Counted independently of the code
 * under test: the replay has no model provider at all and its agent-task port throws, so a model call or an agent
 * task would fail the run; browser actions come from the fake page's own log; model calls of the first (agent) run
 * come from a counting provider. The model-driven baseline is the same work done by a scripted model, one decision per
 * action plus a completion call. Times are the extension's own overhead with fakes: not a live Chrome, Ollama or
 * Apple Silicon measurement, and not a certification of anything.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, TabInfo } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { compileTask } from '../../src/workflows/compile';
import { validateWorkflowDefinition } from '../../src/workflows/schema';
import type { WorkflowDefinition } from '../../src/workflows/types';
import { MemoryWorkflowDefinitionRepository } from '../../src/workflows/WorkflowDefinitionRepository';
import { MemoryWorkflowRunRepository } from '../../src/workflows/WorkflowRunRepository';
import { WorkflowRunner, type WorkflowTaskPort } from '../../src/workflows/WorkflowRunner';
import { fail } from '../agent/helpers';
import { page } from '../agent/rerenderPage';

const RUNS = 25;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const fmt = (xs: number[]) => `median ${pct(xs, 50).toFixed(2)} ms, p95 ${pct(xs, 95).toFixed(2)} ms`;

/** Counts calls; answers with tool calls only when a script is given (the model-driven baseline). */
class CountingModel implements ModelProvider {
  calls = 0;
  private n = 0;
  constructor(private readonly script?: (n: number, tools: string[]) => [string, Record<string, unknown>]) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    const names = (req.tools ?? []).map((t) => t.name);
    const call = (name: string, args: Record<string, unknown>): CompletionResponse => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: `t${this.calls}`, name, arguments: JSON.stringify(args) }] } });
    if (this.script && names.includes('submit_task')) return call('submit_task', { goal: 'Do the task', inputs: {}, constraints: [], success_criteria: [] });
    if (this.script && names.includes('submit_plan')) return call('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Do the task' }] });
    if (this.script && names.length) return call(...this.script(++this.n, names));
    return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
  }
}

async function agentTask(instruction: string, p: ReturnType<typeof page>, model = new CountingModel()): Promise<{ task: TaskRecord; model: CountingModel; ms: number }> {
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
  const t0 = performance.now();
  let t = await orch.start({ instruction, tabId: 1 });
  await orch.idle(t.id);
  t = await orch.get(t.id);
  return { task: t, model, ms: performance.now() - t0 };
}

const noTasks: WorkflowTaskPort = {
  startPrepared: async () => {
    throw new Error('a compiled workflow must not start an agent task');
  },
  get: async () => {
    throw new Error('unexpected');
  },
  pause: async () => undefined as never,
  resume: async () => undefined as never,
  stop: async () => undefined as never,
  busy: () => false,
  onUpdate: () => () => undefined,
};

function compiled(task: TaskRecord): WorkflowDefinition {
  const c = compileTask(task, new Set(), 0);
  if (!c.ok) throw new Error(`not compiled: ${c.refused.join(' ')}`);
  const v = validateWorkflowDefinition(c.compiled.definition);
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return v.definition;
}

function runnerFor(def: WorkflowDefinition, p: ReturnType<typeof page>, execute = (a: BrowserAction) => p.execute(a)) {
  const definitions = new MemoryWorkflowDefinitionRepository();
  const runs = new MemoryWorkflowRunRepository();
  const runner = new WorkflowRunner({
    definitions,
    runs,
    tasks: noTasks,
    executeAction: execute,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, url: p.state.url, title: 'Synthetic form', active: true, windowId: 1 }) as TabInfo,
    emit: () => undefined,
    sleep: async () => undefined,
  });
  return { runner, ready: definitions.publish(def) };
}

const LT05 = 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.';
const FORM = 'Enter 12345 into the Quantity field and verify its value. Ensure the Accept terms checkbox is checked.';

describe('PERF-12 benchmark: compiled workflow replay', () => {
  it('replays: 0 model calls, 0 agent tasks, exactly one browser action per state change', async () => {
    const scenarios = [
      { name: 'LT05 click + "1 new Delete"', instruction: LT05, inputs: {}, actions: 1, effect: (p: ReturnType<typeof page>, n: number) => p.state.deletes === n },
      { name: 'form type + check (param)', instruction: FORM, inputs: { text_1: '777' }, actions: 2, effect: (p: ReturnType<typeof page>) => p.state.quantity === '777' && p.state.terms },
    ];
    const rows: string[] = [];
    for (const sc of scenarios) {
      const first = await agentTask(sc.instruction, page());
      expect(first.task.status).toBe('completed');
      const def = compiled(first.task);
      const times: number[] = [];
      for (let i = 1; i <= RUNS; i++) {
        const p = page();
        p.rerender(); // a later visit: refs from the original task are stale
        const { runner, ready } = runnerFor(def, p);
        await ready;
        const t0 = performance.now();
        const { id } = await runner.start({ workflowId: def.id, inputs: sc.inputs, tabId: 1 });
        await runner.idle(id);
        times.push(performance.now() - t0);
        const run = (await runner.get(id)).run;
        expect(run.status, sc.name).toBe('completed');
        expect(p.effects(), sc.name).toHaveLength(sc.actions);
        expect(sc.effect(p, 1), sc.name).toBe(true);
      }
      expect(pct(times, 95)).toBeLessThan(500);
      rows.push(`${sc.name.padEnd(28)} first run: ${first.model.calls} model call(s), ${first.ms.toFixed(1)} ms | replay: 0 model calls, ${sc.actions} action(s); ${fmt(times)}`);
    }
    console.log(`\nCompiled workflow replay (${RUNS} runs each; fakes; not a live measurement)\n${rows.join('\n')}\n`);
  });

  it('model-driven baseline vs replay for the same click: model calls removed', async () => {
    // The same click done by a model: one decision to click, one to declare the step done.
    const p = page();
    // e1: the Add Element button in the page's first render (see tests/agent/rerenderPage.ts).
    const driven = await agentTask('Use the page to add one element, then finish.', p, new CountingModel((_n, tools) => (tools.includes('click') && p.state.deletes === 0 ? ['click', { ref: 'e1' }] : ['step_done', { evidence: 'One Delete button appeared.' }])));
    expect(driven.task.status).toBe('completed');
    expect(p.state.deletes).toBe(1);
    const replayDef = compiled((await agentTask(LT05, page())).task);
    const q = page();
    q.rerender();
    const { runner, ready } = runnerFor(replayDef, q);
    await ready;
    const { id } = await runner.start({ workflowId: replayDef.id, inputs: {}, tabId: 1 });
    await runner.idle(id);
    expect((await runner.get(id)).run.status).toBe('completed');
    expect(q.state.deletes).toBe(1);
    console.log(`\nSame click: model-driven ${driven.model.calls} model call(s), ${p.effects().length} action(s); compiled replay 0 model calls, ${q.effects().length} action(s)\n`);
    expect(driven.model.calls).toBeGreaterThan(0);
  });

  it('settling an uncertain step from the page: 0 model calls, 0 browser actions, the click never repeated', async () => {
    const def = compiled((await agentTask(LT05, page())).task);
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const p = page();
      p.rerender();
      let first = true;
      // The first click reaches the page but its result is lost (TIMEOUT).
      const { runner, ready } = runnerFor(def, p, async (a) => {
        if (a.type === 'click' && first) {
          first = false;
          await p.execute(a);
          return fail(a, 'TIMEOUT') as ActionResult;
        }
        return p.execute(a);
      });
      await ready;
      const { id } = await runner.start({ workflowId: def.id, inputs: {}, tabId: 1 });
      await runner.idle(id);
      expect((await runner.get(id)).run.pending).toMatchObject({ kind: 'uncertain_step' });
      const before = p.effects().length;
      const t0 = performance.now();
      await runner.resolve(id, 'verify');
      await runner.idle(id);
      times.push(performance.now() - t0);
      expect((await runner.get(id)).run.status).toBe('completed');
      expect(p.effects().length - before).toBe(0);
      expect(p.state.deletes).toBe(1);
    }
    console.log(`\nUncertain step settled from the page (${RUNS} runs; fakes): 0 model calls, 0 actions; ${fmt(times)}\n`);
  });
});
