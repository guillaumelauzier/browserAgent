/**
 * Warm-up on panel open (#174 PERF-16): a fake fetch records every request.
 * Mock results only: no Ollama runs here.
 */
import { describe, expect, it, vi } from 'vitest';
import { ModelWarmUp, WARM_UP_DEBOUNCE_MS, isLoopbackUrl, type WarmUpDeps } from '../../src/agent/providers/warmUp';
import { PROFILE_DEFAULTS, resolveProfile } from '../../src/agent/perf/profiles';

const CANARY = 'SYNTHETIC-PAGE-CANARY-0000';

function setup(o: { baseUrl?: string; model?: string; profile?: Partial<ReturnType<typeof resolveProfile>>; ps?: unknown; chatStatus?: number; chat?: unknown } = {}) {
  const sent: { url: string; init: RequestInit; body?: unknown }[] = [];
  let t = 1_000_000;
  const fetchFn: NonNullable<WarmUpDeps['fetchFn']> = async (url, init) => {
    sent.push({ url, init, ...(init.body !== undefined && { body: JSON.parse(String(init.body)) as unknown }) });
    if (url.endsWith('/api/ps')) return new Response(JSON.stringify(o.ps ?? { models: [] }), { headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(o.chat ?? { model: 'qwen3:8b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'load', load_duration: 3_500_000_000 }), { status: o.chatStatus ?? 200, headers: { 'content-type': 'application/json' } });
  };
  const w = new ModelWarmUp({
    getConfig: async () => ({ baseUrl: o.baseUrl ?? 'http://127.0.0.1:11434/v1', model: o.model ?? 'qwen3:8b' }),
    getProfile: async () => ({ ...resolveProfile(undefined), ...o.profile }),
    fetchFn,
    now: () => t,
  });
  return { w, sent, advance: (ms: number) => void (t += ms) };
}

describe('model warm-up on panel open (PERF-16)', () => {
  it('loads the model with empty messages, the profile keep_alive and num_ctx; no page content, no credential, no redirect', async () => {
    const { w, sent } = setup();
    const out = await w.onPanelOpen();
    expect(out).toEqual({ sent: true, reason: 'loaded', loadMs: 3500 });
    expect(sent.map((s) => s.url)).toEqual(['http://127.0.0.1:11434/api/ps', 'http://127.0.0.1:11434/api/chat']);
    const chat = sent[1]!;
    expect(chat.body).toEqual({ model: 'qwen3:8b', messages: [], keep_alive: `${PROFILE_DEFAULTS.balanced.keepAliveMinutes}m`, options: { num_ctx: PROFILE_DEFAULTS.balanced.numCtx }, stream: false });
    expect(chat.init.redirect).toBe('manual');
    expect(Object.keys(chat.init.headers as Record<string, string>)).toEqual(['content-type']);
    for (const s of sent) expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it('is never sent to a remote provider, another local server or a non-loopback host', async () => {
    for (const baseUrl of ['https://api.example.com/v1', 'http://localhost:8080/v1', 'http://localhost:1234/v1', 'http://synthetic.localhost:11434/v1', 'http://192.0.2.10:11434/v1']) {
      const { w, sent } = setup({ baseUrl });
      const out = await w.onPanelOpen();
      expect(out.sent).toBe(false);
      expect(['not_ollama', 'not_loopback']).toContain(out.reason);
      expect(sent).toHaveLength(0);
    }
    expect(isLoopbackUrl('http://user:pw@127.0.0.1:11434')).toBe(false);
    expect(isLoopbackUrl('http://[::1]:11434')).toBe(true);
  });

  it('respects the profile: off in Advanced, off when keep_alive is 0, nothing without a configured model', async () => {
    expect((await setup({ profile: { ...PROFILE_DEFAULTS.advanced, profile: 'advanced' } }).w.onPanelOpen()).reason).toBe('disabled');
    expect((await setup({ profile: { keepAliveMinutes: 0 } }).w.onPanelOpen()).reason).toBe('keep_alive_zero');
    const none = setup({ model: '' });
    expect((await none.w.onPanelOpen()).reason).toBe('not_configured');
    expect(none.sent).toHaveLength(0);
  });

  it('is debounced: one in flight, none within 30 s, none while our warm-up keeps it loaded', async () => {
    const { w, sent, advance } = setup();
    const [a, b] = await Promise.all([w.onPanelOpen(), w.onPanelOpen()]);
    expect([a.reason, b.reason]).toEqual(['loaded', 'in_flight']);
    expect(await w.onPanelOpen()).toEqual({ sent: false, reason: 'debounced' });
    advance(WARM_UP_DEBOUNCE_MS + 1);
    expect(await w.onPanelOpen()).toEqual({ sent: false, reason: 'already_loaded' });
    advance(10 * 60_000);
    expect((await w.onPanelOpen()).reason).toBe('loaded');
    expect(sent.filter((s) => s.url.endsWith('/api/chat'))).toHaveLength(2);
  });

  it('skips when /api/ps shows the model loaded with this context and not about to expire; warms when the context differs', async () => {
    const at = (ms: number) => new Date(1_000_000 + ms).toISOString();
    const loaded = setup({ ps: { models: [{ name: 'qwen3:8b', context_length: 8192, expires_at: at(9 * 60_000) }] } });
    expect(await loaded.w.onPanelOpen()).toEqual({ sent: false, reason: 'already_loaded' });
    expect(loaded.sent.map((s) => s.url)).toEqual(['http://127.0.0.1:11434/api/ps']);
    const other = setup({ ps: { models: [{ name: 'qwen3:8b', context_length: 4096, expires_at: at(9 * 60_000) }] } });
    expect((await other.w.onPanelOpen()).reason).toBe('loaded');
    const expiring = setup({ ps: { models: [{ name: 'qwen3:8b', context_length: 8192, expires_at: at(30_000) }] } });
    expect((await expiring.w.onPanelOpen()).reason).toBe('loaded');
  });

  it('never throws: an HTTP error or no server is an outcome', async () => {
    expect((await setup({ chatStatus: 404 }).w.onPanelOpen()).reason).toBe('http_error');
    const w = new ModelWarmUp({
      getConfig: async () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' }),
      getProfile: async () => resolveProfile(undefined),
      fetchFn: async () => {
        throw new TypeError('connection refused');
      },
    });
    expect(await w.onPanelOpen()).toEqual({ sent: false, reason: 'failed' });
  });

  it('uses the observed expiry and never caches an unconfirmed load', async () => {
    const observed = setup({ ps: { models: [{ name: 'qwen3:8b', context_length: 8192, expires_at: new Date(1_120_000).toISOString() }] } });
    expect((await observed.w.onPanelOpen()).reason).toBe('already_loaded');
    observed.advance(65_000);
    expect((await observed.w.onPanelOpen()).reason).toBe('loaded');

    const malformed = setup({ chat: { model: 'qwen3:8b', done: true } });
    expect((await malformed.w.onPanelOpen()).reason).toBe('failed');
    malformed.advance(WARM_UP_DEBOUNCE_MS + 1);
    expect((await malformed.w.onPanelOpen()).reason).toBe('failed');
    expect(malformed.sent.filter((s) => s.url.endsWith('/api/chat'))).toHaveLength(2);
  });

  it('stops a hung residence check at its deadline without starting a load', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn<NonNullable<WarmUpDeps['fetchFn']>>(() => new Promise(() => {}));
      const w = new ModelWarmUp({
        getConfig: async () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' }),
        getProfile: async () => resolveProfile(undefined),
        fetchFn,
      });
      const outcome = w.onPanelOpen();
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await outcome).toEqual({ sent: false, reason: 'failed' });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
