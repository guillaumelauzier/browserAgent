import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

/**
 * A synthetic Ollama. It listens on a free port, and only this test browser
 * sends localhost:11434 (the port that identifies Ollama) there, so a real
 * Ollama on this machine is neither needed out of the way nor contacted. Its
 * /api endpoints describe one installed Qwen3 model. Its /v1/chat/completions
 * forwards to the fixture server's mock model, then rewrites each tool call
 * the way a Qwen3 answer arrives when the server's tool-call parser misses:
 * reasoning in <think>, the call as <tool_call> text, no `tool_calls` field.
 * Not a live Ollama: no model runs.
 */
const BASE = 'http://localhost:11434/v1';

interface Mock {
  installed: string[];
  /** Refuse extension origins with 403, as an Ollama without OLLAMA_ORIGINS for this extension. */
  refuseOrigins: boolean;
  textToolCalls: number;
  /** PERF-02: serve native /api/chat (forwarded to the fixture server's NDJSON mock); off answers 404 like an old Ollama. */
  native: boolean;
  /** Paths of every chat request received (/api/chat or /v1/chat/completions), in order. */
  chatPaths: string[];
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function startOllama(mock: Mock): Promise<Server> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const json = (status: number, b: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
      // Like Ollama's origin check, which only sees requests that carry an Origin (Chrome sends it with POST, not with the extension's GET).
      if (mock.refuseOrigins && String(req.headers.origin ?? '').startsWith('chrome-extension://')) return res.writeHead(403).end();
      if (url.pathname === '/api/version') return json(200, { version: '0.0.0-mock' });
      if (url.pathname === '/api/tags') return json(200, { models: mock.installed.map((name) => ({ name, size: 5_200_000_000, details: { parameter_size: '8.2B', family: 'qwen3' } })) });
      if (url.pathname === '/api/show') {
        const { model } = JSON.parse(await body(req)) as { model: string };
        if (!mock.installed.includes(model)) return json(404, { error: `model '${model}' not found` });
        return json(200, { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen3.context_length': 40960 }, details: { parameter_size: '8.2B', family: 'qwen3' } });
      }
      if (url.pathname === '/api/ps') return json(200, { models: [] });
      if (url.pathname === '/api/chat' && req.method === 'POST' && mock.native) {
        mock.chatPaths.push(url.pathname);
        const r = await fetch(`${FIXTURE}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await body(req) });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
        return res.end(Buffer.from(await r.arrayBuffer()));
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        mock.chatPaths.push(url.pathname);
        const r = await fetch(`${FIXTURE}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await body(req) });
        const out = (await r.json()) as { choices: { message: { content?: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[] };
        const msg = out.choices[0]!.message;
        const call = msg.tool_calls?.[0];
        if (call) {
          mock.textToolCalls++;
          msg.content = `<think>The step needs ${call.function.name}.</think>\n<tool_call>\n${JSON.stringify({ name: call.function.name, arguments: JSON.parse(call.function.arguments || '{}') as unknown })}\n</tool_call>`;
          delete msg.tool_calls;
        } else if (typeof msg.content === 'string') msg.content = `<think>Summarising.</think>${msg.content}`;
        return json(200, out);
      }
      json(404, { error: 'not found' });
    })().catch(() => res.writeHead(500).end());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test.describe('local model (synthetic Ollama, Qwen3-shaped answers)', () => {
  test.use({ extPath: allSitesBuild() });
  const mock: Mock = { installed: ['qwen3:8b'], refuseOrigins: false, textToolCalls: 0, native: false, chatPaths: [] };
  let server: Server;
  test.use({ hostRules: async ({}, use) => use([`MAP localhost:11434 127.0.0.1:${(server.address() as AddressInfo).port}`]) });

  test.beforeAll(async () => {
    server = await startOllama(mock);
  });
  test.afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  test.beforeEach(() => {
    Object.assign(mock, { installed: ['qwen3:8b'], refuseOrigins: false, textToolCalls: 0, native: false, chatPaths: [] });
  });

  test('model discovery, status, missing model and blocked origin in the side panel', async ({ send, panel, extensionId }) => {
    expect((await send({ type: 'updateProvider', patch: { baseUrl: BASE, model: 'qwen3:8b', localOnly: true } })).ok).toBe(true);
    await panel.getByRole('tab', { name: 'Settings' }).click();
    const card = panel.locator('.card', { hasText: 'Model provider' });
    await expect(card.getByTestId('provider-status')).toHaveAttribute('data-status', 'ready', { timeout: 10_000 });
    await expect(card.getByTestId('provider-status')).toContainText('qwen3:8b · tool calling · reasoning');

    // Performance profiles (PERF-15): the section sits under Model provider; Balanced by default, Fast shows keep_alive 30 min.
    const perf = panel.getByTestId('performance-settings');
    await expect(perf.getByLabel('Performance profile')).toHaveValue('balanced');
    await expect(perf.getByLabel('Keep model loaded (minutes)')).toHaveValue('10');
    await perf.getByLabel('Performance profile').selectOption('fast');
    await expect(perf.getByLabel('Keep model loaded (minutes)')).toHaveValue('30');
    await expect.poll(async () => {
      const s = await send<{ performance?: { profile: string } }>({ type: 'getSettings' });
      return s.ok && s.data.performance?.profile;
    }).toBe('fast');

    await card.getByRole('button', { name: 'Detect installed models' }).click();
    await expect(card.getByLabel('Installed model')).toContainText('qwen3:8b (8.2B, tools, reasoning)');

    // The model is removed: the status says so with the pull command, and a task is refused before anything runs.
    mock.installed = [];
    await card.getByRole('button', { name: 'Check again' }).click();
    await expect(card.getByTestId('provider-status')).toHaveAttribute('data-status', 'model_missing');
    await expect(card.getByTestId('provider-status-problems')).toContainText('ollama pull qwen3:8b');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true } } });
    const refused = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times' });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.message).toMatch(/ollama pull qwen3:8b.*The task was not started/);
    expect(mock.textToolCalls).toBe(0);

    // Ollama refuses the extension's origin: the advice names this extension's exact origin.
    mock.installed = ['qwen3:8b'];
    mock.refuseOrigins = true;
    await card.getByRole('button', { name: 'Check again' }).click();
    await expect(card.getByTestId('provider-status')).toHaveAttribute('data-status', 'origin_blocked');
    await expect(card.getByTestId('provider-status-problems')).toContainText(`OLLAMA_ORIGINS "chrome-extension://${extensionId}"`);

    // Local-only: a cloud base URL is refused.
    const cloud = await send({ type: 'updateProvider', patch: { baseUrl: 'https://api.example.com/v1' } });
    expect(cloud.ok).toBe(false);
  });

