import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError, type ActionResult, type PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import { withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import { el, fail, ok } from '../agent/helpers';

type ToolStep = { name: string; args?: Record<string, unknown> } | ((req: CompletionRequest) => { name: string; args?: Record<string, unknown> });

/**
 * PERF-03 (#174): the orchestrator asks for reasoning per phase from the
 * performance profile, escalates Balanced decisions after 2 failed or idle
 * decisions in a step, and records the effective value in diagnostics.
 * Fakes only (no model server).
 *
 * Scripted model: answers the interpreter, the planner and the summary
 * automatically, and the actor from a queue of tool calls.
 */
class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  actor: ToolStep[] = [];
  constructor(
    public plan: unknown[],
    public block?: Promise<void>,
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    if (this.block) await Promise.race([this.block, abortPromise(req.signal)]);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Do the task', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.plan });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'All done (summary).' } };
    const next = this.actor.shift();
    if (!next) return reply('give_up', { reason: 'script exhausted' });
    const s = typeof next === 'function' ? next(req) : next;
    return reply(s.name, s.args ?? {});
  }
}

function abortPromise(signal?: AbortSignal): Promise<never> {
  return new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new AgentError('MODEL_ERROR', 'cancelled', false, { cancelled: true }))));
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

function snapshot(elements = [el({ ref: 'e1', name: 'Increment' })], title = 'Counter'): PageSnapshot {
  return { url: 'https://site.test/', title, documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements, truncated: 0, frames: [], headings: [] };
}

function setup(opts: { plan?: unknown[]; settings?: SettingsPatch; execute?: (a: BrowserAction) => ActionResult | Promise<ActionResult>; block?: Promise<void>; title?: string; busy?: () => string | undefined } = {}) {
  const repo = new MemoryTaskRepository();
  const model = new ScriptedModel(opts.plan ?? [{ id: 's1', kind: 'subgoal', description: 'Click increment' }], opts.block);
  let settings: Settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous', ...opts.settings });
  const actions: BrowserAction[] = [];
  const actionOpts: unknown[] = [];
  const events: TaskRecord[] = [];
  let cancelled = 0;
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: async (a, o) => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot(undefined, opts.title));
      actions.push(a);
      actionOpts.push(o);
      return opts.execute ? opts.execute(a) : ok(a);
    },
    // As in production (providerFactory): the request policy applies the reasoning the orchestrator asks for.
    getProvider: async () => withRequestPolicy(model, { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 }),
    getSettings: async () => settings,
    getTab: async () => undefined,
    cancelApprovals: () => void cancelled++,
    emit: (t) => events.push(t),
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    ...(opts.busy && { browserBusy: opts.busy }),
  });
  return {
    orch,
    repo,
    model,
    actions,
    actionOpts,
    events,
    cancelledApprovals: () => cancelled,
    setSettings: (p: SettingsPatch) => (settings = mergeSettings(settings, p)),
    async run(instruction = 'Click increment', tabId = 1) {
      const t = await orch.start({ instruction, tabId });
      await orch.idle(t.id);
      return (await orch.get(t.id))!;
    },
  };
}

describe('ExecutionOrchestrator reasoning per profile (PERF-03)', () => {
  const sent = (s: ReturnType<typeof setup>) => s.model.requests.map((r) => r.reasoning);

  it('Balanced (default): interpret, plan, decisions and summary go out with reasoning off, and diagnostics record off', async () => {
    const s = setup();
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'Clicked.' } }];
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(sent(s).every((r) => r === 'off')).toBe(true);
    expect(t.metrics!.recent.map((c) => c.reasoning)).toEqual(sent(s).map(() => 'off'));
  });

  it('Advanced: interpret, plan and decisions reason with the profile budget; the summary does not', async () => {
    const s = setup({ settings: { performance: { profile: 'advanced', overrides: { advanced: { reasoningBudgetChars: 7_000 } } } } });
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'Clicked.' } }];
    const t = await s.run();
    expect(t.status).toBe('completed');
    const rec = t.metrics!.recent;
    expect(rec.map((c) => [c.phase, c.reasoning])).toEqual([
      ['planning', 'on'],
      ['planning', 'on'],
      ['inference', 'on'],
      ['inference', 'on'],
      ['answer', 'off'],
    ]);
    expect(rec.filter((c) => c.reasoning === 'on').every((c) => c.reasoningBudgetChars === 7_000 && !c.reasoningEscalated)).toBe(true);
  });

  it('Balanced: a decision after 2 failed decisions in the step reasons (escalated); the next step starts off again', async () => {
    let n = 0;
    const s = setup({
      plan: [
        { id: 's1', kind: 'subgoal', description: 'Click increment' },
        { id: 's2', kind: 'subgoal', description: 'Click increment again' },
      ],
      execute: (a) => (++n <= 2 ? fail(a, 'ELEMENT_NOT_FOUND') : ok(a)),
    });
    s.model.actor = [
      { name: 'click', args: { ref: 'e1' } },
      { name: 'scroll', args: { direction: 'down' } },
      { name: 'scroll', args: { direction: 'up' } },
      { name: 'step_done', args: { evidence: 'Scrolled.' } },
      { name: 'click', args: { ref: 'e1' } },
      { name: 'step_done', args: { evidence: 'Clicked again.' } },
    ];
    const t = await s.run();
    const decisions = t.metrics!.recent.filter((c) => /^choosing decision/.test(c.purpose));
    const inStep = (k: string) => decisions.filter((c) => c.purpose.endsWith(`for step ${k}`)).map((c) => [c.reasoning, !!c.reasoningEscalated]);
    // s1: decisions 1–2 fail; 3 (scroll up) and 4 (step_done) reason. s2: off again.
    expect(inStep('s1')).toEqual([
      ['off', false],
      ['off', false],
      ['on', true],
      ['on', true],
    ]);
    expect(inStep('s2')).toEqual([
      ['off', false],
      ['off', false],
    ]);
    expect(decisions.filter((c) => c.reasoning === 'on').every((c) => c.reasoningBudgetChars === 4_000)).toBe(true);
    // The actions the model chose still went through the controller as before.
    expect(s.actions.map((a) => a.type)).toEqual(['click', 'scroll', 'scroll', 'click']);
    expect(t.status).toBe('completed');
  });

  it('Fast: no reasoning even after failed decisions; the provider setting Model default wins over the profile', async () => {
    let n = 0;
    const s = setup({ settings: { performance: { profile: 'fast' } }, execute: (a) => (++n <= 2 ? fail(a, 'ELEMENT_NOT_FOUND') : ok(a)) });
    s.model.actor = [{ name: 'click', args: { ref: 'e1' } }, { name: 'scroll', args: { direction: 'down' } }, { name: 'click', args: { ref: 'e1' } }, { name: 'step_done', args: { evidence: 'Clicked.' } }];
    const t = await s.run();
    expect(sent(s).every((r) => r === 'off')).toBe(true);
    expect(t.metrics!.recent.every((c) => c.reasoning === 'off')).toBe(true);
  });
});
