import { describe, expect, it, vi } from 'vitest';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { classifyGoogleError, parseTokenInfo, verifyScopes } from '../../src/integrations/google-sheets/oauthVerification';
import { classifyProviderHttp, EXPECTED_DISPATCH, outcomeMatchesKind, PROVIDER_ERROR_KINDS } from '../../src/research/adapters/providerErrors';
import { buildEvidence, evidenceFileName, evidenceShapeErrors, redactionFindings, type SmokeEvidence } from '../../src/research/adapters/smokeEvidence';
import { caseAllowed, credentialEnvName, DEFAULT_SMOKE_MATRIX, selectCases, smokeGate, validateMatrix, type SmokeCase, type SmokeEnv } from '../../src/research/adapters/smokeMatrix';
import { runSmokeCase, runSmokeMatrix, UNAVAILABLE_MODEL } from '../../src/research/adapters/smokeRunner';

// Synthetic credentials only: shaped like real ones so scrubbing is exercised.
const PPLX_KEY = 'pplx-SYNTHETIC0smoke0key0000000';
const GOOGLE_TOKEN = 'ya29.SYNTHETIC-smoke-token-000000';
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const completion = (content: string, extra: Record<string, unknown> = {}) => json(200, { choices: [{ message: { content }, finish_reason: 'stop' }], ...extra });

function fakeFetch(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('unexpected request');
    return r;
  });
  return { fetchFn, calls };
}

const liveEnv = (extra: SmokeEnv = {}): SmokeEnv => ({ BIA_REAL_SERVICE_SMOKE: '1', BIA_REAL_SERVICE_ALLOW_SPEND: '1', BIA_SMOKE_CANDIDATE_SHA: 'e4aa2bf', ...extra });
const caseById = (id: string): SmokeCase => DEFAULT_SMOKE_MATRIX.find((c) => c.id === id)!;

