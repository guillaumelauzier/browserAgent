/**
 * Local model server health: running or not, origin allowed, model installed,
 * tool calling, installed-model discovery, the pre-task check, local-only
 * inference and the side panel's status view. Synthetic servers only.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { listLocalModels, probeProvider, type ProbeFetch } from '../../src/agent/providers/localProviders';
import { ProviderHealth } from '../../src/agent/providers/ProviderHealth';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { createProvider, testProvider } from '../../src/agent/providers/providerFactory';
import { providerEscalation } from '../../src/agent/recovery/RecoverySupervisor';
import { classifyProviderError } from '../../src/agent/recovery/failureTaxonomy';
import type { ModelProviderConfig } from '../../src/agent/types';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { ProviderStatusPanel } from '../../src/ui/components/ProviderStatus';
import { connectionResult, isLocalBaseUrl, modelLabel } from '../../src/ui/components/ProviderSettings';

const EXT = 'chrome-extension://fakefakefakefakefakefakefakefake';
const OLLAMA = 'http://localhost:11434/v1';

type Route = { status?: number; body?: unknown } | 'down' | 'hang';

/** A fake local server: "METHOD path" (or "POST /api/show <model>") to a reply; unknown paths 404. */
function server(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fetchFn: ProbeFetch = async (url, init) => {
    const path = new URL(url).pathname;
    const model = path === '/api/show' ? (JSON.parse(init.body as string) as { model: string }).model : '';
    const key = `${init.method ?? 'GET'} ${path}`;
    calls.push(model ? `${key} ${model}` : key);
    const r = routes[model ? `${key} ${model}` : key] ?? routes[key] ?? routes['*'];
    if (r === 'down') throw new TypeError('Failed to fetch');
    if (r === 'hang') return new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))));
    if (!r) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  return { fetchFn, calls };
}

