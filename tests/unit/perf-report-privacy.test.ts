/**
 * Privacy canary of the copyable performance report (#174): private data put
 * anywhere in a task (instruction, answer, log, URL, title, variables, even
 * the model name and routing rationale) never reaches the report.
 */
import { describe, expect, it } from 'vitest';
import { summarizePerformance } from '../../src/agent/perf/performanceSummary';
import { performanceReport, safeModelName, safeRationale } from '../../src/ui/components/agent/performanceReport';
import type { TaskRecord } from '../../src/agent/types';
import { CANARIES, CANARY_ID } from '../privacyCanaries';

const PRIVATE = {
  email: 'canary.owner@example.test',
  title: 'CANARY-Page-Title-Ada-Lovelace',
  prompt: 'CANARY-research-prompt about Synthetic Corp',
  answer: 'CANARY-model-answer text',
};

function canaryTask(model: string, rationale: string): TaskRecord {
  const all = [...Object.values(CANARIES), ...Object.values(PRIVATE)].join(' ');
  return {
    id: 'task-0000',
    instruction: `${PRIVATE.prompt} ${all}`,
    status: 'completed',
    mode: 'supervised',
    variables: { secret: all },
    completed: [],
    currentUrl: CANARIES['google-doc'],
    summary: `${PRIVATE.answer} ${all}`,
    log: [{ at: 1, kind: 'info', text: all }],
    stats: { actions: 1, verified: 1, unverified: 0, failed: 0, modelCalls: 2 },
    createdAt: 0,
    updatedAt: 10_000,
    activeMs: 9_000,
    scope: { mode: 'read', reason: all, origin: { url: CANARIES['claude-conversation']!, title: PRIVATE.title } },
    metrics: {
      model: { calls: 2, retries: 1, totalMs: 4000, maxMs: 3000, promptTokens: 900, completionTokens: 40, failures: 0 },
      tools: { count: 1, totalMs: 120, maxMs: 120, failures: 0 },
      idleDecisions: 0,
      recent: [
        { at: 1, purpose: all, ms: 3000, phase: 'planning', model, promptTokens: 600, completionTokens: 20, firstTokenMs: 900, outcome: 'ok', source: 'openai_usage', cachedTokens: 512 },
        { at: 2, purpose: PRIVATE.title, ms: 1000, phase: 'answer', model, promptTokens: 300, completionTokens: 20, outcome: 'retry' },
      ],
      routing: { kind: 'router', model, rationale },
      perf: {
        reportedCalls: 2, estimatedCalls: 0, estimatedPromptTokens: 0, estimatedOutputTokens: 0, cacheReportedPromptTokens: 600, cachedTokens: 512,
        promptEvalMs: 0, promptEvalCalls: 0, evalMs: 0, evalTokens: 0, clientGenMs: 2100, clientGenTokens: 20, loadMs: 0, loadCalls: 0,
        ttftMs: [900], timeouts: 0, providerRetries: 0, compression: { originalChars: 9000, keptChars: 3000, events: 1 },
      },
    },
  };
}

describe('performance report privacy canary', () => {
  it('contains no canary from any part of the task, even a hostile model name or rationale', () => {
    for (const [model, rationale] of [
      [CANARIES['chatgpt-conversation']!, `${PRIVATE.email} ${CANARIES['google-api-key']}`],
      [PRIVATE.email, CANARIES['bearer-token']!],
      [`qwen3:${CANARY_ID}${CANARY_ID}`, PRIVATE.prompt],
    ] as const) {
      const report = performanceReport(summarizePerformance(canaryTask(model, rationale)), new Date('2026-01-01T00:00:00Z'));
      for (const c of [...Object.values(CANARIES), ...Object.values(PRIVATE), CANARY_ID]) expect(report).not.toContain(c);
      expect(report).toContain('Cache hit rate: 85.3%');
      expect(report).toContain('Context compression: 33.3% kept');
    }
  });

  it('keeps ordinary model names and fixed rationales', () => {
    expect(safeModelName('qwen3:8b')).toBe('qwen3:8b');
    expect(safeModelName('hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M')).toBe('hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M');
    expect(safeModelName('http://localhost:11434/x')).toBe('[withheld]');
    expect(safeRationale('deterministic read: no model')).toBe('deterministic read: no model');
    const report = performanceReport(summarizePerformance(canaryTask('qwen3:8b', 'configured model (single model; no router)')), new Date('2026-01-01T00:00:00Z'));
    expect(report).toContain('Selected model: qwen3:8b');
    expect(report).toContain('planning | qwen3:8b | 3000 | 900 | 600 | 20 | 9.5 | 512 | ok');
  });
});
