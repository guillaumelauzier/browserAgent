/**
 * Ollama native /api/chat robustness (#174 PERF-02 follow-up, #134 checklist): Pause between awaits, a cut answer
 * against a server that does not speak /api/chat, timeouts, a server that goes away, 403 and 5xx.
 * Synthetic NDJSON and JSON bodies from a fetch fake; no server, no model.
 * Mock results only: not a live Ollama, not Apple Silicon, not live-certified.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OllamaNativeProvider, nativeFallbackFor, resetNativeFallbacks } from '../../src/agent/providers/OllamaNativeProvider';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { probeProvider } from '../../src/agent/providers/localProviders';
import { recordNativeFallback } from '../../src/agent/providers/nativeFallbacks';
import { classifyProviderError } from '../../src/agent/recovery/failureTaxonomy';
import { AgentError } from '../../src/shared/types/results';
import type { ChatMessage, ModelProviderConfig } from '../../src/agent/types';

const config: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const ORIGIN = 'http://localhost:11434';
const NATIVE = `${ORIGIN}/api/chat`;
const V1 = `${ORIGIN}/v1/chat/completions`;
const EXT = 'chrome-extension://synthetic0000example';
const enc = new TextEncoder();
const messages: ChatMessage[] = [
  { role: 'system', content: 'Synthetic system prompt.' },
  { role: 'user', content: 'Synthetic instruction.' },
];

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const raw = (text: string, contentType: string, status = 200) => new Response(text, { status, headers: { 'content-type': contentType } });
const ok = () => json({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop' });
const openAIText = (text: string) => json({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
/** An NDJSON body made of raw text chunks (lines are not completed: a cut stream). */
const ndjsonRaw = (...chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const t of chunks) c.enqueue(enc.encode(t));
        c.close();
      },
    }),
    { headers: { 'content-type': 'application/x-ndjson' } },
  );
const ndjson = (lines: unknown[]) => ndjsonRaw(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
const goodStream = () => ndjson([{ message: { role: 'assistant', content: 'O' } }, { message: { role: 'assistant', content: 'K' }, done: true, done_reason: 'stop' }]);

type Reply = Response | ((signal: AbortSignal) => Response | Promise<Response>);
function scripted(replies: Reply[]) {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    urls.push(url);
    const r = replies.shift();
    if (!r) throw new Error('no more responses');
    return typeof r === 'function' ? r(init.signal!) : r;
  };
  return { fetchFn, urls };
}

/** A fetch that never answers until its signal aborts (a busy local server). */
const hang = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
const refused = () => {
  throw new TypeError('Failed to fetch');
};

beforeEach(() => resetNativeFallbacks());
afterEach(() => resetNativeFallbacks());

describe('Pause (abort) before the request is sent', () => {
  it('an abort while the profile runtime is read is seen at once: nothing is sent, the same cancelled error as /v1', async () => {
    const { fetchFn, urls } = scripted([ok(), openAIText('never')]);
    const ctrl = new AbortController();
    const p = new OllamaNativeProvider(config, undefined, fetchFn, {
      runtime: async () => {
        ctrl.abort();
        await Promise.resolve();
        return { numCtx: 8192, keepAliveMinutes: 10 };
      },
    });
    const err = await p.complete({ messages, signal: ctrl.signal }).catch((e: unknown) => e);
    const v1 = await new OpenAICompatibleProvider(config, undefined, fetchFn).complete({ messages, signal: ctrl.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: false, details: { cancelled: true, reason: 'cancelled' } });
    expect((err as AgentError).message).toBe((v1 as AgentError).message);
    expect((err as AgentError).details).toEqual((v1 as AgentError).details);
    expect(urls).toEqual([]);
    expect(classifyProviderError(err).class).toBe('provider_cancelled');
  });

  it('an abort while the runtime getter never settles ends the request at once instead of at a time limit', async () => {
    const { fetchFn, urls } = scripted([ok()]);
    const ctrl = new AbortController();
    const p = new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => new Promise(() => undefined) });
    const pending = p.complete({ messages, signal: ctrl.signal }).catch((e: unknown) => e);
    setTimeout(() => ctrl.abort(), 5);
    const err = await pending;
    expect(err).toMatchObject({ details: { cancelled: true } });
    expect(urls).toEqual([]);
  });

  it('an abort while a 404 body is read is a cancel, never a resend to /v1 and never a recorded fallback', async () => {
    const ctrl = new AbortController();
    const { fetchFn, urls } = scripted([
      () => {
        ctrl.abort();
        return json({ error: 'synthetic not found' }, 404);
      },
      openAIText('never'),
    ]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, signal: ctrl.signal }).catch((e: unknown) => e);
    expect(err).toMatchObject({ details: { cancelled: true } });
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });

  it('an abort while the request is in flight: cancelled, one request, no resend and no fallback', async () => {
    const ctrl = new AbortController();
    const { fetchFn, urls } = scripted([(s) => hang(s), openAIText('never')]);
    const pending = new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, signal: ctrl.signal }).catch((e: unknown) => e);
    setTimeout(() => ctrl.abort(), 5);
    expect(await pending).toMatchObject({ details: { cancelled: true } });
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });
});

