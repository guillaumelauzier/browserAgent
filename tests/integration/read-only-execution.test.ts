/**
 * #144 regressions with Qwen3-style tool responses (reasoning in <think>, then
 * a native tool call) through the real OpenAI-compatible provider:
 * - a basic page inspection reaches its first browser action without a model
 *   call and finishes in at most one;
 * - a read-only task never dispatches a click, typing, submission or navigation;
 * - hidden elements and already-failed interactions are refused before execution;
 * - decisions that lead to no action are detected, the plan is revised once
 *   (with approval again), then the user is asked: model calls stay bounded;
 * - the task's stage and model-call count are saved while a request is pending,
 *   pause cancels a slow request and stop works;
 * - a prompt that fills the server's runtime context is reported.
 * Synthetic server and page only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator, MAX_IDLE_DECISIONS } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { READ_ONLY_ACTION_TYPES } from '../../src/agent/tools/browserTools';
import type { ModelProviderConfig, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { FIXTURE_URL, fixtureBrowser, qwen3Server } from '../fixtures/qwen3InspectFixture';

const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };

type Wire = { name: string; args: Record<string, unknown> } | string;

/** A Qwen3-style server whose answers come from `decide` (tool names offered, user text). */
function scriptedServer(decide: (tools: string[], user: string) => Wire, opts: { delay?: (signal?: AbortSignal) => Promise<void>; promptTokens?: number } = {}) {
  const seen: string[][] = [];
  let requests = 0;
  const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    requests++;
    const tools = (body.tools ?? []).map((t) => t.function.name);
    seen.push(tools);
    await opts.delay?.(init.signal ?? undefined);
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const user = body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    const d = decide(tools, user);
    const message =
      typeof d === 'string'
        ? { role: 'assistant', content: `<think>\nshort\n</think>\n\n${d}` }
        : { role: 'assistant', content: '<think>\nOne tool now.\n</think>\n\n', tool_calls: [{ id: `call_${requests}`, type: 'function', function: { name: d.name, arguments: JSON.stringify(d.args) } }] };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: typeof d === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: opts.promptTokens ?? 900, completion_tokens: 50 } }));
  };
  return { fetchFn, seen, get requests() {
    return requests;
  } };
}

function setup(fetchFn: (url: string, init: RequestInit) => Promise<Response>, o: { mode?: ExecutionMode; runtimeContext?: number } = {}) {
  const browser = fixtureBrowser();
  const repo = new MemoryTaskRepository();
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: browser.execute,
    getProvider: async () => new OpenAICompatibleProvider(cfg, undefined, fetchFn, 0, false),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: o.mode ?? 'supervised' }),
    getTab: async () => ({ id: 1, url: FIXTURE_URL, title: 'Example Docs — Start', active: true, agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    ...(o.runtimeContext && { runtimeContext: async () => o.runtimeContext }),
  });
  const settle = async (id: string): Promise<TaskRecord> => {
    await orch.idle(id);
    return orch.get(id);
  };
  return { orch, repo, browser, settle };
}

const PAGE_CHANGING: BrowserAction['type'][] = ['click', 'type', 'pressKey', 'select', 'check', 'navigate', 'back', 'forward', 'reload', 'openTab', 'closeTab', 'switchTab', 'clickAt'];

describe('#144 basic page inspection', () => {
  it('supervised: the plan is ready without a model call; after approval the first action needs none and the task finishes in one', async () => {
    const server = qwen3Server();
    const s = setup(server.fetchFn);
    const t0 = await s.orch.start({ instruction: 'Inspect this page', tabId: 1 });
    let t = await s.settle(t0.id);
    expect(t.status).toBe('awaiting_plan_approval');
    expect(t.plan!.steps).toHaveLength(1);
    expect(t.spec!.readOnly).toBe(true);
    expect(server.stats.requests).toBe(0);
    await s.orch.approvePlan(t.id, true);
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
    expect(s.browser.actions.map((a) => a.type)).toEqual(['inspectPage']);
    expect(t.stats.modelCalls).toBe(1);
    expect(server.stats.purposes).toEqual(['summary']);
    expect(t.metrics!.firstActionMs).toBeGreaterThanOrEqual(0);
    expect(t.metrics!.model.promptTokens).toBeGreaterThan(0);
  });

  it('a list of headings or links is answered from the page with no model call at all', async () => {
    const server = qwen3Server();
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'List the links on this page', tabId: 1 })).id);
    expect(t.status).toBe('completed');
    expect(server.stats.requests).toBe(0);
    expect(t.summary).toContain('Guide → https://docs.example.test/guide');
    expect(t.summary).toContain('Partner → https://partner.example.test/ (external)');
  });

  it('a model-planned read-only task: reading steps are combined and nothing but reads is dispatched (≤ 5 calls)', async () => {
    const server = qwen3Server();
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'Find the support email on this page', tabId: 1 })).id);
    expect(t.status).toBe('completed');
    expect(t.plan!.steps).toHaveLength(1);
    expect(t.stats.modelCalls).toBeLessThanOrEqual(5);
    expect(s.browser.actions.length).toBeGreaterThan(0);
    for (const a of s.browser.actions) expect(READ_ONLY_ACTION_TYPES.has(a.type), a.type).toBe(true);
  });
});

