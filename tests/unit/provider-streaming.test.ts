/**
 * Streamed answers, request limits and progress of the OpenAI-compatible
 * provider (#144). Synthetic SSE bodies only; no server, no model.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { AgentError } from '../../src/shared/types/results';
import { toolsFor } from '../../src/agent/tools/browserTools';
import type { CompletionRequest, InferenceProgress, ModelProviderConfig, TimeoutDetails } from '../../src/agent/types';

const config: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const enc = new TextEncoder();

const event = (o: unknown) => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`;
const delta = (d: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });

/** A complete SSE body; strings are sent as raw bytes (several events or a partial line per chunk). */
function sse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** An SSE body the test feeds by hand, for timing tests. */
function controlled() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    send: (o: unknown) => ctrl.enqueue(enc.encode(event(o))),
    close: () => ctrl.close(),
    get cancelled() {
      return cancelled;
    },
  };
}

function scripted(responses: (Response | (() => Promise<Response>))[]) {
  const calls: { body: Record<string, unknown>; signal: AbortSignal }[] = [];
  const fetchFn: FetchFn = async (_url, init) => {
    calls.push({ body: JSON.parse(init.body as string) as Record<string, unknown>, signal: init.signal! });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    return typeof r === 'function' ? r() : r;
  };
  return { fetchFn, calls };
}

/** A fetch that never answers until it is aborted. */
const hanging = (signalOf: () => AbortSignal) => () =>
  new Promise<Response>((_r, reject) => signalOf().addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

const userMsg = (text = 'Read the page.'): CompletionRequest['messages'] => [{ role: 'user', content: text }];

async function failure(p: Promise<unknown>): Promise<AgentError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AgentError);
    return e as AgentError;
  }
  throw new Error('expected a failure');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('streamed answers', () => {
  it('asks for a stream when progress is wanted, assembles content, finish reason and usage', async () => {
    const { fetchFn, calls } = scripted([
      sse([
        ': keep-alive comment\n\n',
        event(delta({ role: 'assistant', content: '' })),
        event(delta({ content: 'Hello' })) + event(delta({ content: ', wor' })),
        // A line split across network chunks.
        'data: {"choices":[{"index":0,"delta":{"content":"ld"},"finish_',
        'reason":"stop"}]}\r\n\r\n',
        event({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } }),
        event('[DONE]'),
      ]),
    ]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), onProgress: () => {} });
    expect(calls[0]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(r.message).toEqual({ role: 'assistant', content: 'Hello, world' });
    expect(r.finishReason).toBe('stop');
    expect(r.usage).toEqual({ inputTokens: 120, outputTokens: 7 });
  });

  it('assembles tool calls split across chunks, including object arguments', async () => {
    const { fetchFn } = scripted([
      sse([
        event(delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'extract_text', arguments: '' } }] })),
        event(delta({ tool_calls: [{ index: 0, function: { arguments: '{"max' } }] })),
        event(delta({ tool_calls: [{ index: 0, function: { arguments: 'Chars": 2000}' } }] })),
        event(delta({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'scroll', arguments: { direction: 'down' } } }] })),
        event(delta({}, 'tool_calls')),
        event('[DONE]'),
      ]),
    ]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), tools: toolsFor('act'), onProgress: () => {} });
    expect(r.finishReason).toBe('tool_calls');
    expect(r.message.toolCalls).toEqual([
      { id: 'call_a', name: 'extract_text', arguments: '{"maxChars": 2000}' },
      { id: 'call_b', name: 'scroll', arguments: '{"direction":"down"}' },
    ]);
    expect(r.recoveredToolCalls).toBeUndefined();
  });

  it('recovers a tool call written as text in streamed content, as for a JSON answer', async () => {
    const { fetchFn } = scripted([
      sse([event(delta({ content: '<tool_call>{"name": "extract_text", ' })), event(delta({ content: '"arguments": {}}</tool_call>' }, 'stop')), event('[DONE]')]),
    ]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), tools: toolsFor('act'), onProgress: () => {} });
    expect(r.recoveredToolCalls).toBe(true);
    expect(r.message.toolCalls?.[0]).toMatchObject({ name: 'extract_text', arguments: '{}' });
  });

  it('splits reasoning from delta.reasoning, delta.reasoning_content and a streamed <think> block', async () => {
    const { fetchFn } = scripted([
      sse([event(delta({ reasoning: 'Look at ' })), event(delta({ reasoning: 'the page.' })), event(delta({ content: 'Done.' }, 'stop')), event('[DONE]')]),
      sse([event(delta({ reasoning_content: 'Plan it.' })), event(delta({ content: 'OK' }, 'stop'))]),
      sse([event(delta({ content: '<thi' })), event(delta({ content: 'nk>Short ' })), event(delta({ content: 'thought</think>\n\nAnswer.' }, 'stop')), event('[DONE]')]),
    ]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const a = await p.complete({ messages: userMsg(), onProgress: () => {} });
    expect(a.message).toEqual({ role: 'assistant', content: 'Done.', reasoning: 'Look at the page.' });
    const b = await p.complete({ messages: userMsg(), onProgress: () => {} });
    expect(b.message).toEqual({ role: 'assistant', content: 'OK', reasoning: 'Plan it.' });
    const progress: InferenceProgress[] = [];
    const c = await p.complete({ messages: userMsg(), onProgress: (x) => progress.push(x) });
    expect(c.message).toEqual({ role: 'assistant', content: 'Answer.', reasoning: 'Short thought' });
    expect(progress.map((x) => x.phase)).toEqual(['waiting', 'reasoning', 'answering', 'answering']);
    expect(progress.at(-1)).toMatchObject({ reasoningChars: 'Short thought'.length, contentChars: 'Answer.'.length, toolCallChars: 0 });
  });

  it('flags an answer cut off inside a streamed <think> block', async () => {
    const { fetchFn } = scripted([sse([event(delta({ content: '<think>Still thinking about' }, 'length')), event('[DONE]')])]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), tools: toolsFor('act'), onProgress: () => {} });
    expect(r.finishReason).toBe('length');
    expect(r.reasoningCutOff).toBe(true);
    expect(r.message.content).toBe('');
  });

  it('falls back to the JSON answer when the server does not stream', async () => {
    const json = new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '<think>x</think>Plain.' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), {
      headers: { 'content-type': 'application/json' },
    });
    const { fetchFn, calls } = scripted([json]);
    const progress: InferenceProgress[] = [];
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), onProgress: (x) => progress.push(x) });
    expect(calls[0]!.body.stream).toBe(true);
    expect(r.message).toEqual({ role: 'assistant', content: 'Plain.', reasoning: 'x' });
    expect(r.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(progress.map((x) => x.phase)).toEqual(['waiting']);
  });

  it('reports a provider error sent inside the stream', async () => {
    const { fetchFn } = scripted([sse([event({ error: { message: 'model failed to load' } })])]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const e = await failure(p.complete({ messages: userMsg(), onProgress: () => {} }));
    expect(e.message).toMatch(/model failed to load/);
    expect(e.details).toMatchObject({ reason: 'stream_error' });
  });

  it('reports no choices for an empty stream', async () => {
    const { fetchFn } = scripted([sse([event('[DONE]')])]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const e = await failure(p.complete({ messages: userMsg(), onProgress: () => {} }));
    expect(e.details).toMatchObject({ reason: 'no_choices' });
  });
});

