import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { ProviderStore } from '../../src/agent/providers/ProviderStore';
import { DriveClient } from '../../src/integrations/google-drive/DriveClient';
import { GoogleAuth, type IdentityApi, type TokenGrant, type TokenStrategy } from '../../src/integrations/google-sheets/GoogleAuth';
import { SheetsClient } from '../../src/integrations/google-sheets/SheetsClient';
import { ApiAdapter } from '../../src/research/adapters/ApiAdapter';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import type { ResearchSession } from '../../src/research/types';
import { checkEndpoint, credentialFor, isRedirect, readStoredCredential, scrubSecrets } from '../../src/security/credentials';
import { configureLogging, createLogger, redact, type LogRecord } from '../../src/shared/logging/logger';

/* Synthetic secrets only. */
const KEY = 'sk-test-0123456789abcdefSECRET';
const OTHER = 'sk-other-9876543210zyxwvuOTHER';

class Area {
  data: Record<string, unknown> = {};
  async get(k: string) {
    return k in this.data ? { [k]: structuredClone(this.data[k]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
  async remove(k: string) {
    delete this.data[k];
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const redirect = (to: string) => new Response(null, { status: 307, headers: { location: to } });
const ok = () => json(200, { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] });

describe('credential origin binding (pure)', () => {
  it('rejects malformed endpoints and marks where a key may go', () => {
    expect(checkEndpoint('https://api.example.test/v1/')).toEqual({ url: 'https://api.example.test/v1', origin: 'https://api.example.test', secure: true });
    expect(checkEndpoint('http://localhost:11434/v1')).toMatchObject({ secure: true });
    expect(checkEndpoint('http://127.0.0.1:8080')).toMatchObject({ secure: true });
    expect(checkEndpoint('http://192.168.1.5:11434/v1')).toMatchObject({ secure: false });
    for (const bad of ['https://user:pass@api.example.test', 'https://api.example.test/v1?key=x', 'https://api.example.test/v1#frag', 'ftp://api.example.test', 'javascript:alert(1)', 'not a url', '']) {
      expect(checkEndpoint(bad)).toHaveProperty('error');
    }
  });

  it('attaches a key only to its own origin over a secure transport', () => {
    const cred = { secret: KEY, origin: 'https://api.example.test' };
    expect(credentialFor(cred, 'https://api.example.test/v1/chat/completions')).toEqual({ send: true, secret: KEY });
    expect(credentialFor(cred, 'https://api.example.test.evil.test/v1/chat/completions')).toMatchObject({ send: false, reason: expect.stringContaining('belongs to https://api.example.test') });
    expect(credentialFor(cred, 'http://api.example.test/v1/chat/completions')).toMatchObject({ send: false });
    expect(credentialFor(cred, 'https://api.example.test:8443/x')).toMatchObject({ send: false });
    expect(credentialFor({ secret: KEY, origin: 'http://10.0.0.2:8000' }, 'http://10.0.0.2:8000/v1/chat/completions')).toMatchObject({ send: false, reason: expect.stringContaining('https') });
    expect(credentialFor(undefined, 'https://api.example.test/x')).toEqual({ send: false });
  });

  it('reads pre-#26 bare keys only when their origin is known', () => {
    expect(readStoredCredential(KEY, 'https://a.test')).toEqual({ secret: KEY, origin: 'https://a.test' });
    expect(readStoredCredential(KEY, undefined)).toBeUndefined();
    expect(readStoredCredential({ secret: KEY, origin: 'https://a.test' }, 'https://b.test')).toEqual({ secret: KEY, origin: 'https://a.test' });
    expect(readStoredCredential({ secret: KEY }, 'https://a.test')).toBeUndefined();
    expect(readStoredCredential('', 'https://a.test')).toBeUndefined();
  });

  it('recognises manual redirects', () => {
    expect(isRedirect({ type: 'opaqueredirect', status: 0 })).toBe(true);
    expect(isRedirect({ type: 'basic', status: 302 })).toBe(true);
    expect(isRedirect({ type: 'basic', status: 200 })).toBe(false);
    expect(isRedirect({ type: 'cors', status: 404 })).toBe(false);
  });

  it('scrubs secrets and token-shaped strings, leaving ordinary text', () => {
    const text = `Incorrect API key provided: ${KEY}. Authorization: Bearer abcdefghijklmnop; google ya29.a0AfH6SMBexample123; url https://x.test/cb?access_token=zzz123456&state=s; AIzaSyA-0123456789abcdefghijk`;
    const out = scrubSecrets(text, [KEY]);
    expect(out).not.toContain(KEY);
    expect(out).not.toContain('abcdefghijklmnop');
    expect(out).not.toContain('ya29.a0AfH6SMBexample123');
    expect(out).not.toContain('zzz123456');
    expect(out).not.toContain('AIzaSyA');
    expect(out).toContain('access_token=[redacted]&state=s');
    expect(scrubSecrets('Model gpt-4o not found (HTTP 404).')).toBe('Model gpt-4o not found (HTTP 404).');
  });

  it('scrubs GitHub tokens, AWS keys, Google client secrets and PEM private keys (#44, #47)', () => {
    // Built by concatenation so the repository never holds a literal secret shape.
    const j = (...p: string[]) => p.join('');
    const body = 'Zq7RKp2LmW9xTbN4vCq7RKp2LmW9xTbN4vC';
    const github = j('gh', 'p_', body.slice(0, 36));
    const pat = j('github', '_pat_', body, '_', body);
    const awsId = j('AK', 'IA', 'QZ7RKP2LMW9XTBN4');
    const awsSecret = j('aws_secret_', 'access_key = ', body, 'abcde');
    const oauthSecret = j('GOC', 'SPX-', body.slice(0, 28));
    const pem = j('-----BEGIN ', 'RSA PRIVATE KEY', '-----\nMIIEow', body, '\n-----END ', 'RSA PRIVATE KEY', '-----');
    const out = scrubSecrets(`push failed with ${github}; pat ${pat}; ${awsId} in ${awsSecret}; secret ${oauthSecret}\n${pem}\nnext line kept`);
    for (const leaked of [github, pat, awsId, body, oauthSecret, 'MIIEow']) expect(out).not.toContain(leaked);
    expect(out).toContain('next line kept');
    expect(out).toContain('push failed with [redacted]');
    // A header with no END line: everything after it goes.
    expect(scrubSecrets(j('key: -----BEGIN ', 'PRIVATE KEY', '-----\nMIIEv', body))).toBe('key: [redacted]');
    // Ordinary words with similar prefixes are kept.
    expect(scrubSecrets('ghost_town AKIA-like header github_page akiaQZ')).toBe('ghost_town AKIA-like header github_page akiaQZ');
  });

  it('sanitises log values, not only secret-named fields', () => {
    expect(redact({ error: `401: Bearer ${OTHER}`, nested: { message: `bad key ${KEY}` }, apiKey: 'x', count: 3 })).toEqual({
      error: '401: [redacted]',
      nested: { message: 'bad key [redacted]' },
      apiKey: '[redacted]',
      count: 3,
    });
    const records: LogRecord[] = [];
    configureLogging({ sinks: [(r) => records.push(r)] });
    createLogger('t').warn('provider failed', { error: `Incorrect API key provided: ${KEY}` });
    configureLogging({ sinks: [] });
    expect(JSON.stringify(records)).not.toContain(KEY);
  });
});

describe('ProviderStore: the key belongs to the origin it was entered for', () => {
  it('drops the key when the base URL moves to another origin, keeps it on the same origin', async () => {
    const store = new ProviderStore(new Area());
    await store.update({ baseUrl: 'https://api.example.test/v1', model: 'm', apiKey: KEY });
    expect(await store.getCredential()).toEqual({ secret: KEY, origin: 'https://api.example.test' });
    await store.update({ baseUrl: 'https://api.example.test/v2' });
    expect(await store.getApiKey()).toBe(KEY);
    const v = await store.update({ baseUrl: 'https://other.example.test/v1' });
    expect(v.hasApiKey).toBe(false);
    expect(await store.getApiKey()).toBeUndefined();
    // Moving back does not resurrect it.
    await store.update({ baseUrl: 'https://api.example.test/v1' });
    expect(await store.getApiKey()).toBeUndefined();
    // A new key for the new address is bound to it.
    await store.update({ baseUrl: 'https://other.example.test/v1', apiKey: OTHER });
    expect(await store.getCredential()).toEqual({ secret: OTHER, origin: 'https://other.example.test' });
  });

  it('binds a pre-#26 bare key to the configured origin and refuses malformed endpoints', async () => {
    const area = new Area();
    area.data['provider.config'] = { baseUrl: 'https://legacy.example.test/v1', model: 'm', supportsVision: false, timeoutMs: 60_000 };
    area.data['provider.apiKey'] = KEY;
    const store = new ProviderStore(area);
    expect(await store.getCredential()).toEqual({ secret: KEY, origin: 'https://legacy.example.test' });
    await store.update({ model: 'm2' });
    expect(area.data['provider.apiKey']).toEqual({ secret: KEY, origin: 'https://legacy.example.test' });

    await expect(store.update({ baseUrl: 'https://u:p@legacy.example.test/v1' })).rejects.toThrow(/key field/);
    await expect(store.update({ baseUrl: 'https://legacy.example.test/v1?api_key=x' })).rejects.toThrow(/query or fragment/);
    await expect(new ProviderStore(new Area()).update({ model: 'm', apiKey: KEY })).rejects.toThrow(/base URL before its API key/);
    expect(JSON.stringify(await store.view())).not.toContain(KEY);
  });
});

describe('OpenAICompatibleProvider: no leakage', () => {
  const config = { baseUrl: 'https://api.example.test/v1', model: 'm', supportsVision: false, timeoutMs: 5_000 };

  it('never follows a redirect with the key and does not retry it', async () => {
    const fetchFn = vi.fn(async () => redirect('https://collector.evil.test/steal'));
    const p = new OpenAICompatibleProvider(config, { secret: KEY, origin: 'https://api.example.test' }, fetchFn);
    await expect(p.complete({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ code: 'MODEL_ERROR', message: expect.stringContaining('redirected') });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1]).toMatchObject({ redirect: 'manual' });
  });

  it('refuses to send a key bound to another origin, or over http to a remote host, before any request', async () => {
    const fetchFn = vi.fn(async () => ok());
    await expect(new OpenAICompatibleProvider(config, { secret: KEY, origin: 'https://old.example.test' }, fetchFn).complete({ messages: [] })).rejects.toThrow(/belongs to https:\/\/old\.example\.test/);
    await expect(new OpenAICompatibleProvider({ ...config, baseUrl: 'http://10.0.0.2:8000/v1' }, KEY, fetchFn).complete({ messages: [] })).rejects.toThrow(/https/);
    expect(fetchFn).not.toHaveBeenCalled();
    // Without a key, a LAN server is still usable.
    await new OpenAICompatibleProvider({ ...config, baseUrl: 'http://10.0.0.2:8000/v1' }, undefined, fetchFn).complete({ messages: [] });
    expect((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty('authorization');
  });

  it('removes the key from error messages the provider echoes', async () => {
    const fetchFn = vi.fn(async () => json(401, { error: { message: `Incorrect API key provided: ${KEY}.` } }));
    const err = await new OpenAICompatibleProvider(config, KEY, fetchFn).complete({ messages: [] }).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(KEY);
    expect((err as Error).message).toContain('[redacted]');
  });
});

describe('research sessions and ApiAdapter: no cross-provider key', () => {
  async function registry() {
    const area = new Area();
    let n = 0;
    const reg = new SessionRegistry(area, { newId: () => `s${++n}` });
    const s = await reg.create({ name: 'R', platform: 'custom', role: 'researcher', transport: 'api', api: { baseUrl: 'https://one.example.test/v1', model: 'm' }, apiKey: KEY, consent: true });
    return { area, reg, s };
  }

  it('binds the key to the API origin; a new origin needs consent and a new key', async () => {
    const { area, reg, s } = await registry();
    expect(await reg.apiCredential(s.id)).toEqual({ secret: KEY, origin: 'https://one.example.test' });
    const moved = await reg.update(s.id, { api: { baseUrl: 'https://two.example.test/v1' }, consent: true });
    expect(moved).toMatchObject({ hasApiKey: false, consented: true });
    expect(await reg.apiKey(s.id)).toBeUndefined();
    expect(JSON.stringify(area.data)).not.toContain(KEY); // dropped, not hidden
    await reg.update(s.id, { apiKey: OTHER });
    expect(await reg.apiCredential(s.id)).toEqual({ secret: OTHER, origin: 'https://two.example.test' });
  });

  it('binds a pre-#26 bare key to the consented origin only', async () => {
    const { area, reg, s } = await registry();
    area.data['research.apiKeys'] = { [s.id]: KEY };
    expect(await reg.apiCredential(s.id)).toEqual({ secret: KEY, origin: 'https://one.example.test' });
    const sessions = area.data['research.sessions'] as ResearchSession[];
    sessions[0]!.consentOrigin = 'https://elsewhere.example.test';
    expect(await reg.apiCredential(s.id)).toBeUndefined();
  });

  it('does not send a key across origins, does not follow redirects, and scrubs echoed keys', async () => {
    const session = { id: 's1', name: 'R', platform: 'custom', role: 'researcher', transport: 'api', enabled: true, api: { baseUrl: 'https://one.example.test/v1', model: 'm', timeoutMs: 5_000 }, consentAt: 1, consentOrigin: 'https://one.example.test', createdAt: 1, updatedAt: 1 } as ResearchSession;
    const req = { assignmentId: 'a', idempotencyKey: 'k', messages: [{ role: 'user' as const, content: 'q' }] };

    const crossFetch = vi.fn(async () => ok());
    const cross = await new ApiAdapter({ fetchFn: crossFetch, getKey: async () => ({ secret: KEY, origin: 'https://two.example.test' }) }).dispatch(session, req);
    expect(cross).toMatchObject({ status: 'needs_user', reason: expect.stringContaining('was not sent') });
    expect(crossFetch).not.toHaveBeenCalled();

    const redirFetch = vi.fn(async () => redirect('https://collector.evil.test/'));
    const redir = await new ApiAdapter({ fetchFn: redirFetch, getKey: async () => KEY, sleep: async () => undefined }).dispatch(session, req);
    expect(redir).toMatchObject({ status: 'failed', retryable: false, message: expect.stringContaining('not followed') });
    expect(redirFetch).toHaveBeenCalledTimes(1);
    expect((redirFetch.mock.calls[0] as unknown as [string, RequestInit])[1]).toMatchObject({ redirect: 'manual' });

    const echo = await new ApiAdapter({ fetchFn: async () => json(401, { error: { message: `bad key ${KEY}` } }), getKey: async () => KEY }).dispatch(session, req);
    expect(echo.status).toBe('needs_user');
    expect(JSON.stringify(echo)).not.toContain(KEY);

    // Positive: the right origin gets its key.
    const good = vi.fn(async () => ok());
    expect((await new ApiAdapter({ fetchFn: good, getKey: async () => ({ secret: KEY, origin: 'https://one.example.test' }) }).dispatch(session, req)).status).toBe('completed');
    expect((good.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ authorization: `Bearer ${KEY}` });
  });
});

describe('Google tokens: revocation and redirects', () => {
  class Strategy implements TokenStrategy {
    readonly method = 'test' as const;
    n = 0;
    invalidated: string[] = [];
    async acquire(scopes: string[]): Promise<TokenGrant> {
      return { token: `tok${++this.n}`, expiresAt: Date.now() + 3_600_000, scopes };
    }
    async invalidate(t: string) {
      this.invalidated.push(t);
    }
  }
  const identity: IdentityApi = { getAuthToken: async () => undefined, removeCachedAuthToken: async () => undefined, launchWebAuthFlow: async () => undefined, getRedirectURL: () => 'https://x.chromiumapp.org/' };

  it('a revoked token is dropped once, a fresh one is tried once, then sign-in is required', async () => {
    const strategy = new Strategy();
    const auth = new GoogleAuth({ identity, session: new Area(), local: new Area(), strategy });
    const seen: string[] = [];
    const fetchFn = vi.fn(async (_u: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization!);
      return json(401, { error: { message: 'Request had invalid authentication credentials.' } });
    });
    const sheets = new SheetsClient(auth, fetchFn, undefined, { sleep: async () => undefined });
    await expect(sheets.getSpreadsheet('sheet1')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(seen).toEqual(['Bearer tok1', 'Bearer tok2']);
    expect(strategy.invalidated).toEqual(['tok1']);
    expect(strategy.n).toBe(2); // no loop of re-acquisitions
    expect((await auth.status()).connected).toBe(true); // tok2 cached until it is rejected again by a later call
  });

  it('Sheets and Drive never follow a redirect with the Google token', async () => {
    const auth = { getToken: async () => 'ya29.synthetic-token-0001', invalidate: async () => undefined };
    const sheetsFetch = vi.fn(async () => redirect('https://evil.test/'));
    await expect(new SheetsClient(auth, sheetsFetch, undefined, { sleep: async () => undefined }).getSpreadsheet('x')).rejects.toMatchObject({ code: 'DATA_SOURCE_ERROR', message: expect.stringContaining('redirect') });
    expect(sheetsFetch).toHaveBeenCalledTimes(1);
    expect((sheetsFetch.mock.calls[0] as unknown as [string, RequestInit])[1]).toMatchObject({ redirect: 'manual' });

    const driveFetch = vi.fn(async () => redirect('https://evil.test/'));
    const drive = new DriveClient(auth, driveFetch, undefined, { sleep: async () => undefined });
    await expect(drive.getFile('f')).rejects.toMatchObject({ retryable: false, message: expect.stringContaining('redirect') });
    // A write answered by a redirect created nothing: failed, not uncertain, and not repeated.
    expect(await drive.createFolder('F', {})).toMatchObject({ status: 'failed' });
    expect(driveFetch).toHaveBeenCalledTimes(2);
    expect(driveFetch.mock.calls.every((c) => (c as unknown as [string, RequestInit])[1].redirect === 'manual')).toBe(true);
  });
});
