import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { createProvider } from '../../src/agent/providers/providerFactory';
import { requestToolCall } from '../../src/agent/llm';
import { parseDecision, toolsFor } from '../../src/agent/tools/browserTools';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';

const config = { baseUrl: 'https://llm.test/v1', model: 'm', supportsVision: false, timeoutMs: 5000 };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function scripted(responses: (Response | Error)[]) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown>, headers: init.headers as Record<string, string> });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    return r;
  };
  return { fetchFn, calls };
}

const toolReply = (name: string, args: unknown) => json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name, arguments: args } }] } }] });

describe('OpenAICompatibleProvider', () => {
  it('sends tools and the key, and parses tool calls (string or object arguments)', async () => {
    const { fetchFn, calls } = scripted([toolReply('click', '{"ref":"e1"}'), toolReply('click', { ref: 'e2' })]);
    const p = new OpenAICompatibleProvider(config, 'sk-secret', fetchFn);
    const req: CompletionRequest = { messages: [{ role: 'user', content: 'hi' }], tools: toolsFor('act'), toolChoice: 'required' };
    const r1 = await p.complete(req);
    expect(calls[0]!.url).toBe('https://llm.test/v1/chat/completions');
    expect(calls[0]!.headers.authorization).toBe('Bearer sk-secret');
    expect(calls[0]!.body).toMatchObject({ model: 'm', tool_choice: 'required', temperature: 0 });
    expect((calls[0]!.body.tools as unknown[]).length).toBe(toolsFor('act').length);
    expect(r1.message.toolCalls?.[0]).toEqual({ id: 't1', name: 'click', arguments: '{"ref":"e1"}' });
    const r2 = await p.complete(req);
    expect(JSON.parse(r2.message.toolCalls![0]!.arguments)).toEqual({ ref: 'e2' });
  });

  it('retries 429/5xx and network errors, then succeeds', async () => {
    const { fetchFn, calls } = scripted([json({ error: 'busy' }, 503), new TypeError('network down'), toolReply('step_done', '{"evidence":"ok"}')]);
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn, 2);
    const r = await p.complete({ messages: [] });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(r.message.toolCalls?.[0]?.name).toBe('step_done');
  }, 10_000);

  it('does not retry auth errors and surfaces a helpful message', async () => {
    const { fetchFn, calls } = scripted([json({ error: { message: 'Incorrect API key provided' } }, 401)]);
    const p = new OpenAICompatibleProvider(config, 'bad', fetchFn);
    await expect(p.complete({ messages: [] })).rejects.toMatchObject({ code: 'MODEL_ERROR', message: expect.stringMatching(/401.*Check the API key.*Incorrect API key/) });
    expect(calls).toHaveLength(1);
  });

  it('honours cancellation', async () => {
    const ctrl = new AbortController();
    const fetchFn: FetchFn = (_u, init) =>
      new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const p = new OpenAICompatibleProvider(config, undefined, fetchFn);
    const pending = p.complete({ messages: [], signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ code: 'MODEL_ERROR', details: { cancelled: true } });
  });
});

describe('requestToolCall', () => {
  it('feeds argument errors back to the model and accepts the correction', async () => {
    const seen: CompletionRequest[] = [];
    const replies: CompletionResponse[] = [
      { finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: 'a', name: 'click', arguments: '{"ref":"#bad"}' }] } },
      { finishReason: 'tool_calls', message: { role: 'assistant', content: null, toolCalls: [{ id: 'b', name: 'click', arguments: '{"ref":"e7"}' }] } },
    ];
    const provider: ModelProvider = { complete: async (r) => (seen.push(structuredClone({ ...r, signal: undefined })), replies.shift()!) };
    const tools = toolsFor('act');
    const { value } = await requestToolCall({ provider, messages: [{ role: 'user', content: 'go' }], tools, parse: (c) => parseDecision(c, tools) });
    expect(value).toMatchObject({ kind: 'action', action: { type: 'click', target: { ref: 'e7' } } });
    const feedback = seen[1]!.messages.at(-1)!;
    expect(feedback.role).toBe('tool');
    expect(feedback.content).toMatch(/ref/);
  });

  it('gives up after repeated invalid output', async () => {
    const provider: ModelProvider = { complete: async () => ({ finishReason: 'stop', message: { role: 'assistant', content: 'I think I should click' } }) };
    await expect(requestToolCall({ provider, messages: [], tools: toolsFor('act'), parse: (c) => c })).rejects.toMatchObject({ code: 'MODEL_ERROR' });
  });
});

class MemoryArea implements KeyValueArea {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

describe('ProviderStore', () => {
  it('never returns the key, only a hint, and normalises config', async () => {
    const area = new MemoryArea();
    const store = new ProviderStore(area);
    expect((await store.view()).configured).toBe(false);
    await expect(createProvider(store)).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });

    const v = await store.update({ baseUrl: 'https://llm.test/v1///', model: ' m ', apiKey: 'sk-abcdef1234', timeoutMs: 1 });
    expect(v).toMatchObject({ baseUrl: 'https://llm.test/v1', model: 'm', configured: true, hasApiKey: true, apiKeyHint: '••••1234', timeoutMs: 5000 });
    expect(JSON.stringify(v)).not.toContain('sk-abcdef');
    expect(typeof (await createProvider(store)).complete).toBe('function'); // wrapped by the per-phase request policy (#144)

    // Omitting the key keeps it; an empty string removes it.
    expect((await store.update({ model: 'n' })).hasApiKey).toBe(true);
    expect((await store.update({ apiKey: '' })).hasApiKey).toBe(false);
    await expect(store.update({ baseUrl: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });
});
