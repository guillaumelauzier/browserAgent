import { AgentError, type ActionResult, type ErrorCode } from '../../shared/types/results';
import { isIdempotent } from '../tools/browserTools';

/**
 * Deterministic failure taxonomy (Milestone 8). Every failure the agent can
 * meet is put in exactly one class by its error code and details, never by a
 * model. The class says whether the failed operation may already have had an
 * effect, whether repeating it unchanged is safe, and which recovery tier
 * handles it.
 */
export type FailureClass =
  // Browser actions
  | 'transient'
  | 'targeting'
  | 'uncertain_effect'
  | 'navigation'
  | 'permission'
  | 'policy'
  | 'user_decision'
  | 'stale_approval'
  | 'tab_gone'
  | 'restricted_page'
  | 'budget'
  // Model providers
  | 'provider_not_configured'
  | 'provider_offline'
  | 'provider_timeout'
  | 'provider_auth'
  | 'provider_missing_model'
  | 'provider_rate_limited'
  | 'provider_unavailable'
  | 'provider_context_overflow'
  | 'provider_invalid_output'
  | 'provider_cancelled'
  | 'internal';

/**
 * deterministic: handled by fixed rules (a bounded retry of a safe action).
 * replan: the model sees the error and chooses again, within limits.
 * escalate: the user decides; the agent does nothing further on its own.
 */
export type RecoveryTier = 'deterministic' | 'replan' | 'escalate';

/** none: nothing happened. possible: something ran but its result is unknown. */
export type EffectCertainty = 'none' | 'possible';

export interface FailureClassification {
  class: FailureClass;
  tier: RecoveryTier;
  effect: EffectCertainty;
  /** Repeating the identical operation cannot duplicate an effect. */
  retrySafe: boolean;
  code: ErrorCode;
  message: string;
}

/** Refused or failed before the action touched the page: nothing happened. */
const BEFORE_EXECUTION: Partial<Record<ErrorCode, FailureClass>> = {
  TARGET_NOT_FOUND: 'targeting',
  AMBIGUOUS_TARGET: 'targeting',
  STALE_REF: 'targeting',
  INVALID_ACTION: 'targeting',
  TARGET_NOT_INTERACTABLE: 'transient',
  TARGET_OCCLUDED: 'transient',
  PERMISSION_REQUIRED: 'permission',
  CONSENT_REQUIRED: 'permission',
  AUTH_REQUIRED: 'permission',
  POLICY_BLOCKED: 'policy',
  TAB_NOT_OWNED: 'policy',
  APPROVAL_REJECTED: 'user_decision',
  APPROVAL_STALE: 'stale_approval',
  TAB_NOT_FOUND: 'tab_gone',
  RESTRICTED_PAGE: 'restricted_page',
  BUDGET_EXCEEDED: 'budget',
};

const TIER: Record<FailureClass, RecoveryTier> = {
  transient: 'deterministic',
  targeting: 'replan',
  // The model may continue only by observing; repeating the action needs the user (RecoverySupervisor.vet).
  uncertain_effect: 'replan',
  navigation: 'deterministic',
  permission: 'escalate',
  policy: 'replan',
  user_decision: 'escalate',
  stale_approval: 'replan',
  tab_gone: 'replan',
  restricted_page: 'replan',
  budget: 'escalate',
  provider_not_configured: 'escalate',
  provider_offline: 'escalate',
  provider_timeout: 'escalate',
  provider_auth: 'escalate',
  provider_missing_model: 'escalate',
  provider_rate_limited: 'escalate',
  provider_unavailable: 'escalate',
  provider_context_overflow: 'escalate',
  provider_invalid_output: 'escalate',
  provider_cancelled: 'escalate',
  internal: 'replan',
};

/** Every failure class, in declaration order. */
export const FAILURE_CLASSES = Object.keys(TIER) as FailureClass[];

/** The recovery tier of a class (fixed by code, never by the reporter). */
export function recoveryTierOf(cls: FailureClass): RecoveryTier {
  return TIER[cls];
}