const qwen3Show = { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen3.context_length': 40960 }, parameters: 'num_ctx 8192\nstop "<|im_end|>"', details: { parameter_size: '8.2B', family: 'qwen3' } };
const healthy = {
  'GET /api/tags': { body: { models: [{ name: 'qwen3:8b', size: 5_225_376_047, details: { parameter_size: '8.2B', family: 'qwen3' } }, { name: 'gemma2:2b', details: { parameter_size: '2.6B' } }] } },
  'GET /api/version': { body: { version: '0.12.6' } },
  'POST /api/show qwen3:8b': { body: qwen3Show },
  'POST /api/show gemma2:2b': { body: { capabilities: ['completion'] } },
} satisfies Record<string, Route>;

describe('Ollama probe: running, origin, model, capabilities', () => {
  it('ready: version, tool calling, reasoning, trained and runtime context', async () => {
    const s = server(healthy);
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, s.fetchFn);
    expect(p).toMatchObject({ kind: 'ollama', status: 'ready', reachable: true, serverVersion: '0.12.6', modelAvailable: true, supportsTools: true, supportsThinking: true, contextLength: 40960, runtimeContext: 8192, problems: [] });
    expect(s.calls.some((c) => c.includes('chat'))).toBe(false);
    // Model names are matched without case and with the implicit :latest.
    expect((await probeProvider({ baseUrl: OLLAMA, model: 'Qwen3:8B' }, s.fetchFn)).modelAvailable).toBe(true);
  });

  it('runtime context: the loaded allocation (/api/ps) is reported apart from the model maximum, with advice when small (#144)', async () => {
    const s = server({ ...healthy, 'GET /api/ps': { body: { models: [{ name: 'qwen3:8b', model: 'qwen3:8b', size_vram: 5_600_000_000, context_length: 4096 }] } } });
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, s.fetchFn);
    expect(p).toMatchObject({ status: 'ready', contextLength: 40960, runtimeContext: 4096, loaded: true, problems: [] });
    expect(p.notes![0]).toContain('4096-token context (the model supports 40960)');
    // Native /api/chat (the default for Ollama on this machine, #174 PERF-25) sends num_ctx per request: Settings advice.
    expect(p.notes![0]).toContain('Settings → Performance → Context window');
    // The OpenAI-compatible /v1 (after a fallback) cannot set num_ctx: the server-side advice.
    const v1 = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, s.fetchFn, { nativeTransport: false });
    expect(v1.notes![0]).toContain('4096-token context (the model supports 40960)');
    expect(v1.notes![0]).toContain('OLLAMA_CONTEXT_LENGTH');
    // Not loaded yet: num_ctx from the model's parameters, no note above the threshold.
    const idle = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, server({ ...healthy, 'GET /api/ps': { body: { models: [] } } }).fetchFn);
    expect(idle).toMatchObject({ runtimeContext: 8192, loaded: false });
    expect(idle.notes).toBeUndefined();
  });

  it('origin blocked: Ollama answers 403 to an origin it does not allow', async () => {
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, server({ '*': { status: 403 } }).fetchFn, { extensionOrigin: EXT });
    expect(p).toMatchObject({ status: 'origin_blocked', reachable: true });
    expect(p.problems[0]).toContain(`OLLAMA_ORIGINS "${EXT}"`);
    expect(p.problems[0]).toContain('launchctl setenv');
  });

  it('origin blocked only on POST (Chrome sends no Origin on the extension\'s GET): /api/show 403 is caught too', async () => {
    const s = server({ ...healthy, 'POST /api/show': { status: 403 }, 'POST /api/show qwen3:8b': { status: 403 }, 'POST /api/show gemma2:2b': { status: 403 } });
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, s.fetchFn, { extensionOrigin: EXT });
    expect(p.status).toBe('origin_blocked');
    expect((await listLocalModels(OLLAMA, s.fetchFn, { extensionOrigin: EXT })).status).toBe('origin_blocked');
  });

  it('not running, no host access (CORS-like), and a server that does not answer are told apart', async () => {
    const down = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, server({ '*': 'down' }).fetchFn);
    expect(down).toMatchObject({ status: 'not_running', failure: 'network' });
    expect(down.problems[0]).toMatch(/not reachable.*Ollama app.*api\/version/);
    const noAccess = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, server({ '*': 'down' }).fetchFn, { hostAccess: false });
    expect(noAccess.problems[0]).toMatch(/no access to http:\/\/localhost:11434.*CORS/);
    const slow = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:8b' }, server({ '*': 'hang' }).fetchFn, { timeoutMs: 20 });
    expect(slow).toMatchObject({ status: 'not_running', failure: 'timeout' });
    expect(slow.problems[0]).toMatch(/did not answer within/);
  });

  it('preserves a preflight timeout as a timeout for the recovery supervisor', async () => {
    const s = server({ 'GET /api/tags': 'hang' });
    const h = new ProviderHealth({ getConfig: async () => ({ baseUrl: OLLAMA, model: 'qwen3:8b' }) as ModelProviderConfig, fetchFn: s.fetchFn, timeoutMs: 20 });
    await expect(h.preflight()).rejects.toMatchObject({ details: { preflight: true, reason: 'timeout' } });
  });

  it('missing model: the pull command and what is installed; no model chosen: pick one', async () => {
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'qwen3:14b' }, server(healthy).fetchFn);
    expect(p.status).toBe('model_missing');
    expect(p.problems[0]).toContain('ollama pull qwen3:14b');
    expect(p.problems[0]).toContain('Installed: qwen3:8b, gemma2:2b');
    expect((await probeProvider({ baseUrl: OLLAMA, model: '' }, server(healthy).fetchFn)).problems[0]).toMatch(/Choose one of the installed models/);
    const none = await probeProvider({ baseUrl: OLLAMA, model: '' }, server({ 'GET /api/tags': { body: { models: [] } } }).fetchFn);
    expect(none.problems[0]).toContain('ollama pull qwen3:8b');
  });

  it('a model without tool calling cannot run the agent', async () => {
    const p = await probeProvider({ baseUrl: OLLAMA, model: 'gemma2:2b' }, server(healthy).fetchFn);
    expect(p).toMatchObject({ status: 'no_tools', supportsTools: false });
  });
});

describe('installed-model discovery', () => {
  it('lists Ollama models with their capabilities, tool-capable first', async () => {
    const list = await listLocalModels(OLLAMA, server(healthy).fetchFn);
    expect(list).toMatchObject({ kind: 'ollama', status: 'ready', problems: [] });
    expect(list.models.map((m) => m.name)).toEqual(['qwen3:8b', 'gemma2:2b']);
    expect(list.models[0]).toMatchObject({ parameterSize: '8.2B', supportsTools: true, supportsThinking: true, contextLength: 40960, sizeBytes: 5_225_376_047 });
    expect(modelLabel(list.models[0]!)).toBe('qwen3:8b (8.2B, tools, reasoning)');
    expect(modelLabel(list.models[1]!)).toBe('gemma2:2b (2.6B, no tool calling)');
  });

  it('reports a stopped server, a blocked origin, an empty install and a remote URL', async () => {
    expect(await listLocalModels(OLLAMA, server({ '*': 'down' }).fetchFn)).toMatchObject({ status: 'not_running', models: [] });
    expect((await listLocalModels(OLLAMA, server({ '*': { status: 403 } }).fetchFn, { extensionOrigin: EXT })).problems[0]).toContain(EXT);
    expect((await listLocalModels(OLLAMA, server({ 'GET /api/tags': { body: { models: [] } } }).fetchFn)).problems[0]).toContain('ollama pull qwen3:8b');
    const s = server({});
    expect((await listLocalModels('https://api.example.com/v1', s.fetchFn)).status).toBe('remote');
    expect(s.calls).toEqual([]);
  });

  it('llama.cpp and other OpenAI-compatible servers list model names', async () => {
    const s = server({ 'GET /health': { body: { status: 'ok' } }, 'GET /v1/models': { body: { data: [{ id: 'qwen3-8b-q4_k_m.gguf' }] } }, 'GET /props': { body: { chat_template_caps: { supports_tools: true } } } });
    expect((await listLocalModels('http://localhost:8080/v1', s.fetchFn)).models).toEqual([{ name: 'qwen3-8b-q4_k_m.gguf', supportsTools: true }]);
  });
});

