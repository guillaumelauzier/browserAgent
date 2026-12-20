/**
 * PERF-23 (#174): the live mode of bench:inference, tested with a FAKE fetch
 * (no server is reached): the loopback/CI guards, the request guard, and the
 * shape and privacy of the result document. Live mode itself is untested
 * against a real Ollama or llama.cpp server here.
 */
import { describe, expect, it } from 'vitest';
import { element, syntheticSite, scriptedModel, nativeOllamaModel, type CallView, type Wire } from '../perf/inferenceHarness';
import { assertLoopback, guardedFetch, liveConfigFrom, liveRecorder, LiveGuardError, PROBE_PROMPT, runLive, type FetchLike, type LiveScenario } from '../perf/inferenceLive';

const ORIGIN = 'https://shop.example.test';

function formSite() {
  const form = {
    url: `${ORIGIN}/contact`,
    title: 'Synthetic Contact Form',
    text: 'Synthetic Contact Form. Synthetic page text canary.',
    headings: ['Synthetic Contact Form'],
    links: [],
    elements: [
      element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true }),
      element({ ref: 'e2', role: 'button', tag: 'button', type: 'submit', name: 'Submit' }),
    ],
  };
  const thanks = { url: `${ORIGIN}/thanks`, title: 'Synthetic Thanks', text: 'Thank you.', headings: ['Synthetic Thanks'], links: [], elements: [] };
  return syntheticSite({ [form.url]: form, [thanks.url]: thanks }, form.url, { onSubmit: { [form.url]: thanks.url } });
}

