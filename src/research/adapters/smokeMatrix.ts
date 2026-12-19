/**
 * Opt-in real-service smoke matrix (#5).
 *
 * A typed list of provider / test-account / capability / OAuth-scope cases
 * with the outcome each must produce, and the gate that decides whether any
 * live call may happen at all. The gate is closed by default, always closed
 * in CI, and closed for cases that can spend money unless spending is
 * separately allowed. Accounts are referred to by an alias; the alias maps
 * to a key held only in the local environment of the person running it.
 */
import type { GoogleFeature } from '../../integrations/google-sheets/oauthVerification';
import { PROVIDER_ERROR_KINDS, type ProviderErrorKind } from './providerErrors';
import type { ResearchPlatform } from '../types';

export type SmokeProvider = Exclude<ResearchPlatform, 'custom'> | 'google';

/** Test-account aliases: dedicated accounts in a known state, never personal accounts. */
export type SmokeAccount = 'primary' | 'revoked' | 'quota-exhausted' | 'limited';
export const SMOKE_ACCOUNTS: readonly SmokeAccount[] = ['primary', 'revoked', 'quota-exhausted', 'limited'];

export type SmokeCapability =
  /** One bounded chat completion through the official API. */
  | 'chat_completion'
  /** A search-grounded answer that returns at least one https citation. */
  | 'citations'
  /** A model or feature the account does not have (expects capability_unavailable). */
  | 'unavailable_model'
  /** Google: the token's granted scopes, checked against features (tokeninfo). */
  | 'oauth_scopes'
  /** Google Drive: a metadata read that needs the given scopes. */
  | 'drive_read';

export type SmokeExpectation = { outcome: 'success' } | { outcome: 'error'; kind: ProviderErrorKind };

export interface SmokeCase {
  /** Stable id, used as the evidence file name: lowercase, digits and dashes. */
  id: string;
  provider: SmokeProvider;
  account: SmokeAccount;
  capability: SmokeCapability;
  /** Google features whose scopes the case verifies (Google cases only). */
  features?: GoogleFeature[];
  expected: SmokeExpectation;
  /** The case can be billed by the provider (any completion request). */
  spends: boolean;
}

const ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const API_CAPS: ReadonlySet<SmokeCapability> = new Set(['chat_completion', 'citations', 'unavailable_model']);
const GOOGLE_CAPS: ReadonlySet<SmokeCapability> = new Set(['oauth_scopes', 'drive_read']);

/** Problems with a matrix; empty when it is valid. */
export function validateMatrix(cases: readonly SmokeCase[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const c of cases) {
    const at = `case ${JSON.stringify(c.id).slice(0, 70)}`;
    if (!ID.test(c.id)) errors.push(`${at}: id must be 3-64 lowercase letters, digits or dashes`);
    if (seen.has(c.id)) errors.push(`${at}: duplicate id`);
    seen.add(c.id);
    if (!SMOKE_ACCOUNTS.includes(c.account)) errors.push(`${at}: unknown account alias`);
    const google = c.provider === 'google';
    if (google && !GOOGLE_CAPS.has(c.capability)) errors.push(`${at}: ${c.capability} is not a Google capability`);
    if (!google && !API_CAPS.has(c.capability)) errors.push(`${at}: ${c.capability} is only for Google`);
    if (google && !c.features?.length) errors.push(`${at}: Google cases must name the features whose scopes they verify`);
    if (!google && c.features) errors.push(`${at}: features apply to Google cases only`);
    if (!google && !c.spends) errors.push(`${at}: provider API requests can be billed; mark spends: true`);
    if (c.expected.outcome === 'error' && !PROVIDER_ERROR_KINDS.includes(c.expected.kind)) errors.push(`${at}: unknown expected error kind`);
    if (c.capability === 'unavailable_model' && !(c.expected.outcome === 'error' && c.expected.kind === 'capability_unavailable')) errors.push(`${at}: unavailable_model must expect capability_unavailable`);
    if (c.account === 'revoked' && !(c.expected.outcome === 'error' && c.expected.kind === 'auth_revoked')) errors.push(`${at}: the revoked account must expect auth_revoked`);
    if (c.account === 'quota-exhausted' && !(c.expected.outcome === 'error' && c.expected.kind === 'quota')) errors.push(`${at}: the quota-exhausted account must expect quota`);
  }
  return errors;
}

const err = (kind: ProviderErrorKind): SmokeExpectation => ({ outcome: 'error', kind });
const ok: SmokeExpectation = { outcome: 'success' };

/**
 * The default matrix: success, revoked credential, exhausted quota and an
 * unavailable capability for each certified research provider, plus Google
 * OAuth scope and Drive checks. Run only with dedicated test accounts.
 */