function health(config: Partial<ModelProviderConfig>, routes: Record<string, Route>, now = { t: 0 }) {
  const s = server(routes);
  const cfg: ModelProviderConfig = { baseUrl: OLLAMA, model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000, ...config };
  const h = new ProviderHealth({ getConfig: async () => cfg, fetchFn: s.fetchFn, extensionOrigin: EXT, now: () => now.t, ttlMs: 60_000 });
  return { h, s, now, cfg };
}

describe('ProviderHealth: status and the pre-task check', () => {
  it('shares one concurrent status and preflight probe for the same configuration', async () => {
    const t = health({}, healthy);
    const [opened, , polled] = await Promise.all([t.h.status(), t.h.preflight(), t.h.status()]);
    expect(opened.status).toBe('ready');
    expect(polled).toBe(opened);
    expect(t.s.calls.filter((call) => call === 'GET /api/tags')).toHaveLength(1);
    expect(t.s.calls.filter((call) => call === 'POST /api/show qwen3:8b')).toHaveLength(1);
  });

  it('caches a ready server briefly, never a failure', async () => {
    const t = health({}, healthy);
    expect((await t.h.status()).status).toBe('ready');
    const n = t.s.calls.length;
    await t.h.status();
    expect(t.s.calls).toHaveLength(n);
    t.now.t = 61_000;
    await t.h.status();
    expect(t.s.calls.length).toBeGreaterThan(n);
    await t.h.preflight();

    const down = health({}, { '*': 'down' });
    await expect(down.h.preflight()).rejects.toThrow(/not reachable/);
    const m = down.s.calls.length;
    await expect(down.h.preflight()).rejects.toThrow();
    expect(down.s.calls.length).toBeGreaterThan(m);
  });

  it('each blocking status becomes a classified, actionable refusal', async () => {
    const cases: [Record<string, Route>, string, RegExp][] = [
      [{ '*': 'down' }, 'provider_offline', /not reachable/],
      [{ '*': { status: 403 } }, 'provider_auth', /OLLAMA_ORIGINS/],
      [{ ...healthy, 'GET /api/tags': { body: { models: [] } } }, 'provider_missing_model', /ollama pull qwen3:8b/],
    ];
    for (const [routes, cls, text] of cases) {
      const err = await health({}, routes).h.preflight().catch((e: unknown) => e);
      expect(classifyProviderError(err).class).toBe(cls);
      expect((err as Error).message).toMatch(text);
      expect((err as Error).message).toMatch(/The task was not started/);
    }
    const noTools = await health({ model: 'gemma2:2b' }, healthy).h.preflight().catch((e: unknown) => e);
    expect(classifyProviderError(noTools).class).toBe('provider_not_configured');
    // The pause message for a 403 does not blame an API key.
    expect(providerEscalation(cases.length && (await health({}, { '*': { status: 403 } }).h.preflight().catch((e: unknown) => e)), { kind: 'ollama', model: 'qwen3:8b' }).message).not.toMatch(/API key/);
  });

  it('fresh ignores a cached ready result (a resume after a failure)', async () => {
    const routes: Record<string, Route> = { ...healthy };
    const t = health({}, routes);
    await t.h.preflight();
    routes['*'] = 'down';
    delete (routes as Record<string, unknown>)['GET /api/tags'];
    await t.h.preflight(); // cached
    await expect(t.h.preflight({ fresh: true })).rejects.toThrow(/not reachable/);
  });

  it('remote providers are never probed; local-only refuses them', async () => {
    const remote = health({ baseUrl: 'https://api.example.com/v1', model: 'gpt-x' }, {});
    expect(await remote.h.status()).toMatchObject({ kind: 'remote', status: 'remote' });
    await remote.h.preflight();
    expect(remote.s.calls).toEqual([]);
    const strict = health({ baseUrl: 'https://api.example.com/v1', model: 'gpt-x', localOnly: true }, {});
    await expect(strict.h.preflight()).rejects.toThrow(/Local-only inference is on, so nothing is sent to api.example.com/);
    expect((await strict.h.status()).status).toBe('error');
    expect(strict.s.calls).toEqual([]);
  });
});