function formModel(c: CallView): Wire {
  if (c.purpose === 'interpret') return { name: 'submit_task', args: { goal: 'Fill in the synthetic form and submit it', inputs: { name: 'Synthetic Person' }, constraints: [], success_criteria: ['The thanks page is shown'] } };
  if (c.purpose === 'plan') return { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Fill in Name, then click Submit', idempotent: false }] } };
  if (c.purpose === 'summary' || c.purpose === 'answer') return 'Synthetic answer canary.';
  if (c.user.includes(`URL: ${ORIGIN}/thanks\n`)) return { name: 'step_done', args: { evidence: 'Thanks page.' } };
  if (!/"Name"[^\n]*value=/.test(c.user)) return { name: 'type_text', args: { ref: 'e1', text: 'Synthetic Person' } };
  return { name: 'click', args: { ref: 'e2' } };
}

const never = (): Wire => {
  throw new Error('decide is not used in live mode');
};

/**
 * A fake loopback server: OpenAI-compatible /v1/chat/completions answered by
 * the scripted model (with llama.cpp-style timings added), and Ollama-native
 * /api/generate (unload) and /api/chat with nanosecond durations: the probe,
 * and (PERF-02) the tasks' own requests, answered by the same scripted model
 * with fixed Ollama counts (140 prompt tokens, 40 of them cached).
 */
function fakeServer(opts: { native?: boolean; down?: boolean } = {}) {
  const model = scriptedModel(formModel);
  const native = nativeOllamaModel(model, 'qwen3:0.6b');
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    urls.push(url);
    inits.push(init);
    const path = new URL(url).pathname;
    if (opts.down) throw new TypeError('fetch failed');
    if (path === '/v1/models') return Response.json({ object: 'list', data: [{ id: 'qwen3:0.6b', object: 'model' }] });
    if (path === '/v1/chat/completions') {
      const res = await model.fetchFn(url, init);
      const body = (await res.json()) as Record<string, unknown>;
      return Response.json({ ...body, timings: { prompt_n: 100, prompt_ms: 20, predicted_n: 10, predicted_ms: 50, cache_n: 40 } });
    }
    if (!opts.native) return new Response('not found', { status: 404 });
    if (path === '/api/generate') return Response.json({ done: true });
    if (path === '/api/chat') {
      const req = JSON.parse(String(init.body)) as { think: boolean; messages: { content: string }[] };
      if (req.messages[0]?.content !== PROBE_PROMPT) {
        const body = (await (await native.fetchFn(url, init)).json()) as Record<string, unknown>;
        return Response.json({ ...body, prompt_eval_count: 140, prompt_eval_cached_count: 40, prompt_eval_duration: 20_000_000, eval_count: 10, eval_duration: 50_000_000 });
      }
      const think = req.think;
      return Response.json({ message: { role: 'assistant', content: 'OK' }, done: true, prompt_eval_count: 20, prompt_eval_duration: 4_000_000, eval_count: think ? 40 : 2, eval_duration: think ? 80_000_000 : 4_000_000, load_duration: 500_000_000, total_duration: 600_000_000 });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, urls, inits, model };
}

describe('live mode guards', () => {
  it('is off unless BENCH_LIVE is exactly "1" (the synthetic harness runs unchanged)', () => {
    expect(liveConfigFrom({})).toBeUndefined();
    expect(liveConfigFrom({ BENCH_LIVE: 'true', BENCH_BASE_URL: 'https://example.test' })).toBeUndefined();
    expect(liveConfigFrom({ BENCH_LIVE: '0' })).toBeUndefined();
  });

  it('accepts loopback hosts only and normalizes to the origin and /v1', () => {
    expect(liveConfigFrom({ BENCH_LIVE: '1' })).toEqual({ origin: 'http://127.0.0.1:11434', openAIBaseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3:0.6b'] });
    expect(liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://localhost:8080/v1', BENCH_MODELS: 'qwen3:0.6b, qwen3:1.7b' })).toEqual({ origin: 'http://localhost:8080', openAIBaseUrl: 'http://localhost:8080/v1', models: ['qwen3:0.6b', 'qwen3:1.7b'] });
    expect(liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://[::1]:11434' })?.origin).toBe('http://[::1]:11434');
  });

  it.each([
    'https://api.example.test',
    'http://192.0.2.10:11434',
    'http://10.0.0.1:11434',
    'http://127.0.0.2:11434',
    'http://0.0.0.0:11434',
    'http://localhost.example.test:11434',
    'http://127.0.0.1.example.test',
    'http://user:pw@127.0.0.1:11434',
    'file:///tmp/x',
    'not a url',
  ])('aborts on a non-loopback or malformed base URL: %s', (url) => {
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: url })).toThrow(LiveGuardError);
  });

  it('never echoes a refused host in the error', () => {
    try {
      liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://private-host.example.test:11434' });
    } catch (e) {
      expect(String(e)).not.toContain('private-host');
    }
    expect.assertions(1);
  });

  it('refuses to run in CI, with odd paths, and with malformed model lists', () => {
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', CI: 'true' })).toThrow(/never runs in CI/);
    expect(liveConfigFrom({ BENCH_LIVE: '1', CI: 'false' })).toBeDefined();
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://127.0.0.1:11434/api/other' })).toThrow(LiveGuardError);
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://127.0.0.1:11434/?x=1' })).toThrow(LiveGuardError);
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_MODELS: ' , ' })).toThrow(/empty/);
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_MODELS: 'qwen3 0.6b' })).toThrow(LiveGuardError);
    expect(() => liveConfigFrom({ BENCH_LIVE: '1', BENCH_MODELS: Array.from({ length: 9 }, (_, i) => `m${i}`).join(',') })).toThrow(/more than 8/);
  });

  it('guards every request: other origins are refused before fetch, redirects are never followed', async () => {
    expect(() => assertLoopback('http://127.0.0.1:1')).not.toThrow();
    const seen: RequestInit[] = [];
    const f = guardedFetch(async (_u, init) => (seen.push(init), new Response('{}')), 'http://127.0.0.1:11434');
    await expect(f('https://api.example.test/v1/chat/completions', { method: 'POST' })).rejects.toThrow(LiveGuardError);
    await expect(f('http://127.0.0.1:9999/v1/chat/completions', { method: 'POST' })).rejects.toThrow(/outside the configured loopback origin/);
    expect(seen).toHaveLength(0);
    await f('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST', redirect: 'follow' });
    expect(seen[0]!.redirect).toBe('manual');
    expect(() => guardedFetch(async () => new Response(''), 'https://api.example.test')).toThrow(LiveGuardError);
  });
});