describe('a cut native answer is a provider error, not a missing /api/chat', () => {
  for (const [name, cut] of [
    ['a stream that ends cleanly before its first line', () => ndjsonRaw()],
    ['a stream cut inside its first line', () => ndjsonRaw('{"message":{"role":"assistant","content":"Synth')],
  ] as const) {
    it(`${name}: retried on /api/chat (as a broken /v1 stream is), num_ctx kept, native never disabled`, async () => {
      const { fetchFn, urls } = scripted([cut(), goodStream()]);
      const res = await new OllamaNativeProvider(config, undefined, fetchFn, { maxRetries: 1 }).complete({ messages, onProgress: () => undefined });
      expect(res.message.content).toBe('OK');
      expect(res.transport).toMatchObject({ kind: 'ollama_native', numCtx: 8192, keepAliveMinutes: 10 });
      expect(res.attempts).toEqual({ timeouts: 0, retries: 1 });
      expect(urls).toEqual([NATIVE, NATIVE]);
      expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
    });
  }

  it('a stream cut on every attempt: a retryable offline error after the retries, no /v1 resend, the next request still native', async () => {
    const { fetchFn, urls } = scripted([ndjsonRaw(), ok()]);
    const p = new OllamaNativeProvider(config, undefined, fetchFn, { maxRetries: 0 });
    const err = await p.complete({ messages, onProgress: () => undefined }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { reason: 'offline' } });
    expect(classifyProviderError(err).class).toBe('provider_offline');
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
    expect((await p.complete({ messages })).transport?.kind).toBe('ollama_native');
    expect(urls).toEqual([NATIVE, NATIVE]);
  });

  for (const [name, body] of [
    ['a JSON body cut in the middle', '{"message":{"role":"assistant","content":"Synth'],
    ['an empty JSON body', ''],
  ] as const) {
    it(`${name}: reported as invalid JSON (as /v1 reports it), sent once, no /v1 resend, native kept`, async () => {
      const { fetchFn, urls } = scripted([raw(body, 'application/json; charset=utf-8'), ok()]);
      const p = new OllamaNativeProvider(config, undefined, fetchFn);
      const err = await p.complete({ messages }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { reason: 'invalid_json' } });
      expect(classifyProviderError(err).class).toBe('provider_invalid_output');
      expect(urls).toEqual([NATIVE]);
      expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
      expect((await p.complete({ messages })).transport?.kind).toBe('ollama_native');
    });
  }

  it('a native JSON object without its final done flag is an incomplete answer, not a missing endpoint', async () => {
    const { fetchFn, urls } = scripted([json({ message: { role: 'assistant', content: 'Synthetic partial' } })]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { reason: 'invalid_output' } });
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });

  it('a JSON error from /api/chat that is not about the endpoint is reported, not a fallback', async () => {
    const { fetchFn, urls } = scripted([json({ error: 'synthetic failure while loading' })]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', details: { reason: 'stream_error' } });
    expect((err as AgentError).message).toContain('synthetic failure while loading');
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });
});

