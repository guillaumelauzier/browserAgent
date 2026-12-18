import { describe, expect, it, vi } from 'vitest';
import { ApiAdapter, extractCitations } from '../../src/research/adapters/ApiAdapter';
import { ManualAdapter, checkManualAnswer, MAX_MANUAL_RESPONSE_CHARS } from '../../src/research/adapters/ManualAdapter';
import { SessionGate } from '../../src/research/adapters/SessionGate';
import type { DispatchRequest, ResearchSession } from '../../src/research/types';

const session = (over: Partial<ResearchSession> = {}): ResearchSession => ({
  id: 'ppx',
  name: 'Perplexity',
  platform: 'perplexity',
  role: 'researcher',
  transport: 'api',
  api: { baseUrl: 'https://api.perplexity.ai', model: 'm', timeoutMs: 5000 },
  enabled: true,
  consentAt: 1,
  consentOrigin: 'https://api.perplexity.ai',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const req: DispatchRequest = { assignmentId: 'a1', idempotencyKey: 'k1', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'Q' }] };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const ok = (content: unknown, finish: string | null = 'stop', extra: Record<string, unknown> = {}) => json(200, { choices: [{ message: { content }, finish_reason: finish }], ...extra });

function adapter(responses: (Response | Error | ((init: RequestInit) => Promise<Response>))[], key: string | null = 'pplx-key') {
  const calls: { url: string; init: RequestInit }[] = [];
  const sleeps: number[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(init) : next;
  });
  const a = new ApiAdapter({ fetchFn, getKey: async () => key ?? undefined, sleep: async (ms) => void sleeps.push(ms) });
  return { a, calls, sleeps, fetchFn };
}

describe('ApiAdapter', () => {
  it('sends the conversation once and returns a completed answer with citations and usage', async () => {
    const { a, calls } = adapter([ok('The answer [1].', 'stop', { citations: ['https://example.org/a', 'javascript:alert(1)', 'https://example.org/a'], search_results: [{ url: 'https://example.com/b' }], usage: { prompt_tokens: 10, completion_tokens: 20 } })]);
    const out = await a.dispatch(session(), req);
    expect(out).toEqual({ status: 'completed', text: 'The answer [1].', finishReason: 'stop', citations: ['https://example.org/a', 'https://example.com/b'], usage: { promptTokens: 10, completionTokens: 20 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.perplexity.ai/chat/completions');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ model: 'm', messages: req.messages, stream: false });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer pplx-key');
  });

  it('omits the authorization header without a key and joins content parts', async () => {
    const { a, calls } = adapter([ok([{ type: 'text', text: 'Part 1, ' }, { type: 'text', text: 'part 2' }])], null);
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'completed', text: 'Part 1, part 2' });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('never treats cut-off, filtered, empty or unfinished answers as complete', async () => {
    const { a } = adapter([ok('Half an ans', 'length'), ok('', 'content_filter'), ok('   ', 'stop'), ok('streaming…', null)]);
    expect(await a.dispatch(session(), req)).toEqual({ status: 'incomplete', text: 'Half an ans', finishReason: 'length' });
    expect(await a.dispatch(session(), req)).toEqual({ status: 'incomplete', text: '', finishReason: 'content_filter' });
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'incomplete', finishReason: 'other' });
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'incomplete', finishReason: 'other' });
  });

  it('does not send without consent for the current origin', async () => {
    const { a, fetchFn } = adapter([]);
    expect(await a.dispatch(session({ consentOrigin: 'https://other.example' }), req)).toMatchObject({ status: 'needs_user' });
    expect(await a.dispatch(session({ transport: 'manual' }), req)).toMatchObject({ status: 'failed', retryable: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns uncertain, without retrying, when the request may have reached the server', async () => {
    const { a, fetchFn } = adapter([new TypeError('Failed to fetch'), json(502, ''), json(504, ''), json(200, 'not json'), json(200, { choices: [] })]);
    for (let i = 0; i < 5; i++) expect((await a.dispatch(session(), req)).status).toBe('uncertain');
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it('times out as uncertain', async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const { a } = adapter([hang]);
    const out = await a.dispatch(session({ api: { baseUrl: 'https://api.perplexity.ai', model: 'm', timeoutMs: 20 } }), req);
    expect(out).toMatchObject({ status: 'uncertain', message: expect.stringContaining('No answer within') });
  });

  it('treats cancellation while waiting as uncertain', async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const { a, fetchFn } = adapter([hang]);
    const ctrl = new AbortController();
    const p = a.dispatch(session(), { ...req, signal: ctrl.signal });
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalled());
    ctrl.abort();
    expect(await p).toMatchObject({ status: 'uncertain', message: expect.stringContaining('Cancelled while waiting') });
  });

  it('reports a cancel before the request leaves as not sent', async () => {
    const { a, fetchFn } = adapter([ok('never')]);
    const ctrl = new AbortController();
    const p = a.dispatch(session(), { ...req, signal: ctrl.signal });
    ctrl.abort(); // lands while the key is being read
    expect(await p).toMatchObject({ status: 'failed', message: 'Cancelled before sending.' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('retries 429 and 503 (not processed), honouring retry-after', async () => {
    const { a, sleeps, fetchFn } = adapter([json(429, { error: { message: 'slow down' } }, { 'retry-after': '3' }), json(503, ''), ok('Done')]);
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'completed', text: 'Done' });
    expect(sleeps).toEqual([3000, 4000]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('gives up on persistent rate limiting as a retryable failure', async () => {
    const { a } = adapter([json(429, ''), json(429, ''), json(429, '')]);
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'failed', retryable: true, message: expect.stringContaining('rate limiting') });
  });

  it('asks the user about keys and quotas', async () => {
    const { a, fetchFn } = adapter([json(401, { error: { message: 'Invalid API key' } }), json(429, { error: { message: 'You exceeded your quota', code: 'insufficient_quota' } }), json(402, '')]);
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'needs_user', reason: expect.stringContaining('Invalid API key') });
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'needs_user', reason: expect.stringContaining('quota') });
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'needs_user' });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('reports configuration errors as failures', async () => {
    const { a } = adapter([json(404, { error: 'model not found' }), json(500, 'boom')]);
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'failed', retryable: false, message: expect.stringContaining('model name') });
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'failed', retryable: true });
  });

  it('checks a session with a fixed prompt', async () => {
    const { a, calls } = adapter([ok('OK'), json(401, '')]);
    expect(await a.check(session())).toMatchObject({ ok: true });
    expect(JSON.parse(calls[0]!.init.body as string).messages).toEqual([{ role: 'user', content: 'Reply with the single word OK.' }]);
    expect(await a.check(session())).toMatchObject({ ok: false, message: expect.stringContaining('401') });
  });

  it('extracts only http(s) citations without credentials', () => {
    expect(extractCitations({ citations: ['https://a.test/x', 'ftp://b.test', 'https://u:p@c.test', 42, 'not a url'] })).toEqual(['https://a.test/x']);
  });
});