describe('stream and reasoning request options', () => {
  it('sends no stream field without onProgress, nor when streaming is turned off', async () => {
    const reply = () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
    const { fetchFn, calls } = scripted([reply(), reply()]);
    await new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false).complete({ messages: userMsg() });
    await new OpenAICompatibleProvider({ ...config, stream: false }, undefined, fetchFn, 0, false).complete({ messages: userMsg(), onProgress: () => {} });
    for (const c of calls) {
      expect(c.body).not.toHaveProperty('stream');
      expect(c.body).not.toHaveProperty('stream_options');
    }
  });

  it("adds /no_think for a per-request reasoning 'off' on Qwen3 only, and a request can turn it back on", async () => {
    const reply = () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
    const { fetchFn, calls } = scripted([reply(), reply(), reply(), reply()]);
    const lastUser = (i: number) => (calls[i]!.body.messages as { content: string }[]).at(-1)!.content;
    await new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false).complete({ messages: userMsg('Hi'), reasoning: 'off' });
    expect(lastUser(0)).toBe('Hi\n\n/no_think');
    await new OpenAICompatibleProvider({ ...config, model: 'llama3.1:8b' }, undefined, fetchFn, 0, false).complete({ messages: userMsg('Hi'), reasoning: 'off' });
    expect(lastUser(1)).toBe('Hi');
    await new OpenAICompatibleProvider({ ...config, reasoning: 'off' }, undefined, fetchFn, 0, false).complete({ messages: userMsg('Hi'), reasoning: 'default' });
    expect(lastUser(2)).toBe('Hi');
    await new OpenAICompatibleProvider({ ...config, reasoning: 'auto' }, undefined, fetchFn, 0, false).complete({ messages: userMsg('Hi') });
    expect(lastUser(3)).toBe('Hi');
  });
});

