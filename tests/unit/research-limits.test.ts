import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiAdapter } from '../../src/research/adapters/ApiAdapter';
import {
  budgetOverflow,
  checkContextBudget,
  checkRoundDeadline,
  DEFAULT_RESEARCH_TIMEOUT_MS,
  isProviderContextOverflow,
  measureContext,
  normalizeRequestTimeout,
  overflowMessage,
  roundDeadlineRemaining,
} from '../../src/research/limits';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { DispatchRequest, ResearchSession } from '../../src/research/types';

/* Synthetic fixtures only: example hosts, fake keys, no live calls. */

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

const session = (over: Partial<ResearchSession> = {}): ResearchSession => ({
  id: 'ppx',
  name: 'Perplexity',
  platform: 'perplexity',
  role: 'researcher',
  transport: 'api',
  api: { baseUrl: 'https://api.perplexity.ai', model: 'm', timeoutMs: 30_000 },
  enabled: true,
  consentAt: 1,
  consentOrigin: 'https://api.perplexity.ai',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const req: DispatchRequest = { assignmentId: 'a1', idempotencyKey: 'k1', messages: [{ role: 'system', content: 'S'.repeat(10) }, { role: 'user', content: 'Q'.repeat(5) }] };
const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

function adapter(responses: (Response | ((init: RequestInit) => Promise<Response>))[]) {
  const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return typeof next === 'function' ? next(init) : next;
  });
  return { a: new ApiAdapter({ fetchFn, getKey: async () => 'test-key', sleep: async () => undefined, now: () => 42 }), fetchFn };
}

describe('research limits (#6): pure policy', () => {
  it('keeps the request timeout in range and defaults it', () => {
    expect(normalizeRequestTimeout(undefined)).toBe(DEFAULT_RESEARCH_TIMEOUT_MS);
    expect(normalizeRequestTimeout('abc')).toBe(DEFAULT_RESEARCH_TIMEOUT_MS);
    expect(normalizeRequestTimeout(1)).toBe(5_000);
    expect(normalizeRequestTimeout(45_000)).toBe(45_000);
    expect(normalizeRequestTimeout(9_999_999)).toBe(600_000);
  });

  it('validates the context budget and round deadline separately', () => {
    expect(checkContextBudget(undefined)).toEqual({ value: undefined });
    expect(checkContextBudget(0)).toEqual({ value: undefined });
    expect(checkContextBudget(200_000)).toEqual({ value: 200_000 });
    expect(checkContextBudget(999)).toHaveProperty('error');
    expect(checkContextBudget(1.5e3 + 0.5)).toHaveProperty('error');
    expect(checkContextBudget('lots')).toHaveProperty('error');
    expect(checkRoundDeadline(undefined)).toEqual({ value: undefined });
    expect(checkRoundDeadline(30 * 60_000)).toEqual({ value: 1_800_000 });
    expect(checkRoundDeadline(59_999)).toHaveProperty('error');
    expect(checkRoundDeadline(8 * 24 * 60 * 60_000)).toHaveProperty('error');
  });

  it('measures the whole request and reports an overflow without shortening anything', () => {
    expect(measureContext(req.messages)).toBe(15);
    expect(budgetOverflow(req.messages, undefined, 1)).toBeUndefined();
    expect(budgetOverflow(req.messages, 15, 1)).toBeUndefined();
    const o = budgetOverflow(req.messages, 14, 7)!;
    expect(o).toEqual({ source: 'budget', measuredChars: 15, budgetChars: 14, messages: 2, at: 7 });
    // The request itself is untouched.
    expect(req.messages.map((m) => m.content.length)).toEqual([10, 5]);
    expect(overflowMessage(o, 'Gem')).toContain('Nothing was shortened');
  });

  it('recognises provider context-overflow errors and nothing else', () => {
    expect(isProviderContextOverflow(400, '{"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 8192 tokens."}}')).toBe(true);
    expect(isProviderContextOverflow(400, '{"error":{"message":"prompt is too long: 250000 tokens > 200000 maximum"}}')).toBe(true);
    expect(isProviderContextOverflow(413, 'Request exceeds the maximum context window')).toBe(true);
    // Negative fixtures: other client errors, and server errors that only mention tokens.
    expect(isProviderContextOverflow(400, '{"error":{"message":"Invalid model name"}}')).toBe(false);
    expect(isProviderContextOverflow(429, 'too many tokens per minute')).toBe(false);
    expect(isProviderContextOverflow(500, 'maximum context length')).toBe(false);
  });

  it('counts the round deadline from approval, falling back to the run start', () => {
    expect(roundDeadlineRemaining({ startedAt: 0 }, undefined, 10)).toBeUndefined();
    expect(roundDeadlineRemaining({ startedAt: 0, collectingAt: 1_000 }, 60_000, 31_000)).toBe(30_000);
    expect(roundDeadlineRemaining({ startedAt: 1_000 }, 60_000, 61_000)).toBe(0);
  });
});

