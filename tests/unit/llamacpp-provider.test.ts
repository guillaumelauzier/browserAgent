/**
 * PERF-22 (#174): llama.cpp server `timings` reach the call record (JSON and
 * streamed answers), and `cache_prompt: true` is sent to a llama.cpp server
 * only. Fetch fakes with synthetic numbers; no live server, not certification.
 */
import { providerEscalation } from '../../src/agent/recovery/RecoverySupervisor';
import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { tokensPerSecond } from '../../src/agent/perf/performanceSummary';
import type { ModelProviderConfig, ServerCallMetrics } from '../../src/agent/types';

const LLAMACPP_URL = 'http://localhost:8080/v1';
const cfg = (baseUrl: string): ModelProviderConfig => ({ baseUrl, model: 'qwen3:4b', supportsVision: false, timeoutMs: 10_000 });
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
const enc = new TextEncoder();
const ev = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const sse = (events: unknown[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const e of events) c.enqueue(ev(e));
        c.enqueue(enc.encode('data: [DONE]\n\n'));
        c.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );

function recording(reply: () => Response): { fetchFn: FetchFn; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  return { bodies, fetchFn: async (_u, init) => (bodies.push(JSON.parse(init.body as string) as Record<string, unknown>), reply()) };
}

/** Synthetic llama-server timings: 120 tokens evaluated, 380 from the prompt cache, 32 generated. */
const TIMINGS = { prompt_n: 120, prompt_ms: 60, predicted_n: 32, predicted_ms: 640, cache_n: 380, predicted_per_second: 50 };
const ANSWER = { role: 'assistant', content: 'Synthetic answer.' };

/** The four server-reported timing fields of spec §17 (tokens in, prompt eval ms, tokens out, eval ms). */
const timingFields = (m: ServerCallMetrics | undefined) =>
  m && !m.estimated ? [m.promptTokens, m.promptEvalMs, m.outputTokens, m.evalMs].filter((v) => typeof v === 'number').length : 0;

function expectLlamaCppFigures(m: ServerCallMetrics | undefined) {
  expect(m).toEqual({ source: 'llamacpp', promptTokens: 500, outputTokens: 32, cachedTokens: 380, promptEvalMs: 60, evalMs: 640, serverTotalMs: 700 });
  expect(m?.estimated).toBeUndefined();
  expect(timingFields(m)).toBe(4);
  // Tokens per second as the diagnostics derive it: 32 tokens in 640 ms.
  expect(tokensPerSecond(m!.outputTokens, m!.evalMs!)).toBe(50);
}

