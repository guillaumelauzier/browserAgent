/**
 * Per-task performance aggregation (#174): tokens per second, compression
 * ratio, cache hit rate, medians and routing. Synthetic figures only.
 */
import { describe, expect, it } from 'vitest';
import { cacheHitRate, compressionRatio, median, summarizePerformance, tokensPerSecond } from '../../src/agent/perf/performanceSummary';
import { DETERMINISTIC_ROUTING, MAX_TTFT_SAMPLES, perfOf, recordCallPerf, recordCompression, routingFor } from '../../src/agent/perf/taskPerf';
import { performanceLines } from '../../src/ui/components/agent/performanceReport';
import type { CompletionResponse, TaskMetrics, TaskRecord } from '../../src/agent/types';

const metrics = (): TaskMetrics => ({ model: { calls: 0, retries: 0, totalMs: 0, maxMs: 0, promptTokens: 0, completionTokens: 0, failures: 0 }, tools: { count: 0, totalMs: 0, maxMs: 0, failures: 0 }, idleDecisions: 0, recent: [] });
const res = (extra: Partial<CompletionResponse>): CompletionResponse => ({ message: { role: 'assistant', content: 'x' }, finishReason: 'stop', ...extra });
const task = (m: TaskMetrics | undefined, extra: Partial<TaskRecord> = {}) => ({ metrics: m, stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: m?.model.calls ?? 0 }, activeMs: 5_000, createdAt: 0, updatedAt: 9_000, ...extra }) as TaskRecord;

describe('math helpers', () => {
  it('median of odd, even and empty lists', () => {
    expect(median([300, 100, 200])).toBe(200);
    expect(median([400, 100, 200, 300])).toBe(250);
    expect(median([])).toBeUndefined();
  });
  it('tokens per second, compression ratio and cache rate', () => {
    expect(tokensPerSecond(64, 1600)).toBe(40);
    expect(tokensPerSecond(10, 0)).toBeUndefined();
    expect(compressionRatio(10_000, 2_500)).toBe(0.25);
    expect(compressionRatio(0, 0)).toBeUndefined();
    expect(cacheHitRate(300, 400)).toBe(0.75);
    expect(cacheHitRate(0, 0)).toBeUndefined();
  });
});

