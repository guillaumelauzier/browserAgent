/**
 * Performance diagnostics recorded by the orchestrator (#174): per-call phase,
 * model, server figures and routing, and that no text enters the metrics.
 * Scripted model and synthetic page only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { summarizePerformance } from '../../src/agent/perf/performanceSummary';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, ok } from '../agent/helpers';

const SECRET = 'SyntheticPrivateInstructionText0000';

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
  usage: { inputTokens: 500, outputTokens: 20 },
  serverMetrics: { source: 'llamacpp', promptTokens: 500, outputTokens: 20, cachedTokens: 400, promptEvalMs: 30, evalMs: 400 },
  timing: { streamed: true, firstTokenMs: 60 },
});

class Model implements ModelProvider {
  clicks = 0;
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: `Click once ${SECRET}`, inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: [{ id: 's1', kind: 'subgoal', description: 'Click increment' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: `Done ${SECRET}` } };
    return this.clicks++ ? reply('step_done', { evidence: 'clicked' }) : reply('click', { ref: 'e1' });
  }
}

const snapshot = (): PageSnapshot => ({ url: 'https://site.test/', title: 'Counter', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [el({ ref: 'e1', name: 'Increment' })], truncated: 0, frames: [], headings: [] });

describe('orchestrator performance diagnostics (#174)', () => {
  it('records phase, model, server figures, TTFT, cache and routing for a model-backed task', async () => {
    const repo = new MemoryTaskRepository();
    const model = new Model();
    const settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' });
    const orch = new ExecutionOrchestrator({
      repo,
      executeAction: async (a) => (a.type === 'snapshot' ? ok(a, 'not_applicable', snapshot()) : ok(a)),
      getProvider: async () => model,
      describeProvider: async () => ({ baseUrl: 'http://localhost:8080/v1', model: 'qwen3:4b' }),
      getSettings: async () => settings,
      getTab: async () => undefined,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
    });
    const t = await orch.start({ instruction: `Click the increment button ${SECRET}`, tabId: 1 });
    await orch.idle(t.id);
    const task = (await orch.get(t.id))!;
    expect(task.status).toBe('completed');
    const m = task.metrics!;
    expect(m.routing).toEqual({ kind: 'configured', model: 'qwen3:4b', rationale: 'configured model (single model; no router)' });
    expect(m.recent.length).toBe(m.model.calls);
    expect(m.recent[0]).toMatchObject({ phase: 'planning', model: 'qwen3:4b', outcome: 'ok', source: 'llamacpp', cachedTokens: 400, firstTokenMs: 60, reasoning: expect.stringMatching(/on|off/) });
    expect(m.recent.some((c) => c.phase === 'inference')).toBe(true);
    const s = summarizePerformance(task);
    expect(s.cache.status).toBe('reported');
    expect(s.tokensPerSecond?.basis).toBe('server');
    expect(s.ttft.medianMs).toBe(60);
    expect(s.browserActions).toBe(1);
    // The metrics hold no instruction, answer or page text.
    expect(JSON.stringify(m)).not.toContain(SECRET);
    expect(JSON.stringify(m)).not.toContain('site.test');
  });
});