describe('a server that does not speak /api/chat still falls back to /v1', () => {
  for (const [name, first] of [
    ['an HTML page with 200', () => raw('<!doctype html><html>synthetic</html>', 'text/html')],
    ['an HTML page labelled NDJSON', () => ndjsonRaw('<html>synthetic</html>\n')],
    ['a plain-text 200', () => raw('synthetic plain text', 'text/plain')],
    ['an event stream (an OpenAI-style server)', () => raw('data: {"choices":[]}\n\n', 'text/event-stream')],
    ['a JSON error naming an unknown endpoint', () => json({ error: 'unknown endpoint /api/chat' })],
    ['HTTP 400 naming an unknown route', () => json({ error: { message: 'Unknown route: POST /api/chat' } }, 400)],
    ['HTTP 501', () => raw('Not Implemented', 'text/plain', 501)],
  ] as const) {
    it(`${name} → /v1, recorded as not_native for later requests`, async () => {
      const { fetchFn, urls } = scripted([first(), openAIText('Fallback.')]);
      const res = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, onProgress: () => undefined });
      expect(res.message.content).toBe('Fallback.');
      expect(res.transport).toEqual({ kind: 'openai_compatible', fallback: 'not_native' });
      expect(urls).toEqual([NATIVE, V1]);
      expect(nativeFallbackFor(ORIGIN)).toBe('not_native');
    });
  }
});