describe('smoke gate', () => {
  it('is closed by default and never opens in CI', () => {
    expect(smokeGate({})).toMatchObject({ enabled: false });
    expect(smokeGate({ BIA_REAL_SERVICE_SMOKE: 'true' })).toMatchObject({ enabled: false });
    for (const marker of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI']) {
      const g = smokeGate({ BIA_REAL_SERVICE_SMOKE: '1', BIA_REAL_SERVICE_ALLOW_SPEND: '1', [marker]: 'true' });
      expect(g.enabled).toBe(false);
      if (!g.enabled) expect(g.reason).toContain(marker);
    }
    expect(smokeGate({ BIA_REAL_SERVICE_SMOKE: '1', CI: '0' })).toEqual({ enabled: true, allowSpend: false });
  });

  it('needs the separate spend switch for billable cases', () => {
    const noSpend = smokeGate({ BIA_REAL_SERVICE_SMOKE: '1' });
    expect(caseAllowed(noSpend, caseById('perplexity-completion-ok'))).toMatchObject({ run: false });
    expect(caseAllowed(noSpend, caseById('google-scopes-publish'))).toEqual({ run: true });
    expect(caseAllowed(smokeGate(liveEnv()), caseById('perplexity-completion-ok'))).toEqual({ run: true });
  });

  it('makes no request and records NOT_RUN when closed (the CI default)', async () => {
    const { fetchFn } = fakeFetch([]);
    const out = await runSmokeMatrix(DEFAULT_SMOKE_MATRIX, { env: { CI: 'true', ...liveEnv(), [credentialEnvName('perplexity', 'primary')]: PPLX_KEY }, fetchFn, now: () => T0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(out).toHaveLength(DEFAULT_SMOKE_MATRIX.length);
    expect(out.every((o) => o.record.result === 'NOT_RUN' && o.findings.length === 0)).toBe(true);
  });

  it('records BLOCKED without a request when the test account has no credential', async () => {
    const { fetchFn } = fakeFetch([]);
    const { record } = await runSmokeCase(caseById('gemini-completion-ok'), { env: liveEnv(), fetchFn, now: () => T0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(record.result).toBe('BLOCKED');
    expect(record.notes[0]).toContain('BIA_SMOKE_KEY_GEMINI_PRIMARY');
  });
});

describe('smoke matrix', () => {
  it('the default matrix is valid and covers success, revoked, quota and unavailable capability', () => {
    expect(validateMatrix(DEFAULT_SMOKE_MATRIX)).toEqual([]);
    for (const p of ['perplexity', 'gemini', 'chatgpt']) {
      const kinds = DEFAULT_SMOKE_MATRIX.filter((c) => c.provider === p).map((c) => (c.expected.outcome === 'success' ? 'success' : c.expected.kind));
      expect(kinds).toEqual(expect.arrayContaining(['success', 'auth_revoked', 'quota', 'capability_unavailable']));
    }
    expect(DEFAULT_SMOKE_MATRIX.some((c) => c.provider === 'google' && c.expected.outcome === 'error' && c.expected.kind === 'scope_insufficient')).toBe(true);
  });

  it('selects a staged pilot and reports unknown ids', () => {
    expect(selectCases(DEFAULT_SMOKE_MATRIX, {}).cases).toHaveLength(DEFAULT_SMOKE_MATRIX.length);
    const sel = selectCases(DEFAULT_SMOKE_MATRIX, { BIA_SMOKE_CASES: 'google-scopes-publish, nope-case' });
    expect(sel.cases.map((c) => c.id)).toEqual(['google-scopes-publish']);
    expect(sel.unknown).toEqual(['nope-case']);
  });

  it('rejects malformed cases', async () => {
    const bad: SmokeCase[] = [
      { id: 'X', provider: 'perplexity', account: 'primary', capability: 'chat_completion', expected: { outcome: 'success' }, spends: false },
      { id: 'dup-id', provider: 'google', account: 'primary', capability: 'chat_completion', expected: { outcome: 'success' }, spends: false },
      { id: 'dup-id', provider: 'gemini', account: 'revoked', capability: 'oauth_scopes', expected: { outcome: 'success' }, spends: true },
      { id: 'quota-wrong', provider: 'gemini', account: 'quota-exhausted', capability: 'unavailable_model', expected: { outcome: 'error', kind: 'rate_limit' }, spends: true },
    ];
    const errors = validateMatrix(bad).join('\n');
    for (const msg of ['id must be', 'mark spends: true', 'not a Google capability', 'must name the features', 'duplicate id', 'only for Google', 'revoked account must expect auth_revoked', 'unavailable_model must expect', 'quota-exhausted account must expect quota']) expect(errors).toContain(msg);
    await expect(runSmokeMatrix(bad, { env: {}, fetchFn: vi.fn() })).rejects.toThrow(/Invalid smoke matrix/);
  });
});

describe('provider error classification', () => {
  const cases: [number, unknown, string][] = [
    [401, { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } }, 'auth_revoked'],
    [403, { error: 'forbidden' }, 'auth_revoked'],
    [402, { error: { message: 'Payment required' } }, 'quota'],
    [429, { error: { message: 'You exceeded your current quota', type: 'insufficient_quota' } }, 'quota'],
    [429, { error: { message: 'Too many requests' } }, 'rate_limit'],
    [503, 'overloaded', 'rate_limit'],
    [404, { error: { message: 'The model `x` does not exist', code: 'model_not_found' } }, 'capability_unavailable'],
    [400, { error: { message: 'Invalid model. Permitted models can be found in the documentation.' } }, 'capability_unavailable'],
    [404, 'Not Found', 'not_found'],
    [502, 'bad gateway', 'uncertain'],
    [500, 'boom', 'unavailable'],
    [302, '', 'redirect'],
    [400, { error: { message: 'messages must not be empty' } }, 'other'],
  ];
  it.each(cases)('HTTP %i %j → %s', (status, body, kind) => {
    expect(classifyProviderHttp(status, typeof body === 'string' ? body : JSON.stringify(body)).kind).toBe(kind);
  });

  it('keeps only safe machine codes, never free text or echoed keys', () => {
    const c = classifyProviderHttp(401, JSON.stringify({ error: { message: `bad key ${PPLX_KEY}`, code: 'invalid_api_key' } }));
    expect(c).toEqual({ kind: 'auth_revoked', httpStatus: 401, code: 'invalid_api_key' });
    expect(classifyProviderHttp(401, JSON.stringify({ error: { code: `key ${PPLX_KEY}` } })).code).toBeUndefined();
  });

  it('states the adapter outcome each kind requires', () => {
    for (const k of PROVIDER_ERROR_KINDS) expect(EXPECTED_DISPATCH[k].length).toBeGreaterThan(0);
    expect(outcomeMatchesKind('auth_revoked', { status: 'needs_user', reason: 'x' })).toBe(true);
    expect(outcomeMatchesKind('auth_revoked', { status: 'failed', message: 'x', retryable: true })).toBe(false);
    expect(outcomeMatchesKind('rate_limit', { status: 'failed', message: 'x', retryable: true })).toBe(true);
    expect(outcomeMatchesKind('rate_limit', { status: 'failed', message: 'x', retryable: false })).toBe(false);
    expect(outcomeMatchesKind('capability_unavailable', { status: 'failed', message: 'x', retryable: true })).toBe(false);
    expect(outcomeMatchesKind('uncertain', { status: 'uncertain', message: 'x' })).toBe(true);
  });
});

describe('Google OAuth scope verification and errors', () => {
  it('passes a least-privilege grant and reports missing or excess scopes', () => {
    expect(verifyScopes([SCOPES.driveFile, 'openid'], ['researchPublish'])).toEqual({ ok: true, missing: [], excess: [] });
    expect(verifyScopes([SCOPES.driveFile], ['researchPublish', 'researchVerify'])).toEqual({ ok: false, missing: [SCOPES.driveReadonly], excess: [] });
    const broad = verifyScopes([SCOPES.driveFile, 'https://www.googleapis.com/auth/drive'], ['researchPublish']);
    expect(broad).toEqual({ ok: false, missing: [], excess: ['https://www.googleapis.com/auth/drive'] });
  });

  it('reads only scopes and lifetime from tokeninfo', () => {
    const info = parseTokenInfo({ scope: `${SCOPES.driveFile} openid`, expires_in: '3599', email: 'tester@example.test', aud: 'client.apps.googleusercontent.com', sub: '1234567890' });
    expect(info).toEqual({ scopes: [SCOPES.driveFile, 'openid'], expiresInSec: 3599 });
    expect(parseTokenInfo({ error: 'invalid_token' })).toEqual({ error: 'invalid_token' });
    expect(parseTokenInfo(null)).toMatchObject({ error: expect.any(String) });
  });

  const g = (status: number, reason: string, statusName?: string) => ({ error: { code: status, message: 'free text with tester@example.test', ...(statusName && { status: statusName }), errors: [{ reason }] } });
  it.each([
    [401, g(401, 'authError', 'UNAUTHENTICATED'), 'auth_revoked'],
    [400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 'auth_revoked'],
    [403, g(403, 'insufficientPermissions', 'PERMISSION_DENIED'), 'scope_insufficient'],
    [403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }, 'scope_insufficient'],
    [403, g(403, 'dailyLimitExceeded'), 'quota'],
    [403, g(403, 'userRateLimitExceeded'), 'rate_limit'],
    [429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, 'rate_limit'],
    [403, g(403, 'accessNotConfigured'), 'capability_unavailable'],
    [404, g(404, 'notFound'), 'not_found'],
    [400, { error: 'access_denied' }, 'consent_declined'],
    [503, g(503, 'backendError'), 'unavailable'],
  ])('HTTP %i %j → %s', (status, body, kind) => {
    const c = classifyGoogleError(status, body);
    expect(c.kind).toBe(kind);
    expect(JSON.stringify(c)).not.toContain('@');
  });
});

describe('evidence and redaction', () => {
  const draft = { caseId: 'perplexity-completion-ok', provider: 'perplexity' as const, account: 'primary' as const, capability: 'chat_completion' as const, interface: 'openai-compatible-api' as const, at: T0, candidateSha: 'E4AA2BF', expected: { outcome: 'success' as const }, observed: { kind: 'success' as const, httpStatus: 200 }, result: 'PASS' as const };

  it('builds a dated record that passes the redaction check', () => {
    const { record, findings } = buildEvidence(draft, [PPLX_KEY]);
    expect(findings).toEqual([]);
    expect(record).toMatchObject({ schema: 'bia.real-service-smoke/v1', date: '2026-12-19', candidateSha: 'e4aa2bf', result: 'PASS' });
    expect(evidenceShapeErrors(record)).toEqual([]);
    expect(evidenceFileName(record)).toBe('2026-12-19_perplexity-completion-ok.json');
  });

  it('scrubs credentials from notes', () => {
    const { record, findings } = buildEvidence({ ...draft, notes: [`provider said Bearer ${PPLX_KEY}`] }, [PPLX_KEY]);
    expect(findings).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(PPLX_KEY);
  });

  it.each([
    ['a conversation link', 'see https://www.perplexity.ai/search/abc'],
    ['an e-mail address', 'account tester@example.test'],
    ['a Drive-like file ID', 'file 1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'],
    ['a UUID-like conversation ID', '0f8e2a1c-5b7d-4e3f-9a10-6c2b8d4e1f00'],
  ])('withholds a record that contains %s', (_label, note) => {
    const { record, findings } = buildEvidence({ ...draft, notes: [note] });
    expect(findings.length).toBeGreaterThan(0);
    expect(record.result).toBe('BLOCKED');
    expect(record.observed).toEqual({});
    expect(JSON.stringify(record)).not.toContain(note);
    expect(redactionFindings(record)).toEqual([]);
  });

  it('detects credentials and token shapes in any field, and allows only scope URLs in scope fields', () => {
    const rec = { observed: { code: 'abc', grantedScopes: [SCOPES.driveFile] } };
    expect(redactionFindings(rec)).toEqual([]);
    expect(redactionFindings({ observed: { code: 'secret-value-x' } }, ['secret-value-x'])).toEqual(['observed.code: contains a credential']);
    expect(redactionFindings({ notes: [`token ${GOOGLE_TOKEN}`] })[0]).toContain('token-shaped');
    expect(redactionFindings({ observed: { grantedScopes: ['https://evil.example/x'] } })[0]).toContain('URL');
    expect(redactionFindings({ candidateSha: 'not a sha' })).toEqual(['candidateSha: not a hex commit SHA']);
  });

  it('the default matrix ids are not mistaken for identifiers', () => {
    for (const c of DEFAULT_SMOKE_MATRIX) expect(buildEvidence({ ...draft, caseId: c.id }).findings).toEqual([]);
  });
});

describe('smoke runner against synthetic replies', () => {
  const env = liveEnv({
    [credentialEnvName('perplexity', 'primary')]: PPLX_KEY,
    [credentialEnvName('perplexity', 'revoked')]: PPLX_KEY,
    [credentialEnvName('perplexity', 'quota-exhausted')]: PPLX_KEY,
    [credentialEnvName('google', 'primary')]: GOOGLE_TOKEN,
    [credentialEnvName('google', 'revoked')]: GOOGLE_TOKEN,
    [credentialEnvName('google', 'limited')]: GOOGLE_TOKEN,
  });
  const run = async (id: string, responses: Response[]) => {
    const f = fakeFetch(responses);
    const out = await runSmokeCase(caseById(id), { env, fetchFn: f.fetchFn, now: () => T0 });
    const serialized = JSON.stringify(out.record);
    expect(serialized).not.toContain(PPLX_KEY);
    expect(serialized).not.toContain(GOOGLE_TOKEN);
    expect(out.findings).toEqual([]);
    return { ...out, calls: f.calls };
  };

  it('passes a completion and sends the key only to the provider origin, once', async () => {
    const { record, calls } = await run('perplexity-completion-ok', [completion('OK')]);
    expect(record).toMatchObject({ result: 'PASS', observed: { kind: 'success', httpStatus: 200, dispatchStatus: 'completed' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.perplexity.ai/chat/completions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${PPLX_KEY}`);
    expect(JSON.stringify(record)).not.toContain('OK"'); // the answer text is not recorded
  });

  it('verifies citations by count only', async () => {
    const pass = await run('perplexity-citations', [completion('100 °C [1]', { citations: ['https://example.org/water', 'javascript:alert(1)'] })]);
    expect(pass.record).toMatchObject({ result: 'PASS', observed: { citationCount: 1 } });
    expect(JSON.stringify(pass.record)).not.toContain('example.org');
    const fail = await run('perplexity-citations', [completion('100 °C')]);
    expect(fail.record).toMatchObject({ result: 'FAIL', observed: { citationCount: 0 } });
  });

  it('classifies a revoked key and checks the adapter stopped for the user', async () => {
    const { record } = await run('perplexity-revoked-key', [json(401, { error: { message: `Invalid key ${PPLX_KEY}`, code: 'invalid_api_key' } })]);
    expect(record).toMatchObject({ result: 'PASS', observed: { kind: 'auth_revoked', httpStatus: 401, code: 'invalid_api_key', dispatchStatus: 'needs_user' } });
  });

  it('classifies an exhausted quota without retrying', async () => {
    const { record, calls } = await run('perplexity-quota-exhausted', [json(429, { error: { message: 'You exceeded your current quota', type: 'insufficient_quota' } })]);
    expect(calls).toHaveLength(1);
    expect(record).toMatchObject({ result: 'PASS', observed: { kind: 'quota', dispatchStatus: 'needs_user' } });
  });

  it('a rate limit is not a quota result and is never retried by the smoke run', async () => {
    const { record, calls } = await run('perplexity-quota-exhausted', [json(429, { error: { message: 'Too many requests' } }, { 'retry-after': '1' })]);
    expect(calls).toHaveLength(1);
    expect(record).toMatchObject({ result: 'FAIL', observed: { kind: 'rate_limit', dispatchStatus: 'failed' } });
  });

  it('probes an unavailable model', async () => {
    const { record, calls } = await run('perplexity-unavailable-model', [json(400, { error: { message: 'Invalid model', code: 'model_not_found' } })]);
    expect(JSON.parse(calls[0]!.init.body as string).model).toBe(UNAVAILABLE_MODEL);
    expect(record).toMatchObject({ result: 'PASS', observed: { kind: 'capability_unavailable', dispatchStatus: 'failed' } });
  });

  it('fails a success case that observed an error', async () => {
    const { record } = await run('perplexity-completion-ok', [json(500, 'internal')]);
    expect(record).toMatchObject({ result: 'FAIL', observed: { kind: 'unavailable', httpStatus: 500 } });
  });

  it('verifies Google scopes via tokeninfo with the token in the body, not the URL', async () => {
    const { record, calls } = await run('google-scopes-publish', [json(200, { scope: `${SCOPES.driveFile} openid`, expires_in: 3000, email: 'tester@example.test' })]);
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/tokeninfo');
    expect(calls[0]!.url).not.toContain('access_token');
    expect(calls[0]!.init.method).toBe('POST');
    expect(record).toMatchObject({ result: 'PASS', interface: 'google-oauth-tokeninfo', observed: { kind: 'success', grantedScopes: [SCOPES.driveFile, 'openid'], missingScopes: [], excessScopes: [] } });
    expect(JSON.stringify(record)).not.toContain('tester@');
  });

  it('fails a grant broader than the extension requests', async () => {
    const { record } = await run('google-scopes-publish', [json(200, { scope: `${SCOPES.driveFile} https://www.googleapis.com/auth/drive` })]);
    expect(record).toMatchObject({ result: 'FAIL', observed: { kind: 'other', excessScopes: ['https://www.googleapis.com/auth/drive'] } });
  });

  it('classifies a limited grant as insufficient scope', async () => {
    const { record } = await run('google-scope-insufficient', [json(200, { scope: SCOPES.driveFile })]);
    expect(record).toMatchObject({ result: 'PASS', observed: { kind: 'scope_insufficient', missingScopes: [SCOPES.driveReadonly] } });
  });

  it('reads Drive metadata and classifies a revoked token', async () => {
    const ok = await run('google-drive-read-ok', [json(200, { kind: 'drive#about' })]);
    expect(ok.calls[0]!.url).toBe('https://www.googleapis.com/drive/v3/about?fields=kind');
    expect(ok.calls[0]!.init.redirect).toBe('manual');
    expect(ok.record).toMatchObject({ result: 'PASS', interface: 'google-drive-v3' });
    const revoked = await run('google-revoked-token', [json(401, { error: { code: 401, status: 'UNAUTHENTICATED', errors: [{ reason: 'authError' }] } })]);
    expect(revoked.record).toMatchObject({ result: 'PASS', observed: { kind: 'auth_revoked', code: 'authError' } });
  });

  it('records a Google redirect without following it', async () => {
    const { record, calls } = await run('google-drive-read-ok', [json(302, '', { location: 'https://elsewhere.example/' })]);
    expect(calls).toHaveLength(1);
    expect(record).toMatchObject({ result: 'FAIL', observed: { kind: 'redirect' } });
  });

  it('records a thrown fetch without its message', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`socket closed for ${GOOGLE_TOKEN}`);
    });
    const { record } = await runSmokeCase(caseById('google-drive-read-ok'), { env, fetchFn, now: () => T0 });
    expect(record.result).toBe('FAIL');
    expect(JSON.stringify(record)).not.toContain(GOOGLE_TOKEN);
  });

  it('every record from a full synthetic run passes the shape and redaction checks', async () => {
    const records: SmokeEvidence[] = [];
    for (const c of DEFAULT_SMOKE_MATRIX) {
      const fetchFn = vi.fn(async () => (c.provider === 'google' ? json(200, { scope: SCOPES.driveFile, kind: 'drive#about' }) : completion('OK', { citations: ['https://example.org/a'] })));
      const { record, findings } = await runSmokeCase(c, { env, fetchFn, now: () => T0 });
      expect(findings).toEqual([]);
      records.push(record);
    }
    for (const r of records) {
      expect(evidenceShapeErrors(r)).toEqual([]);
      expect(redactionFindings(r, [PPLX_KEY, GOOGLE_TOKEN])).toEqual([]);
    }
  });
});