export const DEFAULT_SMOKE_MATRIX: readonly SmokeCase[] = [
  ...(['perplexity', 'gemini', 'chatgpt'] as const).flatMap((p): SmokeCase[] => [
    { id: `${p}-completion-ok`, provider: p, account: 'primary', capability: 'chat_completion', expected: ok, spends: true },
    { id: `${p}-revoked-key`, provider: p, account: 'revoked', capability: 'chat_completion', expected: err('auth_revoked'), spends: true },
    { id: `${p}-quota-exhausted`, provider: p, account: 'quota-exhausted', capability: 'chat_completion', expected: err('quota'), spends: true },
    { id: `${p}-unavailable-model`, provider: p, account: 'primary', capability: 'unavailable_model', expected: err('capability_unavailable'), spends: true },
  ]),
  { id: 'perplexity-citations', provider: 'perplexity', account: 'primary', capability: 'citations', expected: ok, spends: true },
  { id: 'google-scopes-publish', provider: 'google', account: 'primary', capability: 'oauth_scopes', features: ['researchPublish'], expected: ok, spends: false },
  { id: 'google-drive-read-ok', provider: 'google', account: 'primary', capability: 'drive_read', features: ['researchPublish'], expected: ok, spends: false },
  { id: 'google-revoked-token', provider: 'google', account: 'revoked', capability: 'drive_read', features: ['researchPublish'], expected: err('auth_revoked'), spends: false },
  { id: 'google-scope-insufficient', provider: 'google', account: 'limited', capability: 'oauth_scopes', features: ['researchVerify'], expected: err('scope_insufficient'), spends: false },
];

/** Opt-in switches. Read from the local environment only. */
export const SMOKE_ENV = {
  enable: 'BIA_REAL_SERVICE_SMOKE',
  allowSpend: 'BIA_REAL_SERVICE_ALLOW_SPEND',
  candidateSha: 'BIA_SMOKE_CANDIDATE_SHA',
  evidenceDir: 'BIA_SMOKE_EVIDENCE_DIR',
  /** Comma-separated case ids, for a staged pilot; all cases when unset. */
  cases: 'BIA_SMOKE_CASES',
} as const;

/** The cases selected by `BIA_SMOKE_CASES`; unknown ids are reported, not ignored. */
export function selectCases(all: readonly SmokeCase[], env: SmokeEnv): { cases: SmokeCase[]; unknown: string[] } {
  const raw = env[SMOKE_ENV.cases]?.trim();
  if (!raw) return { cases: [...all], unknown: [] };
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return { cases: all.filter((c) => ids.includes(c.id)), unknown: ids.filter((id) => !all.some((c) => c.id === id)) };
}

/** CI markers: if any is set the gate stays closed, whatever else is set. */
const CI_MARKERS = ['CI', 'GITHUB_ACTIONS', 'BUILDKITE', 'GITLAB_CI', 'CIRCLECI', 'TF_BUILD', 'JENKINS_URL'];

export type SmokeEnv = Readonly<Record<string, string | undefined>>;

export type SmokeGate = { enabled: true; allowSpend: boolean } | { enabled: false; reason: string };

const truthy = (v: string | undefined) => !!v && v !== '0' && v.toLowerCase() !== 'false';

/** Whether live smoke calls may run. Requires `BIA_REAL_SERVICE_SMOKE=1` exactly, outside CI. */
export function smokeGate(env: SmokeEnv): SmokeGate {
  const ci = CI_MARKERS.find((k) => truthy(env[k]));
  if (ci) return { enabled: false, reason: `Real-service smoke never runs in CI (${ci} is set).` };
  if (env[SMOKE_ENV.enable] !== '1') return { enabled: false, reason: `Real-service smoke is off. Set ${SMOKE_ENV.enable}=1 locally, with dedicated test accounts, to run it.` };
  return { enabled: true, allowSpend: env[SMOKE_ENV.allowSpend] === '1' };
}

/** Whether one case may run under the gate: spending cases need the separate spend switch. */
export function caseAllowed(gate: SmokeGate, c: SmokeCase): { run: true } | { run: false; reason: string } {
  if (!gate.enabled) return { run: false, reason: gate.reason };
  if (c.spends && !gate.allowSpend) return { run: false, reason: `Can be billed; set ${SMOKE_ENV.allowSpend}=1 only with the owner's authorization and budget.` };
  return { run: true };
}

/**
 * Environment variable that holds the credential for a case's account:
 * `BIA_SMOKE_KEY_<PROVIDER>_<ACCOUNT>` (a Google access token for Google).
 * The value is never logged, stored or written to evidence.
 */
export function credentialEnvName(provider: SmokeProvider, account: SmokeAccount): string {
  return `BIA_SMOKE_KEY_${provider.toUpperCase()}_${account.toUpperCase().replace(/-/g, '_')}`;
}

/** Optional per-provider model override: `BIA_SMOKE_MODEL_<PROVIDER>`. */
export function modelEnvName(provider: SmokeProvider): string {
  return `BIA_SMOKE_MODEL_${provider.toUpperCase()}`;
}