describe('ManualAdapter', () => {
  it('asks the user to relay through the configured conversation', async () => {
    const m = new ManualAdapter(() => 5);
    const s = session({ transport: 'manual', platform: 'chatgpt', conversationUrl: 'https://chatgpt.com/c/1' });
    expect(await m.dispatch(s, req)).toEqual({ status: 'needs_user', reason: expect.stringContaining('paste the complete answer'), openUrl: 'https://chatgpt.com/c/1' });
    expect(await m.check(s)).toEqual({ ok: true, at: 5 });
    expect(await m.check({ ...s, conversationUrl: 'https://evil.test/c/1' })).toMatchObject({ ok: false });
    expect(await m.dispatch({ ...s, conversationUrl: undefined }, req)).toMatchObject({ status: 'failed' });
  });

  it('validates pasted answers without cutting them', () => {
    expect(checkManualAnswer('  Answer\r\nline\u0000 2 ')).toEqual({ text: 'Answer\nline 2' });
    expect(checkManualAnswer('   ')).toHaveProperty('error');
    expect(checkManualAnswer(42)).toHaveProperty('error');
    expect(checkManualAnswer('x'.repeat(MAX_MANUAL_RESPONSE_CHARS + 1))).toHaveProperty('error');
    expect((checkManualAnswer('x'.repeat(MAX_MANUAL_RESPONSE_CHARS)) as { text: string }).text).toHaveLength(MAX_MANUAL_RESPONSE_CHARS);
  });
});

describe('SessionGate', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('runs one request at a time per session, in order', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    const log: string[] = [];
    const d1 = deferred();
    const p1 = gate.run('s', async () => {
      log.push('start 1');
      await d1.promise;
      log.push('end 1');
    });
    const p2 = gate.run('s', async () => void log.push('start 2'));
    await tick();
    expect(log).toEqual(['start 1']);
    d1.resolve();
    await Promise.all([p1, p2]);
    expect(log).toEqual(['start 1', 'end 1', 'start 2']);
  });

  it('keeps going after a failed request', async () => {
    const gate = new SessionGate({ minIntervalMs: 0 });
    await expect(gate.run('s', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await gate.run('s', async () => 'next')).toBe('next');
  });

  it('caps simultaneous requests across sessions', async () => {
    const gate = new SessionGate({ minIntervalMs: 0, maxConcurrent: 2 });
    let running = 0;
    let peak = 0;
    const ds = [deferred(), deferred(), deferred(), deferred()];
    const ps = ds.map((d, i) =>
      gate.run(`s${i}`, async () => {
        running++;
        peak = Math.max(peak, running);
        await d.promise;
        running--;
      }),
    );
    await tick();
    expect(running).toBe(2);
    for (const d of ds) {
      d.resolve();
      await tick();
      await tick();
    }
    await Promise.all(ps);
    expect(peak).toBe(2);
  });

  it('spaces requests to the same session', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const gate = new SessionGate({ minIntervalMs: 1000, now: () => t, sleep: async (ms) => void (sleeps.push(ms), (t += ms)) });
    await gate.run('s', async () => undefined);
    t += 300;
    await gate.run('s', async () => undefined);
    await gate.run('other', async () => undefined);
    expect(sleeps).toEqual([700]);
  });
});