describe('recordCallPerf + summarizePerformance', () => {
  it('server-reported durations: tokens/s from eval time, load and prompt-eval totals, TTFT first and median', () => {
    const m = metrics();
    m.model.calls = 3;
    m.model.promptTokens = 1500;
    m.model.completionTokens = 120;
    recordCallPerf(m, res({ serverMetrics: { source: 'ollama', promptTokens: 1000, outputTokens: 80, promptEvalMs: 400, evalMs: 2000, loadMs: 3000 }, timing: { streamed: true, firstTokenMs: 3500 } }), 5600);
    recordCallPerf(m, res({ serverMetrics: { source: 'ollama', promptTokens: 300, outputTokens: 20, promptEvalMs: 100, evalMs: 500, loadMs: 10 }, timing: { streamed: true, firstTokenMs: 150 } }), 700);
    recordCallPerf(m, res({ serverMetrics: { source: 'ollama', promptTokens: 200, outputTokens: 20, promptEvalMs: 50, evalMs: 500 }, timing: { streamed: true, firstTokenMs: 100 } }), 650);
    const s = summarizePerformance(task(m));
    expect(s.tokensPerSecond).toEqual({ value: 40, basis: 'server', estimated: false });
    expect(s.generation).toEqual({ ms: 3000, basis: 'server' });
    expect(s.promptEvalMs).toBe(550);
    expect(s.loadMs).toBe(3010);
    expect(s.ttft).toEqual({ firstMs: 3500, medianMs: 150, samples: 3 });
    expect(s.cache).toEqual({ status: 'not_reported' });
    expect(s.tokensEstimated).toBe(false);
    expect(s.totalMs).toBe(5000);
  });

  it('client-measured tokens/s when the server sends no durations; estimated when counts are estimated', () => {
    const m = metrics();
    m.model.calls = 1;
    recordCallPerf(m, res({ serverMetrics: { source: 'estimate', promptTokens: 400, outputTokens: 50, estimated: true }, timing: { streamed: true, firstTokenMs: 500 } }), 1500);
    const s = summarizePerformance(task(m));
    expect(s.tokensPerSecond).toEqual({ value: 50, basis: 'client', estimated: true });
    expect(s.tokensIn).toBe(400);
    expect(s.tokensOut).toBe(50);
    expect(s.tokensEstimated).toBe(true);
    expect(s.promptEvalMs).toBeUndefined();
    expect(s.loadMs).toBeUndefined();
  });

  it('server-timed and client-timed requests in one task: both count, labelled as mixed (#245)', () => {
    const m = metrics();
    recordCallPerf(m, res({ serverMetrics: { source: 'ollama', promptTokens: 100, outputTokens: 80, promptEvalMs: 100, evalMs: 2_000 }, timing: { streamed: true, firstTokenMs: 200 } }), 2_300);
    recordCallPerf(m, res({ serverMetrics: { source: 'openai_usage', promptTokens: 100, outputTokens: 40 }, timing: { streamed: true, firstTokenMs: 500 } }), 1_500);
    const s = summarizePerformance(task(m));
    expect(s.generation).toEqual({ ms: 3_000, basis: 'mixed', serverMs: 2_000 });
    expect(s.tokensPerSecond).toEqual({ value: 40, basis: 'mixed', estimated: false });
    const line = Object.fromEntries(performanceLines(s).map(([label, value, id]) => [id, `${label}: ${value}`]));
    expect(line['inference-generation']).toBe('Generation (sum of requests; source in brackets): 3.00 s (server-reported for some requests, client-measured for the others: first token to end of stream)');
    expect(line['tokens-per-second']).toContain('40.0 tok/s (server-reported and client-measured requests)');
  });

  it('no tokens/s at all from a non-streamed answer without durations', () => {
    const m = metrics();
    m.model.calls = 1;
    recordCallPerf(m, res({ serverMetrics: { source: 'openai_usage', promptTokens: 10, outputTokens: 5 }, timing: { streamed: false } }), 900);
    const s = summarizePerformance(task(m));
    expect(s.tokensPerSecond).toBeUndefined();
    expect(s.ttft.samples).toBe(0);
  });

  it('cache hit rate counts only calls whose server reports a cache figure', () => {
    const m = metrics();
    recordCallPerf(m, res({ serverMetrics: { source: 'llamacpp', promptTokens: 400, outputTokens: 1, cachedTokens: 300 } }), 10);
    recordCallPerf(m, res({ serverMetrics: { source: 'openai_usage', promptTokens: 1000, outputTokens: 1 } }), 10);
    recordCallPerf(m, res({ serverMetrics: { source: 'openai_usage', promptTokens: 600, outputTokens: 1, cachedTokens: 0 } }), 10);
    expect(summarizePerformance(task(m)).cache).toEqual({ status: 'reported', rate: 0.3, cachedTokens: 300, promptTokens: 1000 });
  });

  it('compression ratio sums every compression; kept never exceeds original', () => {
    const m = metrics();
    recordCompression(m, 8_000, 2_000);
    recordCompression(m, 2_000, 3_000);
    recordCompression(m, 0, 0);
    expect(summarizePerformance(task(m)).compression).toEqual({ ratio: 0.4, originalChars: 10_000, keptChars: 4_000, events: 2 });
  });

  it('timeouts and retries: retry requests (own records) plus provider resends (inside a request), from the records (#245)', () => {
    const m = metrics();
    m.model.retries = 2;
    recordCallPerf(m, res({ serverMetrics: { source: 'openai_usage', promptTokens: 1, outputTokens: 1 }, attempts: { timeouts: 1, retries: 1 } }), 10);
    perfOf(m).timeouts += 1;
    m.recent = [
      { at: 0, call: 1, purpose: 'p', ms: 10, outcome: 'ok', resends: 1 },
      { at: 10, call: 2, purpose: 'p', ms: 10, outcome: 'ok', retryOf: 'correction' },
      { at: 20, call: 3, purpose: 'p', ms: 10, outcome: 'ok', retryOf: 'reasoning_budget' },
    ];
    const s = summarizePerformance(task(m));
    expect(s.timeouts).toBe(2);
    expect(s.retries).toBe(3);
    expect(s.attempts).toMatchObject({ requests: 3, retried: 2, providerResends: 1, sent: 4 });
  });

  it('keeps a bounded number of TTFT samples', () => {
    const m = metrics();
    for (let i = 0; i < MAX_TTFT_SAMPLES + 10; i++) recordCallPerf(m, res({ timing: { streamed: true, firstTokenMs: i } }), i + 1);
    expect(perfOf(m).ttftMs).toHaveLength(MAX_TTFT_SAMPLES);
  });

  it('per-call rows: tok/s from server eval time, else from client time after the first token', () => {
    const m = metrics();
    m.recent = [
      { at: 0, purpose: 'p', ms: 1000, phase: 'inference', model: 'qwen3:4b', promptTokens: 100, completionTokens: 30, evalMs: 600, outcome: 'ok', source: 'ollama' },
      { at: 0, purpose: 'p', ms: 1000, phase: 'answer', completionTokens: 20, firstTokenMs: 600, estimated: true, outcome: 'retry' },
      { at: 0, purpose: 'p', ms: 3000, error: 'TIMEOUT', limit: 'first_token' },
    ];
    const rows = summarizePerformance(task(m)).calls;
    expect(rows[0]).toMatchObject({ phase: 'inference', model: 'qwen3:4b', tokensPerSecond: 50, outcome: 'ok', estimated: false });
    expect(rows[1]).toMatchObject({ tokensPerSecond: 50, estimated: true, outcome: 'retry', ttftMs: 600 });
    expect(rows[2]).toMatchObject({ outcome: 'timeout' });
  });
});

describe('routing', () => {
  it('a deterministic read with no model call reports "deterministic read: no model"', () => {
    const s = summarizePerformance(task(undefined, { fastPath: { intent: 'page_read', needsModel: false } }));
    expect(s.modelCalls).toBe(0);
    expect(s.routing).toEqual(DETERMINISTIC_ROUTING);
    expect(s.routing?.rationale).toBe('deterministic read: no model');
  });
  it('the configured model and why', () => {
    expect(routingFor({}, 'qwen3:8b')).toEqual({ kind: 'configured', model: 'qwen3:8b', rationale: 'configured model (single model; no router)' });
    expect(routingFor({ scope: { mode: 'page_read', reason: 'r', answer: 'model' } }, undefined)).toEqual({ kind: 'configured', rationale: 'page question: one model call without tools (configured model)' });
  });
});