describe('#144 read-only tasks never change the page', () => {
  it('a model that insists on clicking, typing, submitting or navigating gets none of those tools and nothing is dispatched', async () => {
    const attempts: Wire[] = [
      { name: 'click', args: { ref: 'e2', reason: 'open the profile menu' } },
      { name: 'type_text', args: { ref: 'e1', text: 'x', press_enter: true } },
      { name: 'navigate', args: { url: 'https://docs.example.test/login' } },
    ];
    let i = 0;
    const server = scriptedServer((tools) => (tools.includes('submit_task') ? { name: 'submit_task', args: { goal: 'Inspect', inputs: {}, constraints: [], success_criteria: [], read_only: true } } : tools.includes('submit_plan') ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Read the page' }] } } : attempts[i++ % attempts.length]!));
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'Tell me about the support options on this page', tabId: 1 })).id);
    expect(t.spec!.readOnly).toBe(true);
    for (const tools of server.seen.slice(2)) for (const forbidden of ['click', 'type_text', 'navigate', 'press_key', 'open_tab', 'select_option', 'set_checked', 'go_back']) expect(tools).not.toContain(forbidden);
    expect(s.browser.actions.filter((a) => PAGE_CHANGING.includes(a.type))).toEqual([]);
    expect(t.status).toBe('paused'); // the model never produced a valid read: invalid output, nothing done
    expect(t.stats.modelCalls).toBeLessThanOrEqual(2 + 3);
  });

  it('the model\'s read_only flag or the user\'s words make a task read-only; a write task is not', async () => {
    const server = qwen3Server();
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 })).id);
    expect(t.spec!.readOnly).toBeUndefined();
  });
});

describe('#144 actions that cannot advance the step', () => {
  const writeTask = (decide: (user: string, n: number) => Wire) => {
    let n = 0;
    return scriptedServer((tools, user) => {
      if (tools.includes('submit_task')) return { name: 'submit_task', args: { goal: 'Open the guide', inputs: {}, constraints: [], success_criteria: [] } };
      if (tools.includes('submit_plan')) return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the guide' }] } };
      if (!tools.length) return 'Done.';
      return decide(user, ++n);
    });
  };

  it('a hidden element is not clicked, and a failed click is not repeated', async () => {
    const server = writeTask((_u, n) => (n <= 2 ? { name: 'click', args: { ref: 'e2' } } : n === 3 ? { name: 'click', args: { ref: 'e1' } } : n === 4 ? { name: 'click', args: { ref: 'e1' } } : { name: 'step_done', args: { evidence: 'stopped trying' } }));
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 })).id);
    const clicks = s.browser.actions.filter((a) => a.type === 'click');
    // e2 is hidden: never dispatched. e1 is dispatched once (it fails in the fixture) and refused the second time.
    expect(clicks.map((c) => (c as { target: { ref: string } }).target.ref)).toEqual(['e1']);
    const refusals = t.log.filter((e) => e.text.startsWith('REFUSED')).map((e) => e.text);
    expect(refusals.filter((r) => /not visible/.test(r))).toHaveLength(2);
    expect(refusals.filter((r) => /already failed in this step/.test(r))).toHaveLength(1);
  });

  it('decisions without actions: the plan is revised once (approved again), then the user is asked; calls stay bounded', async () => {
    const server = writeTask((_u, n) => ({ name: 'remember', args: { key: `k${n}`, value: n } }));
    const s = setup(server.fetchFn);
    let t = await s.settle((await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 })).id);
    await s.orch.approvePlan(t.id, true);
    t = await s.settle(t.id);
    expect(t.status).toBe('awaiting_plan_approval');
    expect(t.plan!.revision).toBe(2);
    expect(t.replans).toBe(1);
    expect(t.log.some((e) => /not advancing/.test(e.text))).toBe(true);
    await s.orch.approvePlan(t.id, true);
    t = await s.settle(t.id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question' });
    // interpret + plan + idle decisions + replan + idle decisions — far below maxDecisionsPerStep (25) per step.
    expect(t.stats.modelCalls).toBe(2 + MAX_IDLE_DECISIONS + 1 + MAX_IDLE_DECISIONS);
    expect(t.metrics!.idleDecisions).toBe(2 * MAX_IDLE_DECISIONS);
    expect(s.browser.actions).toEqual([]);
  });

  it('give_up revises the plan before asking', async () => {
    const server = writeTask(() => ({ name: 'give_up', args: { reason: 'No such control.' } }));
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t = await s.settle((await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 })).id);
    expect(t.status).toBe('awaiting_user');
    expect(t.replans).toBe(1);
    expect(t.stats.modelCalls).toBe(2 + 1 + 1 + 1); // interpret, plan, give_up, revised plan, give_up
  });
});

