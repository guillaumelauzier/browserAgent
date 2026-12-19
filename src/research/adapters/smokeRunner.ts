/**
 * Runner for the opt-in real-service smoke matrix (#5).
 *
 * Every case goes through the gate first: with the gate closed (the
 * default, and always in CI) no request is made and the case is recorded
 * NOT_RUN. Provider cases use the production ApiAdapter with no automatic
 * rate-limit retry, so a smoke run never re-sends a request. Google cases
 * read only token scopes and Drive metadata. Credentials come from the
 * local environment, are sent only to the provider's own origin, and are
 * scrubbed from everything recorded; each record passes the redaction
 * check before it is returned.
 */
import type { FetchFn } from '../../agent/providers/OpenAICompatibleProvider';
import { classifyGoogleError, parseTokenInfo, verifyScopes } from '../../integrations/google-sheets/oauthVerification';
import { isRedirect } from '../../security/credentials';
import { PLATFORMS } from '../platforms';
import type { DispatchOutcome, ResearchSession } from '../types';
import { ApiAdapter } from './ApiAdapter';
import { classifyProviderHttp, outcomeMatchesKind } from './providerErrors';
import { buildEvidence, type SmokeEvidence, type SmokeInterface, type SmokeObservation, type SmokeResult } from './smokeEvidence';
import { caseAllowed, credentialEnvName, modelEnvName, smokeGate, SMOKE_ENV, validateMatrix, type SmokeCase, type SmokeEnv, type SmokeExpectation } from './smokeMatrix';

export interface SmokeRunnerDeps {
  env: SmokeEnv;
  /** Real fetch only in the opt-in live run; fakes in tests. */
  fetchFn: FetchFn;
  now?: () => number;
  google?: { tokeninfo: string; drive: string };
  timeoutMs?: number;
}

export const GOOGLE_SMOKE_ENDPOINTS = { tokeninfo: 'https://oauth2.googleapis.com/tokeninfo', drive: 'https://www.googleapis.com/drive/v3' };

/** Models used when no `BIA_SMOKE_MODEL_<PROVIDER>` override is set. Check against the provider's current model list before a run. */
export const DEFAULT_SMOKE_MODELS: Record<Exclude<SmokeCase['provider'], 'google'>, string> = {
  perplexity: 'sonar',
  gemini: 'gemini-2.0-flash',
  chatgpt: 'gpt-4o-mini',
  grok: 'grok-3-mini',
  deepseek: 'deepseek-chat',
};
/** A model name no provider serves: the unavailable-capability probe. */
export const UNAVAILABLE_MODEL = 'bia-smoke-nonexistent-model';

/** Fixed synthetic prompts: no user data, bounded answers. */
export const SMOKE_PROMPTS = {
  chat_completion: 'Reply with the single word OK.',
  citations: 'In one sentence, state the boiling point of water at sea level in degrees Celsius and cite one public source.',
} as const;

interface CaseResult {
  iface: SmokeInterface;
  observed: SmokeObservation;
  result: SmokeResult;
  notes: string[];
}

function judge(expected: SmokeExpectation, observed: SmokeObservation, extraOk = true): SmokeResult {
  if (expected.outcome === 'success') return observed.kind === 'success' && extraOk ? 'PASS' : 'FAIL';
  return observed.kind === expected.kind && extraOk ? 'PASS' : 'FAIL';
}

async function runApiCase(c: SmokeCase & { provider: Exclude<SmokeCase['provider'], 'google'> }, key: string, deps: SmokeRunnerDeps, now: () => number): Promise<CaseResult> {
  const baseUrl = PLATFORMS[c.provider].defaultApiBaseUrl!;
  const model = c.capability === 'unavailable_model' ? UNAVAILABLE_MODEL : deps.env[modelEnvName(c.provider)]?.trim() || DEFAULT_SMOKE_MODELS[c.provider];
  const origin = new URL(baseUrl).origin;
  // Consent is the owner's explicit opt-in (gate); the session exists only for this call.
  const session: ResearchSession = {
    id: `smoke-${c.id}`,
    name: PLATFORMS[c.provider].label,
    platform: c.provider,
    role: 'researcher',
    transport: 'api',
    api: { baseUrl, model, timeoutMs: deps.timeoutMs ?? 60_000 },
    enabled: true,
    consentAt: now(),
    consentOrigin: origin,
    createdAt: now(),
    updatedAt: now(),
  };
  let last: { status: number; body: string } | undefined;
  const fetchFn: FetchFn = async (url, init) => {
    const res = await deps.fetchFn(url, init);
    last = { status: res.status, body: await res.clone().text().catch(() => '') };
    return res;
  };
  const adapter = new ApiAdapter({ fetchFn, getKey: async () => ({ secret: key, origin }), rateLimitRetries: 0, now });
  const prompt = c.capability === 'citations' ? SMOKE_PROMPTS.citations : SMOKE_PROMPTS.chat_completion;
  const t = now();
  const out: DispatchOutcome = await adapter.dispatch(session, { assignmentId: `smoke-${c.id}`, idempotencyKey: `smoke-${c.id}`, messages: [{ role: 'user', content: prompt }] });
  const observed: SmokeObservation = { dispatchStatus: out.status, latencyMs: now() - t };
  if (last) observed.httpStatus = last.status;
  const notes: string[] = [];
  if (out.status === 'completed') {
    observed.kind = 'success';
    if (c.capability === 'citations') observed.citationCount = out.citations?.length ?? 0;
  } else if (last && (last.status < 200 || last.status >= 300)) {
    const cls = classifyProviderHttp(last.status, last.body);
    observed.kind = cls.kind;
    if (cls.code) observed.code = cls.code;
  } else if (out.status === 'incomplete') {
    observed.kind = 'other';
    notes.push(`Answer incomplete (finish reason ${out.finishReason}).`);
  } else observed.kind = out.status === 'uncertain' ? 'uncertain' : 'other';

  let extraOk = true;
  if (c.capability === 'citations' && c.expected.outcome === 'success' && !observed.citationCount) {
    extraOk = false;
    notes.push('No https citation was returned.');
  }
  if (c.expected.outcome === 'error' && observed.kind === c.expected.kind && !outcomeMatchesKind(c.expected.kind, out)) {
    extraOk = false;
    notes.push(`Classified ${observed.kind}, but the adapter answered ${out.status}${out.status === 'failed' ? ` (retryable: ${out.retryable})` : ''}, which this kind does not allow.`);
  }
  return { iface: 'openai-compatible-api', observed, result: judge(c.expected, observed, extraOk), notes };
}