describe('time limits, a server that goes away, 403 and 5xx (PERF-02 native transport)', () => {
  it('a time limit is never resent (a local server keeps generating) and never falls back', async () => {
    const { fetchFn, urls } = scripted([(s) => hang(s), ok(), openAIText('never')]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn).complete({ messages, limits: { totalMs: 30 } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { reason: 'timeout' } });
    expect(classifyProviderError(err).class).toBe('provider_timeout');
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });

  it('connection refused mid-task: retried on /api/chat, then an offline error; never /v1, native kept for the next task', async () => {
    const { fetchFn, urls } = scripted([ok(), refused, refused, ok()]);
    const p = new OllamaNativeProvider(config, undefined, fetchFn, { maxRetries: 1 });
    expect((await p.complete({ messages })).message.content).toBe('OK');
    const err = await p.complete({ messages }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { reason: 'offline', attempts: { timeouts: 0, retries: 1 } } });
    expect((err as AgentError).message).toContain('Cannot reach the model provider');
    expect(classifyProviderError(err).class).toBe('provider_offline');
    expect(urls).toEqual([NATIVE, NATIVE, NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
    expect((await p.complete({ messages })).transport?.kind).toBe('ollama_native');
  });

  it('403: the OLLAMA_ORIGINS advice with this extension origin, not retried, not a fallback', async () => {
    const { fetchFn, urls } = scripted([raw('', 'text/plain', 403)]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn, { extensionOrigin: EXT }).complete({ messages }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: false, details: { status: 403, reason: 'http' } });
    expect((err as AgentError).message).toContain(`OLLAMA_ORIGINS "${EXT}"`);
    expect(classifyProviderError(err).class).toBe('provider_auth');
    expect(urls).toEqual([NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });

  // Policy, unchanged and the same as /v1: a 5xx is retried up to maxRetries. The server answered with an error, so in
  // the usual case nothing was generated; a local server that failed after generating may generate a second time.
  it('a 503 is retried on /api/chat (same policy as /v1) and the answer reports the retry', async () => {
    const { fetchFn, urls } = scripted([json({ error: 'synthetic busy' }, 503), ok()]);
    const res = await new OllamaNativeProvider(config, undefined, fetchFn, { maxRetries: 1 }).complete({ messages });
    expect(res.message.content).toBe('OK');
    expect(res.attempts).toEqual({ timeouts: 0, retries: 1 });
    expect(urls).toEqual([NATIVE, NATIVE]);
  });

  it('a 500 on every attempt: a retryable HTTP error after maxRetries, no /v1 resend', async () => {
    const { fetchFn, urls } = scripted([json({ error: 'synthetic failure' }, 500), json({ error: 'synthetic failure' }, 500), openAIText('never')]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn, { maxRetries: 1 }).complete({ messages }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'MODEL_ERROR', retryable: true, details: { status: 500, reason: 'http', attempts: { retries: 1 } } });
    expect(classifyProviderError(err).class).toBe('provider_unavailable');
    expect(urls).toEqual([NATIVE, NATIVE]);
    expect(nativeFallbackFor(ORIGIN)).toBeUndefined();
  });
});

describe('failure taxonomy: the native context refusal (PERF-25)', () => {
  it("a prompt that does not fit num_ctx is provider_context_overflow (escalate, not retry-safe), never provider_unavailable", async () => {
    const { fetchFn, urls } = scripted([]);
    const err = await new OllamaNativeProvider(config, undefined, fetchFn, { runtime: () => ({ numCtx: 2048, keepAliveMinutes: 10 }) })
      .complete({ messages: [{ role: 'user', content: 'Synthetic instruction text. '.repeat(2000) }] })
      .catch((e: unknown) => e);
    expect(urls).toEqual([]);
    const c = classifyProviderError(err);
    expect(c).toMatchObject({ class: 'provider_context_overflow', tier: 'escalate', retrySafe: false, effect: 'none' });
  });
});

describe('probe advice for a small loaded context follows the transport in use', () => {
  const probeFetch = (loadedCtx: number) => async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body =
      path === '/api/tags'
        ? { models: [{ name: 'qwen3:8b' }] }
        : path === '/api/version'
          ? { version: '0.0.0-synthetic' }
          : path === '/api/show'
            ? { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen3.context_length': 40960 } }
            : path === '/api/ps'
              ? { models: [{ name: 'qwen3:8b', model: 'qwen3:8b', context_length: loadedCtx }] }
              : undefined;
    void init;
    return body ? json(body) : json({ error: 'not found' }, 404);
  };

  it('native /api/chat (the default for an Ollama on this machine): Settings → Performance → Context window, no OLLAMA_CONTEXT_LENGTH', async () => {
    const p = await probeProvider({ baseUrl: config.baseUrl, model: 'qwen3:8b' }, probeFetch(4096));
    expect(p.notes).toHaveLength(1);
    expect(p.notes![0]).toContain('Settings → Performance → Context window');
    expect(p.notes![0]).not.toContain('OLLAMA_CONTEXT_LENGTH');
    const explicit = await probeProvider({ baseUrl: config.baseUrl, model: 'qwen3:8b' }, probeFetch(4096), { nativeTransport: true });
    expect(explicit.notes).toEqual(p.notes);
  });

  it('after a fallback to /v1 (or when told so), the server-side OLLAMA_CONTEXT_LENGTH advice is kept', async () => {
    recordNativeFallback(ORIGIN, 'http_404');
    const fellBack = await probeProvider({ baseUrl: config.baseUrl, model: 'qwen3:8b' }, probeFetch(4096));
    expect(fellBack.notes![0]).toContain('OLLAMA_CONTEXT_LENGTH=16384');
    expect(fellBack.notes![0]).not.toContain('Settings → Performance');
    resetNativeFallbacks();
    const told = await probeProvider({ baseUrl: config.baseUrl, model: 'qwen3:8b' }, probeFetch(4096), { nativeTransport: false });
    expect(told.notes![0]).toContain('OLLAMA_CONTEXT_LENGTH=16384');
  });

  it('no note when the loaded context is large enough', async () => {
    expect((await probeProvider({ baseUrl: config.baseUrl, model: 'qwen3:8b' }, probeFetch(16384))).notes).toBeUndefined();
  });
});
