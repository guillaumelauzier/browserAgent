/**
 * Live Test 04 / #144: multi-step browser task benchmark. `npm run bench:multistep`.
 *
 * The target workflow "Navigate to an authorized URL → verify the destination →
 * read the title → complete", measured through the whole orchestrator with a
 * scripted model and a fake browser, in three shapes:
 *
 * A. Deterministic: the plan step names the address. No model decision, no
 *    summary call; one navigation; the title from the tab record.
 * B. Hybrid: the navigation step has no address of its own ("Open the guide"),
 *    so the model chooses the navigation; the title and completion stay
 *    deterministic where they can.
 * C. Refusal loop: the model keeps proposing the same refused click (the live
 *    failure). Inference on the step stops at the second identical proposal.
 *
 * Model calls are counted, not timed: with a local model each one costs seconds
 * (about 51 s between the two refused proposals in the live report), so the
 * count is the number that matters. The times are the extension's own
 * overhead with fakes. Not a live Chrome, Ollama or Apple Silicon measurement.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator, MAX_IDENTICAL_REFUSALS } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const RUNS = 25;
const START = 'https://start.example.test/home';
const DEST = 'https://docs.example.test/guide';
const TITLE = 'Synthetic Guide';
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

type Step = { id: string; kind: 'subgoal'; description: string };
const tool = (name: string, args: Record<string, unknown>): CompletionResponse => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] } });

class Model implements ModelProvider {
  actor = 0;
  summary = 0;
  /** Every model call (goal, plan, decisions, summary). */
  total = 0;
  constructor(private steps: Step[], private act: (n: number) => [string, Record<string, unknown>]) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.total++;
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return tool('submit_task', { goal: 'Open the guide and report its title', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return tool('submit_plan', { steps: this.steps });
    if (!names.length) {
      this.summary++;
      return { finishReason: 'stop', message: { role: 'assistant', content: `The title is "${TITLE}".` } };
    }
    return tool(...this.act(++this.actor));
  }
}