  test('a task runs on tool calls recovered from Qwen3-style text, reasoning never acted on', async ({ send, openFixture, panel }) => {
    expect((await send({ type: 'updateProvider', patch: { baseUrl: BASE, model: 'qwen3:8b' } })).ok).toBe(true);
    const { page, tabId } = await openFixture('/index.html');
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    await panel.getByRole('tab', { name: 'Agent' }).click();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
    expect(started.ok).toBe(true);
    await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 30_000 });
    await expect(page.locator('#count')).toHaveText('3');
    expect(mock.textToolCalls).toBeGreaterThanOrEqual(4);
    // PERF-02: this synthetic Ollama has no /api/chat (404), so the native transport fell back to /v1 and says so.
    expect(mock.chatPaths.every((p) => p === '/v1/chat/completions')).toBe(true);
    const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
    const recent = task.ok ? (task.data.metrics?.recent ?? []) : [];
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((c) => c.transport === 'openai_compatible' && c.transportFallback === 'http_404')).toBe(true);
  });

  test('native /api/chat (PERF-02/16/25): warm-up on panel open, num_ctx and keep_alive on every request, server timings in diagnostics', async ({ send, openFixture, panel }) => {
    mock.native = true;
    await fetch(`${FIXTURE}/mock-native/reset`);
    await fetch(`${FIXTURE}/mock-perf/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loadMs: 3500, cachedTokens: 100 }) });
    try {
      expect((await send({ type: 'updateProvider', patch: { baseUrl: BASE, model: 'qwen3:8b' } })).ok).toBe(true);
      // The panel opens again with the provider set: Balanced warms the model up (empty messages, no content).
      await panel.reload();
      await expect.poll(async () => ((await (await fetch(`${FIXTURE}/mock-native/requests`)).json()) as unknown[]).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      const { page, tabId } = await openFixture('/index.html');
      await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
      await panel.getByRole('tab', { name: 'Agent' }).click();
      const started = await send<TaskRecord>({ type: 'startTask', instruction: 'COUNTER: click Increment three times', tabId });
      expect(started.ok).toBe(true);
      await expect(panel.getByTestId('task-status')).toHaveText('Completed', { timeout: 30_000 });
      await expect(page.locator('#count')).toHaveText('3');
      expect(mock.chatPaths.length).toBeGreaterThan(1);
      expect(mock.chatPaths.every((p) => p === '/api/chat')).toBe(true);

      const reqs = (await (await fetch(`${FIXTURE}/mock-native/requests`)).json()) as { messages: number; numCtx?: number; keepAlive?: string | number; think?: boolean }[];
      // The warm-up came first: no messages, Balanced keep_alive and num_ctx.
      expect(reqs[0]).toMatchObject({ messages: 0, numCtx: 8192, keepAlive: '10m' });
      for (const r of reqs.slice(1)) expect(r).toMatchObject({ numCtx: 8192, keepAlive: '10m' });
      // Balanced keeps reasoning off: think:false on the task's requests.
      expect(reqs.slice(1).every((r) => r.think === false)).toBe(true);

      const task = await send<TaskRecord>({ type: 'getTask', id: started.ok ? started.data.id : '' });
      const m = task.ok ? task.data.metrics : undefined;
      const recent = m?.recent ?? [];
      expect(recent.length).toBeGreaterThan(0);
      for (const c of recent) {
        expect(c).toMatchObject({ transport: 'ollama_native', source: 'ollama', numCtx: 8192, keepAliveMinutes: 10 });
        expect(c.estimated).toBeUndefined();
        expect(typeof c.promptEvalMs).toBe('number');
        expect(typeof c.evalMs).toBe('number');
        // Warm after the warm-up: the server reports no load time.
        expect(c.loadMs).toBe(0);
      }
      await panel.getByTestId('task-performance').locator('summary').click();
      await expect(panel.getByTestId('perf-tokens-per-second')).toContainText('server-reported');
      await expect(panel.getByTestId('perf-prompt-evaluation')).not.toContainText('not reported');
    } finally {
      await fetch(`${FIXTURE}/mock-perf/reset`);
      await fetch(`${FIXTURE}/mock-native/reset`);
    }
  });
});
