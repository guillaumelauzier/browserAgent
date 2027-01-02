import { describe, expect, it, vi } from 'vitest';
import { clearInstalledModelsCache, detectLocalProvider, installedOllamaModels, probeProvider } from '../../src/agent/providers/localProviders';
import { testProvider } from '../../src/agent/providers/providerFactory';

/** A fake local server: maps "METHOD path" to a JSON reply; unknown paths 404. Records every call. */
function server(routes: Record<string, { status?: number; body?: unknown } | 'down'>) {
  const calls: string[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
    calls.push(key);
    const r = routes[key];
    if (r === 'down' || routes['*'] === 'down') throw new TypeError('Failed to fetch');
    if (!r) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  };
  return { fetchFn, calls };
}

describe('local provider detection (M8)', () => {
  it('recognises Ollama, llama.cpp and other loopback servers by base URL', () => {
    expect(detectLocalProvider('http://localhost:11434/v1')).toEqual({ kind: 'ollama', origin: 'http://localhost:11434' });
    expect(detectLocalProvider('http://127.0.0.1:8080/v1')).toEqual({ kind: 'llamacpp', origin: 'http://127.0.0.1:8080' });
    expect(detectLocalProvider('http://[::1]:1234/v1')?.kind).toBe('local');
    expect(detectLocalProvider('https://api.example.com/v1')).toBeUndefined();
    expect(detectLocalProvider('http://ollama.example.com:11434/v1')).toBeUndefined();
    expect(detectLocalProvider('not a url')).toBeUndefined();
  });
});