async function runOnce(steps: Step[], act: (n: number) => [string, Record<string, unknown>]) {
  let url = START;
  const actions: BrowserAction[] = [];
  const snapshot = (): PageSnapshot => ({ url, title: url === DEST ? TITLE : 'Start', documentId: url, viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [el({ ref: 'e12', role: 'link', name: 'Unrelated', tag: 'a' })], truncated: 0, frames: [], headings: [] });
  const model = new Model(steps, act);
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a): Promise<ActionResult> => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
      actions.push(a);
      if (a.type === 'navigate') {
        url = a.url;
        return ok(a, 'verified', { url });
      }
      return ok(a);
    },
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async (id) => ({ id, windowId: 1, url, title: url === DEST ? TITLE : 'Start', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const t0 = performance.now();
  const started = await orch.start({ instruction: `Go to ${DEST} and tell me the page title.`, tabId: 1 });
  await orch.idle(started.id);
  const ms = performance.now() - t0;
  const task: TaskRecord = await orch.get(started.id);
  return { ms, task, actions, actor: model.actor, summary: model.summary };
}

const TITLE_STEP: Step = { id: 's2', kind: 'subgoal', description: 'Retrieve the webpage title' };
const SCENARIOS = {
  deterministic: { steps: [{ id: 's1', kind: 'subgoal', description: `Navigate to ${DEST}` }, TITLE_STEP] as Step[], act: (): [string, Record<string, unknown>] => ['give_up', { reason: 'not expected' }] },
  hybrid: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the guide' }, TITLE_STEP] as Step[], act: (n: number): [string, Record<string, unknown>] => (n === 1 ? ['navigate', { url: DEST }] : ['step_done', { evidence: `The tab is at ${DEST}` }]) },
  refusalLoop: { steps: [{ id: 's1', kind: 'subgoal', description: 'Find the installation section' }] as Step[], act: (): [string, Record<string, unknown>] => ['click', { ref: 'e99' }] },
};

/** Live Test 05: a synthetic add/remove page driven through the orchestrator; `steps` decides whether the engine applies. */
async function runClick(steps: Step[], act: (n: number) => [string, Record<string, unknown>], instruction = 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.') {
  let deletes = 0;
  const clicks: BrowserAction[] = [];
  const page = (): PageSnapshot => ({
    url: START,
    title: 'Add/remove',
    documentId: 'd',
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: [el({ ref: 'e2', role: 'button', name: 'Add Element', tag: 'button' }), ...Array.from({ length: deletes }, (_, i) => el({ ref: `e${10 + i}`, role: 'button', name: 'Delete', tag: 'button' }))],
    truncated: 0,
    frames: [],
    headings: [],
  });
  const model = new Model(steps, act);
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a): Promise<ActionResult> => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', page());
      if (a.type === 'click') {
        clicks.push(a);
        if (a.target.ref === 'e2') deletes++;
      }
      return ok(a, 'verified', { url: START });
    },
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async (id) => ({ id, windowId: 1, url: START, title: 'Add/remove', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const t0 = performance.now();
  const started = await orch.start({ instruction, tabId: 1 });
  await orch.idle(started.id);
  const ms = performance.now() - t0;
  return { ms, task: await orch.get(started.id), clicks: clicks.length, deletes, calls: model.total };
}

describe('multi-step browser task benchmark (Live Test 04)', () => {
  const rows: string[] = [];

  it('A. deterministic: navigate → verify → title → complete with zero model decisions and no summary call', async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await runOnce(SCENARIOS.deterministic.steps, SCENARIOS.deterministic.act);
      expect(r.task.status).toBe('completed');
      expect(r.actor).toBe(0);
      expect(r.summary).toBe(0);
      expect(r.actions.map((a) => a.type)).toEqual(['navigate']);
      expect(r.task.stats.failed).toBe(0);
      expect(r.task.summary).toContain(`Page title: "${TITLE}"`);
      times.push(r.ms);
    }
    rows.push(`A deterministic   model decisions 0, summary calls 0, browser actions 1; overhead median ${pct(times, 50).toFixed(2)} ms, p95 ${pct(times, 95).toFixed(2)} ms`);
  });

  it('B. hybrid: the model chooses the navigation, the title read stays deterministic', async () => {
    const times: number[] = [];
    let calls = 0;
    for (let i = 0; i < RUNS; i++) {
      const r = await runOnce(SCENARIOS.hybrid.steps, SCENARIOS.hybrid.act);
      expect(r.task.status).toBe('completed');
      expect(r.actions.filter((a) => a.type === 'click')).toHaveLength(0);
      expect(r.task.variables.page_title).toBe(TITLE);
      calls = r.actor + r.summary;
      times.push(r.ms);
    }
    // One decision for the navigation (the step's own goal); the title needs none.
    expect(calls).toBeLessThanOrEqual(3);
    rows.push(`B hybrid          model calls ${calls} (decisions + summary), browser actions 1; overhead median ${pct(times, 50).toFixed(2)} ms, p95 ${pct(times, 95).toFixed(2)} ms`);
  });

  it('C. refusal loop: the same refused click ends inference at the second proposal; nothing reaches the browser', async () => {
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await runOnce(SCENARIOS.refusalLoop.steps, SCENARIOS.refusalLoop.act);
      expect(r.actor).toBe(MAX_IDENTICAL_REFUSALS);
      expect(r.actions).toEqual([]);
      expect(r.task.status).toBe('awaiting_plan_approval');
      times.push(r.ms);
    }
    rows.push(`C refusal loop    model decisions ${MAX_IDENTICAL_REFUSALS} then a plan revision for the owner, browser actions 0; overhead median ${pct(times, 50).toFixed(2)} ms, p95 ${pct(times, 95).toFixed(2)} ms`);
    console.log(`\nMulti-step browser task benchmark (${RUNS} runs each; fakes; not a live measurement)\n${rows.join('\n')}\n`);
  });

  it('D. Live Test 05 before/after: model-driven click-and-verify vs the deterministic engine', async () => {
    // Before: a step the engine does not handle; the model clicks, then checks and declares the step done (the live run
    // also asked for screenshots and replanned: 9 calls). After: the exact prompt, compiled without the model
    // (the plan steps below are then unused).
    const before = { steps: [{ id: 's1', kind: 'subgoal', description: 'Add one element to the list and check the result' }] as Step[], act: (n: number): [string, Record<string, unknown>] => (n === 1 ? ['click', { ref: 'e2' }] : ['step_done', { evidence: 'One Delete button is listed.' }]) };
    const after = {
      steps: [
        { id: 's1', kind: 'subgoal', description: 'Click the Add Element button exactly once' },
        { id: 's2', kind: 'subgoal', description: 'Verify that one Delete button appears' },
        { id: 's3', kind: 'subgoal', description: 'Complete the task' },
      ] as Step[],
      act: (): [string, Record<string, unknown>] => ['give_up', { reason: 'not expected' }],
    };
    const res: Record<string, { calls: number; times: number[] }> = { before: { calls: 0, times: [] }, after: { calls: 0, times: [] } };
    for (const [name, sc] of Object.entries({ before, after })) {
      for (let i = 0; i < RUNS; i++) {
        // "Before" adds a sentence the compiler does not take, so the model drives it as in the live run.
        const r = await runClick(sc.steps, sc.act, name === 'before' ? 'Click the Add Element button exactly once. Verify that one Delete button appears. Then summarize the page.' : undefined);
        expect(r.task.status).toBe('completed');
        expect(r.clicks).toBe(1);
        expect(r.deletes).toBe(1);
        expect(r.task.stats.failed).toBe(0);
        res[name]!.calls = r.calls;
        res[name]!.times.push(r.ms);
      }
    }
    expect(res.after!.calls).toBe(0);
    expect(res.after!.calls).toBeLessThan(res.before!.calls);
    for (const [name, r] of Object.entries(res)) rows.push(`D LT05 ${name.padEnd(6)}   model calls ${r.calls}, clicks 1; overhead median ${pct(r.times, 50).toFixed(2)} ms, p95 ${pct(r.times, 95).toFixed(2)} ms`);
    console.log(`\nLive Test 05 before/after (${RUNS} runs each; fakes; not a live measurement)\n${rows.filter((x) => x.startsWith('D')).join('\n')}\n`);
  });
});