describe('progress', () => {
  it('reports phase changes at once, other deltas at most every 250 ms, and once at the end', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn } = scripted([s.response]);
    const progress: InferenceProgress[] = [];
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const done = p.complete({ messages: userMsg(), onProgress: (x) => progress.push(x) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(progress).toEqual([{ phase: 'waiting', elapsedMs: 0, reasoningChars: 0, contentChars: 0, toolCallChars: 0 }]);
    s.send(delta({ reasoning: 'abcd' }));
    await vi.advanceTimersByTimeAsync(50);
    for (let i = 0; i < 9; i++) {
      s.send(delta({ reasoning: 'efgh' }));
      await vi.advanceTimersByTimeAsync(50);
    }
    s.send(delta({ content: 'Answer' }));
    await vi.advanceTimersByTimeAsync(10);
    s.send(delta({ content: '.' }, 'stop'));
    s.close();
    await vi.advanceTimersByTimeAsync(10);
    await done;
    expect(progress.map((x) => x.phase)).toEqual(['waiting', 'reasoning', 'reasoning', 'answering', 'answering']);
    expect(progress[1]).toMatchObject({ phase: 'reasoning', elapsedMs: 1000, firstTokenMs: 1000, reasoningChars: 4 });
    // Throttled: the next reasoning report comes 250 ms after the previous one, not on every delta.
    expect(progress[2]).toMatchObject({ phase: 'reasoning', elapsedMs: 1250, reasoningChars: 24 });
    expect(progress[3]).toMatchObject({ phase: 'answering', reasoningChars: 40, contentChars: 6 });
    expect(progress[4]).toMatchObject({ phase: 'answering', reasoningChars: 40, contentChars: 7, firstTokenMs: 1000 });
  });

  it('ignores a failing progress callback', async () => {
    const { fetchFn } = scripted([sse([event(delta({ content: 'Fine' }, 'stop')), event('[DONE]')])]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({
      messages: userMsg(),
      onProgress: () => {
        throw new Error('panel closed');
      },
    });
    expect(r.message.content).toBe('Fine');
  });
});

describe('request limits', () => {
  it('first token: nothing received within the limit', async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const { fetchFn, calls } = scripted([hanging(() => signal)]);
    const p = new OpenAICompatibleProvider(config, undefined, async (u, i) => ((signal = i.signal!), fetchFn(u, i)), 2, false);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 120_000, firstTokenMs: 45_000, idleMs: 20_000 } }));
    await vi.advanceTimersByTimeAsync(45_000);
    const e = await pending;
    expect(calls).toHaveLength(1); // local server: never resent
    expect(e.code).toBe('MODEL_ERROR');
    expect(e.retryable).toBe(true);
    expect(e.message).toBe('No answer from the model within 45 s: nothing was received (the model may still be loading, or reading a long prompt). Model request timed out.');
    expect(e.details).toEqual({
      reason: 'timeout',
      timeout: { limit: 'first_token', limitMs: 45_000, elapsedMs: 45_000, streamed: true, reasoningChars: 0, contentChars: 0, toolCallChars: 0 } satisfies TimeoutDetails,
    });
  });

  it('first token: headers arrived but no delta (streamed)', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn } = scripted([s.response]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 2, false);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 120_000, firstTokenMs: 30_000 } }));
    await vi.advanceTimersByTimeAsync(30_000);
    const e = await pending;
    expect(e.details).toMatchObject({ reason: 'timeout', timeout: { limit: 'first_token', limitMs: 30_000, streamed: true } });
    expect(s.cancelled).toBe(true);
  });

  it('idle: the stream stops after some reasoning', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn } = scripted([s.response]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 2, false);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 120_000, firstTokenMs: 45_000, idleMs: 20_000 } }));
    await vi.advanceTimersByTimeAsync(5_000);
    s.send(delta({ reasoning: 'r'.repeat(800) }));
    await vi.advanceTimersByTimeAsync(1_000);
    s.send(delta({ content: '<think>' + 'x'.repeat(12) }));
    await vi.advanceTimersByTimeAsync(20_000);
    const e = await pending;
    expect(e.message).toBe('The model stopped sending for 20 s after 812 characters of reasoning and 0 of answer. Model request timed out.');
    expect(e.details).toEqual({
      reason: 'timeout',
      timeout: { limit: 'idle', limitMs: 20_000, elapsedMs: 26_000, streamed: true, firstTokenMs: 5_000, reasoningChars: 812, contentChars: 0, toolCallChars: 0 },
    });
    expect(s.cancelled).toBe(true);
  });

  it('total: the whole answer took too long though tokens kept coming', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn } = scripted([s.response]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 2, false);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 60_000, firstTokenMs: 45_000, idleMs: 20_000 } }));
    // A delta every 2 s: the idle limit never fires, the total limit does.
    for (let t = 0; t < 30; t++) {
      await vi.advanceTimersByTimeAsync(2_000);
      if (t < 29) s.send(delta({ reasoning: 'r'.repeat(100) }));
    }
    const e = await pending;
    expect(e.message).toBe('Model request timed out after 60 s (received 2,900 characters of reasoning, 0 of answer).');
    expect(e.details).toMatchObject({ reason: 'timeout', timeout: { limit: 'total', limitMs: 60_000, elapsedMs: 60_000, streamed: true, firstTokenMs: 2_000, reasoningChars: 2_900 } });
  });

  it('total: a non-streamed answer says progress is unknown', async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const { fetchFn } = scripted([hanging(() => signal)]);
    const p = new OpenAICompatibleProvider(config, undefined, async (u, i) => ((signal = i.signal!), fetchFn(u, i)), 2, false);
    const pending = failure(p.complete({ messages: userMsg() }));
    await vi.advanceTimersByTimeAsync(60_000);
    const e = await pending;
    expect(e.message).toBe('Model request timed out after 60 s (progress unknown: the answer was not streamed).');
    expect(e.details).toEqual({
      reason: 'timeout',
      timeout: { limit: 'total', limitMs: 60_000, elapsedMs: 60_000, streamed: false, reasoningChars: 0, contentChars: 0, toolCallChars: 0 },
    });
  });

  it('a cloud provider resends a timed-out request (retry policy unchanged)', async () => {
    vi.useFakeTimers();
    const first = controlled();
    const ok = sse([event(delta({ content: 'Second time.' }, 'stop')), event('[DONE]')]);
    const { fetchFn, calls } = scripted([first.response, ok]);
    const p = new OpenAICompatibleProvider({ ...config, baseUrl: 'https://llm.test/v1' }, 'sk-x', fetchFn, 2, true);
    const done = p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 60_000, firstTokenMs: 10_000 } });
    await vi.advanceTimersByTimeAsync(10_000 + 600);
    const r = await done;
    expect(calls).toHaveLength(2);
    expect(r.message.content).toBe('Second time.');
  });

  it('reasoning budget: stops a model that reasons without starting an answer, and never resends', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn, calls } = scripted([s.response]);
    const p = new OpenAICompatibleProvider({ ...config, baseUrl: 'https://llm.test/v1' }, 'sk-x', fetchFn, 2, true);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 120_000, reasoningChars: 6_000 } }));
    s.send(delta({ content: '<think>' }));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(500);
      s.send(delta({ content: 'y'.repeat(1_000) }));
    }
    await vi.advanceTimersByTimeAsync(10);
    const e = await pending;
    expect(calls).toHaveLength(1);
    expect(e.retryable).toBe(true);
    expect(e.message).toBe('The model reasoned for 6,000 characters without starting an answer; the request was stopped (reasoning budget).');
    expect(e.details).toEqual({
      reason: 'reasoning_budget',
      timeout: { limit: 'reasoning_budget', limitMs: 0, elapsedMs: 3_000, streamed: true, firstTokenMs: 0, reasoningChars: 6_000, contentChars: 0, toolCallChars: 0 },
    });
    expect(s.cancelled).toBe(true);
  });

  it('reasoning budget does not stop an answer that already started', async () => {
    const { fetchFn } = scripted([sse([event(delta({ content: 'Answer first. ' })), event(delta({ reasoning: 'r'.repeat(100) })), event(delta({ content: 'More.' }, 'stop')), event('[DONE]')])]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false);
    const r = await p.complete({ messages: userMsg(), onProgress: () => {}, limits: { totalMs: 60_000, reasoningChars: 50 } });
    expect(r.message.content).toBe('Answer first. More.');
  });

  it('cancellation mid-stream gives the cancelled error and never retries', async () => {
    vi.useFakeTimers();
    const s = controlled();
    const { fetchFn, calls } = scripted([s.response]);
    const user = new AbortController();
    const p = new OpenAICompatibleProvider({ ...config, baseUrl: 'https://llm.test/v1' }, 'sk-x', fetchFn, 2, true);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {}, signal: user.signal, limits: { totalMs: 60_000, idleMs: 5_000 } }));
    s.send(delta({ reasoning: 'thinking' }));
    await vi.advanceTimersByTimeAsync(1_000);
    user.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    const e = await pending;
    expect(e.message).toBe('Model request cancelled.');
    expect(e.retryable).toBe(false);
    expect(e.details).toEqual({ cancelled: true, reason: 'cancelled' });
    expect(calls).toHaveLength(1);
    expect(s.cancelled).toBe(true);
  });

  it('without limits the configured timeout is the total limit', async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const { fetchFn } = scripted([hanging(() => signal)]);
    const p = new OpenAICompatibleProvider({ ...config, timeoutMs: 15_000 }, undefined, async (u, i) => ((signal = i.signal!), fetchFn(u, i)), 2, false);
    const pending = failure(p.complete({ messages: userMsg(), onProgress: () => {} }));
    await vi.advanceTimersByTimeAsync(15_000);
    const e = await pending;
    expect(e.message).toBe('Model request timed out after 15 s (nothing was received).');
    expect(e.details).toMatchObject({ timeout: { limit: 'total', limitMs: 15_000 } });
  });
});