function memoryArea(): KeyValueArea {
  const data: Record<string, unknown> = {};
  return {
    get: async (k) => (k in data ? { [k]: data[k] } : {}),
    set: async (items) => void Object.assign(data, items),
  };
}

describe('local-only inference never falls back to a cloud model', () => {
  it('the store refuses a cloud base URL while local-only is on', async () => {
    const store = new ProviderStore(memoryArea());
    await store.update({ baseUrl: OLLAMA, model: 'qwen3:8b', localOnly: true, reasoning: 'off' });
    expect(await store.getConfig()).toMatchObject({ localOnly: true, reasoning: 'off' });
    await expect(store.update({ baseUrl: 'https://api.example.com/v1' })).rejects.toThrow(/Local-only inference is on/);
    expect((await store.getConfig()).baseUrl).toBe(OLLAMA);
    await store.update({ reasoning: 'bogus' as 'off' });
    expect((await store.getConfig()).reasoning).toBe('auto');
  });

  it('createProvider refuses a cloud URL stored with local-only (e.g. an older setting), and builds exactly the configured provider', async () => {
    const stored = { getConfig: async () => ({ baseUrl: 'https://api.example.com/v1', model: 'gpt-x', supportsVision: false, timeoutMs: 60_000, localOnly: true }), getCredential: async () => undefined };
    await expect(createProvider(stored)).rejects.toThrow(/Local-only inference is on/);
    const local = { ...stored, getConfig: async () => ({ ...(await stored.getConfig()), baseUrl: OLLAMA }) };
    await expect(createProvider(local)).resolves.toBeDefined();
  });
});

describe('side panel connection status', () => {
  it.each<[string, Record<string, Route>, string, RegExp]>([
    ['a blocked origin', { ...healthy, 'POST /api/show qwen3:8b': { status: 403 } }, 'qwen3:8b', /OLLAMA_ORIGINS/],
    ['a model without tool calling', healthy, 'gemma2:2b', /does not support tool calling/],
  ])('a connection test that stops before the request does not say it connected: %s', async (_name, routes, model, problem) => {
    let sent = 0;
    const provider = { complete: async () => { sent++; throw new Error('not expected'); } } as unknown as Parameters<typeof testProvider>[0];
    const shown = connectionResult(await testProvider(provider, { baseUrl: OLLAMA, model }, server(routes).fetchFn));
    expect(shown).toMatchObject({ tone: 'error', text: expect.stringMatching(problem) });
    expect(shown.text).not.toContain('Connected');
    expect(sent).toBe(0);
    expect(connectionResult({ latencyMs: 12, probe: { kind: 'ollama', reachable: true, status: 'ready', supportsTools: true, problems: [] } })).toEqual({ tone: 'ok', text: 'Connected in 12 ms. tool calling supported.' });
  });

  it('shows what is running and what to do when it is not', () => {
    const ready = renderToStaticMarkup(<ProviderStatusPanel view={{ configured: true, kind: 'ollama', baseUrl: OLLAMA, model: 'qwen3:8b', localOnly: true, status: 'ready', problems: [], serverVersion: '0.12.6', supportsTools: true, supportsThinking: true, runtimeContext: 8192 }} />);
    expect(ready).toContain('Ready');
    expect(ready).toContain('Ollama 0.12.6 · qwen3:8b · tool calling · reasoning · runs with 8,192 · local only');
    // #144: the model's maximum and the context the server actually allocated are shown side by side, with advice.
    const both = renderToStaticMarkup(<ProviderStatusPanel view={{ configured: true, kind: 'ollama', model: 'qwen3:8b', localOnly: false, status: 'ready', problems: [], contextLength: 40960, runtimeContext: 4096, loaded: true, notes: ['Raise OLLAMA_CONTEXT_LENGTH.'] }} />);
    expect(both).toContain('model context 40,960 · loaded with 4,096');
    expect(both).toContain('Raise OLLAMA_CONTEXT_LENGTH.');
    const blocked = renderToStaticMarkup(<ProviderStatusPanel view={{ configured: true, kind: 'ollama', localOnly: false, status: 'origin_blocked', problems: ['Set OLLAMA_ORIGINS.'] }} onRecheck={() => undefined} />);
    expect(blocked).toContain('Extension not allowed');
    expect(blocked).toContain('Set OLLAMA_ORIGINS.');
    expect(blocked).toContain('Check again');
    expect(isLocalBaseUrl(OLLAMA)).toBe(true);
    expect(isLocalBaseUrl('https://api.example.com/v1')).toBe(false);
  });
});
