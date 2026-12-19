/**
 * The pre-task check of a local model server in the agent loop: a task does
 * not start (and a paused one does not resume) while the server is down,
 * refuses this extension, lacks the model or cannot call tools. Nothing is
 * sent to the model and the page is not touched. Synthetic server only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { ProviderHealth } from '../../src/agent/providers/ProviderHealth';
import type { ProbeFetch } from '../../src/agent/providers/localProviders';
import type { CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import type { PageSnapshot } from '../../src/shared/types/results';
import { el, ok } from '../agent/helpers';

const page: PageSnapshot = {
  url: 'https://shop.test/article',
  title: 'Article',
  documentId: 'd1',
  viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
  elements: [el({ ref: 'e1', role: 'link', name: 'Read more' })],
  truncated: 0,
  frames: [],
  headings: [],
};

const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };

/** A local Ollama that can be stopped, started, or lose its model. */
class FakeOllama {
  running = true;
  installed = ['qwen3:8b'];
  probes = 0;
  fetchFn: ProbeFetch = async (url, init) => {
    this.probes++;
    if (!this.running) throw new TypeError('Failed to fetch');
    const path = new URL(url).pathname;
    if (path === '/api/tags') return new Response(JSON.stringify({ models: this.installed.map((name) => ({ name })) }));
    if (path === '/api/version') return new Response(JSON.stringify({ version: '0.12.6' }));
    if (path === '/api/show' && init.method === 'POST') return new Response(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'] }));
    return new Response('{}', { status: 404 });
  };
}

class CountingModel implements ModelProvider {
  calls = 0;
  failWith?: AgentError;
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.calls++;
    if (this.failWith) throw this.failWith;
    const names = (req.tools ?? []).map((t) => t.name);
    const call = (name: string, args: Record<string, unknown>): CompletionResponse => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: name, name, arguments: JSON.stringify(args) }] } });
    if (names.includes('submit_task')) return call('submit_task', { goal: 'Read the page', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return call('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Read the page' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    return call('step_done', { evidence: 'Read it' });
  }
}

function setup() {
  const server = new FakeOllama();
  const health = new ProviderHealth({ getConfig: async () => cfg, fetchFn: server.fetchFn, extensionOrigin: 'chrome-extension://test' });
  const model = new CountingModel();
  const actions: BrowserAction[] = [];
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a) => (a.type === 'snapshot' ? ok(a, 'not_applicable', page) : (actions.push(a), ok(a))),
    getProvider: async () => model,
    preflight: (o) => health.preflight(o),
    describeProvider: async () => cfg,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const settle = async (id: string) => {
    await orch.idle(id);
    return (await orch.get(id))!;
  };
  return { server, health, model, actions, orch, settle };
}

describe('local model pre-task check (Ollama)', () => {
  it('refuses to start while the server is down or the model is missing; no model call, no page action', async () => {
    const s = setup();
    s.server.running = false;
    await expect(s.orch.start({ instruction: 'Collect the opening hours', tabId: 1 })).rejects.toThrow(/not reachable.*The task was not started/);
    s.server.running = true;
    s.server.installed = ['llama3.1:8b'];
    await expect(s.orch.start({ instruction: 'Collect the opening hours', tabId: 1 })).rejects.toThrow(/ollama pull qwen3:8b/);
    expect(s.model.calls).toBe(0);
    expect(s.actions).toEqual([]);
    expect(await s.orch.list()).toEqual([]);

    s.server.installed = ['qwen3:8b'];
    const t = await s.orch.start({ instruction: 'Collect the opening hours', tabId: 1 });
    expect((await s.settle(t.id)).status).toBe('completed');
  });

  it('a task paused by a server interruption resumes only once the server answers again', async () => {
    const s = setup();
    s.model.failWith = new AgentError('MODEL_ERROR', 'Cannot reach the model provider: Failed to fetch', true, { reason: 'offline' });
    const t0 = await s.orch.start({ instruction: 'Collect the opening hours', tabId: 1 });
    let t = await s.settle(t0.id);
    expect(t.status).toBe('paused');
    expect(t.error).toMatch(/Ollama is not reachable/);

    // Still down: Resume is refused with advice, the task stays paused, nothing is sent.
    s.server.running = false;
    const calls = s.model.calls;
    await expect(s.orch.resume(t.id)).rejects.toThrow(/not reachable/);
    expect((await s.orch.get(t.id))!.status).toBe('paused');
    expect(s.model.calls).toBe(calls);

    // Back up (the cached ready result from the start is ignored on resume).
    s.server.running = true;
    delete s.model.failWith;
    await s.orch.resume(t.id);
    t = await s.settle(t.id);
    expect(t.status).toBe('completed');
  });
});