describe('#144 stage diagnostics, pause and stop while the model is slow', () => {
  const gate = () => {
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const open = new Promise<void>((r) => (release = r));
    const delay = async (signal?: AbortSignal) => {
      entered();
      await Promise.race([open, new Promise<void>((r) => signal?.addEventListener('abort', () => r()))]);
    };
    return { delay, inside, release: () => release() };
  };
  const slowDecision = (g: ReturnType<typeof gate>) => {
    let calls = 0;
    return scriptedServer(
      (tools) => (tools.includes('submit_task') ? { name: 'submit_task', args: { goal: 'Open the guide', inputs: {}, constraints: [], success_criteria: [] } } : tools.includes('submit_plan') ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the guide' }] } } : { name: 'step_done', args: { evidence: 'done' } }),
      { delay: async (signal) => (++calls === 3 ? g.delay(signal) : undefined) },
    );
  };

  it('while a decision is pending, the saved task says so and counts the call', async () => {
    const g = gate();
    const server = slowDecision(g);
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t0 = await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 });
    await g.inside;
    const during = await s.repo.get(t0.id);
    expect(during!.status).toBe('running');
    expect(during!.stats.modelCalls).toBe(3);
    expect(during!.stage).toMatchObject({ kind: 'model', call: 3, stepKey: 's1' });
    expect(during!.stage!.label).toMatch(/Waiting for the model: choosing decision 1 for step s1 \(call 3\)/);
    g.release();
    const t = await s.settle(t0.id);
    expect(t.status).toBe('completed');
    expect(t.stage).toBeUndefined();
    expect(t.metrics!.recent.map((r) => r.purpose)).toEqual(['interpreting the instruction', 'planning', 'choosing decision 1 for step s1', 'writing the summary']);
  });

  it('pause cancels the pending model request at once (no page effect); resume continues', async () => {
    const g = gate();
    const server = slowDecision(g);
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t0 = await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 });
    await g.inside;
    await s.orch.pause(t0.id);
    let t = await s.settle(t0.id);
    expect(t.status).toBe('paused');
    expect(t.log.at(-1)!.text).toMatch(/Paused\. The pending model request was cancelled/);
    expect(s.browser.actions).toEqual([]);
    await s.orch.resume(t0.id);
    t = await s.settle(t0.id);
    expect(t.status).toBe('completed');
  });

  it('stop ends the task while the model is pending', async () => {
    const g = gate();
    const server = slowDecision(g);
    const s = setup(server.fetchFn, { mode: 'autonomous' });
    const t0 = await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 });
    await g.inside;
    const t = await s.orch.stop(t0.id);
    expect(t.status).toBe('stopped');
    expect(s.browser.actions).toEqual([]);
  });
});

describe('#144 runtime context', () => {
  it('a prompt that fills the allocated context is reported instead of silently cut', async () => {
    const server = scriptedServer((tools) => (tools.includes('submit_task') ? { name: 'submit_task', args: { goal: 'Open the guide', inputs: {}, constraints: [], success_criteria: [] } } : tools.includes('submit_plan') ? { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the guide' }] } } : tools.length ? { name: 'step_done', args: { evidence: 'done' } } : 'Done.'), { promptTokens: 4096 });
    const s = setup(server.fetchFn, { mode: 'autonomous', runtimeContext: 4096 });
    const t = await s.settle((await s.orch.start({ instruction: 'Click the Guide link', tabId: 1 })).id);
    expect(t.metrics!.truncatedPrompts).toBe(t.stats.modelCalls);
    expect(t.log.some((e) => /whole 4096-token context the server allocated/.test(e.text))).toBe(true);
  });
});
