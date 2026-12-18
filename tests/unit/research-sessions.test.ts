import { describe, expect, it } from 'vitest';
import type { KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { MAX_SESSIONS, SessionRegistry } from '../../src/research/SessionRegistry';
import { checkApiBaseUrl, checkConversationUrl } from '../../src/research/platforms';
import { isResearchRequest, routeResearch } from '../../src/background/researchRoutes';
import type { ResearchSessionInput } from '../../src/research/types';
import type { CompletionRequest, ModelProvider } from '../../src/agent/types';

class MemoryArea implements KeyValueArea {
  readonly data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
}

function setup(opts: { inUse?: (id: string) => Promise<boolean> } = {}) {
  const area = new MemoryArea();
  let n = 0;
  const reg = new SessionRegistry(area, { now: () => 1000 + n, newId: () => `s${++n}`, ...opts });
  return { area, reg };
}

const gemini: ResearchSessionInput = {
  name: 'Gemini researcher',
  platform: 'gemini',
  role: 'researcher',
  transport: 'api',
  api: { model: 'gemini-model' },
  apiKey: 'AIza-secret-1234',
  consent: true,
};

const chatgptManual: ResearchSessionInput = {
  name: 'Coordinator',
  platform: 'chatgpt',
  role: 'coordinator',
  transport: 'manual',
  conversationUrl: 'https://chatgpt.com/c/abc-123',
};

describe('platform URL checks', () => {
  it('accepts conversation URLs only on the platform site', () => {
    expect(checkConversationUrl('chatgpt', 'https://chatgpt.com/c/1')).toEqual({ url: 'https://chatgpt.com/c/1' });
    expect(checkConversationUrl('chatgpt', 'https://chatgpt.com.evil.test/c/1')).toHaveProperty('error');
    expect(checkConversationUrl('gemini', 'http://gemini.google.com/app/1')).toHaveProperty('error');
    expect(checkConversationUrl('perplexity', 'https://user:pw@www.perplexity.ai/search/1')).toHaveProperty('error');
    expect(checkConversationUrl('grok', 'https://x.com/i/grok?conversation=1')).toHaveProperty('url');
    expect(checkConversationUrl('grok', 'https://x.com/someone')).toHaveProperty('error');
    expect(checkConversationUrl('custom', 'https://chat.example.org/t/1')).toHaveProperty('url');
    expect(checkConversationUrl('custom', 'javascript:alert(1)')).toHaveProperty('error');
  });

  it('accepts https API URLs, and http only for localhost', () => {
    expect(checkApiBaseUrl('https://api.x.ai/v1/')).toEqual({ url: 'https://api.x.ai/v1', origin: 'https://api.x.ai' });
    expect(checkApiBaseUrl('http://localhost:11434/v1')).toHaveProperty('url');
    expect(checkApiBaseUrl('http://api.example.com/v1')).toHaveProperty('error');
    expect(checkApiBaseUrl('https://k:secret@api.example.com')).toHaveProperty('error');
    expect(checkApiBaseUrl('https://api.example.com/v1?key=1')).toHaveProperty('error');
  });
});

describe('SessionRegistry', () => {
  it('creates an API session with the platform default endpoint and hides the key', async () => {
    const { reg, area } = setup();
    const v = await reg.create(gemini);
    expect(v.api).toEqual({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-model', timeoutMs: 120_000 });
    expect(v).toMatchObject({ hasApiKey: true, apiKeyHint: '••••1234', consented: true, consentOrigin: 'https://generativelanguage.googleapis.com' });
    expect(JSON.stringify(v)).not.toContain('AIza-secret');
    expect(JSON.stringify(await reg.list())).not.toContain('AIza-secret');
    expect(JSON.stringify(area.data['research.sessions'])).not.toContain('AIza-secret');
    expect(await reg.apiKey(v.id)).toBe('AIza-secret-1234');
  });

  it('creates a manual session that needs a conversation URL', async () => {
    const { reg } = setup();
    await expect(reg.create({ ...chatgptManual, conversationUrl: undefined })).rejects.toThrow(/conversation URL/);
    await expect(reg.create({ ...chatgptManual, conversationUrl: 'https://gemini.google.com/app/1' })).rejects.toThrow(/chatgpt.com/);
    const v = await reg.create(chatgptManual);
    expect(v).toMatchObject({ transport: 'manual', role: 'coordinator', conversationUrl: 'https://chatgpt.com/c/abc-123', hasApiKey: false });
    expect((await reg.coordinator())?.id).toBe(v.id);
  });

  it('requires a model and consent for enabled API sessions', async () => {
    const { reg } = setup();
    await expect(reg.create({ ...gemini, api: {} })).rejects.toThrow(/model name/);
    await expect(reg.create({ ...gemini, consent: undefined })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    // A disabled session can be saved without consent, but not enabled.
    const v = await reg.create({ ...gemini, consent: undefined, enabled: false });
    expect(v.consented).toBe(false);
    await expect(reg.update(v.id, { enabled: true })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect((await reg.update(v.id, { enabled: true, consent: true })).enabled).toBe(true);
  });

  it('clears consent when the API origin changes', async () => {
    const { reg } = setup();
    const v = await reg.create(gemini);
    await expect(reg.update(v.id, { api: { baseUrl: 'https://proxy.example.com/v1' } })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    // Rejected update left the stored session untouched.
    expect((await reg.get(v.id)).consented).toBe(true);
    const moved = await reg.update(v.id, { api: { baseUrl: 'https://proxy.example.com/v1' }, enabled: false });
    expect(moved).toMatchObject({ consented: false, enabled: false });
    expect(moved.consentAt).toBeUndefined();
    // Same origin, different path: consent kept.
    const again = await reg.update(v.id, { api: { baseUrl: 'https://proxy.example.com/v2' }, consent: true, enabled: true });
    expect((await reg.update(again.id, { api: { baseUrl: 'https://proxy.example.com/v3' } })).consented).toBe(true);
  });

  it('allows one enabled coordinator and unique names', async () => {
    const { reg } = setup();
    const c = await reg.create(chatgptManual);
    await expect(reg.create({ ...chatgptManual, name: 'Second' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const second = await reg.create({ ...chatgptManual, name: 'Second', enabled: false });
    await expect(reg.update(second.id, { enabled: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await reg.update(c.id, { role: 'researcher', transport: 'manual' });
    expect((await reg.update(second.id, { enabled: true })).enabled).toBe(true);
    await expect(reg.create({ ...gemini, name: 'coordinator' })).rejects.toThrow(/already exists/);
  });

  it('re-validates the stored conversation URL when the platform changes', async () => {
    const { reg } = setup();
    const v = await reg.create(chatgptManual);
    await expect(reg.update(v.id, { platform: 'deepseek' })).rejects.toThrow(/chat.deepseek.com/);
    expect((await reg.update(v.id, { platform: 'deepseek', conversationUrl: 'https://chat.deepseek.com/a/chat/s/1' })).platform).toBe('deepseek');
  });

  it('keeps, replaces and removes API keys', async () => {
    const { reg } = setup();
    const v = await reg.create(gemini);
    await reg.update(v.id, { notes: 'fast' });
    expect(await reg.apiKey(v.id)).toBe('AIza-secret-1234');
    await reg.update(v.id, { apiKey: 'new-key-9999' });
    expect((await reg.get(v.id)).apiKeyHint).toBe('••••9999');
    await expect(reg.update(v.id, { apiKey: 'has space' })).rejects.toThrow(/spaces/);
    await reg.update(v.id, { apiKey: '' });
    expect(await reg.apiKey(v.id)).toBeUndefined();
  });

  it('deletes sessions and their keys, unless in use', async () => {
    const busy = new Set<string>();
    const { reg, area } = setup({ inUse: async (id) => busy.has(id) });
    const v = await reg.create(gemini);
    busy.add(v.id);
    await expect(reg.remove(v.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    busy.clear();
    await reg.remove(v.id);
    expect(await reg.list()).toEqual([]);
    expect(area.data['research.apiKeys']).toEqual({});
    await expect(reg.remove(v.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('serialises concurrent creates and enforces the limit', async () => {
    const { reg } = setup();
    const results = await Promise.allSettled(Array.from({ length: MAX_SESSIONS + 2 }, (_, i) => reg.create({ ...chatgptManual, role: 'researcher', name: `S${i}` })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_SESSIONS);
    expect(await reg.list()).toHaveLength(MAX_SESSIONS);
    expect(new Set((await reg.list()).map((s) => s.name)).size).toBe(MAX_SESSIONS);
  });
});

describe('research routes', () => {
  const okProvider = (seen: CompletionRequest[]): ModelProvider => ({
    complete: async (req) => {
      seen.push(req);
      return { message: { role: 'assistant', content: 'OK' } } as never;
    },
  }) as ModelProvider;

  it('recognises research requests only', () => {
    expect(isResearchRequest({ type: 'researchSessionsList' })).toBe(true);
    expect(isResearchRequest({ type: 'jobsList' })).toBe(false);
  });

  it('tests an API session with its own config and key, and records the result', async () => {
    const { reg } = setup();
    const v = await reg.create(gemini);
    const seen: CompletionRequest[] = [];
    const made: { baseUrl: string; key: string | undefined }[] = [];
    const deps = {
      sessions: reg,
      now: () => 5000,
      makeProvider: (c: { baseUrl: string }, k: string | undefined) => {
        made.push({ baseUrl: c.baseUrl, key: k });
        return okProvider(seen);
      },
    };
    const r = await routeResearch({ type: 'researchSessionTest', id: v.id }, deps as never);
    expect(made).toEqual([{ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'AIza-secret-1234' }]);
    expect(seen).toHaveLength(1);
    expect(r).toMatchObject({ lastCheck: { ok: true, at: 5000 } });
    expect(JSON.stringify(r)).not.toContain('AIza-secret');
  });

  it('records a failed test, and refuses manual or unconsented sessions', async () => {
    const { reg } = setup();
    const v = await reg.create(gemini);
    const failing = { sessions: reg, projects: undefined as never, orchestrator: undefined as never, publisher: undefined as never, makeProvider: () => ({ complete: async () => { throw new Error('401 bad key'); } }) as unknown as ModelProvider };
    const r = await routeResearch({ type: 'researchSessionTest', id: v.id }, failing);
    expect(r).toMatchObject({ lastCheck: { ok: false, message: expect.stringContaining('401') } });

    const m = await reg.create(chatgptManual);
    await expect(routeResearch({ type: 'researchSessionTest', id: m.id }, failing)).rejects.toThrow(/Only API sessions/);
    const off = await reg.create({ ...gemini, name: 'No consent', consent: undefined, enabled: false });
    await expect(routeResearch({ type: 'researchSessionTest', id: off.id }, failing)).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
  });
});