describe('local provider probe (M8)', () => {
  const ollamaUrl = 'http://localhost:11434/v1';

  it('shares an installed-model lookup and prevents an invalidated response from overwriting the next one', async () => {
    clearInstalledModelsCache();
    let resolveOld!: (res: Response) => void;
    const old = new Promise<Response>((resolve) => { resolveOld = resolve; });
    let queries = 0;
    const fetchOld = () => { queries++; return old; };
    const initial = installedOllamaModels(ollamaUrl, fetchOld);
    const concurrent = installedOllamaModels(ollamaUrl, fetchOld);
    expect(queries).toBe(1);
    clearInstalledModelsCache();
    const fresh = server({ 'GET /api/tags': { body: { models: [{ name: 'fresh:latest' }] } } });
    expect(await installedOllamaModels(ollamaUrl, fresh.fetchFn)).toEqual(new Set(['fresh:latest']));
    resolveOld(new Response(JSON.stringify({ models: [{ name: 'old:latest' }] })));
    expect(await initial).toEqual(new Set(['old:latest']));
    expect(await concurrent).toEqual(new Set(['old:latest']));
    expect(await installedOllamaModels(ollamaUrl, fresh.fetchFn)).toEqual(new Set(['fresh:latest']));
    expect(fresh.calls).toEqual(['GET /api/tags']);
    clearInstalledModelsCache();
  });

  it('Ollama: model installed with tools and its context length', async () => {
    const s = server({
      'GET /api/tags': { body: { models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.1:latest' }] } },
      'POST /api/show': { body: { capabilities: ['completion', 'tools'], model_info: { 'qwen2.context_length': 32768 } } },
    });
    const p = await probeProvider({ baseUrl: ollamaUrl, model: 'qwen2.5:7b' }, s.fetchFn);
    expect(p).toMatchObject({ kind: 'ollama', reachable: true, modelAvailable: true, supportsTools: true, contextLength: 32768, problems: [] });
    // "llama3.1" means "llama3.1:latest".
    expect((await probeProvider({ baseUrl: ollamaUrl, model: 'llama3.1' }, s.fetchFn)).modelAvailable).toBe(true);
    // Never a chat request.
    expect(s.calls.every((c) => !c.includes('chat'))).toBe(true);
  });

  it('Ollama: missing model and a model without tool calling are reported', async () => {
    const s = server({ 'GET /api/tags': { body: { models: [{ name: 'gemma2:2b' }] } }, 'POST /api/show': { body: { capabilities: ['completion'] } } });
    const missing = await probeProvider({ baseUrl: ollamaUrl, model: 'qwen2.5:7b' }, s.fetchFn);
    expect(missing).toMatchObject({ modelAvailable: false, availableModels: ['gemma2:2b'] });
    expect(missing.problems[0]).toContain('ollama pull qwen2.5:7b');
    const noTools = await probeProvider({ baseUrl: ollamaUrl, model: 'gemma2:2b' }, s.fetchFn);
    expect(noTools).toMatchObject({ modelAvailable: true, supportsTools: false });
    expect(noTools.problems[0]).toMatch(/does not support tool calling/);
  });

  it('Ollama: not running', async () => {
    const p = await probeProvider({ baseUrl: ollamaUrl, model: 'x' }, server({ '*': 'down' }).fetchFn);
    expect(p).toMatchObject({ kind: 'ollama', reachable: false });
    expect(p.problems[0]).toMatch(/not reachable.*ollama serve/);
  });

  it('llama.cpp: health, context size, tool support from the chat template, loaded model', async () => {
    const s = server({
      'GET /health': { body: { status: 'ok' } },
      'GET /props': { body: { default_generation_settings: { n_ctx: 8192 }, chat_template_caps: { supports_tools: true } } },
      'GET /v1/models': { body: { data: [{ id: 'local-model.gguf' }] } },
    });
    expect(await probeProvider({ baseUrl: 'http://localhost:8080/v1', model: 'local-model.gguf' }, s.fetchFn)).toMatchObject({ kind: 'llamacpp', reachable: true, contextLength: 8192, supportsTools: true, availableModels: ['local-model.gguf'], problems: [] });

    const loading = server({ 'GET /health': { status: 503, body: { error: { message: 'Loading model' } } }, 'GET /props': { body: { chat_template_caps: { supports_tools: false } } } });
    const p = await probeProvider({ baseUrl: 'http://localhost:8080/v1', model: 'm' }, loading.fetchFn);
    expect(p).toMatchObject({ status: 'loading', problems: [expect.stringContaining('still loading')] });
    expect(loading.calls).toEqual(['GET /health']);
  });

  it('bounds a stalled catalogue body and classifies it as a timeout instead of a missing model', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      const response = new Response(new ReadableStream({ start() {} }));
      const stalls = probeProvider({ baseUrl: ollamaUrl, model: 'x' }, async (_url, init) => {
        signal = init.signal;
        return response;
      }, { timeoutMs: 200 });
      await vi.advanceTimersByTimeAsync(200);
      expect(await stalls).toMatchObject({ status: 'not_running', failure: 'timeout' });
      expect(signal?.aborted).toBe(true);
      const ready = server({ 'GET /api/tags': { body: { models: [{ name: 'x' }] } }, 'POST /api/show': { body: { capabilities: ['tools'] } } });
      expect(await probeProvider({ baseUrl: ollamaUrl, model: 'x' }, ready.fetchFn)).toMatchObject({ status: 'ready' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not report ready from an unavailable capability read after the catalogue succeeds', async () => {
    const s = server({ 'GET /api/tags': { body: { models: [{ name: 'x' }] } }, 'POST /api/show': 'down' });
    const status = await probeProvider({ baseUrl: ollamaUrl, model: 'x' }, s.fetchFn);
    expect(status).toMatchObject({ status: 'not_running', modelAvailable: true, failure: 'network' });
    expect(status.problems[0]).toContain('capability check did not finish');
  });

  it('remote providers are not probed at all', async () => {
    const s = server({});
    expect(await probeProvider({ baseUrl: 'https://api.example.com/v1', model: 'm' }, s.fetchFn)).toMatchObject({ kind: 'remote', skipped: true });
    expect(s.calls).toEqual([]);
  });

  it('Test connection sends no prompt when the local server or model is missing', async () => {
    let prompts = 0;
    const provider = { complete: async () => (prompts++, { finishReason: 'stop' as const, message: { role: 'assistant' as const, content: 'OK' } }) };
    const down = await testProvider(provider, { baseUrl: ollamaUrl, model: 'x' }, server({ '*': 'down' }).fetchFn);
    expect(down.probe?.reachable).toBe(false);
    const missing = await testProvider(provider, { baseUrl: ollamaUrl, model: 'x' }, server({ 'GET /api/tags': { body: { models: [] } } }).fetchFn);
    expect(missing.probe?.modelAvailable).toBe(false);
    const blocked = await testProvider(provider, { baseUrl: ollamaUrl, model: 'x' }, server({
      'GET /api/tags': { body: { models: [{ name: 'x' }] } }, 'POST /api/show': { status: 403 },
    }).fetchFn);
    expect(blocked.probe?.status).toBe('origin_blocked');
    expect(prompts).toBe(0);
    const okRun = await testProvider(provider, { baseUrl: ollamaUrl, model: 'x' }, server({ 'GET /api/tags': { body: { models: [{ name: 'x:latest' }] } }, 'POST /api/show': { body: { capabilities: ['tools'] } } }).fetchFn);
    expect(okRun).toMatchObject({ reply: 'OK', probe: { supportsTools: true } });
    expect(prompts).toBe(1);
  });
});