describe('research limits (#6): session settings', () => {
  it('stores request timeout and context budget as separate typed settings', async () => {
    const reg = new SessionRegistry(new MemoryArea(), { newId: () => 's1' });
    const s = await reg.create({ name: 'Gem', platform: 'gemini', role: 'researcher', transport: 'api', api: { model: 'g', timeoutMs: 45_000, contextBudgetChars: 100_000 }, consent: true });
    expect(s.api).toMatchObject({ timeoutMs: 45_000, contextBudgetChars: 100_000 });
    // A patch that does not mention them keeps both.
    expect((await reg.update('s1', { api: { model: 'g2' } })).api).toMatchObject({ model: 'g2', timeoutMs: 45_000, contextBudgetChars: 100_000 });
    // 0 removes the budget; the timeout stays.
    const cleared = await reg.update('s1', { api: { contextBudgetChars: 0 } });
    expect(cleared.api?.contextBudgetChars).toBeUndefined();
    expect(cleared.api?.timeoutMs).toBe(45_000);
    await expect(reg.update('s1', { api: { contextBudgetChars: 10 } })).rejects.toThrow(/context budget/);
  });
});

describe('research limits (#6): ApiAdapter with a fake clock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times out exactly at the request timeout, as uncertain (cause timeout), and never retries', async () => {
    vi.useFakeTimers();
    const { a, fetchFn } = adapter([hang]);
    let settled = false;
    const p = a.dispatch(session(), req).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ status: 'uncertain', cause: 'timeout', message: expect.stringContaining('30 s request timeout') });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('labels a cancel while waiting as cause cancelled, before the timeout', async () => {
    vi.useFakeTimers();
    const { a } = adapter([hang]);
    const ctrl = new AbortController();
    const p = a.dispatch(session(), { ...req, signal: ctrl.signal });
    await vi.advanceTimersByTimeAsync(10_000);
    ctrl.abort();
    expect(await p).toMatchObject({ status: 'uncertain', cause: 'cancelled' });
  });

  it('reports a provider context overflow explicitly and keeps the full reply locally', async () => {
    const body = JSON.stringify({ error: { code: 'context_length_exceeded', message: `maximum context length exceeded ${'x'.repeat(2_000)}` } });
    const { a, fetchFn } = adapter([new Response(body, { status: 400 })]);
    const out = await a.dispatch(session(), req);
    expect(out).toMatchObject({ status: 'context_overflow', measuredChars: 15, messages: 2, reply: { httpStatus: 400, at: 42 } });
    // The whole reply is kept, not the 300-character summary.
    expect(out.status === 'context_overflow' && out.reply?.body).toBe(body);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps an unreadable or failed reply in full, with secrets scrubbed', async () => {
    const garbled = `<html>upstream said: ${'y'.repeat(1_000)} test-key</html>`;
    const { a } = adapter([new Response(garbled, { status: 200 }), new Response('{"error":{"message":"Invalid model name"}}', { status: 400 })]);
    const unreadable = await a.dispatch(session(), req);
    expect(unreadable).toMatchObject({ status: 'uncertain', cause: 'unreadable', reply: { httpStatus: 200 } });
    const kept = unreadable.status === 'uncertain' ? unreadable.reply!.body : '';
    expect(kept.length).toBeGreaterThan(1_000);
    expect(kept).not.toContain('test-key');
    expect(await a.dispatch(session(), req)).toMatchObject({ status: 'failed', retryable: false, reply: { httpStatus: 400 } });
  });
});
