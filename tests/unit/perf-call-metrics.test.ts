/**
 * Performance figures of one model request (#174): each server format is
 * parsed by its own pure function. Synthetic response bodies only.
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { estimateCallMetrics, mergeServerMetrics, parseLlamaCppTimings, parseOllamaNative, parseOpenAIUsage, parseServerMetrics } from '../../src/agent/providers/callMetrics';
import type { ModelProviderConfig } from '../../src/agent/types';

describe('parseOllamaNative (nanosecond fields)', () => {
  it('reads counts and converts durations to milliseconds', () => {
    const m = parseOllamaNative({
      model: 'qwen3:8b',
      prompt_eval_count: 812,
      prompt_eval_duration: 410_000_000,
      eval_count: 64,
      eval_duration: 1_600_000_000,
      load_duration: 2_250_000_000,
      total_duration: 4_300_000_000,
    });
    expect(m).toEqual({ source: 'ollama', promptTokens: 812, outputTokens: 64, promptEvalMs: 410, evalMs: 1600, loadMs: 2250, serverTotalMs: 4300 });
  });
  it('ignores malformed values and returns undefined without counts', () => {
    expect(parseOllamaNative({ eval_duration: 5 })).toBeUndefined();
    expect(parseOllamaNative(null)).toBeUndefined();
    expect(parseOllamaNative('text')).toBeUndefined();
    expect(parseOllamaNative({ prompt_eval_count: 10, eval_count: '7', load_duration: -1, eval_duration: Number.NaN })).toEqual({ source: 'ollama', promptTokens: 10, outputTokens: 0 });
  });
});

describe('parseLlamaCppTimings', () => {
  it('reads timings with prompt cache hits (cache_n added to the prompt size)', () => {
    const m = parseLlamaCppTimings({ timings: { prompt_n: 100, prompt_ms: 50, predicted_n: 40, predicted_ms: 800, cache_n: 300, predicted_per_second: 50 } });
    expect(m).toEqual({ source: 'llamacpp', promptTokens: 400, outputTokens: 40, cachedTokens: 300, promptEvalMs: 50, evalMs: 800, serverTotalMs: 850 });
  });
  it('returns undefined without timings', () => {
    expect(parseLlamaCppTimings({ usage: { prompt_tokens: 1 } })).toBeUndefined();
    expect(parseLlamaCppTimings({ timings: 'x' })).toBeUndefined();
  });
});

describe('parseOpenAIUsage', () => {
  it('reads usage with cached tokens', () => {
    expect(parseOpenAIUsage({ usage: { prompt_tokens: 1200, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1024 } } })).toEqual({
      source: 'openai_usage',
      promptTokens: 1200,
      outputTokens: 30,
      cachedTokens: 1024,
    });
  });
  it('has no cache figure when the server sends none', () => {
    expect(parseOpenAIUsage({ usage: { prompt_tokens: 5, completion_tokens: 2 } })).toEqual({ source: 'openai_usage', promptTokens: 5, outputTokens: 2 });
    expect(parseOpenAIUsage({ usage: null })).toBeUndefined();
  });
});

describe('parseServerMetrics', () => {
  it('prefers timings over usage and keeps the cache figure', () => {
    const m = parseServerMetrics({ usage: { prompt_tokens: 400, completion_tokens: 40 }, timings: { prompt_n: 100, prompt_ms: 50, predicted_n: 40, predicted_ms: 800, cache_n: 300 } });
    expect(m?.source).toBe('llamacpp');
    expect(m?.cachedTokens).toBe(300);
  });
  it('fills the cache figure from usage when the chosen source lacks it', () => {
    const m = parseServerMetrics({ prompt_eval_count: 9, eval_count: 3, usage: { prompt_tokens: 9, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } });
    expect(m).toMatchObject({ source: 'ollama', cachedTokens: 4 });
  });
  it('returns undefined when nothing is reported', () => {
    expect(parseServerMetrics({ choices: [] })).toBeUndefined();
  });
  it('merges stream chunks, the richer source winning', () => {
    const a = parseServerMetrics({ usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const b = parseServerMetrics({ timings: { prompt_n: 10, predicted_n: 5, predicted_ms: 100 } });
    expect(mergeServerMetrics(a, b)).toMatchObject({ source: 'llamacpp', outputTokens: 5, evalMs: 100 });
    expect(mergeServerMetrics(b, a)).toMatchObject({ source: 'llamacpp', outputTokens: 5 });
    expect(mergeServerMetrics(undefined, a)).toEqual(a);
  });
});

describe('estimateCallMetrics', () => {
  it('estimates four characters per token and flags the estimate', () => {
    expect(estimateCallMetrics(401, 8)).toEqual({ source: 'estimate', promptTokens: 101, outputTokens: 2, estimated: true });
  });
});

describe('OpenAICompatibleProvider performance fields', () => {
  const config: ModelProviderConfig = { baseUrl: 'http://localhost:8080/v1', model: 'qwen3:4b', supportsVision: false, timeoutMs: 10_000 };
  const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  const fetchOf = (r: () => Response): { fetchFn: FetchFn; bodies: Record<string, unknown>[] } => {
    const bodies: Record<string, unknown>[] = [];
    return { bodies, fetchFn: async (_u, init) => (bodies.push(JSON.parse(init.body as string) as Record<string, unknown>), r()) };
  };

  it('a JSON answer with llama.cpp timings: server figures, usage filled from them, not streamed', async () => {
    const { fetchFn } = fetchOf(() => json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], timings: { prompt_n: 20, prompt_ms: 10, predicted_n: 4, predicted_ms: 40, cache_n: 80 } }));
    const res = await new OpenAICompatibleProvider(config, undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic question' }] });
    expect(res.serverMetrics).toMatchObject({ source: 'llamacpp', promptTokens: 100, cachedTokens: 80, evalMs: 40 });
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 4 });
    expect(res.timing).toEqual({ streamed: false });
  });

  it('no figures at all: an estimate flagged as such, and no usage invented', async () => {
    const { fetchFn } = fetchOf(() => json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Synthetic answer.' } }] }));
    const res = await new OpenAICompatibleProvider(config, undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic question' }] });
    expect(res.serverMetrics).toMatchObject({ source: 'estimate', estimated: true });
    expect(res.serverMetrics!.promptTokens).toBeGreaterThan(0);
    expect(res.usage).toBeUndefined();
  });

  it('a stream asks for usage and reports its first-token time and the final usage chunk', async () => {
    const enc = new TextEncoder();
    const ev = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    const { fetchFn, bodies } = fetchOf(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(ev({ choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] }));
              c.enqueue(ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
              c.enqueue(ev({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 32 } } }));
              c.enqueue(enc.encode('data: [DONE]\n\n'));
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const res = await new OpenAICompatibleProvider(config, undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }], onProgress: () => undefined });
    expect(bodies[0]!.stream_options).toEqual({ include_usage: true });
    expect(res.serverMetrics).toEqual({ source: 'openai_usage', promptTokens: 50, outputTokens: 1, cachedTokens: 32 });
    expect(res.timing?.streamed).toBe(true);
    expect(res.timing?.firstTokenMs).toBeGreaterThanOrEqual(0);
  });

  it('counts a resent request after a server error', async () => {
    let n = 0;
    const fetchFn: FetchFn = async () => (n++ === 0 ? new Response('busy', { status: 503 }) : json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const res = await new OpenAICompatibleProvider(config, undefined, fetchFn, 1).complete({ messages: [{ role: 'user', content: 'x' }] });
    expect(res.attempts).toEqual({ timeouts: 0, retries: 1 });
  });
});
