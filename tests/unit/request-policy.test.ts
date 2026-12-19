/**
 * #144 Live Test 02: per-phase limits and reasoning, instead of one long
 * timeout for every request.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_FIRST_TOKEN_MS, DEFAULT_IDLE_MS, DEFAULT_REASONING_BUDGET_CHARS, limitsFor, phaseTotalMs, reasoningFor, withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import type { CompletionRequest, ModelProviderConfig } from '../../src/agent/types';

const qwen: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const progress = () => undefined;

describe('request policy (#144)', () => {
  it('planning and inference have their own limits, falling back to the request timeout, clamped to 5–300 s', () => {
    expect(phaseTotalMs(qwen, 'planning')).toBe(60_000);
    const c = { ...qwen, timeouts: { planningMs: 20_000, inferenceMs: 90_000 } };
    expect(phaseTotalMs(c, 'planning')).toBe(20_000);
    expect(phaseTotalMs(c, 'inference')).toBe(90_000);
    expect(phaseTotalMs(c, 'answer')).toBe(90_000);
    expect(phaseTotalMs({ ...qwen, timeouts: { planningMs: 1 } }, 'planning')).toBe(5_000);
  });

  it('auto reasoning: off for planning and answers, the model default for decisions; explicit settings win', () => {
    expect(reasoningFor(qwen, 'planning')).toBe('off');
    expect(reasoningFor(qwen, 'answer')).toBe('off');
    expect(reasoningFor(qwen, 'inference')).toBe('default');
    expect(reasoningFor({ ...qwen, reasoning: 'default' }, 'planning')).toBe('default');
    expect(reasoningFor({ ...qwen, reasoning: 'off' }, 'inference')).toBe('off');
  });

  it('first-token, idle and reasoning limits apply to streamed answers only', () => {
    expect(limitsFor(qwen, { phase: 'inference' }, 'default')).toEqual({ totalMs: 60_000 });
    expect(limitsFor(qwen, { phase: 'inference', onProgress: progress }, 'default')).toEqual({ totalMs: 60_000, firstTokenMs: DEFAULT_FIRST_TOKEN_MS, idleMs: DEFAULT_IDLE_MS, reasoningChars: DEFAULT_REASONING_BUDGET_CHARS });
    expect(limitsFor({ ...qwen, stream: false }, { phase: 'inference', onProgress: progress }, 'default')).toEqual({ totalMs: 60_000 });
  });

  it('the reasoning budget is set only where a retry without reasoning exists (Qwen3), and never with reasoning off', () => {
    expect(limitsFor({ ...qwen, model: 'llama3.1:8b' }, { phase: 'inference', onProgress: progress }, 'default').reasoningChars).toBeUndefined();
    expect(limitsFor(qwen, { phase: 'inference', onProgress: progress }, 'off').reasoningChars).toBeUndefined();
    expect(limitsFor({ ...qwen, reasoningBudgetChars: 0 }, { phase: 'inference', onProgress: progress }, 'default').reasoningChars).toBeUndefined();
  });

  it('first-token and idle limits never exceed the phase limit', () => {
    const l = limitsFor({ ...qwen, timeouts: { planningMs: 10_000, firstTokenMs: 60_000 } }, { phase: 'planning', onProgress: progress }, 'off');
    expect(l).toMatchObject({ totalMs: 10_000, firstTokenMs: 10_000, idleMs: 10_000 });
  });

  it('the wrapper fills limits and reasoning from the phase, and keeps what the caller set', async () => {
    const seen: CompletionRequest[] = [];
    const p = withRequestPolicy({ complete: async (r) => (seen.push(r), { message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }) }, qwen);
    await p.complete({ messages: [], phase: 'planning' });
    await p.complete({ messages: [], phase: 'inference', reasoning: 'off', limits: { totalMs: 7_000 } });
    expect(seen[0]).toMatchObject({ reasoning: 'off', limits: { totalMs: 60_000 } });
    expect(seen[1]).toMatchObject({ reasoning: 'off', limits: { totalMs: 7_000 } });
  });
});