const make = (cls: FailureClass, code: ErrorCode, message: string, effect: EffectCertainty, retrySafe: boolean): FailureClassification => ({ class: cls, tier: TIER[cls], effect, retrySafe, code, message });

/**
 * Classifies a failed action result; null for a success. A failure that may
 * have happened after the page was touched (timeout, lost content script,
 * internal error) is `uncertain_effect` for an action that is not idempotent:
 * it is never repeated without the user.
 */
export function classifyActionResult(result: ActionResult): FailureClassification | null {
  if (result.success) return null;
  const code = result.error?.code ?? 'INTERNAL';
  const message = result.error?.message ?? code;
  const idempotent = isIdempotent(result.action);
  const before = BEFORE_EXECUTION[code];
  if (before) return make(before, code, message, 'none', idempotent || before === 'targeting' || before === 'transient');
  if (code === 'NAVIGATION_FAILED' && idempotent) return make('navigation', code, message, 'none', true);
  // TIMEOUT, CONTENT_SCRIPT_UNAVAILABLE, NAVIGATION_FAILED of a non-idempotent action, INTERNAL, anything new.
  if (!idempotent) return make('uncertain_effect', code, message, 'possible', false);
  if (code === 'TIMEOUT' || code === 'CONTENT_SCRIPT_UNAVAILABLE' || result.error?.retryable) return make('transient', code, message, 'none', true);
  return make('internal', code, message, 'none', true);
}

/** Why a provider request failed, as set by the provider client in `details.reason`. */
export type ProviderFailureReason = 'offline' | 'timeout' | 'http' | 'invalid_json' | 'no_choices' | 'invalid_output' | 'cancelled' | 'context_overflow' | 'tools_disabled';

const CONTEXT_OVERFLOW = /context(?:[_ ]length|[_ ]window| size)|maximum context|too many tokens|exceeds? the (?:available )?context|n_ctx|prompt is too long/i;

/** Classifies an error thrown by a model request. Model requests never touch the page: effect is always none. */
export function classifyProviderError(err: unknown): FailureClassification {
  if (!(err instanceof AgentError)) return make('internal', 'INTERNAL', err instanceof Error ? err.message : String(err), 'none', true);
  const d = err.details ?? {};
  const reason = d.reason as ProviderFailureReason | undefined;
  const status = typeof d.status === 'number' ? d.status : undefined;
  const m = err.message;
  if (err.code === 'PROVIDER_NOT_CONFIGURED') return make('provider_not_configured', err.code, m, 'none', false);
  if (err.code !== 'MODEL_ERROR') return make('internal', err.code, m, 'none', err.retryable);
  if (d.cancelled || reason === 'cancelled') return make('provider_cancelled', err.code, m, 'none', true);
  // The server's setup cannot serve the agent (llama-server without --jinja): the same request fails until it is restarted.
  if (reason === 'tools_disabled') return make('provider_not_configured', err.code, m, 'none', false);
  if (reason === 'offline') return make('provider_offline', err.code, m, 'none', true);
  if (reason === 'timeout') return make('provider_timeout', err.code, m, 'none', true);
  if (status === 401 || status === 403) return make('provider_auth', err.code, m, 'none', false);
  if (status === 404) return make('provider_missing_model', err.code, m, 'none', false);
  if (status === 429) return make('provider_rate_limited', err.code, m, 'none', true);
  // The client refused to send a prompt that does not fit the context window (Ollama native, PERF-25): nothing was sent.
  if (reason === 'context_overflow') return make('provider_context_overflow', err.code, m, 'none', false);
  if ((status === 400 || status === 413 || status === 500) && CONTEXT_OVERFLOW.test(m)) return make('provider_context_overflow', err.code, m, 'none', false);
  if (status !== undefined && status >= 500) return make('provider_unavailable', err.code, m, 'none', true);
  if (reason === 'invalid_json' || reason === 'no_choices' || reason === 'invalid_output' || d.finishReason === 'length') return make('provider_invalid_output', err.code, m, 'none', true);
  return make('provider_unavailable', err.code, m, 'none', err.retryable);
}