describe('live mode recorder and result document (fake fetch, not a real server)', () => {
  it('records purpose, reasoning, wall time and server figures through the callMetrics parsers', async () => {
    const s = fakeServer();
    let t = 0;
    const rec = liveRecorder(s.fetchImpl, () => (t += 7));
    const body = { messages: [{ role: 'system', content: 'Synthetic system.' }, { role: 'user', content: 'Synthetic user. /no_think' }], tools: [{ function: { name: 'submit_task' } }] };
    await rec.fetchFn('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) });
    expect(rec.calls).toEqual([{ purpose: 'interpret', reasoning: false, httpStatus: 200, wallMs: 7, server: { source: 'llamacpp', promptTokens: 140, outputTokens: 10, cachedTokens: 40, promptEvalMs: 20, evalMs: 50, serverTotalMs: 70 } }]);
  });

  it('reads figures from a streamed (SSE) answer too', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n';
    const rec = liveRecorder(async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
    await rec.fetchFn('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'Synthetic.' }] }) });
    expect(rec.calls[0]!.server).toEqual({ source: 'openai_usage', promptTokens: 12, outputTokens: 3 });
  });

  const scenarios: LiveScenario[] = [
    { name: 'simple interaction (form), cold', cold: true, options: () => ({ instruction: 'On this page, type "Synthetic Person" into Name, then click Submit.', site: formSite(), decide: never }) },
    { name: 'simple interaction (form), reasoning off', options: () => ({ instruction: 'On this page, type "Synthetic Person" into Name, then click Submit.', site: formSite(), decide: never, reasoning: 'off' }) },
  ];

  it('runs the scenarios through the real pipeline against the (fake) loopback server; mode "live", numbers only', async () => {
    const s = fakeServer({ native: true });
    const cfg = liveConfigFrom({ BENCH_LIVE: '1', BENCH_BASE_URL: 'http://127.0.0.1:11434', BENCH_MODELS: 'qwen3:0.6b' })!;
    const doc = await runLive(cfg, scenarios, { fetchImpl: s.fetchImpl, sha: '0000000' });

    expect(doc.mode).toBe('live');
    expect(doc.env).toMatchObject({ mode: 'live', server: 'http://127.0.0.1:11434', models: ['qwen3:0.6b'], modelsNotListed: [], sha: '0000000' });
    expect(doc.env.platform).toMatch(/^\w+ \w+$/);
    expect(typeof doc.env.os).toBe('string');
    // Every request went to the loopback origin only.
    expect(s.urls.every((u) => u.startsWith('http://127.0.0.1:11434/'))).toBe(true);
    expect(s.inits.every((i) => i.redirect === 'manual')).toBe(true);

    const [cold, off, native] = doc.rows as Record<string, unknown>[];
    // PERF-02: the tasks' requests go over Ollama's native /api/chat (server timings from the Ollama fields).
    expect(cold).toMatchObject({ scenario: 'qwen3:0.6b · simple interaction (form), cold', label: 'live', model: 'qwen3:0.6b', status: 'completed', coldStart: 'unloaded first', serverSource: 'ollama' });
    expect(s.urls.some((u) => u.endsWith('/v1/chat/completions'))).toBe(false);
    expect(cold!.modelCalls).toBeGreaterThan(0);
    expect((cold!.modelCalls as number) + (off!.modelCalls as number)).toBe(s.model.calls.length);
    expect(cold!.promptTokens).toBe((cold!.modelCalls as number) * 140);
    expect(cold!.cachedTokens).toBe((cold!.modelCalls as number) * 40);
    expect(typeof cold!.taskWallMs).toBe('number');
    expect(off).toMatchObject({ status: 'completed', reasoningCalls: 0 });
    expect(native).toMatchObject({ scenario: 'qwen3:0.6b · native probe (Ollama /api/chat)', status: 'completed', coldStart: 'unloaded first' });
    expect(native!.cold).toMatchObject({ httpStatus: 200, source: 'ollama', loadMs: 500, promptEvalMs: 4 });
    expect(native!.reasoningOn).toMatchObject({ outputTokens: 40, evalMs: 80 });
    expect(native!.reasoningOff).toMatchObject({ outputTokens: 2, evalMs: 4 });

    // Privacy: no prompt, page text, answer text or non-loopback hostname in the document.
    const json = JSON.stringify(doc);
    for (const canary of ['Synthetic Person', 'Synthetic page text canary', 'Synthetic answer canary', 'shop.example.test', 'type "', PROBE_PROMPT, 'Synthetic system']) expect(json).not.toContain(canary);
  });

  it('reports a server without the native endpoints as unavailable instead of failing', async () => {
    const s = fakeServer({ native: false });
    const cfg = liveConfigFrom({ BENCH_LIVE: '1', BENCH_MODELS: 'qwen3:1.7b' })!;
    const doc = await runLive(cfg, scenarios.slice(0, 1), { fetchImpl: s.fetchImpl });
    // PERF-02: no native /api/chat: one 404 (recorded, no figures), then every request fell back to /v1 (llama.cpp-style timings in this fake).
    expect(doc.rows[0]).toMatchObject({ status: 'completed', coldStart: 'unload not supported (not Ollama?)', serverSource: 'none+llamacpp', httpErrors: 1 });
    expect(doc.rows[1]).toMatchObject({ status: 'unavailable' });
    expect(doc.env.modelsNotListed).toEqual(['qwen3:1.7b']);
  });

  it('aborts before any scenario when no server answers on the loopback origin', async () => {
    const s = fakeServer({ down: true });
    const cfg = liveConfigFrom({ BENCH_LIVE: '1' })!;
    await expect(runLive(cfg, scenarios, { fetchImpl: s.fetchImpl })).rejects.toThrow(/no model server answered at http:\/\/127\.0\.0\.1:11434/);
    expect(s.urls).toEqual(['http://127.0.0.1:11434/v1/models']);
  });

  it('records a request that got no answer as HTTP status 0 and rethrows', async () => {
    const rec = liveRecorder(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(rec.fetchFn('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST', body: JSON.stringify({ messages: [] }) })).rejects.toThrow('fetch failed');
    expect(rec.calls).toMatchObject([{ purpose: 'summary', httpStatus: 0 }]);
  });
});