async function timedFetch(deps: SmokeRunnerDeps, url: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? 30_000);
  try {
    return await deps.fetchFn(url, { ...init, signal: ctrl.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

async function runGoogleCase(c: SmokeCase, token: string, deps: SmokeRunnerDeps, now: () => number): Promise<CaseResult> {
  const ep = deps.google ?? GOOGLE_SMOKE_ENDPOINTS;
  const features = c.features ?? [];
  const notes: string[] = [];
  const t = now();
  const iface: SmokeInterface = c.capability === 'oauth_scopes' ? 'google-oauth-tokeninfo' : 'google-drive-v3';
  let res: Response;
  try {
    res =
      c.capability === 'oauth_scopes'
        ? // The token goes in the POST body, never in a URL that proxies may log.
          await timedFetch(deps, ep.tokeninfo, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ access_token: token }).toString() })
        : await timedFetch(deps, `${ep.drive}/about?fields=kind`, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
  } catch {
    return { iface, observed: { kind: 'unavailable', latencyMs: now() - t }, result: 'FAIL', notes: ['No reply from Google (network error or timeout).'] };
  }
  const observed: SmokeObservation = { httpStatus: res.status, latencyMs: now() - t };
  if (isRedirect(res)) {
    observed.kind = 'redirect';
    notes.push('Google answered with a redirect; it was not followed.');
  } else if (!res.ok) {
    const cls = classifyGoogleError(res.status, await readJson(res));
    observed.kind = cls.kind;
    if (cls.reason) observed.code = cls.reason;
  } else if (c.capability === 'oauth_scopes') {
    const info = parseTokenInfo(await readJson(res));
    if ('error' in info) {
      observed.kind = 'other';
      notes.push('The tokeninfo reply could not be read.');
    } else {
      const v = verifyScopes(info.scopes, features);
      observed.grantedScopes = [...info.scopes].sort();
      observed.missingScopes = v.missing;
      observed.excessScopes = v.excess;
      if (v.missing.length) observed.kind = 'scope_insufficient';
      else if (v.excess.length) {
        observed.kind = 'other';
        notes.push('Granted scopes are broader than the extension requests (least privilege).');
      } else observed.kind = 'success';
    }
  } else observed.kind = 'success';
  return { iface, observed, result: judge(c.expected, observed), notes };
}

/** Runs one case under the gate and returns its sanitized, redaction-checked record. */
export async function runSmokeCase(c: SmokeCase, deps: SmokeRunnerDeps): Promise<{ record: SmokeEvidence; findings: string[] }> {
  const now = deps.now ?? Date.now;
  const iface: SmokeInterface = c.provider === 'google' ? (c.capability === 'oauth_scopes' ? 'google-oauth-tokeninfo' : 'google-drive-v3') : 'openai-compatible-api';
  const sha = deps.env[SMOKE_ENV.candidateSha];
  const draft = (r: Omit<CaseResult, 'iface'> & { iface?: SmokeInterface }) => ({
    caseId: c.id,
    provider: c.provider,
    account: c.account,
    capability: c.capability,
    interface: r.iface ?? iface,
    at: now(),
    ...(sha && { candidateSha: sha }),
    expected: c.expected,
    observed: r.observed,
    result: r.result,
    notes: r.notes,
  });

  const allowed = caseAllowed(smokeGate(deps.env), c);
  if (!allowed.run) return buildEvidence(draft({ observed: {}, result: 'NOT_RUN', notes: [allowed.reason] }));
  const envName = credentialEnvName(c.provider, c.account);
  const key = deps.env[envName]?.trim();
  if (!key) return buildEvidence(draft({ observed: {}, result: 'BLOCKED', notes: [`No credential for this test account: set ${envName} locally.`] }));

  let r: CaseResult;
  try {
    r = c.provider === 'google' ? await runGoogleCase(c, key, deps, now) : await runApiCase(c as SmokeCase & { provider: Exclude<SmokeCase['provider'], 'google'> }, key, deps, now);
  } catch {
    // The error text could carry request details; record only that it happened.
    r = { iface, observed: {}, result: 'FAIL', notes: ['The case threw an unexpected error.'] };
  }
  return buildEvidence(draft(r), [key]);
}

/** Validates the matrix, then runs its cases one after another (never in parallel, never retried). */
export async function runSmokeMatrix(cases: readonly SmokeCase[], deps: SmokeRunnerDeps): Promise<{ record: SmokeEvidence; findings: string[] }[]> {
  const errors = validateMatrix(cases);
  if (errors.length) throw new Error(`Invalid smoke matrix: ${errors.join('; ')}`);
  const out: { record: SmokeEvidence; findings: string[] }[] = [];
  for (const c of cases) out.push(await runSmokeCase(c, deps));
  return out;
}
