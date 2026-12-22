/**
 * Ollama native /api/chat transport (#174 PERF-02, PERF-16, PERF-25).
 * Synthetic NDJSON and JSON bodies from a fetch fake; no server, no model.
 * Mock results only: not a live Ollama, not Apple Silicon.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BALANCED_RUNTIME,
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  OllamaNativeProvider,
  keepAliveValue,
  nativeChatUrl,
  nativeFallbackFor,
  nativeThink,
  resetNativeFallbacks,
} from '../../src/agent/providers/OllamaNativeProvider';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { buildProvider } from '../../src/agent/providers/providerFactory';
import { withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import { recordCallPerf } from '../../src/agent/perf/taskPerf';
import { PROFILE_DEFAULTS } from '../../src/agent/perf/profiles';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from '../../src/agent/context/ContextManager';
import { AgentError } from '../../src/shared/types/results';
import type { ChatMessage, CompletionRequest, InferenceProgress, ModelProviderConfig, TaskMetrics, ToolDefinition } from '../../src/agent/types';

const config: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const enc = new TextEncoder();
const NS = 1_000_000;

const TIMINGS = { total_duration: 900 * NS, load_duration: 250 * NS, prompt_eval_count: 812, prompt_eval_cached_count: 600, prompt_eval_duration: 410 * NS, eval_count: 24, eval_duration: 200 * NS };

function ndjson(lines: unknown[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      // Split a line across chunks to exercise buffering.
      const text = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
      const mid = Math.floor(text.length / 2);
      c.enqueue(enc.encode(text.slice(0, mid)));
      c.enqueue(enc.encode(text.slice(mid)));
      c.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const openAIText = (text: string) => json({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });

function scripted(responses: (Response | (() => Response))[]) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string>; redirect?: RequestRedirect }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string>, ...(init.redirect && { redirect: init.redirect }) });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    return typeof r === 'function' ? r() : r;
  };
  return { fetchFn, calls };
}

const tool: ToolDefinition = { name: 'click', description: 'Click an element.', parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } };
const messages: ChatMessage[] = [
  { role: 'system', content: 'Synthetic system prompt.' },
  { role: 'user', content: 'Synthetic instruction.' },
];

beforeEach(() => resetNativeFallbacks());
afterEach(() => resetNativeFallbacks());

describe('request body (PERF-02, PERF-16, PERF-25)', () => {
  it('posts to the origin /api/chat with num_ctx, keep_alive, temperature and native tools; never a /no_think switch', async () => {
    const { fetchFn, calls } = scripted([json({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop', ...TIMINGS })]);
    const p = new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => ({ numCtx: 16384, keepAliveMinutes: 5 }) });
    await p.complete({ messages, tools: [tool], maxTokens: 300, reasoning: 'off' });
    expect(calls[0]!.url).toBe('http://localhost:11434/api/chat');
    expect(calls[0]!.redirect).toBe('manual');
    const b = calls[0]!.body;
    expect(b).toMatchObject({ model: 'qwen3:8b', stream: false, keep_alive: '5m', think: false, options: { num_ctx: 16384, temperature: 0, num_predict: 300 } });
    expect(b.tools).toEqual([{ type: 'function', function: { name: 'click', description: tool.description, parameters: tool.parameters } }]);
    expect(JSON.stringify(b.messages)).not.toContain('no_think');
    expect(b.messages).toEqual([
      { role: 'system', content: 'Synthetic system prompt.' },
      { role: 'user', content: 'Synthetic instruction.' },
    ]);
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('defaults to Balanced (num_ctx 8192, keep_alive 10m) and sends them on every request', async () => {
    const { fetchFn, calls } = scripted([0, 1, 2].map(() => json({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop' })));
    const p = new OllamaNativeProvider(config, undefined, fetchFn);
    for (let i = 0; i < 3; i++) await p.complete({ messages });
    expect(BALANCED_RUNTIME).toEqual({ numCtx: PROFILE_DEFAULTS.balanced.numCtx, keepAliveMinutes: PROFILE_DEFAULTS.balanced.keepAliveMinutes });
    for (const c of calls) expect(c.body).toMatchObject({ keep_alive: '10m', options: { num_ctx: 8192 } });
    expect(keepAliveValue(0)).toBe(0);
    expect(keepAliveValue(30)).toBe('30m');
    expect(nativeChatUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/api/chat');
  });

  it('converts tool calls (object arguments), tool results (tool_name) and data-URL images', async () => {
    const { fetchFn, calls } = scripted([json({ message: { role: 'assistant', content: 'done' }, done: true })]);
    const p = new OllamaNativeProvider(config, undefined, fetchFn);
    await p.complete({
      messages: [
        ...messages,
        { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'click', arguments: '{"ref":"e1"}' }] },
        { role: 'tool', toolCallId: 'c1', content: 'Clicked.' },
        { role: 'user', content: [{ type: 'text', text: 'Look.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      ],
    });
    const sent = calls[0]!.body.messages as Record<string, unknown>[];
    expect(sent[2]).toEqual({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'click', arguments: { ref: 'e1' } } }] });
    expect(sent[3]).toEqual({ role: 'tool', content: 'Clicked.', tool_name: 'click' });
    expect(sent[4]).toEqual({ role: 'user', content: 'Look.', images: ['AAAA'] });
  });
});

describe('think mapping (PERF-03 contract → Ollama think)', () => {
  it('off → false; on (profile) for Qwen3 → true; otherwise the model default (field left out)', () => {
    expect(nativeThink('qwen3:8b', { reasoning: 'off' })).toBe(false);
    expect(nativeThink('llama3.1:8b', { reasoning: 'off' })).toBe(false);
    expect(nativeThink('qwen3:4b', { reasoning: 'default', reasoningControl: { think: 'on', budgetChars: 4000 } })).toBe(true);
    // think:true is an error for a model without the thinking capability: left to its default.
    expect(nativeThink('llama3.1:8b', { reasoning: 'default', reasoningControl: { think: 'on' } })).toBeUndefined();
    expect(nativeThink('qwen3:8b', { reasoning: 'default' })).toBeUndefined();
  });

  it('through the request policy: Balanced decisions off, an escalated decision on; the applied value is reported', async () => {
    const { fetchFn, calls } = scripted([0, 1].map(() => json({ message: { role: 'assistant', content: 'OK' }, done: true })));
    const p = withRequestPolicy(new OllamaNativeProvider(config, undefined, fetchFn), config);
    const applied: unknown[] = [];
    await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'off' }, onReasoningApplied: (a) => applied.push(a) });
    await p.complete({ messages, phase: 'inference', reasoningControl: { think: 'on', budgetChars: 4000 }, onReasoningApplied: (a) => applied.push(a) });
    expect(calls[0]!.body.think).toBe(false);
    expect(calls[1]!.body.think).toBe(true);
    expect(applied).toEqual([{ think: 'off' }, { think: 'on', budgetChars: 4000 }]);
  });

  it('think:false that comes back with reasoning (lowest level) is reported as reasoning on, and the thinking is never a decision', async () => {
    const { fetchFn } = scripted([json({ message: { role: 'assistant', content: 'Answer.', thinking: 'Synthetic thought: call click e9.' }, done: true })]);
    const applied: unknown[] = [];
    const res = await withRequestPolicy(new OllamaNativeProvider(config, undefined, fetchFn), config).complete({ messages, tools: [tool], reasoning: 'off', onReasoningApplied: (a) => applied.push(a) });
    expect(applied.at(-1)).toEqual({ think: 'on' });
    expect(res.transport).toMatchObject({ kind: 'ollama_native', think: false, thinkNotDisabled: true });
    expect(res.message.reasoning).toContain('Synthetic thought');
    expect(res.message.toolCalls).toBeUndefined();
    expect(res.message.content).toBe('Answer.');
  });
});

describe('answers and server timings (PERF-02)', () => {
  it('streams NDJSON: content, thinking and a tool call; the final line carries server-reported timings', async () => {
    const { fetchFn, calls } = scripted([
      ndjson([
        { message: { role: 'assistant', content: '', thinking: 'Synthetic ' } },
        { message: { role: 'assistant', content: '', thinking: 'reasoning.' } },
        { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'click', arguments: { ref: 'e3' } } }] } },
        { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', ...TIMINGS },
      ]),
    ]);
    const progress: InferenceProgress[] = [];
    const res = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, tools: [tool], onProgress: (p) => progress.push(p) });
    expect(calls[0]!.body.stream).toBe(true);
    expect(res.finishReason).toBe('tool_calls');
    expect(res.message.toolCalls).toEqual([{ id: 'call_0', name: 'click', arguments: '{"ref":"e3"}' }]);
    expect(res.message.reasoning).toBe('Synthetic reasoning.');
    expect(res.serverMetrics).toEqual({ source: 'ollama', promptTokens: 812, outputTokens: 24, cachedTokens: 600, promptEvalMs: 410, evalMs: 200, loadMs: 250, serverTotalMs: 900 });
    expect(res.serverMetrics?.estimated).toBeUndefined();
    expect(res.usage).toEqual({ inputTokens: 812, outputTokens: 24 });
    expect(res.timing?.streamed).toBe(true);
    expect(res.timing?.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(progress.some((p) => p.reasoningChars > 0)).toBe(true);
    expect(res.transport).toMatchObject({ kind: 'ollama_native', numCtx: 8192, keepAliveMinutes: 10 });
  });

  it('the timings reach the call record as server-reported (4 timing fields), an answer without them as estimated', async () => {
    const { fetchFn } = scripted([json({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop', ...TIMINGS }), json({ message: { role: 'assistant', content: 'OK' }, done: true })]);
    const p = new OllamaNativeProvider(config, undefined, fetchFn);
    const m = { model: {}, recent: [] } as unknown as TaskMetrics;
    const reported = recordCallPerf(m, await p.complete({ messages }), 1000);
    expect(reported).toMatchObject({ source: 'ollama', transport: 'ollama_native', numCtx: 8192, keepAliveMinutes: 10, cachedTokens: 600, promptEvalMs: 410, evalMs: 200, loadMs: 250 });
    expect(reported.estimated).toBeUndefined();
    const estimated = recordCallPerf(m, await p.complete({ messages }), 1000);
    expect(estimated).toMatchObject({ source: 'estimate', estimated: true, transport: 'ollama_native' });
  });

  it('a mid-stream error line is reported (scrubbed, retryable), not a fallback', async () => {
    const { fetchFn } = scripted([ndjson([{ message: { role: 'assistant', content: 'Par' } }, { error: 'synthetic server failure' }])]);
    await expect(new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, onProgress: () => undefined })).rejects.toMatchObject({ code: 'MODEL_ERROR', details: { reason: 'stream_error' } });
    expect(nativeFallbackFor('http://localhost:11434')).toBeUndefined();
  });

  it('a model that is not installed (404 naming the model) is reported with the pull hint, never a fallback', async () => {
    const { fetchFn, calls } = scripted([json({ error: "model 'qwen3:8b' not found" }, 404)]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).message).toContain('ollama pull qwen3:8b');
    expect(calls).toHaveLength(1);
    expect(nativeFallbackFor('http://localhost:11434')).toBeUndefined();
  });

  it('a redirect is never followed', async () => {
    const { fetchFn } = scripted([new Response(null, { status: 302, headers: { location: 'http://example.com/' } })]);
    await expect(new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages })).rejects.toMatchObject({ details: { redirect: true } });
  });
});

describe('fallback to the OpenAI-compatible endpoint (PERF-02)', () => {
  for (const [name, first, reason] of [
    ['HTTP 404 without a model name', () => json({ error: 'not found' }, 404), 'http_404'],
    ['HTTP 405', () => new Response('', { status: 405 }), 'http_405'],
    ['an answer that is not Ollama', () => new Response('<html>synthetic</html>', { status: 200, headers: { 'content-type': 'text/html' } }), 'not_native'],
    ['JSON without done', () => json({ object: 'synthetic' }), 'not_native'],
  ] as const) {
    it(`${name} → /v1/chat/completions for this and later requests, recorded as ${reason}`, async () => {
      const { fetchFn, calls } = scripted([first(), openAIText('Fallback answer.'), openAIText('Again.')]);
      const p = withRequestPolicy(new OllamaNativeProvider(config, undefined, fetchFn), config);
      const r1 = await p.complete({ messages, reasoningControl: { think: 'off' } });
      expect(r1.message.content).toBe('Fallback answer.');
      expect(r1.transport).toEqual({ kind: 'openai_compatible', fallback: reason });
      expect(r1.attempts).toEqual({ retries: 1, timeouts: 0 });
      expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/api/chat', 'http://localhost:11434/v1/chat/completions']);
      // The /v1 path turns Qwen3's reasoning off with the documented reasoning_effort "none" (plus /no_think).
      expect(calls[1]!.body.reasoning_effort).toBe('none');
      const r2 = await p.complete({ messages });
      expect(r2.transport?.fallback).toBe(reason);
      expect(r2.attempts).toBeUndefined();
      expect(calls[2]!.url).toBe('http://localhost:11434/v1/chat/completions');
      const m = { model: {}, recent: [] } as unknown as TaskMetrics;
      expect(recordCallPerf(m, r2, 10)).toMatchObject({ transport: 'openai_compatible', transportFallback: reason });
    });
  }

  it('includes the native wait in fallback TTFT and records a failed fallback send', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { fetchFn, calls } = scripted([
        () => {
          now += 40;
          return new Response(null, { status: 405 });
        },
        () => {
          now += 12;
          const event = { choices: [{ delta: { content: 'Fixture answer' }, finish_reason: 'stop' }] };
          return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
        },
      ]);
      const provider = new OllamaNativeProvider(config, undefined, fetchFn);
      const response = await provider.complete({ messages, onProgress: () => undefined });
      expect(response.timing).toEqual({ streamed: true, firstTokenMs: 52 });
      expect(response.attempts).toEqual({ retries: 1, timeouts: 0 });
      expect(calls).toHaveLength(2);

      resetNativeFallbacks();
      const failed = scripted([new Response(null, { status: 405 }), json({ error: 'Fixture failure' }, 400)]);
      await expect(new OllamaNativeProvider(config, undefined, failed.fetchFn).complete({ messages })).rejects.toMatchObject({
        details: { status: 400, attempts: { retries: 1, timeouts: 0 } },
      });
      expect(failed.calls).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('the OpenAI-compatible client sends reasoning_effort only to a local Ollama, only with Qwen3 reasoning off', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchFn: FetchFn = async (_u, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return openAIText('x');
    };
    await new OpenAICompatibleProvider(config, undefined, fetchFn).complete({ messages, reasoning: 'off' });
    await new OpenAICompatibleProvider(config, undefined, fetchFn).complete({ messages, reasoning: 'default' });
    await new OpenAICompatibleProvider({ ...config, baseUrl: 'http://localhost:8080/v1' }, undefined, fetchFn).complete({ messages, reasoning: 'off' });
    await new OpenAICompatibleProvider({ ...config, baseUrl: 'https://api.example.com/v1' }, undefined, fetchFn).complete({ messages, reasoning: 'off' });
    await new OpenAICompatibleProvider({ ...config, model: 'llama3.1:8b' }, undefined, fetchFn).complete({ messages, reasoning: 'off' });
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['none', undefined, undefined, undefined, undefined]);
  });
});

describe('selection (providerFactory.buildProvider)', () => {
  it('an Ollama on this machine uses native /api/chat; llama.cpp, other local servers and remote providers keep /v1', async () => {
    for (const [baseUrl, url] of [
      ['http://localhost:11434/v1', 'http://localhost:11434/api/chat'],
      ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/api/chat'],
      ['http://localhost:8080/v1', 'http://localhost:8080/v1/chat/completions'],
      ['http://localhost:1234/v1', 'http://localhost:1234/v1/chat/completions'],
      ['https://api.example.com/v1', 'https://api.example.com/v1/chat/completions'],
    ] as const) {
      const seen: string[] = [];
      const fetchFn: FetchFn = async (u) => {
        seen.push(u);
        return u.endsWith('/api/chat') ? json({ message: { role: 'assistant', content: 'OK' }, done: true }) : openAIText('OK');
      };
      await buildProvider({ ...config, baseUrl }, undefined, { fetchFn }).complete({ messages });
      expect(seen).toEqual([url]);
    }
  });

  it('reads the profile runtime per request', async () => {
    const { fetchFn, calls } = scripted([0, 1].map(() => json({ message: { role: 'assistant', content: 'OK' }, done: true })));
    let rt = { numCtx: 8192, keepAliveMinutes: 30 };
    const p = buildProvider(config, undefined, { fetchFn, runtime: () => rt });
    await p.complete({ messages });
    rt = { numCtx: 16384, keepAliveMinutes: 5 };
    await p.complete({ messages });
    expect(calls.map((c) => [(c.body.options as { num_ctx: number }).num_ctx, c.body.keep_alive])).toEqual([
      [8192, '30m'],
      [16384, '5m'],
    ]);
  });
});

describe('context budget (PERF-25)', () => {
  const page = (lines: number) => `TASK GOAL: synthetic\nCURRENT PAGE:\n${UNTRUSTED_OPEN}\n${Array.from({ length: lines }, (_, i) => `Synthetic page line ${i} with some filler text to make it longer.`).join('\n')}\n${UNTRUSTED_CLOSE}\nDecide the next action.`;

  it('a prompt over num_ctx minus the reserve is compressed inside the untrusted block only, never sent over budget', async () => {
    const { fetchFn, calls } = scripted([json({ message: { role: 'assistant', content: 'OK' }, done: true })]);
    const req: CompletionRequest = { messages: [{ role: 'system', content: 'Synthetic system prompt.' }, { role: 'user', content: page(2000) }] };
    const res = await new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => ({ numCtx: 4096, keepAliveMinutes: 10 }) }).complete(req);
    const sent = calls[0]!.body.messages as { content: string }[];
    expect(sent[0]!.content).toBe('Synthetic system prompt.');
    const user = sent[1]!.content;
    expect(user.startsWith(`TASK GOAL: synthetic\nCURRENT PAGE:\n${UNTRUSTED_OPEN}\n`)).toBe(true);
    expect(user.endsWith(`\n${UNTRUSTED_CLOSE}\nDecide the next action.`)).toBe(true);
    expect(user).toContain("characters omitted to fit the model's context");
    expect(Math.ceil(JSON.stringify(sent).length / 3.5)).toBeLessThanOrEqual(4096 - DEFAULT_OUTPUT_RESERVE_TOKENS + 50);
    expect(res.transport?.contextFit).toMatchObject({ budgetTokens: 4096 - DEFAULT_OUTPUT_RESERVE_TOKENS });
    expect(res.transport!.contextFit!.keptChars).toBeLessThan(res.transport!.contextFit!.originalChars);
    // The task records the compression (characters before and after).
    const m = { model: {}, recent: [] } as unknown as TaskMetrics;
    expect(recordCallPerf(m, res, 10).contextCompressedChars).toBeGreaterThan(0);
    expect(m.perf?.compression?.events).toBe(1);
  });

  it('a prompt that fits is sent unchanged', async () => {
    const { fetchFn, calls } = scripted([json({ message: { role: 'assistant', content: 'OK' }, done: true })]);
    const req: CompletionRequest = { messages: [{ role: 'user', content: page(20) }] };
    const res = await new OllamaNativeProvider(config, undefined, fetchFn).complete(req);
    expect((calls[0]!.body.messages as { content: string }[])[0]!.content).toBe(page(20));
    expect(res.transport?.contextFit).toBeUndefined();
  });

  it('a prompt with no page data to compress fails clearly and is not sent', async () => {
    const { fetchFn, calls } = scripted([]);
    const huge = 'Synthetic instruction text. '.repeat(2000);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => ({ numCtx: 4096, keepAliveMinutes: 10 }) })
      .complete({ messages: [{ role: 'user', content: huge }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).details).toMatchObject({ reason: 'context_overflow', contextFit: { numCtx: 4096 } });
    expect((err as AgentError).message).toMatch(/not sent, so nothing was cut silently.*Context window/);
    expect(calls).toHaveLength(0);
  });

  it('reserves the output and a budgeted reasoning', async () => {
    const { fetchFn } = scripted([json({ message: { role: 'assistant', content: 'OK' }, done: true })]);
    const res = await new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => ({ numCtx: 4096, keepAliveMinutes: 10 }) }).complete({
      messages: [{ role: 'user', content: page(2000) }],
      maxTokens: 500,
      limits: { totalMs: 60_000, reasoningChars: 3500 },
      reasoningControl: { think: 'on' },
    });
    expect(res.transport?.contextFit?.budgetTokens).toBe(4096 - 500 - 1000);
  });
});