describe('llama.cpp timings reach the call record (PERF-22)', () => {
  it('times out a 503 whose body never finishes without resending the request', async () => {
    vi.useFakeTimers();
    try {
      const { bodies, fetchFn } = recording(() => new Response(new ReadableStream(), { status: 503 }));
      const p = new OpenAICompatibleProvider({ ...cfg(LLAMACPP_URL), timeoutMs: 200 }, undefined, fetchFn, 2, false);
      const settled = expect(p.complete({ messages: [{ role: 'user', content: 'Synthetic question' }] }))
        .rejects.toMatchObject({ code: 'MODEL_ERROR', details: { timeout: { limit: 'total' } } });
      await vi.advanceTimersByTimeAsync(201);
      await settled;
      expect(bodies).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a JSON answer: prompt_n + cache_n, prompt_ms, predicted_n, predicted_ms, cache_n; usage filled from them', async () => {
    const { fetchFn } = recording(() => json({ choices: [{ finish_reason: 'stop', message: ANSWER }], timings: TIMINGS }));
    const res = await new OpenAICompatibleProvider(cfg(LLAMACPP_URL), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic question' }] });
    expectLlamaCppFigures(res.serverMetrics);
    expect(res.usage).toEqual({ inputTokens: 500, outputTokens: 32 });
  });

  it('a streamed answer: timings on the final chunk win over the separate usage chunk', async () => {
    const { fetchFn, bodies } = recording(() =>
      sse([
        { choices: [{ index: 0, delta: { content: 'Synthetic' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: ' answer.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: TIMINGS },
        { choices: [], usage: { prompt_tokens: 500, completion_tokens: 32 } },
      ]),
    );
    const res = await new OpenAICompatibleProvider(cfg(LLAMACPP_URL), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }], onProgress: () => undefined });
    expect(bodies[0]!.stream).toBe(true);
    expect(bodies[0]!.cache_prompt).toBe(true);
    expectLlamaCppFigures(res.serverMetrics);
    expect(res.message.content).toBe('Synthetic answer.');
    expect(res.timing?.streamed).toBe(true);
  });

  it('a streamed answer with timings only (no usage chunk) still has all four fields', async () => {
    const { fetchFn } = recording(() =>
      sse([
        { choices: [{ index: 0, delta: { content: 'Synthetic answer.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: TIMINGS },
      ]),
    );
    const res = await new OpenAICompatibleProvider(cfg(LLAMACPP_URL), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }], onProgress: () => undefined });
    expectLlamaCppFigures(res.serverMetrics);
  });

  it('without timings or usage the figures stay an estimate (0 timing fields)', async () => {
    const { fetchFn } = recording(() => json({ choices: [{ finish_reason: 'stop', message: ANSWER }] }));
    const res = await new OpenAICompatibleProvider(cfg(LLAMACPP_URL), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }] });
    expect(res.serverMetrics?.estimated).toBe(true);
    expect(timingFields(res.serverMetrics)).toBe(0);
  });
});

describe('llama-server without --jinja (#134)', () => {
  // The answer of a real llama-server (build b13602) run with --no-jinja; its /props still says supports_tools: true.
  const REFUSAL = { error: { code: 500, message: 'tools param requires --jinja flag', type: 'server_error' } };
  const tools = [{ name: 'report_status', description: 'Synthetic', parameters: { type: 'object', properties: {} } }];
  const refuse = () => new Response(JSON.stringify(REFUSAL), { status: 500, headers: { 'content-type': 'application/json' } });

  it('is sent once, says to restart with --jinja, and is not classified as a passing server problem', async () => {
    const { fetchFn, bodies } = recording(refuse);
    const err = await new OpenAICompatibleProvider(cfg(LLAMACPP_URL), undefined, fetchFn, 2).complete({ messages: [{ role: 'user', content: 'Synthetic' }], tools }).catch((e: unknown) => e);
    expect(bodies).toHaveLength(1);
    const { classification, message } = providerEscalation(err, { kind: 'llamacpp', baseUrl: LLAMACPP_URL });
    expect(classification).toMatchObject({ class: 'provider_not_configured', tier: 'escalate', effect: 'none', retrySafe: false });
    expect(message).toContain('Restart llama-server with --jinja');
  });

  it('the same text from another server stays an ordinary HTTP 500', async () => {
    const { fetchFn } = recording(refuse);
    const err = await new OpenAICompatibleProvider(cfg('http://127.0.0.1:5000/v1'), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }], tools }).catch((e: unknown) => e);
    expect(providerEscalation(err).classification.class).toBe('provider_unavailable');
  });
});

describe('cache_prompt is sent to a llama.cpp server only (PERF-22)', () => {
  const send = async (baseUrl: string, stream: boolean) => {
    const { fetchFn, bodies } = recording(() => json({ choices: [{ finish_reason: 'stop', message: ANSWER }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    await new OpenAICompatibleProvider(cfg(baseUrl), undefined, fetchFn, 0).complete({ messages: [{ role: 'user', content: 'Synthetic' }], ...(stream && { onProgress: () => undefined }) });
    return bodies[0]!;
  };

  for (const url of [LLAMACPP_URL, 'http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1']) {
    it(`present for llama.cpp (${url}), JSON and streamed`, async () => {
      expect((await send(url, false)).cache_prompt).toBe(true);
      expect((await send(url, true)).cache_prompt).toBe(true);
    });
  }

  for (const [name, url] of [
    ['Ollama', 'http://localhost:11434/v1'],
    ['LM Studio', 'http://localhost:1234/v1'],
    ['a generic local server', 'http://127.0.0.1:5000/v1'],
    ['a remote provider', 'https://api.example.test/v1'],
    ['a remote provider on port 8080', 'https://models.example.test:8080/v1'],
  ] as const) {
    it(`absent for ${name}`, async () => {
      for (const stream of [false, true]) expect(Object.keys(await send(url, stream))).not.toContain('cache_prompt');
    });
  }
});
